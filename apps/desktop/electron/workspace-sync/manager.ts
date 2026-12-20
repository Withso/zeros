import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { SYNC_REPOSITORY_CLOSE_CODE, syncRepositoryRefusal, type SyncRepository, type SyncRepositoryList } from "@zeros/protocol/workspace-sync";
import { SyncEngine, SyncRootError, type SyncEngineDeps, type SyncIdentity, type SyncSource } from "./engine";
import { SyncConnectError } from "./connection";
import { inspectSyncFolder, readProjectIndex, writeProjectIndex } from "./project-index";
import { availableWorkspaceSyncFolder, type ArchivedSyncCleanup, type ArchivedSyncCleanupResult, type WorkspaceSyncStatus,
  type WorkspaceSyncStorage } from "../../shared/workspace-sync";

export interface SyncConnection extends SyncSource { close(): void }
export interface SyncManagerDeps {
  /** Persisted on this Mac only: workspace id -> folder, per account and device. */
  settings: { get(key: string): string | null | undefined; set(key: string, value: string): void };
  identity(): { accountId: string; deviceId: string } | null;
  /** `repository`: that repository's socket, in a workspace of several (sync-repositories-v1). */
  connect(workspaceId: string, handlers: { hint(): void; closed(): void }, repository?: SyncRepository): Promise<SyncConnection>;
  /** sync-repositories-v1: the workspace's repositories, or null when it syncs as one folder (listedRepositories);
   * throws SyncConnectError. Without it every folder syncs as one repository, as before. */
  repositories?(workspaceId: string, signal: AbortSignal): Promise<ListedRepository[] | null>;
  /** The connected-Macs row's syncing flag (G's route); best effort. */
  setSyncing(workspaceId: string, syncing: boolean): Promise<void>;
  unavailable?(): void;
  publish(statuses: WorkspaceSyncStatus[]): void;
  /** One `[workspace-sync]` line per event: workspace id prefixes, closed reasons and counts; never a path or file name. */
  log?(line: string): void;
  /** `repository`: the repository a subfolder mirrors, for its Git history. */
  open?(folder: string, identity: SyncIdentity, deps?: Partial<SyncEngineDeps>, repository?: SyncedRepository): Promise<SyncEngine>;
  wait?(ms: number, wake: { promise: Promise<void> }): Promise<void>;
  /** How long a paused (sleeping) workspace waits before asking for a grant again: longer while catalog events are
   * live, since that workspace's lifecycle hint (catalogHint) wakes it when it starts. PAUSED_MS without it. */
  pausedMs?(): number;
  now?(): number;
}

/** A listed repository of a workspace of several. */
export type ListedRepository = SyncRepositoryList["repositories"][number];
/** A repository this Mac mirrors into its own subfolder: its identity and its GitHub name. */
export interface SyncedRepository { identity: SyncRepository; repository: string }

const IDLE_PULL_MS = 60_000, PAUSED_MS = 60_000, RETRY_MS = 1_000, ERROR_MS = 60_000, UPDATE_MS = 300_000;
/** A workspace that cannot be reached: 2 s doubling to 5 min; after this many failures in a row the row shows an error. */
const UNREACHABLE_FIRST_MS = 2_000, UNREACHABLE_MAX_MS = 300_000, UNREACHABLE_ERROR_AFTER = 5;
/** Turning sync off never waits longer than this for a run to end (a stuck pull must not keep the switch on). */
const STOP_WAIT_MS = 250;
/** A lifecycle hint can land before the woken VM's worker is sync-ready, so a hinted run that is still paused retries
 * on this short schedule (then each minute) for HINT_RETRY_FOR_MS after the hint, before any longer pausedMs. */
const HINT_RETRY_MS = [5_000, 15_000, 60_000] as const, HINT_RETRY_FOR_MS = 5 * 60_000;
/** A workspace of several repositories is listed again this often, and as soon as one of its repositories changes. */
const RELIST_MS = 5 * 60_000;
/** A repository that changed or whose subfolder is held waits this long before its subfolder is tried again. */
const COOL_MS = 60_000;

type LaneStatus = Omit<WorkspaceSyncStatus, "workspaceId">;
/** Wakes one wait early; a wake that lands between waits ends the next one at once. */
class Waker {
  promise!: Promise<void>;
  private resolve!: () => void;
  constructor() { this.rearm(); }
  rearm(): void { this.promise = new Promise<void>(resolve => { this.resolve = resolve; }); }
  wake(): void { this.resolve(); }
}
/** One engine's loop: the whole folder, or one repository's subfolder in a workspace of several. */
interface Lane { status: LaneStatus; waker: Waker; stop: AbortController; hinted?: { at: number; tries: number } }
interface Run { stop: AbortController; status: WorkspaceSyncStatus; done: Promise<void>; folder: string; identity: { accountId: string; deviceId: string };
  lanes: Set<Lane>; waker: Waker }
