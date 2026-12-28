import { dirname, join, resolve } from "node:path";
import { openZerosDb } from "../db/database";
import { projectForRoot } from "../db/projects";
import {
  getWorkspaceById,
  getWorkspaceByPath,
  getWorkspaceLifecycle,
  listWorkspaces,
  worktreesRoot,
} from "../git/state";
import type { Workspace } from "../git/types";
import { openDriveStore, type DriveStore, type Writer } from "./store";
import { relativeDrive, type Place, absent } from "./folder-io";
import { Reconciler, type Options } from "./reconcile";

type Target = Pick<Workspace, "id" | "repoRoot" | "path" | "placement" | "organizationId" | "archivedAt">;
type Scan = Pick<Options, "restore" | "end" | "removing" | "archive">;
interface Turn {
  chatId?: string;
  author?: string;
}
const instances = new WeakMap<DriveStore, DriveFolders>();

export function driveFolders() {
  const store = openDriveStore();
  if (!store) return null;
  let folders = instances.get(store);
  if (!folders) {
    folders = new DriveFolders(store);
    instances.set(store, folders);
  }
  return folders;
}

function local(id?: string | null, cwd?: string | null): Target | undefined {
  const row = id && getWorkspaceById(id);
  if (row) return row.placement === "cloud" || row.archivedAt != null ? undefined : row;
  if (!cwd) return;
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    const workspace = getWorkspaceByPath(folder);
    if (workspace) return workspace.placement === "cloud" || workspace.archivedAt !== null ? undefined : workspace;
    const project = projectForRoot(folder);
    if (project) return { id: "main:" + project.canonicalId, repoRoot: folder, path: folder, archivedAt: null };
    if (dirname(folder) === folder) return;
  }
}

export class DriveFolders {
  private db = openZerosDb();
  private syncer: Reconciler;
  private turns = new Map<string, Set<Turn>>();
  private pending = new Map<string, Set<Turn>>();
  private places = new Map<string, Place>();
  private timers = new Map<string, NodeJS.Timeout>();
  private tail = Promise.resolve();
  private running = false;
  private polling = false;

