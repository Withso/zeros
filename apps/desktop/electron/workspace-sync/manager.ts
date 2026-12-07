import { createHash } from "node:crypto";
import { SyncEngine, SyncRootError, type SyncIdentity, type SyncSource } from "./engine";
import { SyncConnectError } from "./connection";
import { availableWorkspaceSyncFolder, type ArchivedSyncCleanup, type ArchivedSyncCleanupResult, type WorkspaceSyncStatus } from "../../shared/workspace-sync";

export interface SyncConnection extends SyncSource { close(): void }
export interface SyncManagerDeps {
  /** Persisted on this Mac only: workspace id -> folder, per account and device. */
  settings: { get(key: string): string | null | undefined; set(key: string, value: string): void };
  identity(): { accountId: string; deviceId: string } | null;
  connect(workspaceId: string, handlers: { hint(): void; closed(): void }): Promise<SyncConnection>;
  /** The connected-Macs row's syncing flag (G's route); best effort. */
  setSyncing(workspaceId: string, syncing: boolean): Promise<void>;
  unavailable?(): void;
  publish(statuses: WorkspaceSyncStatus[]): void;
  /** One `[workspace-sync]` line per event: workspace id prefixes, closed reasons and counts; never a path or file name. */
  log?(line: string): void;
  open?: typeof SyncEngine.open;
  wait?(ms: number, wake: { promise: Promise<void> }): Promise<void>;
  /** How long a paused (sleeping) workspace waits before asking for a grant again: longer while catalog events are
   * live, since that workspace's lifecycle hint (catalogHint) wakes it when it starts. PAUSED_MS without it. */
  pausedMs?(): number;
  now?(): number;
}

const IDLE_PULL_MS = 60_000, PAUSED_MS = 60_000, RETRY_MS = 1_000, ERROR_MS = 60_000, UPDATE_MS = 300_000;
/** A workspace that cannot be reached: 2 s doubling to 5 min; after this many failures in a row the row shows an error. */
const UNREACHABLE_FIRST_MS = 2_000, UNREACHABLE_MAX_MS = 300_000, UNREACHABLE_ERROR_AFTER = 5;
/** Turning sync off never waits longer than this for a run to end (a stuck pull must not keep the switch on). */
const STOP_WAIT_MS = 250;
/** A lifecycle hint can land before the woken VM's worker is sync-ready, so a hinted run that is still paused retries
 * on this short schedule (then each minute) for HINT_RETRY_FOR_MS after the hint, before any longer pausedMs. */
const HINT_RETRY_MS = [5_000, 15_000, 60_000] as const, HINT_RETRY_FOR_MS = 5 * 60_000;

interface Run { stop: AbortController; wake: () => void; wakePromise: Promise<void>; status: WorkspaceSyncStatus; done: Promise<void>; folder: string; identity: { accountId: string; deviceId: string };
  hinted?: { at: number; tries: number } }
type ArchivedFolder = Omit<ArchivedSyncCleanup, "workspaceId">;