type ArchivedFolder = Omit<ArchivedSyncCleanup, "workspaceId">;
/** The folder mirrors one layout and the workspace now has the other: only the person can choose a new folder. */
class LayoutChanged extends Error {}
/** How a repository's lane ended in a workspace of several: its repository changed, or its subfolder is another's. */
type LaneEnd = "stopped" | "changed" | "held";
const STATE_RANK: Record<WorkspaceSyncStatus["state"], number> = { in_sync: 0, syncing: 1, paused: 2, error: 3 };
const sameRepository = (a: SyncRepository, b: SyncRepository) => a.position === b.position && a.repositoryId === b.repositoryId && a.folder === b.folder;
const repositoryKey = (repository: SyncRepository) => `${repository.position}/${repository.repositoryId}/${repository.folder}`;

/** Every workspace this Mac mirrors, each in its own loop: connect passively,
 * pull, wait for a hint (or a minute), repeat. Sleeping VMs show Paused and are
 * retried without waking them. A workspace of several repositories (sync-repositories-v1) mirrors each into its own
 * subfolder, each in its own loop, and shows one status. */
export class SyncManager {
  private readonly runs = new Map<string, Run>();
  private readonly cleaning = new Map<string, Promise<ArchivedSyncCleanupResult | null>>();
  private log(line: string): void { (this.deps.log ?? (text => console.info(`[workspace-sync] ${text}`)))(line); }
  private account: string | null = null;
  private generation = 0;
  constructor(private readonly deps: SyncManagerDeps) {}

  private key(identity: { accountId: string; deviceId: string }): string {
    return `workspaceSync.${createHash("sha256").update(identity.accountId).digest("hex").slice(0, 32)}.${identity.deviceId}`;
  }
  private folders(): Record<string, string> {
    const identity = this.deps.identity();
    if (!identity) return {};
    try {
      const key = this.key(identity);
      const value = JSON.parse(this.deps.settings.get(key) ?? "{}") as Record<string, unknown>;
      return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    } catch { return {}; }
  }
  private saveFolders(folders: Record<string, string>): void {
    const identity = this.deps.identity();
    if (identity) this.deps.settings.set(this.key(identity), JSON.stringify(folders));
  }
  private archived(): Record<string, ArchivedFolder> {
    const identity = this.deps.identity();
    if (!identity) return {};
    try {
      const saved = JSON.parse(this.deps.settings.get(this.key(identity) + ".archived") ?? "{}") as Record<string, unknown>;
      return Object.fromEntries(Object.entries(saved).flatMap<[string, ArchivedFolder]>(([id, value]) => {
        if (typeof value === "string") return [[id, { folder: value }]];
        if (!value || typeof value !== "object" || !("folder" in value) || typeof value.folder !== "string") return [];
        const workspaceName = "workspaceName" in value && typeof value.workspaceName === "string" ? value.workspaceName : undefined;
        return [[id, { folder: value.folder, workspaceName }]];
      }));
    } catch { return {}; }
  }
  private saveArchived(entries: Record<string, ArchivedFolder>): void {
    const identity = this.deps.identity();
    if (identity) this.deps.settings.set(this.key(identity) + ".archived", JSON.stringify(entries));
  }

  /** The account changed or the app started: run exactly this account's syncs. */
  async start(): Promise<void> {
    const identity = this.deps.identity(), account = identity ? `${identity.accountId}:${identity.deviceId}` : null;
    if (account !== this.account) { await this.stop(); this.account = account; }
    if (!identity) return;
    for (const [workspaceId, folder] of Object.entries(this.folders())) if (!this.runs.has(workspaceId)) this.run(workspaceId, folder, identity, true);
    this.publish();
  }
  async stop(): Promise<void> {
    this.generation++;
    const runs = [...this.runs.values()]; this.runs.clear();
    for (const run of runs) { this.end(run); this.log(`stopped workspace=${short(run.status.workspaceId)} reason=app_stopped`); }
    await Promise.all(runs.map(run => run.done));
    this.publish();
  }
  /** Tells a run and each of its loops to stop now; their sockets close at once. */
  private end(run: Run): void {
    run.stop.abort(); run.waker.wake();
    for (const lane of run.lanes) lane.waker.wake();
  }

  statuses(): WorkspaceSyncStatus[] { return [...this.runs.values()].map(run => run.status); }