  constructor(private store: DriveStore) {
    this.syncer = new Reconciler(this.db, store, (place) => this.revisit(place));
  }
  private queue<T>(work: () => Promise<T>) {
    const next = this.tail.then(work).catch((error) => {
      if (!absent(error)) console.warn("[drive] Folder update could not finish. Will retry on next use.");
    });
    this.tail = next.then(() => {});
    return next;
  }
  private revisit(place: Place) {
    if (this.timers.has(place.key)) return;
    const timer = setTimeout(() => {
      this.timers.delete(place.key);
      if (this.places.has(place.key)) void this.refresh(place);
    }, 5050);
    timer.unref();
    this.timers.set(place.key, timer);
  }
  private finder(drive: string): Place {
    const details = this.store.details(drive)!;
    return { key: "finder:" + drive, root: join(dirname(worktreesRoot()), "drive", details.finder_name), drive };
  }
  private async bind(ws: Target) {
    if (ws.placement === "cloud" || ws.archivedAt != null) return;
    const project = projectForRoot(ws.repoRoot);
    if (!project) return;
    const drive = await this.store.project(project.canonicalId, ws.organizationId ?? null);
    const place = { drive, key: ws.id, root: join(ws.path, relativeDrive), workspace: ws.id };
    this.places.set(ws.id, place);
    return place;
  }
  private writer(place: Place): Writer {
    if (!place.workspace) return { who: "person" };
    const authors = this.pending.get(place.key);
    const current = this.turns.get(place.key) ?? new Set<Turn>();
    const recent = [...(authors ?? []), ...current];
    const chat = recent[0];
    if (chat?.chatId && recent.every((item) => item.chatId === chat.chatId))
      return { who: "agent", chatId: chat.chatId, author: chat.author, workspaceId: place.key };
    return { who: "app", workspaceId: place.key };
  }
  private async scan(place: Place, options: Scan = {}) {
    const writer = this.writer(place);
    const current = this.turns.get(place.key);
    this.pending.set(place.key, new Set(current));
    const result = await this.syncer.sync(place, { ...options, writer, busy: () => this.turns.has(place.key) });
    return result;
  }
  private async redirects(drive: string) {
    const rows = this.db
      .prepare("SELECT old_id,finder_name FROM drive_redirects WHERE drive_id=? AND finder_name IS NOT NULL")
      .all(drive) as { old_id: string; finder_name: string }[];
    for (const { old_id, finder_name } of rows) {
      const old: Place = {
        drive,
        key: "finder:" + old_id,
        root: join(dirname(worktreesRoot()), "drive", finder_name),
        retiring: true,
      };
      await this.scan(old).catch((error) => {
        if (!absent(error)) console.warn("[drive] Kept the old Finder folder.");
      });
      this.places.delete(old.key);
      for (const place of this.places.values()) if (place.drive === old_id) place.drive = drive;
    }
    return !!rows.length;
  }
  private async distribute(drive: string, source: string) {
    // An actual edit wakes peers once. Only Finder and running turns poll.
    const roots = new Set(
      this.db
        .prepare(
          "SELECT r.root_path FROM repos r JOIN drive_projects p ON p.canonical_id=r.canonical_id WHERE p.drive_id=? AND r.hidden=0",
        )
        .pluck()
        .all(drive),
    );
    for (const ws of listWorkspaces({ archived: false })) {
      if (
        ws.placement === "cloud" ||
        !roots.has(ws.repoRoot) ||
        getWorkspaceLifecycle(ws.id) ||
        ws.organizationId !== this.store.details(drive)?.organization_id
      )
        continue;
      this.places.set(ws.id, { key: ws.id, workspace: ws.id, root: join(ws.path, relativeDrive), drive });
    }
    let again = false;
    for (const place of this.places.values()) {
      if (!place.workspace || place.drive !== drive || place.key === source || getWorkspaceLifecycle(place.key))
        continue;
      const result = await this.scan(place).catch(() => undefined);
      again ||= !!result?.changed;
    }
    if (again) {
      await this.scan(this.finder(drive));
      for (const place of this.places.values()) {
        if (place.workspace && place.drive === drive && !getWorkspaceLifecycle(place.key))
          await this.scan(place).catch(() => {});
      }
    }
  }
  private async update(place: Place, options: Scan = {}) {
    const { drive } = place;
    const merged = await this.redirects(drive);
    const finder = this.finder(drive);
    this.places.set(finder.key, finder);
    const before = place.workspace && !options.removing ? await this.scan(finder).catch(() => undefined) : undefined;
    const result = await this.scan(place, options);
    if (place.workspace && (merged || result.changed)) await this.scan(finder).catch(() => {});
    if (merged || before?.changed || result.changed) await this.distribute(drive, merged ? "" : place.key);
    return result.stored;
  }
  private refresh(place: Place) {
    return this.queue(async () => {
      if (this.places.get(place.key) === place && (!place.workspace || !getWorkspaceLifecycle(place.key)))
        await this.update(place);
    });
  }
  open(id?: string | null, cwd?: string | null, options: Scan = {}) {
    return this.queue(async () => {
      const ws = local(id, cwd);
      if (!ws || (!options.archive && !options.removing && !options.restore && getWorkspaceLifecycle(ws.id))) return;
      const place = await this.bind(ws);
      if (place) return this.update(place, options);
    });
  }
  release(id: string) {
    this.places.delete(id);
    this.pending.delete(id);
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.syncer.release(id);
  }
  refused(key: string) {
    return this.syncer.refusals(key);
  }
  async begin(id: string | null | undefined, cwd: string | undefined, turn: Turn) {
    const ws = local(id, cwd);
    if (!ws) return;
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      this.open(ws.id, ws.path),
      new Promise<void>((done) => {
        timeout = setTimeout(done, 1500);
      }),
    ]);
    clearTimeout(timeout);
    const key = ws.id;
    const turns = this.turns.get(key) ?? new Set<Turn>();
    turns.add(turn);
    this.turns.set(key, turns);
    const pending = this.pending.get(key) ?? new Set<Turn>();
    pending.add(turn);
    this.pending.set(key, pending);
    return async () => {
      turns.delete(turn);
      if (!turns.size) this.turns.delete(key);
      await this.open(key, ws.path, { end: true });
    };
  }
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const drive of this.db.prepare("SELECT id FROM drives WHERE kind='project'").pluck().all() as string[]) {
        await this.queue(async () => {
          if (this.store.details(drive)) await this.update(this.finder(drive));
        });
      }
      for (const key of this.turns.keys()) {
        const place = this.places.get(key);
        if (place) await this.refresh(place);
      }
    } finally {
      this.polling = false;
    }
  }
  start() {
    this.running = true;
    const tick = () => {
      if (this.running) void this.poll().catch(() => console.warn("[drive] Folder poll failed."));
    };
    tick();
    const timer = setInterval(tick, 2000);
    const daily = setInterval(
      () => void this.store.cleanup().catch(() => console.warn("[drive] Daily cleanup failed.")),
      86400000,
    );
    timer.unref();
    daily.unref();
    return async () => {
      this.running = false;
      clearInterval(timer);
      clearInterval(daily);
      for (const timeout of this.timers.values()) clearTimeout(timeout);
      await this.tail;
    };
  }
}