/** Every workspace this Mac mirrors, each in its own loop: connect passively,
 * pull, wait for a hint (or a minute), repeat. Sleeping VMs show Paused and are
 * retried without waking them. */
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
    for (const run of runs) { run.stop.abort(); run.wake(); this.log(`stopped workspace=${short(run.status.workspaceId)} reason=app_stopped`); }
    await Promise.all(runs.map(run => run.done));
    this.publish();
  }

  statuses(): WorkspaceSyncStatus[] { return [...this.runs.values()].map(run => run.status); }

  /** A catalog hint for this workspace (its lifecycle may have changed): a paused run asks for a grant now. */
  catalogHint(workspaceId: string): void {
    const run = this.runs.get(workspaceId);
    if (run?.status.state !== "paused") return;
    run.hinted = { at: this.now(), tries: 0 };
    run.wake();
  }
  /** Catalog events stopped: hints may be missed, so paused runs ask now and go back to PAUSED_MS. */
  catalogStream(live: boolean): void {
    if (live) return;
    for (const run of this.runs.values()) if (run.status.state === "paused") run.wake();
  }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private pausedWait(run: Run): number {
    const long = this.deps.pausedMs?.() ?? PAUSED_MS, hinted = run.hinted;
    if (!hinted || this.now() - hinted.at >= HINT_RETRY_FOR_MS) { run.hinted = undefined; return long; }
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
      const engine = await SyncEngine.open(folder, this.syncIdentity(workspaceId, identity), { archivedCleanup: true });
      if (!current()) return null;
      const result = await engine.removeArchivedFiles(current);
      if (!current()) return null;
      if (!result.failed) this.clearArchivedCleanup(workspaceId);
      this.publish();
      return result;
    })().finally(() => this.cleaning.delete(key));
    this.cleaning.set(key, cleaning);
    return cleaning;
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
    const engine = await (this.deps.open ?? SyncEngine.open)(folder, this.syncIdentity(workspaceId, identity));
    check();
    const previous = this.runs.get(workspaceId);
    if (previous) { this.runs.delete(workspaceId); previous.stop.abort(); previous.wake(); await previous.done; }
    check();
    this.saveFolders({ ...this.folders(), [workspaceId]: engine.root });
    this.clearArchivedCleanup(workspaceId);
    await this.deps.setSyncing(workspaceId, true).catch(() => {});
    check();
    this.run(workspaceId, engine.root, identity, false);
    this.publish();
  }
  /** Stop mirroring; the folder and its files stay as they are. */
  async disable(workspaceId: string): Promise<void> {
    const run = this.runs.get(workspaceId);
    this.runs.delete(workspaceId);
    // At once: the run is told to stop (its socket closes), this Mac's entry goes, the server hears syncing false.
    if (run) { run.stop.abort(); run.wake(); this.log(`stopped workspace=${short(workspaceId)} reason=turned_off`); }
    const folders = this.folders(); delete folders[workspaceId]; this.saveFolders(folders);
    this.publish();
    await this.deps.setSyncing(workspaceId, false).catch(() => {});
    if (run) await Promise.race([run.done, new Promise(resolve => setTimeout(resolve, STOP_WAIT_MS))]);
  }

  async archive(workspaceId: string, copy: (folder: string, identity: SyncIdentity, isCurrent: () => boolean) => Promise<unknown>, workspaceName?: string): Promise<void> {
    const identity = this.deps.identity(), folder = this.folderFor(workspaceId), run = this.runs.get(workspaceId);
    if (!identity || !folder) return;
    const isCurrent = () => {
      const now = this.deps.identity();
      return now?.accountId === identity.accountId && now?.deviceId === identity.deviceId &&
        this.folderFor(workspaceId) === folder && this.runs.get(workspaceId) === run;
    };
    // A copy must join the writer even when an ordinary off switch would stop waiting.
    if (run) { run.stop.abort(); run.wake(); await run.done; }
    if (!isCurrent()) return;
    try { await copy(folder, this.syncIdentity(workspaceId, identity), isCurrent); }
    catch (error) {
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
    const id = short(workspaceId);
    this.log(`started workspace=${id} resumed=${resumed}`);
    let connects = 0, lastState = "", unreachable = 0;
    // Paused and error lines only when they change, so a minute's retry is not a log line.
    const note = (state: string, reason: string) => { const key = `${state}:${reason}`; if (key !== lastState) { lastState = key; this.log(`${state} workspace=${id} reason=${reason}`); } };
    // Idle is quiet: the follower re-reads this Mac's connections when a run BECOMES unavailable, not on every retry.
    let unavailable = "";
    const becameUnavailable = (reason: string) => { if (reason !== unavailable) { unavailable = reason; this.deps.unavailable?.(); } };
    const stop = new AbortController();
    let wake!: () => void;
    const run: Run = { stop, wake: () => wake(), wakePromise: Promise.resolve(), status: { workspaceId, state: "syncing", problems: 0 }, done: Promise.resolve(), folder, identity };
    const rearm = () => { run.wakePromise = new Promise<void>(resolve => { wake = resolve; }); };
    rearm();
    const set = (status: Omit<WorkspaceSyncStatus, "workspaceId">) => { run.status = { workspaceId, ...(run.status.storage ? { storage: run.status.storage } : {}), ...status }; if (this.runs.get(workspaceId) === run) this.publish(); };
    const wait = (ms: number) => { const sleeping = (this.deps.wait ?? defaultWait)(ms, { promise: run.wakePromise }); return sleeping.finally(rearm); };
    this.runs.set(workspaceId, run);
    run.done = (async () => {
      let engine: SyncEngine | undefined, lastFiles = -1;
      // Files landed since the last failure: the link works, start the backoff over.
      const progressed = () => { const files = engine?.position?.files ?? -1; const moved = lastFiles >= 0 && files > lastFiles; lastFiles = files; return moved; };
      while (!stop.signal.aborted) {
        let connection: SyncConnection | undefined;
        try {
          engine ??= await (this.deps.open ?? SyncEngine.open)(folder, this.syncIdentity(workspaceId, identity), {
            signal: stop.signal,
            isCurrent: () => {
              const current = this.deps.identity();
              return !stop.signal.aborted && this.runs.get(workspaceId) === run && current?.accountId === identity.accountId && current.deviceId === identity.deviceId;
            },
          });
          if (connects++ > 0) this.log(`reconnect workspace=${id} attempt=${connects - 1}`);
          connection = await this.deps.connect(workspaceId, { hint: () => run.wake(), closed: () => run.wake() });
          // A stop closes the socket at once, so a pull waiting on it ends.
          const opened = connection;
          stop.signal.addEventListener("abort", () => opened.close(), { once: true });
          if (stop.signal.aborted) opened.close();
          lastState = ""; unavailable = ""; run.hinted = undefined;
          let open = true;
          while (open && !stop.signal.aborted) {
            set({ state: "syncing", problems: run.status.problems });
            const started = Date.now();
            const result = await engine.pull(connection, remaining => { if (remaining) set({ state: "syncing", files: remaining, problems: run.status.problems }); });
            const stats = result.stats;
            if (stats && (stats.kind === "full" || stats.files || stats.deletes || result.state !== "in_sync"))
              this.log(`pulled workspace=${id} kind=${stats.kind} files=${stats.files} bytes=${stats.bytes} deletes=${stats.deletes} ms=${Date.now() - started} git=${result.git ?? "none"} state=${result.state}`);
            unreachable = 0;
            if (result.state === "stopped") note("error", result.stopped ?? "stopped");
            if (result.state === "stopped") { set({ state: "error", reason: result.stopped, problems: 0 }); await wait(ERROR_MS); break; }
            if (result.state === "retry") { await wait(RETRY_MS); continue; }
            set({ state: "in_sync", problems: result.problems.length + result.skipped.length, ...(result.storage ? { storage: result.storage } : {}),
              ...(result.git === "missing" ? { reason: "git_missing" } : result.git === "failed" ? { reason: "git_failed" } : {}) });
            await wait(IDLE_PULL_MS);
            open = !stop.signal.aborted;
          }
        } catch (error) {
          if (stop.signal.aborted) break;
          if (error instanceof SyncConnectError && error.kind === "paused") { note("paused", "workspace_stopped"); set({ state: "paused", problems: run.status.problems }); becameUnavailable("paused"); await wait(this.pausedWait(run)); }
          else if (error instanceof SyncConnectError && error.kind === "signed_out") { this.log(`stopped workspace=${id} reason=signed_out`); break; }
          // This person lost access: stop for good; the folder's files stay on this Mac.
          else if (error instanceof SyncConnectError && error.kind === "access_revoked") {
            this.log(`stopped workspace=${id} reason=access_revoked`); set({ state: "error", reason: "access_revoked", problems: 0 }); break;
          }
          else if (error instanceof SyncConnectError && error.kind === "update_required") { note("error", "update_required"); set({ state: "error", reason: "update_required", problems: 0 }); await wait(UPDATE_MS); }
          else if (error instanceof SyncConnectError && error.kind === "not_connected") { note("error", "not_connected"); set({ state: "error", reason: "not_connected", problems: 0 }); becameUnavailable("not_connected"); await wait(ERROR_MS); }
          else if (error instanceof SyncRootError) { note("error", `folder_${error.code}`); set({ state: "error", reason: `folder_${error.code}`, problems: 0 }); await wait(ERROR_MS); engine = undefined; }
          else if (error instanceof SyncConnectError) {
            // Running but unreachable (a failed dial, a closed socket, a timeout): its own words, a growing wait, then an error.
            if (progressed()) unreachable = 0;
            unreachable++;
            note("paused", `unavailable detail=${error.detail ?? "unknown"}`);
            set({ state: unreachable >= UNREACHABLE_ERROR_AFTER ? "error" : "paused", reason: "unreachable", problems: run.status.problems });
            await wait(Math.min(UNREACHABLE_MAX_MS, UNREACHABLE_FIRST_MS * 2 ** (unreachable - 1)));
          }
          else { note("error", "write_failed"); set({ state: "error", reason: "write_failed", problems: run.status.problems }); await wait(ERROR_MS); }
        } finally { connection?.close(); }
      }
    })();
  }
}

function defaultWait(ms: number, wake: { promise: Promise<void> }): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    void wake.promise.then(() => { clearTimeout(timer); resolve(); });
  });
}

/** A workspace id's first 8 characters: enough to tell runs apart in a log, never a path. */
const short = (workspaceId: string) => workspaceId.slice(0, 8);