  /** A catalog hint for this workspace (its lifecycle may have changed): a paused run asks for a grant now. */
  catalogHint(workspaceId: string): void {
    const run = this.runs.get(workspaceId);
    if (!run) return;
    for (const lane of run.lanes) {
      if (lane.status.state !== "paused") continue;
      lane.hinted = { at: this.now(), tries: 0 };
      lane.waker.wake();
    }
  }
  /** Catalog events stopped: hints may be missed, so paused runs ask now and go back to PAUSED_MS. */
  catalogStream(live: boolean): void {
    if (live) return;
    for (const run of this.runs.values()) for (const lane of run.lanes) if (lane.status.state === "paused") lane.waker.wake();
  }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private pausedWait(lane: Lane): number {
    const long = this.deps.pausedMs?.() ?? PAUSED_MS, hinted = lane.hinted;
    if (!hinted || this.now() - hinted.at >= HINT_RETRY_FOR_MS) { lane.hinted = undefined; return long; }
    return Math.min(long, HINT_RETRY_MS[Math.min(hinted.tries++, HINT_RETRY_MS.length - 1)]!);
  }
  folderFor(workspaceId: string): string | undefined { return this.folders()[workspaceId]; }
  itemFolderFor(workspaceId: string): string | undefined {
    const identity = this.deps.identity(), run = this.runs.get(workspaceId);
    if (!run || run.stop.signal.aborted || identity?.accountId !== run.identity.accountId || identity.deviceId !== run.identity.deviceId)
      return undefined;
    return availableWorkspaceSyncFolder({ ...run.status, folder: run.folder });
  }
  archivedCleanups(): ArchivedSyncCleanup[] {
    const active = this.folders();
    return Object.entries(this.archived()).filter(([id]) => !active[id]).map(([workspaceId, entry]) => ({ workspaceId, ...entry }));
  }

  keepArchivedFiles(workspaceId: string): boolean {
    const identity = this.deps.identity();
    if (!identity || this.folderFor(workspaceId) || this.cleaning.has(`${this.key(identity)}:${workspaceId}`)) return false;
    this.clearArchivedCleanup(workspaceId);
    this.publish();
    return true;
  }

  private clearArchivedCleanup(workspaceId: string): void {
    const archived = this.archived();
    if (!archived[workspaceId]) return;
    delete archived[workspaceId];
    this.saveArchived(archived);
  }

  removeArchivedFiles(workspaceId: string): Promise<ArchivedSyncCleanupResult | null> {
    const identity = this.deps.identity(), folder = this.archived()[workspaceId]?.folder;
    if (!identity || !folder || this.folderFor(workspaceId)) return Promise.resolve(null);
    const key = `${this.key(identity)}:${workspaceId}`;
    const existing = this.cleaning.get(key);
    if (existing) return existing;
    const generation = this.generation;
    const current = () => {
      const now = this.deps.identity();
      return generation === this.generation && now?.accountId === identity.accountId && now.deviceId === identity.deviceId &&
        this.archived()[workspaceId]?.folder === folder && !this.folderFor(workspaceId);
    };
    const cleaning = (async () => {
      const result: ArchivedSyncCleanupResult = { removed: 0, kept: 0 };
      for (const [root, repositoryId] of await this.engineFolders(folder, this.syncIdentity(workspaceId, identity))) {
        let engine: SyncEngine;
        try { engine = await SyncEngine.open(root, { ...this.syncIdentity(workspaceId, identity), ...(repositoryId ? { repositoryId } : {}) }, { archivedCleanup: true }); }
        catch (error) {
          // A subfolder this Mac never synced into has nothing of its own to remove.
          if (repositoryId && error instanceof SyncRootError) continue;
          throw error;
        }
        if (!current()) return null;
        const part = await engine.removeArchivedFiles(current);
        if (!current()) return null;
        result.removed += part.removed; result.kept += part.kept;
        if (part.failed) result.failed = (result.failed ?? 0) + part.failed;
      }
      if (!result.failed) this.clearArchivedCleanup(workspaceId);
      this.publish();
      return result;
    })().finally(() => this.cleaning.delete(key));
    this.cleaning.set(key, cleaning);
    return cleaning;
  }

  /** Each engine folder of a sync folder: itself, or each subfolder of a mirror of several repositories that is still a
   * folder, with the repository its index names. */
  private async engineFolders(folder: string, identity: SyncIdentity): Promise<Array<[string, string | undefined]>> {
    const index = await readProjectIndex(folder, identity);
    if (!index) return [[folder, undefined]];
    const folders: Array<[string, string | undefined]> = [];
    for (const entry of index.repositories) {
      const sub = join(folder, entry.folder);
      if ((await lstat(sub).catch(() => null))?.isDirectory()) folders.push([sub, entry.repositoryId]);
    }
    return folders;
  }

