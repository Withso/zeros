import { AGENT_PROVIDERS, isAgentProviderId } from "@zeros/protocol/agent-providers";
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DriveMachine, FinderSpace, journalUsage } from "@zeros/drive-machine";
import { LocalOrchestrationError } from "@zeros/protocol/local-orchestration";
import type { Repository, Discovery } from "../../../shared/drive-control";
import { zerosDataDir } from "../db/paths";
import { listKnownRepoRoots } from "../db/projects";
import { getWorkspaceLifecycle } from "../git/state";
import type { Workspace } from "../git/types";
import { driveFolders } from "./folders";
import { driveGuide } from "./instructions";
import { prepare, preparePrivate, readMark, relativeDrive, relativePrivateDrive, type Place } from "./folder-io";
import { finderRoot, identity, MacCatalog, query, type Binding } from "./mac-catalog";
import type { DrivePipe } from "./pipe";

type Target = Pick<Workspace, "id" | "repoRoot" | "path" | "organizationId">;
type Resolution = Binding | "local" | "blocked";
type Mount = { drive: string; machine: DriveMachine; place: Place; shared: boolean; personal: boolean };
type Slot = { q: Repository; value?: Resolution; pending?: Promise<Resolution> };
const directory = (account: string) => join(zerosDataDir(), "drive-machines", account);
const week = 7 * 86400000;
// Like the Local Drive: follow links above the checkout, never the checkout itself or anything in it.
const inside = async (ws: Target, folder: string) => join(await realpath(dirname(ws.path)), basename(ws.path), folder);

