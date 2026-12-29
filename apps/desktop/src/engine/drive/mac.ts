import { AGENT_PROVIDERS, isAgentProviderId } from "@zeros/protocol/agent-providers";
import { join } from "node:path";
import { DriveMachine, FinderSpace, journalUsage } from "@zeros/drive-machine";
import { LocalOrchestrationError } from "@zeros/protocol/local-orchestration";
import type { Repository } from "../../../shared/drive-control";
import { zerosDataDir } from "../db/paths";
import { listKnownRepoRoots } from "../db/projects";
import { getWorkspaceLifecycle } from "../git/state";
import type { Workspace } from "../git/types";
import { driveGuide } from "./instructions";
import { prepare, readMark, relativeDrive, type Place } from "./folder-io";
import { finderRoot, identity, MacCatalog, query, type Binding } from "./mac-catalog";
import type { DrivePipe } from "./pipe";

type Target = Pick<Workspace, "id" | "repoRoot" | "path" | "organizationId">;
type Resolution = Binding | "local" | "blocked";
type Mount = { drive: string; machine: DriveMachine; place: Place; shared: boolean; personal: boolean };
type Slot = { q: Repository; value?: Resolution; pending?: Promise<Resolution> };
const directory = (account: string) => join(zerosDataDir(), "drive-machines", account);
const week = 7 * 86400000;