  /** Turn sync on for a folder the person chose: it must be empty or this
   * workspace's earlier root. Throws SyncRootError with a closed code. */
  async enable(workspaceId: string, folder: string): Promise<void> {
    const identity = this.deps.identity();
    if (!identity) throw new SyncRootError("other_workspace");
    const generation = this.generation;
    const check = () => {
      const current = this.deps.identity();
      if (generation !== this.generation || current?.accountId !== identity.accountId || current.deviceId !== identity.deviceId) throw new SyncRootError("other_workspace");
    };
    const cleaning = this.cleaning.get(`${this.key(identity)}:${workspaceId}`);
    if (cleaning) await cleaning;
    check();
    // sync-repositories-v1: an empty folder is left as it is until the workspace says how many repositories it has.
    const inspected = this.deps.repositories ? await inspectSyncFolder(folder, this.syncIdentity(workspaceId, identity)) : undefined;
    const root = inspected && inspected.layout !== "single" ? inspected.root
      : (await (this.deps.open ?? SyncEngine.open)(folder, this.syncIdentity(workspaceId, identity))).root;
    check();
    const previous = this.runs.get(workspaceId);
    if (previous) { this.runs.delete(workspaceId); this.end(previous); await previous.done; }
    check();
    this.saveFolders({ ...this.folders(), [workspaceId]: root });
    this.clearArchivedCleanup(workspaceId);
    await this.deps.setSyncing(workspaceId, true).catch(() => {});
    check();
    this.run(workspaceId, root, identity, false);
    this.publish();
  }
  /** Stop mirroring; the folder and its files stay as they are. */
  async disable(workspaceId: string): Promise<void> {
    const run = this.runs.get(workspaceId);
    this.runs.delete(workspaceId);
    // At once: the run is told to stop (its socket closes), this Mac's entry goes, the server hears syncing false.
    if (run) { this.end(run); this.log(`stopped workspace=${short(workspaceId)} reason=turned_off`); }
    const folders = this.folders(); delete folders[workspaceId]; this.saveFolders(folders);
    this.publish();
    await this.deps.setSyncing(workspaceId, false).catch(() => {});
    if (run) await Promise.race([run.done, new Promise(resolve => setTimeout(resolve, STOP_WAIT_MS))]);
  }

  /** `copy` runs once per engine folder: the sync folder, or each repository's subfolder (`repository`, its name) in a
   * mirror of several. */
  async archive(workspaceId: string, copy: (folder: string, identity: SyncIdentity, isCurrent: () => boolean, repository?: string) => Promise<unknown>,
    workspaceName?: string): Promise<void> {
    const identity = this.deps.identity(), folder = this.folderFor(workspaceId), run = this.runs.get(workspaceId);
    if (!identity || !folder) return;
    const isCurrent = () => {
      const now = this.deps.identity();
      return now?.accountId === identity.accountId && now?.deviceId === identity.deviceId &&
        this.folderFor(workspaceId) === folder && this.runs.get(workspaceId) === run;
    };
    // A copy must join the writer even when an ordinary off switch would stop waiting.
    if (run) { this.end(run); await run.done; }
    if (!isCurrent()) return;
    try {
      const base = this.syncIdentity(workspaceId, identity);
      for (const [root, repositoryId] of await this.engineFolders(folder, base)) {
        if (!isCurrent()) return;
        if (repositoryId) await copy(root, { ...base, repositoryId }, isCurrent, root.slice(folder.length + 1));
        else await copy(root, base, isCurrent);
      }
    } catch (error) {
      if (isCurrent() && run) { run.status = { workspaceId, state: "error", reason: "archive_failed", problems: run.status.problems }; this.publish(); }
      throw error;
    }
    if (!isCurrent()) return;
    this.runs.delete(workspaceId);
    this.saveArchived({ ...this.archived(), [workspaceId]: { folder, workspaceName } });
    const folders = this.folders(); delete folders[workspaceId]; this.saveFolders(folders);
    this.publish();
    this.log(`stopped workspace=${short(workspaceId)} reason=archived`);
  }

  private syncIdentity(workspaceId: string, identity: { accountId: string; deviceId: string }): SyncIdentity {
    return { workspaceId, accountId: identity.accountId, deviceId: identity.deviceId };
  }
  private publish(): void { this.deps.publish(this.statuses()); }

  private run(workspaceId: string, folder: string, identity: { accountId: string; deviceId: string }, resumed: boolean): void {
    this.log(`started workspace=${short(workspaceId)} resumed=${resumed}`);
    const run: Run = { stop: new AbortController(), status: { workspaceId, state: "syncing", problems: 0 }, done: Promise.resolve(), folder, identity,
      lanes: new Set(), waker: new Waker() };
    this.runs.set(workspaceId, run);
    const publish = (status: LaneStatus) => { run.status = { workspaceId, ...status }; if (this.runs.get(workspaceId) === run) this.publish(); };
    run.done = (async () => {
      const layout = await this.layout(run, workspaceId, publish);
      if (layout === "single") await this.lane(run, workspaceId, folder, undefined, publish);
      else if (layout) await this.several(run, workspaceId, layout.listed, publish);
    })();
  }

