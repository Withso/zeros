import type { MacDrives } from "./mac";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { openZerosDb } from "../db/database";
import { projectForRoot } from "../db/projects";
import { getWorkspaceById, getWorkspaceByPath, getWorkspaceLifecycle, worktreesRoot } from "../git/state";
import type { Workspace } from "../git/types";
import { openDriveStore, type DriveStore } from "./store";
import type { Writer } from "@zeros/protocol/drive/decide";
import { relativeDrive, type Place, absent, prepare, readMark } from "./folder-io";
import { runDriveCommand, type DriveCommand } from "./commands";
import { LocalOrchestrationError, LOCAL_MUTATING_COMMANDS } from "@zeros/protocol/local-orchestration";
import { DriveError, explanation, Refusal } from "@zeros/protocol/drive/names";
import { driveGuide } from "./instructions";
import { lstat } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { openBoundedDirectorySync } from "@zeros/drive-machine/directory";
import { mark, publish } from "./folder-io";
import { watchFinder } from "./watch";
import { driveChanged } from "./events";
import { Reconciler, type Options } from "./reconcile";

type Target = Pick<Workspace, "id" | "repoRoot" | "path" | "placement" | "organizationId" | "archivedAt">;
type Scan = Pick<Options, "restore" | "end" | "removing" | "archive">;
interface Turn {
  turnId?: string;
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
  mac?: MacDrives;
  private syncer: Reconciler;
  private owners = new WeakMap<Turn, MacDrives>();
  private turns = new Map<string, Set<Turn>>();
  private closing = new Map<string, Promise<void>>();
  private pending = new Map<string, Set<Turn>>();
  private places = new Map<string, Place>();
  private timers = new Map<string, NodeJS.Timeout>();
  private tails = new Map<string, Promise<void>>();
  private running = false;
  private watchers = new Map<string, () => Promise<void>>();
  private active = new Set<Promise<unknown>>();
  private finderThrough = new Map<string, number>();
  // A key means one delivery is running. Its value is the one waiting round's
  // source to skip, or "" when several sources need each other's changes.
  private deliveries = new Map<string, string | undefined>();