export class MacDrives {
  private catalog: MacCatalog;
  private space = new FinderSpace();
  private sessions = new Map<string, DriveMachine>();
  private mounts = new Map<string, Mount[]>();
  private joining = new Map<string, Promise<Set<string> | false>>();
  private opening = new Map<string, Promise<void>>();
  private queries = new Map<string, Slot>();
  private batch = new Map<Slot, (r: Resolution) => void>();
  private authorized: Promise<boolean>;
  private timer?: NodeJS.Timeout;
  private deadline = Infinity;
  private retry = 1000;
  private deniedRetry = 60_000;
  private stopped = false;
  private quietUntil = 0;
  private interested = new Map<string, { ws: Target; key: string }>();
  private suggestions = new Map<string, Discovery["matches"][number] | "ambiguous">();
  suggestion(q: Repository) {
    return this.suggestions.get(identity(q));
  }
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
        if (slot.pending) continue;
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
    if (this.stopped) {
      for (const [, done] of batch) done("blocked");
      return;
    }
    if (this.quietUntil > Date.now()) {
      this.schedule(this.quietUntil - Date.now());
      for (const [{ q }, done] of batch) done(this.catalog.prior(q) ?? "blocked");
      return;
    }
    const answer = await this.pipe.ask(batch.map(([slot]) => slot.q));
    if (this.stopped) {
      for (const [, done] of batch) done("blocked");
      return;
    }
    const quiet = answer === "unconfigured" || (typeof answer === "object" && answer.noProjects);
    if (quiet || answer === "denied") {
      const delay = quiet ? 6 * 3600_000 : this.deniedRetry;
      if (answer === "denied") this.deniedRetry = Math.min(3600_000, this.deniedRetry * 2);
      this.quietUntil = Date.now() + delay;
      clearTimeout(this.timer);
      this.deadline = Infinity;
      this.schedule(delay);
    } else if (answer === "offline") {
      this.schedule(this.retry);
      this.retry = Math.min(this.retry * 2, 60000);
    } else if (typeof answer !== "string") {
      this.retry = 1000;
      this.deniedRetry = 60_000;
      this.schedule(3600000);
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
          this.suggestions.set(identity(q), match);
          const key = identity(q);
          const personal = [...this.interested.values()].filter((item) => item.key === key);
          if (
            !q.organization &&
            !prior &&
            personal.length &&
            personal.every(({ ws }) => this.catalog.local(ws.repoRoot, q)?.occupied)
          ) {
            done("local");
            continue;
          }
          const row = this.catalog.register(q, match, grant);
          if (prior && prior.project !== row.project) this.remove(prior);
          this.start(row, grant.ticket, renewed);
          done(row);
          // Offline discovery may have finished after the first turn.
          setImmediate(() => {
            for (const item of this.interested.values()) {
              const { ws } = item;
              if (item.key === key && !this.opening.has(ws.id) && !this.mounts.has(ws.id) && !this.stopped)
                void this.open(ws).catch(() => {});
            }
          });
        } else if (typeof answer === "string") {
          // A failed batch is no evidence about any individual membership.
          if (prior && prior.revoked !== 3) {
            this.start(prior, "", renewed);
            if (answer !== "offline") {
              this.sessions.get(prior.drive)?.suspend();
              this.sessions.get(prior.private_drive)?.suspend();
            }
          }
          done(prior ?? "blocked");
        } else {
          if (answer.ambiguous.includes(index)) this.suggestions.set(identity(q), "ambiguous");
          else this.suggestions.delete(identity(q));
          if (prior) {
            this.catalog.revoke(q);
            this.remove(prior);
          }
          done(!answer.ambiguous.includes(index) && !this.catalog.known(q) ? "local" : "blocked");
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
        if (ticket) void old.renew(ticket);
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
        report: (id, reason, retryMs) => {
          if (this.sessions.get(id) !== machine) return;
          // The hourly request can already be in flight when the old ticket expires.
          if (reason === "expired" && !this.queries.get(identity(query(row)))?.pending) this.schedule(retryMs ?? 0);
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
  canBindLocal(root: string) {
    const q = this.catalog.repository(root);
    return !q || !this.catalog.prior(q) || !!this.catalog.local(root, q)?.occupied;
  }
  handles(ws: Target) {
    return !!ws.organizationId || this.has(ws.id);
  }
  async open(ws: Target, end = false) {
    const q = this.catalog.repository(ws.repoRoot, ws.organizationId);
    if (!q) {
      this.release(ws.id);
      return !!ws.organizationId;
    }
    this.interested.set(ws.id, { ws, key: identity(q) });
    const personal = !ws.organizationId;
    const prior = this.catalog.prior(q);
    const lookup = this.authorized.then((ok) => (ok && !this.stopped ? this.resolve(q) : ("blocked" as const)));
    // A first Personal opening never waits for a network response. Give
    // cached and batched answers this event-loop turn, then use Local.
    const row =
      personal && (!prior || this.catalog.local(ws.repoRoot, q)?.occupied)
        ? await Promise.race([
            lookup,
            new Promise<"local">((done) => setImmediate(() => setImmediate(() => done("local")))),
          ])
        : await lookup;
    if (this.stopped || this.interested.get(ws.id)?.ws !== ws) return true;
    const current = this.catalog.repository(ws.repoRoot, ws.organizationId);
    if (!current || identity(current) !== identity(q) || current.project !== q.project) return true;
    if (typeof row === "string") return !personal;
    if (personal && !this.has(ws.id)) {
      const owner = await inside(ws, relativeDrive)
        .then(readMark)
        .catch(() => undefined);
      if (owner?.id.startsWith("mac:")) {
        if (owner.id !== this.owner(row.drive)) return true;
      } else {
        if (!(await this.join(ws, row, end))) return false;
      }
    }
    if (this.stopped || this.interested.get(ws.id)?.ws !== ws) return true;
    await this.ensureMount(ws, row);
    if (end) await Promise.allSettled((this.mounts.get(ws.id) ?? []).map((m) => m.machine.scanPlace(m.drive, ws.id)));
    return true;
  }
  private async join(ws: Target, row: Binding, end: boolean) {
    while (!this.has(ws.id)) {
      if (this.stopped || this.interested.get(ws.id)?.ws !== ws) return true;
      const pending = this.joining.get(row.drive);
      if (!pending) {
        const work = this.joinEmpty(row).finally(() => this.joining.delete(row.drive));
        this.joining.set(row.drive, work);
        const joined = await work;
        return joined && joined.has(ws.id);
      }
      // A checkout opened after the snapshot needs another check. So
      // does a turn that finished during a previous, busy decision.
      const joined = await pending;
      if (joined && joined.has(ws.id)) return true;
      if (!joined && !end) return false;
    }
    return true;
  }
  private async joinEmpty(row: Binding) {
    const folders = driveFolders(),
      session = this.sessions.get(row.drive);
    if (!folders || !session) return false;
    const peers: { ws: Target; drive?: string }[] = [];
    const keys = new Set([identity(query(row))]);
    for (const [key, match] of this.suggestions) {
      if (match !== "ambiguous" && match.project === row.project) keys.add(key);
    }
    const checked = new Set<string>();
    for (const { ws, key } of this.interested.values()) {
      if (ws.organizationId || !keys.has(key) || this.has(ws.id)) continue;
      const q = this.catalog.repository(ws.repoRoot);
      if (!q || identity(q) !== key) return false;
      const local = this.catalog.local(ws.repoRoot, q);
      if (local?.occupied) return false;
      peers.push({ ws, drive: local?.id });
      if (!local || checked.has(local.id)) continue;
      checked.add(local.id);
      for (const peer of folders.checkouts(local.id)) {
        if (this.interested.has(peer.id)) continue;
        const other = this.catalog.repository(peer.repoRoot);
        if (!other || identity(other) !== key) return false;
        this.interested.set(peer.id, { ws: peer, key });
      }
    }

    const current = () =>
      !this.stopped &&
      this.sessions.get(row.drive) === session &&
      peers.every(({ ws }) => {
        const other = this.interested.get(ws.id)?.ws;
        return other?.path === ws.path && other.repoRoot === ws.repoRoot && !other.organizationId;
      });
    if (!peers.length) return false;
    const targets = await Promise.all(
      peers.map(async ({ ws, drive }) => ({ id: ws.id, root: await inside(ws, relativeDrive), drive })),
    ).catch(() => undefined);
    if (!targets || !(await folders.handoff(targets, current)) || !current()) return false;
    await Promise.all(peers.map(({ ws }) => this.ensureMount(ws, row)));
    return new Set(peers.map(({ ws }) => ws.id));
  }
  private ensureMount(ws: Target, row: Binding) {
    this.catalog.touch(row);
    let work = this.opening.get(ws.id);
    if (!work) {
      work = this.mount(ws, row).finally(() => this.opening.delete(ws.id));
      this.opening.set(ws.id, work);
    }
    return work;
  }
  private async mount(ws: Target, row: Binding) {
    const current = this.mounts.get(ws.id);
    if (current?.some((m) => m.drive !== row.drive && m.drive !== row.private_drive)) this.detach(ws.id);
    const list = this.mounts.get(ws.id) ?? [];
    this.mounts.set(ws.id, list);
    const candidates: Mount[] = [];
    for (const personal of [false, true]) {
      const drive = personal ? row.private_drive : row.drive;
      const machine = this.sessions.get(drive);
      if (!machine || list.some((m) => m.drive === drive)) continue;
      try {
        const root = await inside(ws, personal ? relativePrivateDrive : relativeDrive);
        const place: Place = { key: ws.id, drive: this.owner(drive), root, workspace: ws.id };
        if (
          !(await (personal ? preparePrivate : prepare)(place)) ||
          this.sessions.get(drive) !== machine ||
          this.mounts.get(ws.id) !== list
        )
          continue;
        candidates.push({ drive, machine, place, shared: !personal && !!row.shared, personal });
      } catch {
        /* Leave an unavailable folder untouched. */
      }
    }
    // Both exclusions use the same Git file. Finish updating it before
    // starting delivery, or a queued publication can see an inactive lease.
    for (const m of [...list, ...candidates])
      if (!m.place.exclusion?.()) await (m.personal ? preparePrivate : prepare)(m.place);
    for (const m of candidates) {
      const { machine, place, drive, shared } = m;
      const active = () => this.mounts.get(ws.id) === list && !!place.exclusion?.() && !getWorkspaceLifecycle(ws.id);
      if (this.sessions.get(drive) !== machine || !active()) continue;
      try {
        await machine.attach({ drive, key: ws.id, root: place.root, owner: place.drive, shared, active });
        if (this.mounts.get(ws.id) === list && this.sessions.get(drive) === machine) list.push(m);
        else machine.detach(drive, ws.id);
      } catch {
        /* Leave an occupied or unavailable folder untouched. */
      }
    }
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
      (this.mounts.get(id)?.length === 2 ? ` Your private files are in ${relativePrivateDrive}/.` : "")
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
    this.interested.delete(id);
    this.detach(id);
  }
  private detach(id: string) {
    for (const m of this.mounts.get(id) ?? []) m.machine.detach(m.drive, id);
    this.mounts.delete(id);
  }
  async stop() {
    this.stopped = true;
    this.pipe.close();
    clearTimeout(this.timer);
    this.interested.clear();
    this.mounts.clear();
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
}