  /** A new lane of `run`, ended with it. */
  private newLane(run: Run): Lane {
    const lane: Lane = { status: { state: "syncing", problems: 0 }, waker: new Waker(), stop: new AbortController() };
    run.lanes.add(lane);
    return lane;
  }
  private isCurrent(run: Run, workspaceId: string, lane?: Lane): boolean {
    const current = this.deps.identity();
    return !run.stop.signal.aborted && !lane?.stop.signal.aborted && this.runs.get(workspaceId) === run &&
      current?.accountId === run.identity.accountId && current.deviceId === run.identity.deviceId;
  }

  /**
   * Reports one failure of a lane, or of a run before it has any, as today's run does, and waits. False: the run ends
   * for good (signed out, access revoked). `unreachable`: failures in a row, kept by the caller.
   */
  private async failed(error: unknown, pace: { id: string; set(status: LaneStatus): void; problems(): number; wait(ms: number): Promise<void>; note(state: string, reason: string): void;
    becameUnavailable(reason: string): void; pausedWait(): number; unreachable: number; progressed(): boolean }): Promise<boolean> {
    const problems = pace.problems();
    if (error instanceof SyncConnectError && error.kind === "paused") { pace.note("paused", "workspace_stopped"); pace.set({ state: "paused", problems }); pace.becameUnavailable("paused"); await pace.wait(pace.pausedWait()); }
    else if (error instanceof SyncConnectError && error.kind === "signed_out") { this.log(`stopped workspace=${pace.id} reason=signed_out`); return false; }
    // This person lost access: stop for good; the folder's files stay on this Mac.
    else if (error instanceof SyncConnectError && error.kind === "access_revoked") {
      this.log(`stopped workspace=${pace.id} reason=access_revoked`); pace.set({ state: "error", reason: "access_revoked", problems: 0 }); return false;
    }
    else if (error instanceof SyncConnectError && error.kind === "update_required") { pace.note("error", "update_required"); pace.set({ state: "error", reason: "update_required", problems: 0 }); await pace.wait(UPDATE_MS); }
    else if (error instanceof SyncConnectError && error.kind === "not_connected") { pace.note("error", "not_connected"); pace.set({ state: "error", reason: "not_connected", problems: 0 }); pace.becameUnavailable("not_connected"); await pace.wait(ERROR_MS); }
    // sync-repositories-v1: this folder mirrors one repository and the workspace has several now, or the other way round.
    else if (error instanceof LayoutChanged || error instanceof SyncConnectError && (error.kind === "several" || error.detail === `close_${SYNC_REPOSITORY_CLOSE_CODE}`)) {
      pace.note("error", "repositories_changed"); pace.set({ state: "error", reason: "repositories_changed", problems: 0 }); await pace.wait(ERROR_MS);
    }
    else if (error instanceof SyncRootError) { pace.note("error", `folder_${error.code}`); pace.set({ state: "error", reason: `folder_${error.code}`, problems: 0 }); await pace.wait(ERROR_MS); }
    else if (error instanceof SyncConnectError) {
      // Running but unreachable (a failed dial, a closed socket, a timeout): its own words, a growing wait, then an error.
      if (pace.progressed()) pace.unreachable = 0;
      pace.unreachable++;
      pace.note("paused", `unavailable detail=${error.detail ?? "unknown"}`);
      pace.set({ state: pace.unreachable >= UNREACHABLE_ERROR_AFTER ? "error" : "paused", reason: "unreachable", problems });
      await pace.wait(Math.min(UNREACHABLE_MAX_MS, UNREACHABLE_FIRST_MS * 2 ** (pace.unreachable - 1)));
    }
    else { pace.note("error", "write_failed"); pace.set({ state: "error", reason: "write_failed", problems }); await pace.wait(ERROR_MS); }
    return true;
  }

  /** The failure pacing of one lane: its log lines change only with the state, and its waits end early on its waker. */
  private pace(lane: Lane, id: string, set: (status: LaneStatus) => void, progressed: () => boolean) {
    let lastState = "", unavailable = "";
    return {
      id, set, progressed, unreachable: 0,
      problems: () => lane.status.problems,
      // Paused and error lines only when they change, so a minute's retry is not a log line.
      note: (state: string, reason: string) => { const key = `${state}:${reason}`; if (key !== lastState) { lastState = key; this.log(`${state} workspace=${id} reason=${reason}`); } },
      // Idle is quiet: the follower re-reads this Mac's connections when a run BECOMES unavailable, not on every retry.
      becameUnavailable: (reason: string) => { if (reason !== unavailable) { unavailable = reason; this.deps.unavailable?.(); } },
      wait: (ms: number) => (this.deps.wait ?? defaultWait)(ms, { promise: lane.waker.promise }).finally(() => lane.waker.rearm()),
      pausedWait: () => this.pausedWait(lane),
      /** A connection opened: the next failure is a new state. */
      reset: () => { lastState = ""; unavailable = ""; lane.hinted = undefined; },
    };
  }