  constructor(private store: DriveStore) {
    this.syncer = new Reconciler(this.db, store, (place, delay) => this.revisit(place, delay));
  }
  private async safely<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (!absent(error)) console.warn("[drive] Folder update could not finish. Will retry on next use.");
    }
  }
  private revisit(place: Place, delay = 5050) {
    if (!this.running || this.timers.has(place.key)) return;
    const timer = setTimeout(() => {
      this.timers.delete(place.key);
      const current = this.places.get(place.key);
      if (current) this.background(this.refresh(current));
    }, delay);
    timer.unref();
    this.timers.set(place.key, timer);
  }
  windowFolder(drive: string) {
    const place = this.finder(drive);
    if (this.running && !this.places.has(place.key)) this.background(this.safely(() => this.update(place)));
    return place.root;
  }
  withFinder<T>(drive: string, run: (place: Place, sync: () => Promise<unknown>) => Promise<T>) {
    const place = this.finder(drive);
    return this.exclusive(place, () => run(place, () => this.inspect(place, {})));
  }
  finder(drive: string): Place {
    const details = this.store.details(drive)!;
    return { key: "finder:" + drive, root: join(dirname(worktreesRoot()), "drive", details.finder_name), drive };
  }
  // A turn can predate sign-in. Include its Local checkout even if this
  // account hasn't opened it yet.
  checkouts(drive: string) {
    const peers: Target[] = [];
    for (const place of this.places.values()) {
      if (!place.workspace || place.drive !== drive) continue;
      const ws = local(place.workspace, dirname(dirname(place.root)));
      if (ws?.id === place.workspace) peers.push(ws);
    }
    return peers;
  }
  // Reserve every checkout in one step. A pending Local scan, a turn,
  // a Finder edit or anything in the bin must win for the whole group.
  async handoff(targets: { id: string; root: string; drive?: string }[], current: () => boolean) {
    const empty = (dir: string) => {
      try {
        const held = openBoundedDirectorySync(dir);
        try {
          return readdirSync(held.path).every((n) => n === mark || n === ".DS_Store");
        } finally {
          held.close();
        }
      } catch (error) {
        return absent(error);
      }
    };
    const drives = new Set(targets.flatMap(({ drive }) => (drive ? [drive] : [])));
    const ids = targets.map(({ id }) => id);
    return this.exclusiveKeys(ids, async () => {
      const safe = () => {
        if (!current()) return false;
        for (const { id, root, drive } of targets) {
          const place = this.places.get(id);
          if (place && (place.drive !== drive || place.root !== root)) return false;
          if (this.turns.has(id) || getWorkspaceLifecycle(id) || !empty(root)) return false;
        }
        for (const drive of drives) {
          if (
            this.db.prepare("SELECT 1 FROM drive_files WHERE drive_id=? LIMIT 1").get(drive) ||
            !empty(this.finder(drive).root)
          )
            return false;
        }
        return true;
      };
      if (!safe()) return false;
      const owners = await Promise.all(
        targets.map(({ root }) =>
          readMark(root).catch((error) => {
            if (!absent(error)) throw error;
          }),
        ),
      );
      if (owners.some((owner, i) => owner && owner.id !== targets[i].drive) || !safe()) return false;
      // Removing a marker is synchronous within publish and still checks its inode.
      await Promise.all(owners.map((owner, i) => owner && publish(targets[i].root, mark, null, owner.stat, current)));
      if (!safe()) return false;
      for (const id of ids) {
        this.places.delete(id);
        this.pending.delete(id);
        this.syncer.release(id);
      }
      return true;
    });
  }
  private async bind(ws: Target): Promise<Place | undefined> {
    if (ws.placement === "cloud" || ws.organizationId || ws.archivedAt != null) return;
    const project = projectForRoot(ws.repoRoot);
    if (!project) return;
    // A switched-off or signed-out Mac still owns its files. Never
    // convert that folder into a new local project on the next turn.
    if (!this.places.has(ws.id)) {
      try {
        if ((await readMark(join(ws.path, relativeDrive)))?.id.startsWith("mac:")) return;
      } catch (error) {
        if (!absent(error)) throw error;
      }
    }
    const drive = await this.store.project(project.canonicalId, ws.organizationId ?? null);
    const place = { drive, key: ws.id, root: join(ws.path, relativeDrive), workspace: ws.id };
    const previous = this.places.get(ws.id);
    if (previous?.root === place.root && previous.drive === drive) return previous;
    this.places.set(ws.id, place);
    return place;
  }
  async opening(id: string | undefined, cwd: string) {
    return this.safely(async () => {
      const ws = local(id, cwd);
      if (!ws || getWorkspaceLifecycle(ws.id)) return;
      const mac = this.mac;
      if (mac && (this.turns.has(ws.id) ? mac.handles(ws) : await mac.open(ws))) return mac.guide(ws.id);
      const place = await this.bind(ws);
      if (!place || !(await prepare(place))) return;
      const mark = await readMark(place.root);
      if (mark && mark.id !== place.drive) return;
      const exists = async (name: string) => {
        const stat = await lstat(join(place.root, name)).catch(() => undefined);
        if (stat) return stat.isFile() && stat.nlink === 1;
        return !!this.store.byPath(place.drive, name);
      };
      return driveGuide(await exists("MEMORY.md"), await exists("AGENTS.md"));
    });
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
  // Lock one physical place only. Never hold that lock while visiting peers.
  private scan(place: Place, options: Scan = {}) {
    return this.exclusive(place, async () => {
      if (place.workspace && !this.places.has(place.key)) return { changed: false, stored: new Map() };
      return this.inspect(place, options);
    });
  }
  private exclusive<T>(place: Place, task: () => Promise<T>) {
    return this.exclusiveKeys([place.key], task);
  }
  private async exclusiveKeys<T>(keys: string[], task: () => Promise<T>) {
    const previous =
      keys.length === 1
        ? (this.tails.get(keys[0]) ?? Promise.resolve())
        : Promise.all(keys.map((key) => this.tails.get(key)));
    const work = previous.then(task);
    const done = work.then(
      () => {},
      () => {},
    );
    for (const key of keys) this.tails.set(key, done);
    try {
      return await work;
    } finally {
      for (const key of keys) if (this.tails.get(key) === done) this.tails.delete(key);
    }
  }
  private async inspect(place: Place, options: Scan) {
    const writer = this.writer(place);
    const current = this.turns.get(place.key);
    this.pending.set(place.key, new Set(current));
    const input = { ...options, writer, busy: () => this.turns.has(place.key) };
    try {
      return await this.syncer.sync(place, input);
    } catch (error) {
      if (!options.end && !options.archive && !options.removing) throw error;
      return this.syncer.sync(place, { ...input, retry: true });
    }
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
      await this.watchers.get(old.key)?.();
      this.watchers.delete(old.key);
      this.places.delete(old.key);
      this.finderThrough.delete(old_id);
      for (const place of this.places.values()) if (place.drive === old_id) place.drive = drive;
    }
    return !!rows.length;
  }
  publishWindowChanges(drive: string) {
    if (this.running) this.deliver(drive, "");
  }
  private deliver(drive: string, source: string) {
    if (this.deliveries.has(drive)) {
      const waiting = this.deliveries.get(drive);
      this.deliveries.set(drive, waiting === undefined || waiting === source ? source : "");
      return;
    }
    this.background(this.drainDeliveries(drive, source));
  }
  private async drainDeliveries(drive: string, source: string) {
    try {
      for (;;) {
        this.deliveries.set(drive, undefined);
        await this.safely(async () => {
          const finder = await this.finderScan(this.finder(drive));
          await this.distribute(drive, finder.changed ? "" : source);
        });
        if (this.deliveries.get(drive) === undefined) return;
        // A busy log can otherwise keep a full scan running continuously.
        // Keep accepting changes into the same round during this short pause.
        if (this.running) await wait(250);
        source = this.deliveries.get(drive)!;
      }
    } finally {
      this.deliveries.delete(drive);
    }
  }
  private async distribute(drive: string, source: string) {
    // No writes or watches in idle worktrees. They catch up on their next open.
    const peers = [...this.turns.keys()]
      .map((key) => this.places.get(key))
      .filter((p): p is Place => !!p && p.drive === drive && p.key !== source && !getWorkspaceLifecycle(p.key));
    const results = await Promise.all(peers.map((place) => this.safely(() => this.scan(place))));
    if (results.some((result) => result?.changed)) await this.finderScan(this.finder(drive));
  }
  private async finderScan(place: Place) {
    this.places.set(place.key, place);
    // Count only changes present before the scan. A concurrent writer may
    // have arrived after the list of files to publish was already read.
    const before = this.store.details(place.drive)?.counter;
    const result = await this.scan(place);
    if (before !== undefined) this.finderThrough.set(place.drive, before);
    if (this.running && !this.watchers.has(place.key)) {
      const stop = watchFinder(place.root, () => {
        if (this.running) this.background(this.refresh(place));
      });
      this.watchers.set(place.key, stop);
    }
    return result;
  }
  private async update(place: Place, options: Scan = {}) {
    const { drive } = place;
    const merged = await this.redirects(drive);
    const result = place.workspace ? await this.scan(place, options) : await this.finderScan(place);
    const finder = this.finder(drive);
    const notify = result.changed || merged;
    // Direct store writes need no local intake, so a workspace can be current
    // while Finder still needs the first publication of those files.
    const behind = !this.deliveries.has(drive) && this.finderThrough.get(drive) !== this.store.details(drive)?.counter;
    if (
      place.workspace &&
      (notify || behind || !this.places.has(finder.key) || (this.running && !this.watchers.has(finder.key)))
    ) {
      const other = await this.safely(() => this.finderScan(finder));
      if (other?.changed && !options.removing) await this.scan(place);
      if (other?.changed || notify) await this.distribute(drive, place.key);
    } else if (notify) await this.distribute(drive, place.key);
    return result.stored;
  }
  private background(work: Promise<unknown>) {
    this.active.add(work);
    void work.finally(() => this.active.delete(work));
  }
  private refresh(place: Place) {
    return this.safely(async () => {
      if (this.places.has(place.key) && (!place.workspace || !getWorkspaceLifecycle(place.key)))
        await this.update(place);
    });
  }
  open(id?: string | null, cwd?: string | null, options: Scan = {}) {
    return this.safely(async () => {
      const ws = local(id, cwd);
      if (!ws || (!options.archive && !options.removing && !options.restore && getWorkspaceLifecycle(ws.id))) return;
      if (await this.mac?.open(ws, options.end || options.removing)) return;
      const place = await this.bind(ws);
      if (place) {
        // Reopening also checks whether the repository now tracks this folder.
        if (!options.end) place.exclusion = undefined;
        return this.update(place, options);
      }
    });
  }
  async command(
    root: string,
    id: string | undefined,
    chatId: string,
    author: string,
    command: DriveCommand,
    args: Record<string, unknown>,
    active: () => void,
    signal?: AbortSignal,
    requestId?: string,
  ) {
    const ws = local(id, root);
    const mac = this.mac;
    if (ws && ws.path === root && (!id || id === ws.id) && mac?.has(ws.id)) {
      const check = () => {
        active();
        if (![...(this.turns.get(ws.id) ?? [])].some((t) => t.chatId === chatId && this.owners.get(t) === mac))
          throw new LocalOrchestrationError("NO_CAPABILITY", "The active chat no longer owns this folder.");
      };
      try {
        return await mac.command(ws, chatId, author, command, args, check, signal, requestId);
      } catch (error) {
        if (error instanceof LocalOrchestrationError) throw error;
        throw new LocalOrchestrationError(
          "UNAVAILABLE",
          error instanceof DriveError ? error.message : "Could not complete the Drive command.",
        );
      }
    }
    const place = ws && this.places.get(ws.id);
    if (!ws || !place || ws.path !== root || ws.organizationId || (id && id !== ws.id))
      throw new LocalOrchestrationError("NOT_LOCAL", "This chat has no project Drive.");
    const verify = () => {
      active();
      if (
        this.places.get(ws.id) !== place ||
        ![...(this.turns.get(ws.id) ?? [])].some((turn) => turn.chatId === chatId) ||
        getWorkspaceLifecycle(ws.id)
      )
        throw new LocalOrchestrationError("NO_CAPABILITY", "The active chat no longer owns this folder.");
    };
    try {
      const execute = async () => {
        verify();
        if (!place.exclusion?.() || (await readMark(place.root))?.id !== place.drive)
          throw new DriveError("The Drive folder is unavailable.");
        return runDriveCommand(
          {
            place,
            workspace: root,
            store: this.store,
            refused: this.refused(place.key),
            writer: { who: "agent", author, chatId, workspaceId: place.key },
            active: verify,
            requestId,
            signal,
          },
          command,
          args,
        );
      };
      // A search may read thousands of immutable versions. Only edits need
      // the same lock as folder intake and publication.
      if (!LOCAL_MUTATING_COMMANDS.has(command)) {
        const result = await execute();
        verify();
        return result;
      }
      const before = this.store.details(place.drive)?.counter;
      const result = await this.exclusive(place, execute);
      if (this.store.details(place.drive)?.counter !== before) {
        const local = command === "drive.add" || command === "drive.get" || command === "drive.delete";
        this.deliver(place.drive, local ? place.key : "");
      }
      return result;
    } catch (error) {
      if (error instanceof LocalOrchestrationError) throw error;
      throw new LocalOrchestrationError(
        "UNAVAILABLE",
        error instanceof Refusal
          ? explanation(error.code)
          : error instanceof DriveError
            ? error.message
            : "Could not complete the Drive command.",
      );
    }
  }
  async release(id: string) {
    this.mac?.release(id);
    this.places.delete(id);
    await this.tails.get(id);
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
    let boundary: { drive: string; counter: number } | undefined;
    const mac = this.mac;
    const budget = mac ? 3000 : 1500;
    const deadline = AbortSignal.timeout(budget);
    let started = false;
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      this.safely(async () => {
        await this.closing.get(ws.id);
        if (mac && (await mac.open(ws))) {
          await mac.ready(ws.id, deadline);
          return;
        }
        const place = await this.bind(ws);
        if (!place) return;
        const result = await this.scan(place);
        if (!started) boundary = { drive: place.drive, counter: this.store.details(place.drive)!.counter };
        if (result.changed || !this.places.has("finder:" + place.drive)) this.deliver(place.drive, place.key);
      }),
      new Promise<void>((done) => {
        timeout = setTimeout(done, budget);
      }),
    ]);
    clearTimeout(timeout);
    started = true;
    const key = ws.id;
    const turns = this.turns.get(key) ?? new Set<Turn>();
    if (mac && !boundary && mac.handles(ws)) this.owners.set(turn, mac);
    else {
      // Only a Local scan consumes delayed author attribution.
      const pending = this.pending.get(key) ?? new Set<Turn>();
      pending.add(turn);
      this.pending.set(key, pending);
    }
    turns.add(turn);
    this.turns.set(key, turns);
    return async () => {
      this.owners.delete(turn);
      turns.delete(turn);
      if (!turns.size) this.turns.delete(key);
      // The next queued prompt can start before the provider's completion
      // callback drains. Close this interval before opening its successor.
      const closing = this.safely(async () => {
        if (mac && mac !== this.mac && !boundary) return;
        await this.open(key, ws.path, { end: true });
        if (!boundary || !turn.chatId || !turn.turnId) return;
        const last = this.store.details(boundary.drive)?.counter;
        if (!last || last <= boundary.counter) return;
        const recorded = this.db
          .prepare(
            `INSERT OR IGNORE INTO drive_turns
             SELECT ?,?,v.file_id,v.number,?,? FROM drive_files f INDEXED BY drive_changes
             CROSS JOIN drive_versions v ON v.file_id=f.id
             WHERE f.drive_id=? AND f.change>? AND v.change>? AND v.change<=?
               AND (v.chat_id=? OR (v.kind='added' AND EXISTS (
                 SELECT 1 FROM drive_additions a WHERE a.file_id=v.file_id AND a.number=v.number
                   AND json_extract(a.snapshot,'$.chat_id')=? AND json_extract(a.snapshot,'$.change') BETWEEN ? AND ?
               )))
               AND v.kind NOT IN ('merged','beside')`,
          )
          .run(
            turn.chatId,
            turn.turnId,
            boundary.counter + 1,
            last,
            boundary.drive,
            boundary.counter,
            boundary.counter,
            last,
            turn.chatId,
            turn.chatId,
            boundary.counter + 1,
            last,
          );
        if (recorded.changes) driveChanged();
      }).then(() => {});
      this.closing.set(key, closing);
      try {
        await closing;
      } finally {
        if (this.closing.get(key) === closing) this.closing.delete(key);
      }
    };
  }
  async poll() {
    const drives = this.db
      .prepare("SELECT id FROM drives WHERE kind='project' AND organization_id IS NULL")
      .pluck()
      .all() as string[];
    await Promise.all(
      drives.map((drive) =>
        this.safely(async () => {
          if (this.store.details(drive)) await this.update(this.finder(drive));
        }),
      ),
    );
  }
  async pollTurns() {
    await Promise.all(
      [...this.turns.keys()].map(async (key) => {
        const place = this.places.get(key);
        if (place) await this.refresh(place);
      }),
    );
  }
  start() {
    this.running = true;
    const full = () => this.background(this.safely(() => this.poll()));
    full();
    const timer = setInterval(full, 600000);
    const daily = setInterval(() => this.background(this.safely(() => this.store.cleanup())), 86400000);
    let turns: NodeJS.Timeout;
    const schedule = (pause: number) => {
      turns = setTimeout(() => {
        const start = performance.now();
        this.background(
          this.safely(() => this.pollTurns()).then(() => {
            if (this.running) schedule(Math.max(2000, (performance.now() - start) * 10));
          }),
        );
      }, pause);
      turns.unref();
    };
    schedule(2000);
    timer.unref();
    daily.unref();
    return async () => {
      this.running = false;
      clearInterval(timer);
      clearInterval(daily);
      clearTimeout(turns);
      for (const timeout of this.timers.values()) clearTimeout(timeout);
      this.timers.clear();
      await Promise.all([...this.active, ...this.tails.values(), ...[...this.watchers.values()].map((stop) => stop())]);
      this.watchers.clear();
    };
  }
}