export class MacDrives {
  private catalog: MacCatalog;
  private space = new FinderSpace();
  private sessions = new Map<string, DriveMachine>();
  private mounts = new Map<string, Mount[]>();
  private opening = new Map<string, Promise<void>>();
  private queries = new Map<string, Slot>();
  private batch = new Map<Slot, (r: Resolution) => void>();
  private authorized: Promise<boolean>;
  private timer?: NodeJS.Timeout;
  private deadline = Infinity;
  private retry = 1000;
  private stopped = false;
  constructor(readonly pipe: DrivePipe) {
    this.catalog = new MacCatalog(pipe.account);
    this.authorized = this.resume().catch(() => false);
  }
  private async resume() {
    if ((await this.pipe.ask()) !== "ready" || this.stopped) return false;
    const here = new Set(listKnownRepoRoots().map((root) => this.catalog.repository(root)?.repository));
    const used = new Map<string, boolean>();
    const recent = new Set<string>();
    for (const row of this.catalog.all()) {
      let pending = false;
      for (const [id, name] of [
        [row.drive, row.folder],
        [row.private_drive, row.private_folder],
      ]) {
        const root = join(finderRoot(), name);
        if (!used.has(root)) {
          try {
            const usage = journalUsage(directory(row.account), id);
            this.space.load(root, usage ? [{ k: "", size: usage.bytes }] : []);
            used.set(root, !!usage?.pending);
          } catch {
            // A damaged journal cannot grant space for more downloads.
            this.space.load(root, [{ k: "", size: 10_000_000_000 }]);
            used.set(root, true);
          }
        }
        pending ||= !!used.get(root);
      }
      if (row.account !== this.pipe.account || row.revoked === 3 || !here.has(row.repository)) continue;
      if (!pending && (row.last_used < Date.now() - week || (recent.size >= 100 && !recent.has(row.project)))) continue;
      recent.add(row.project);
      void this.resolve(query(row));
    }
    return true;
  }
  private schedule(ms: number) {
    if (this.stopped || this.deadline <= performance.now() + ms) return;
    clearTimeout(this.timer);
    this.deadline = performance.now() + ms;
    this.timer = setTimeout(() => {
      this.deadline = Infinity;
      // A Mac can stay open for weeks. Stop renewing inactive projects,
      // but never strand a queued edit or disconnect an open checkout.
      const active = new Set([...this.mounts.values()].flatMap((ms) => ms.map((m) => m.drive)));
      for (const slot of this.queries.values()) {
        const row = slot.value;
        if (
          typeof row === "object" &&
          (row.last_used >= Date.now() - week ||
            this.sessions.get(row.drive)?.pending ||
            this.sessions.get(row.private_drive)?.pending)
        ) {
          active.add(row.drive);
          active.add(row.private_drive);
        }
      }
      for (const [key, slot] of this.queries) {
        if (slot.pending || slot.value === "local") continue;
        const row = slot.value;
        if (typeof row === "object" && !active.has(row.drive) && !active.has(row.private_drive)) {
          this.queries.delete(key);
          this.remove(row);
        } else void this.resolve(slot.q, true);
      }
    }, ms).unref();
  }
  private resolve(q: Repository, renew = false): Promise<Resolution> {
    if (this.stopped) return Promise.resolve("blocked");
    const key = identity(q);
    const slot: Slot = this.queries.get(key) ?? { q };
    if (slot.value && !renew) return Promise.resolve(slot.value);
    if (slot.pending) return slot.pending;
    this.queries.set(key, slot);
    slot.pending = new Promise((done) => {
      if (!this.batch.size) setImmediate(() => this.flush());
      this.batch.set(slot, (value) => {
        slot.value = value;
        slot.pending = undefined;
        done(value);
      });
    });
    return slot.pending;
  }
  private flush() {
    const waiting = [...this.batch];
    this.batch.clear();
    while (waiting.length) void this.issue(waiting.splice(0, 100));
  }
  private async issue(batch: [Slot, (r: Resolution) => void][]) {
    const answer = await this.pipe.ask(batch.map(([slot]) => slot.q));
    if (answer === "offline") {
      this.schedule(this.retry);
      this.retry = Math.min(this.retry * 2, 60000);
    } else if (typeof answer !== "string") {
      this.retry = 1000;
      this.schedule(3599000);
    }
    const renewed = new Set<string>();
    for (const [index, [{ q }, done]] of batch.entries()) {
      if (this.stopped) {
        done("blocked");
        continue;
      }
      try {
        const prior = this.catalog.prior(q);
        const match = typeof answer === "object" ? answer.matches.find((x) => x.index === index) : undefined;
        const grant = typeof answer === "object" ? answer.grant : null;
        if (match && grant) {
          const row = this.catalog.register(q, match, grant);
          if (prior && prior.project !== row.project) this.remove(prior);
          this.start(row, grant.ticket, renewed);
          done(row);
        } else if (answer === "offline") {
          if (prior && prior.revoked !== 3) this.start(prior, "", renewed);
          done(prior ?? "blocked");
        } else {
          if (answer === "denied") this.schedule(60000);
          if (prior) {
            this.catalog.revoke(q);
            this.remove(prior);
          }
          done(
            typeof answer === "object" && !answer.ambiguous.includes(index) && !this.catalog.known(q)
              ? "local"
              : "blocked",
          );
        }
      } catch {
        done("blocked");
      }
    }
  }
  private remove(row: Binding) {
    this.close(row.drive);
    this.close(row.private_drive);
  }
  private close(id: string) {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    // The other folder still holds its original workspace lease.
    for (const list of this.mounts.values()) {
      const i = list.findIndex((m) => m.drive === id);
      if (i !== -1) list.splice(i, 1);
    }
    return session?.stop();
  }
  private owner(id: string) {
    return "mac:" + this.pipe.account + ":" + id;
  }
  private start(row: Binding, ticket: string, renewed: Set<string>) {
    for (const personal of [false, true]) {
      const drive = personal ? row.private_drive : row.drive;
      if (renewed.has(drive) || row.revoked & (personal ? 2 : 1)) continue;
      renewed.add(drive);
      const old = this.sessions.get(drive);
      if (old) {
        if (ticket) void old.renew(ticket).catch(() => this.schedule(5000));
        continue;
      }
      const root = join(finderRoot(), personal ? row.private_folder : row.folder);
      const machine = new DriveMachine({
        directory: directory(this.pipe.account),
        origin: row.origin,
        ticket,
        keepOffline: true,
        folders: [
          {
            drive,
            root,
            key: "finder",
            finder: this.space,
            owner: this.owner(drive),
            shared: !personal && !!row.shared,
          },
        ],
        report: (id, reason) => {
          if (this.sessions.get(id) !== machine) return;
          if (reason === "expired") this.schedule(1000);
          if (reason === "removed" || reason === "replaced") {
            this.catalog.removed(id);
            void this.close(id);
          }
        },
      });
      this.sessions.set(drive, machine);
      void machine.start().catch(() => {});
    }
  }
  async canBindLocal(root: string) {
    const q = this.catalog.repository(root);
    if (!q) return true;
    return (await this.authorized) && !this.stopped && (await this.resolve(q)) === "local" && !this.stopped;
  }
  // The turn already waited for its startup budget. Preparing the prompt
  // must not block on the same ticket a second time or bind a Local Drive.
  handles(ws: Target) {
    const q = this.catalog.repository(ws.repoRoot, ws.organizationId);
    return !!q && this.queries.get(identity(q))?.value !== "local";
  }
  async open(ws: Target, end = false) {
    const q = this.catalog.repository(ws.repoRoot, ws.organizationId);
    if (!q) {
      this.release(ws.id);
      return false;
    }
    if (!(await this.authorized) || this.stopped) return true;
    const row = await this.resolve(q);
    const current = this.catalog.repository(ws.repoRoot, ws.organizationId);
    if (
      this.stopped ||
      row === "blocked" ||
      !current ||
      identity(current) !== identity(q) ||
      current.project !== q.project
    ) {
      this.release(ws.id);
      return true;
    }
    if (row === "local") {
      this.release(ws.id);
      return false;
    }
    this.catalog.touch(row);
    let work = this.opening.get(ws.id);
    if (!work) {
      work = this.mount(ws, row).finally(() => this.opening.delete(ws.id));
      this.opening.set(ws.id, work);
    }
    await work;
    if (end) await Promise.allSettled((this.mounts.get(ws.id) ?? []).map((m) => m.machine.scanPlace(m.drive, ws.id)));
    return true;
  }
  private async mount(ws: Target, row: Binding) {
    const current = this.mounts.get(ws.id);
    if (current?.some((m) => m.drive !== row.drive && m.drive !== row.private_drive)) this.release(ws.id);
    const list = this.mounts.get(ws.id) ?? [];
    this.mounts.set(ws.id, list);
    for (const personal of [false, true]) {
      const drive = personal ? row.private_drive : row.drive;
      const machine = this.sessions.get(drive);
      if (!machine || list.some((m) => m.drive === drive)) continue;
      const relative = personal ? ".context/drive-private" : relativeDrive;
      const place: Place = { key: ws.id, drive: this.owner(drive), root: join(ws.path, relative), workspace: ws.id };
      try {
        if (
          !(await prepare(place, relative)) ||
          this.sessions.get(drive) !== machine ||
          this.mounts.get(ws.id) !== list
        )
          continue;
        const shared = !personal && !!row.shared;
        const active = () => this.mounts.get(ws.id) === list && !!place.exclusion?.() && !getWorkspaceLifecycle(ws.id);
        await machine.attach({ drive, key: ws.id, root: place.root, owner: place.drive, shared, active });
        if (this.mounts.get(ws.id) === list) list.push({ drive, machine, place, shared, personal });
        else machine.detach(drive, ws.id);
      } catch {
        /* Leave an occupied or unavailable folder untouched. */
      }
    }
    // Adding the second exclusion also changes the first one's stat stamp.
    for (const m of list)
      if (!m.place.exclusion?.()) await prepare(m.place, m.personal ? ".context/drive-private" : relativeDrive);
  }
  private project(id: string) {
    return this.mounts.get(id)?.find((m) => !m.personal);
  }
  async ready(id: string, signal: AbortSignal) {
    await Promise.allSettled((this.mounts.get(id) ?? []).map((m) => m.machine.ready(m.drive, id, signal)));
  }
  async guide(id: string) {
    const m = this.project(id);
    if (!m || !m.place.exclusion?.() || (await readMark(m.place.root))?.id !== m.place.drive || this.project(id) !== m)
      return;
    const { machine, drive } = m;
    return (
      driveGuide(
        machine.openingKnown(drive) ? machine.has(drive, "MEMORY.md") : undefined,
        machine.has(drive, "AGENTS.md"),
        true,
      ) +
      (m.shared ? " The project AGENTS.md is read-only." : "") +
      (this.mounts.get(id)?.length === 2 ? " Your private files are in .context/drive-private/." : "")
    );
  }
  has(id: string) {
    return !!this.project(id);
  }
  async command(
    ws: Target,
    chatId: string,
    author: string,
    command: string,
    args: Record<string, unknown>,
    active: () => void,
    signal?: AbortSignal,
    requestId?: string,
  ) {
    const m = this.project(ws.id);
    const check = () => {
      active();
      if (!m || this.project(ws.id) !== m || !m.place.exclusion?.() || getWorkspaceLifecycle(ws.id))
        throw new LocalOrchestrationError("NO_CAPABILITY", "This chat no longer owns the folder.");
    };
    if (!m || (await readMark(m.place.root))?.id !== m.place.drive)
      throw new LocalOrchestrationError("NOT_LOCAL", "This chat has no project Drive.");
    check();
    const result = await m.machine.command(
      m.drive,
      { command, args, requestId },
      {
        workspace: ws.path,
        workspaceId: ws.id,
        place: ws.id,
        chatId,
        author: isAgentProviderId(author) ? AGENT_PROVIDERS[author].name : undefined,
        signal,
        assertWrite: check,
      },
    );
    check();
    return result;
  }
  release(id: string) {
    for (const m of this.mounts.get(id) ?? []) m.machine.detach(m.drive, id);
    this.mounts.delete(id);
  }
  async stop() {
    this.stopped = true;
    this.pipe.close();
    clearTimeout(this.timer);
    this.mounts.clear();
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
}