  /**
   * The folder's layout: what its own metadata says, or for an empty one, the workspace's answer. Only that answer (a
   * list, a 404 or sync_repositories_single) settles it; any other failure waits and asks again, creating nothing.
   * Undefined: the run ended first.
   */
  private async layout(run: Run, workspaceId: string, publish: (status: LaneStatus) => void): Promise<"single" | { listed?: ListedRepository[] } | undefined> {
    const repositories = this.deps.repositories;
    if (!repositories) return "single";
    const identity = this.syncIdentity(workspaceId, run.identity), lane = this.newLane(run);
    const pace = this.pace(lane, short(workspaceId), status => { lane.status = status; publish(status); }, () => false);
    try {
      while (this.isCurrent(run, workspaceId)) {
        try {
          const inspected = await inspectSyncFolder(run.folder, identity);
          if (inspected.layout) return inspected.layout === "single" ? "single" : {};
          const listed = await repositories(workspaceId, run.stop.signal);
          if (!this.isCurrent(run, workspaceId)) return undefined;
          if (!listed) return "single";
          // Still empty: the index then names it a mirror of several for good.
          const again = await inspectSyncFolder(run.folder, identity);
          if (again.layout === "single") return "single";
          if (!again.layout) await writeProjectIndex(again.root, identity, []);
          return { listed };
        } catch (error) {
          if (!this.isCurrent(run, workspaceId)) return undefined;
          if (!(await this.failed(error, pace))) return undefined;
        }
      }
      return undefined;
    } finally { run.lanes.delete(lane); }
  }

  /** One engine's loop until it stops, today's run for a whole folder. `repository`: one repository's subfolder of a
   * workspace of several, which ends when that repository changes or its subfolder is another's. */
  private async lane(run: Run, workspaceId: string, folder: string, repository: SyncedRepository | undefined, publish: (status: LaneStatus) => void,
    lane = this.newLane(run)): Promise<LaneEnd> {
    const id = repository ? `${short(workspaceId)} repository=${repository.identity.position}` : short(workspaceId);
    let engine: SyncEngine | undefined, lastFiles = -1, connects = 0;
    // Files landed since the last failure: the link works, start the backoff over.
    const progressed = () => { const files = engine?.position?.files ?? -1; const moved = lastFiles >= 0 && files > lastFiles; lastFiles = files; return moved; };
    const set = (status: LaneStatus) => { lane.status = { ...(lane.status.storage ? { storage: lane.status.storage } : {}), ...status }; publish(lane.status); };
    const pace = this.pace(lane, id, set, progressed);
    const identity: SyncIdentity = { ...this.syncIdentity(workspaceId, run.identity), ...(repository ? { repositoryId: repository.identity.repositoryId } : {}) };
    const stopped = () => !this.isCurrent(run, workspaceId, lane);
    try {
      while (!stopped()) {
        let connection: SyncConnection | undefined;
        try {
          engine ??= await (this.deps.open ?? SyncEngine.open)(folder, identity, { signal: AbortSignal.any([run.stop.signal, lane.stop.signal]), isCurrent: () => this.isCurrent(run, workspaceId, lane) },
            ...(repository ? [repository] : []));
          if (connects++ > 0) this.log(`reconnect workspace=${id} attempt=${connects - 1}`);
          connection = await this.deps.connect(workspaceId, { hint: () => lane.waker.wake(), closed: () => lane.waker.wake() }, repository?.identity);
          // A stop closes the socket at once, so a pull waiting on it ends.
          const opened = connection;
          for (const signal of [run.stop.signal, lane.stop.signal]) signal.addEventListener("abort", () => opened.close(), { once: true });
          if (stopped()) opened.close();
          pace.reset();
          let open = true;
          while (open && !stopped()) {
            set({ state: "syncing", problems: lane.status.problems });
            const started = Date.now();
            const result = await engine.pull(connection, remaining => { if (remaining) set({ state: "syncing", files: remaining, problems: lane.status.problems }); });
            const stats = result.stats;
            if (stats && (stats.kind === "full" || stats.files || stats.deletes || result.state !== "in_sync"))
              this.log(`pulled workspace=${id} kind=${stats.kind} files=${stats.files} bytes=${stats.bytes} deletes=${stats.deletes} ms=${Date.now() - started} git=${result.git ?? "none"} state=${result.state}`);
            pace.unreachable = 0;
            if (result.state === "stopped") pace.note("error", result.stopped ?? "stopped");
            if (result.state === "stopped") { set({ state: "error", reason: result.stopped, problems: 0 }); await pace.wait(ERROR_MS); break; }
            if (result.state === "retry") { await pace.wait(RETRY_MS); continue; }
            set({ state: "in_sync", problems: result.problems.length + result.skipped.length, ...(result.storage ? { storage: result.storage } : {}),
              ...(result.git === "missing" ? { reason: "git_missing" } : result.git === "failed" ? { reason: "git_failed" } : {}) });
            await pace.wait(IDLE_PULL_MS);
            open = !stopped();
          }
        } catch (error) {
          if (stopped()) break;
          // The worker no longer holds this repository at that position under that folder: this subfolder only.
          if (repository && error instanceof SyncConnectError && (error.kind === "repository_changed" || error.detail === `close_${SYNC_REPOSITORY_CLOSE_CODE}`)) {
            this.log(`stopped workspace=${id} reason=repository_changed`);
            return "changed";
          }
          // A subfolder holding another repository's or a local folder's files, or one that is gone or unsafe: never
          // synced over, and never an error for the whole folder. The list's next pass looks at it again.
          if (repository && error instanceof SyncRootError) {
            this.log(`stopped workspace=${id} reason=folder_${error.code}`);
            return "held";
          }
          if (!(await this.failed(error, pace))) return "stopped";
          if (error instanceof SyncRootError) engine = undefined;
        } finally { connection?.close(); }
      }
      return "stopped";
    } finally { run.lanes.delete(lane); }
  }

  /**
   * sync-repositories-v1: a workspace of several repositories, each mirrored into its own subfolder by its own lane.
   * The workspace is listed again every RELIST_MS and when a repository changes; a repository that left keeps its
   * subfolder, unsynced. One status: the worst of its repositories', with the repository it came from.
   */
  private async several(run: Run, workspaceId: string, first: ListedRepository[] | undefined, publish: (status: LaneStatus) => void): Promise<void> {
    const repositories = this.deps.repositories!, identity = this.syncIdentity(workspaceId, run.identity), root = run.folder;
    const lanes = new Map<string, { synced: SyncedRepository; lane: Lane; done: Promise<LaneEnd> }>();
    // A repository that changed, or whose subfolder is another's, until it is tried again.
    const cooling = new Map<string, number>();
    let notMirrored = 0, finished = false;
    let preparing: number | undefined;
    // The list's own pacing; its waits also end when a repository changes.
    const own = this.newLane(run);
    const aggregate = () => {
      if (!lanes.size) return;
      const parts = [...lanes.values()].sort((a, b) => a.synced.identity.position - b.synced.identity.position);
      const worst = parts.reduce((state, part) => STATE_RANK[part.lane.status.state] > STATE_RANK[state] ? part.lane.status.state : state, "in_sync" as WorkspaceSyncStatus["state"]);
      // A fast pull may settle while we are still admitting other folders.
      // Keep reporting progress and failures, but publish completion only
      // after this list's lanes and skipped repository count are final.
      if (preparing !== undefined && worst === "in_sync") return;
      const named = parts.find(part => part.lane.status.state === worst && part.lane.status.reason);
      const files = parts.reduce((sum, part) => sum + (part.lane.status.files ?? 0), 0);
      const storage = combinedStorage(parts.flatMap(part => part.lane.status.storage ? [part.lane.status.storage] : []));
      publish({ state: worst, ...(files ? { files } : {}), ...(named ? { reason: named.lane.status.reason, repository: named.synced.identity.folder } : {}),
        problems: parts.reduce((sum, part) => sum + part.lane.status.problems, notMirrored), ...(storage ? { storage } : {}) });
    };
    const ownStatus = (status: LaneStatus) => { own.status = status; if (!lanes.size) publish(status); };
    const pace = this.pace(own, short(workspaceId), ownStatus, () => false);
    const stopLanes = async () => {
      const ending = [...lanes.values()];
      lanes.clear();
      for (const { lane } of ending) { lane.stop.abort(); lane.waker.wake(); }
      await Promise.all(ending.map(({ done }) => done));
    };
    const start = (synced: SyncedRepository) => {
      const lane = this.newLane(run), key = repositoryKey(synced.identity);
      const done = this.lane(run, workspaceId, join(root, synced.identity.folder), synced, () => aggregate(), lane);
      lanes.set(key, { synced, lane, done });
      void done.then(async end => {
        if (lanes.get(key)?.lane !== lane) return;
        lanes.delete(key);
        if (end === "stopped") {
          if (!this.isCurrent(run, workspaceId)) return;
          // Signed out, or this person lost access: every repository stops with it.
          finished = true;
          const status = lane.status;
          await stopLanes();
          ownStatus(status);
          own.waker.wake();
          return;
        }
        cooling.set(key, this.now() + COOL_MS);
        notMirrored++;
        if (lanes.size) aggregate();
        else if (preparing === undefined) ownStatus({ state: "in_sync", problems: notMirrored });
        // A repository that changed may have moved: list again now.
        if (end === "changed") own.waker.wake();
      });
    };
    try {
      while (!finished && this.isCurrent(run, workspaceId)) {
        try {
          const listed = first ?? await repositories(workspaceId, run.stop.signal);
          first = undefined;
          if (finished || !this.isCurrent(run, workspaceId)) break;
          if (!listed) throw new LayoutChanged();
          preparing = listed.length;
          let index = await readProjectIndex(root, identity);
          if (!index) { await writeProjectIndex(root, identity, []); index = { version: 1, ...identity, repositories: [] }; }
          const recorded = [...index.repositories];
          const admitted: string[] = [], wanted: SyncedRepository[] = [];
          for (const entry of listed) {
            // Beside what this pass admitted and the subfolders other repositories left, never under another's name.
            if (syncRepositoryRefusal(entry, [...admitted, ...recorded.filter(other => other.folder !== entry.folder).map(other => other.folder)])) continue;
            const synced = { identity: { position: entry.position, repositoryId: entry.repositoryId!, folder: entry.folder! }, repository: entry.repository };
            if (recorded.some(other => other.folder === synced.identity.folder && other.repositoryId !== synced.identity.repositoryId)) continue;
            admitted.push(synced.identity.folder);
            wanted.push(synced);
          }
          // A repository that left, or moved, stops; its subfolder stays as it is.
          for (const [key, slot] of [...lanes]) {
            if (wanted.some(synced => sameRepository(synced.identity, slot.synced.identity))) continue;
            lanes.delete(key); slot.lane.stop.abort(); slot.lane.waker.wake(); await slot.done;
          }
          // A subfolder a repository left counts as not mirrored while it is there.
          for (const entry of recorded) {
            if (wanted.some(synced => synced.identity.folder === entry.folder) || listed.some(other => other.folder === entry.folder)) continue;
            if (await lstat(join(root, entry.folder)).catch(() => null)) preparing++;
          }
          let nextTry = RELIST_MS;
          for (const synced of wanted) {
            const key = repositoryKey(synced.identity), until = cooling.get(key);
            if (lanes.has(key)) continue;
            if (until !== undefined && until > this.now()) { nextTry = Math.min(nextTry, until - this.now()); continue; }
            cooling.delete(key);
            const sub = join(root, synced.identity.folder);
            const here = recorded.some(entry => entry.folder === synced.identity.folder);
            // A local file or folder this mirror did not create is never synced over.
            if (!here && await lstat(sub).catch(() => null)) continue;
            if (!here) { recorded.push(synced.identity); await writeProjectIndex(root, identity, recorded); }
            // A subfolder this mirror created and the person removed is created again, empty.
            if (!await lstat(sub).catch(() => null)) await mkdir(sub, { mode: 0o755 });
            const info = await lstat(sub);
            if (!info.isDirectory() || await realpath(sub) !== sub) continue;
            if (finished || !this.isCurrent(run, workspaceId)) break;
            start(synced);
          }
          if (finished || !this.isCurrent(run, workspaceId)) break;
          // An earlier lane can already have refused its folder while the
          // next one opens. Count each missing lane once at publication.
          notMirrored = preparing - lanes.size;
          preparing = undefined;
          pace.reset(); pace.unreachable = 0;
          if (lanes.size) aggregate();
          else ownStatus({ state: "in_sync", problems: notMirrored });
          await pace.wait(nextTry);
        } catch (error) {
          if (finished || !this.isCurrent(run, workspaceId)) break;
          const incomplete = preparing;
          preparing = undefined;
          if (error instanceof LayoutChanged) await stopLanes();
          // Running lanes speak for themselves; the list is asked again later.
          if (lanes.size && !(error instanceof SyncConnectError && (error.kind === "signed_out" || error.kind === "access_revoked"))) {
            if (incomplete !== undefined) {
              notMirrored = Math.max(1, incomplete - lanes.size);
              aggregate();
            }
            pace.note("paused", "repositories_unavailable");
            await pace.wait(ERROR_MS);
            continue;
          }
          await stopLanes();
          if (!(await this.failed(error, pace))) break;
        }
      }
    } finally { await stopLanes(); run.lanes.delete(own); }
  }
}

/** The storage of several repositories' Git stores: their sizes summed, under one id for the set. */
function combinedStorage(parts: WorkspaceSyncStorage[]): WorkspaceSyncStorage | undefined {
  if (parts.length <= 1) return parts[0];
  return { storeId: createHash("sha256").update(parts.map(part => part.storeId).sort().join("\n")).digest("hex"),
    sharedGitBytes: parts.reduce((sum, part) => sum + part.sharedGitBytes, 0), folderBytes: parts.reduce((sum, part) => sum + part.folderBytes, 0) };
}

function defaultWait(ms: number, wake: { promise: Promise<void> }): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    void wake.promise.then(() => { clearTimeout(timer); resolve(); });
  });
}

/** A workspace id's first 8 characters: enough to tell runs apart in a log, never a path. */
const short = (workspaceId: string) => workspaceId.slice(0, 8);
