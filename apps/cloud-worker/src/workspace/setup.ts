import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, rmSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { CloudV2SetupStatusSchema, type CloudV2SetupStatus } from "@zeros/protocol/cloud-v2-relay";
import { selectRepositorySetup, type RepositorySetupSelection } from "@zeros/protocol/run-actions";
import { workerChildEnvironment, mergeGitEnvironment } from "../drivers/shared/agent-environment";
import { WorkspaceError, type WorkerConfig } from "./scope";
import { ApplicationEnvironment } from "../credentials/application-environment";
import { RepositorySetupError, RepositorySetupSource } from "./repository-setup";
import { commandRunner } from "./commands";
import { operationEnvironment, type OperationEnvironment } from "../sharing/operation-environment";

const MAX_LOG_BYTES = 256 * 1024;
const SETUP_TIMEOUT_MS = 3_600_000;
export type SetupRunner = (file: string, args: readonly string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; output(chunk: Buffer): void; scriptFd?: number;
}) => Promise<number | null>;

const runSetup: SetupRunner = (file, args, options) => new Promise((resolve, reject) => {
  if (options.signal.aborted) { resolve(null); return; }
  // A separate process group lets Stop or the deadline cancel descendants too.
  const child = spawn(file, [...args], { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", "pipe", "pipe", ...(options.scriptFd !== undefined ? [options.scriptFd] : [])] });
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const kill = (signal: NodeJS.Signals) => {
    if (child.pid) { try { process.kill(-child.pid, signal); } catch { /* The group already exited. */ } }
  };
  const abort = () => { kill("SIGTERM"); escalation ??= setTimeout(() => kill("SIGKILL"), 2000); escalation.unref(); };
  const cleanup = () => { clearTimeout(escalation); options.signal.removeEventListener("abort", abort); };
  child.stdout!.on("data", options.output); child.stderr!.on("data", options.output);
  child.once("error", error => { cleanup(); reject(error); });
  child.once("close", code => {
    // A completed setup shell can leave redirected background children alive.
    kill("SIGKILL");
    cleanup(); resolve(code);
  });
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
});

type SetupStatus = {
  workspaceId: string; state: "running" | "succeeded" | "failed" | "interrupted";
  startedAt: string; finishedAt?: string; exitCode?: number | null; reason?: "timed_out" | "script_refused" | "source_changed";
  source?: { path: string; commit: string; blob: string };
  deferred?: true;
  noop?: true;
  rerunOf?: number;
  /** It ran because the code was newer than the build of this commit. */
  builtCommit?: string;
};
/** A setup that runs again. It replaces the last one's status and output, and starts nothing when it ends. */
interface Again { startedAt: number; record: Pick<SetupStatus, "rerunOf" | "builtCommit">; onRealDisk?: true; admitted(): void }
const setupBusy = () => new WorkspaceError("SETUP_BUSY", "Setup is still running. Wait for it to finish.");

interface RerunGuard {
  check(): void;
  onRevoke(cancel: () => void): () => void;
}
interface SetupOptions {
  directory: string; workspace: WorkerConfig["workspace"]; gitEnvironment: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  application?: ApplicationEnvironment;
  runner?: SetupRunner; activity(): void; onStorageError?(): void;
  /** setup-status-v1: best effort, never affects the setup itself. */
  report?(status: CloudV2SetupStatus): Promise<void>;
  recordNoop?: boolean;
  unborn?: boolean;
  startRun?(): Promise<void>;
  /** Starts the run actions marked Run on create, once this new disk's setup succeeds (or it has none). Best effort. */
  startRunOnCreate?(): Promise<void>;
  beforeRun?(): Promise<void>;
  /** Before the setup for newer code: what runs while the home folder is replaced can save paths that no longer exist. */
  homeOnRealDisk?(): Promise<void>;
  /** `setup`: a selected setup (or LFS pull) was durably admitted. `noop`: nothing is selected and the recovery
   * no-op proof is durable; that is not a restored boot's completion (see `selected`). */
  onAdmitted?(kind: "setup" | "noop"): Promise<void>;
}

/** A clone made without git-lfs holds pointer files. Fetch the real files
 * with the VM's git-lfs when the recipe installs it; otherwise say how. */
const GIT_LFS_SETUP_STEP = [
  "if command -v git-lfs >/dev/null 2>&1; then",
  "  git lfs pull || echo \"Zeros: git lfs pull failed. Run it in the terminal to download this repository's Git LFS files.\" >&2",
  "else",
  "  echo \"Zeros: this repository uses Git LFS, but git-lfs isn't installed on this Cloud Computer, so large files are placeholders. Add git-lfs to the Cloud Computer recipe, then run: git lfs pull\" >&2",
  "fi",
].join("\n");

// The installers normally update an interactive startup file. Setup runs in a
// fresh noninteractive login shell, so load just the tools installed in HOME.
const SETUP_INSTALL_PATHS = [
  'if [[ -n "$HOME" ]]; then',
  '  if ! command -v node >/dev/null && [[ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]]; then',
  '    export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"',
  '    source "$NVM_DIR/nvm.sh"',
  '  fi',
  '  if ! command -v bun >/dev/null && [[ -x "${BUN_INSTALL:-$HOME/.bun}/bin/bun" ]]; then',
  '    export PATH="${BUN_INSTALL:-$HOME/.bun}/bin:$PATH"',
  '  fi',
  'fi',
].join("\n");

/** Only a small regular root `.gitattributes` is read, so a planted symlink or
 * device cannot redirect or stall setup admission. */
function usesGitLfs(checkoutPath: string): boolean {
  let fd: number | undefined;
  try {
    // One descriptor for check and read: no symlink, no blocking FIFO open.
    fd = openSync(join(checkoutPath, ".gitattributes"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 1024 * 1024) return false;
    return /\bfilter=lfs\b/.test(readFileSync(fd, "utf8"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Admission is durable before execution. An interrupted or failed script is
 * left for the user to inspect; worker restarts never execute it again. */
/** The newest lines of this workspace's setup output, for agent tools. The
 * log was redacted as it was written and is capped at MAX_LOG_BYTES. */
export async function readSetupOutput(directory: string, workspaceId: string, maxLines: number, maxBytes = MAX_LOG_BYTES): Promise<{ lines: string[]; truncated: boolean } | undefined> {
  let file: FileHandle;
  try { file = await open(join(directory, "workspace-setup", `${workspaceId}.log`), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { return undefined; }
  try {
    const { size, isFile } = await file.stat().then(stat => ({ size: stat.size, isFile: stat.isFile() }));
    if (!isFile) return undefined;
    const length = Math.min(size, maxBytes), buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, size - length);
    // A cut first line is partial; drop it unless it is the only one.
    let lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n").map(line => line.split("\r").filter(Boolean).at(-1) ?? "");
    let truncated = size > length;
    if (truncated && lines.length > 1) lines = lines.slice(1);
    while (lines.length && !lines.at(-1)!.trim()) lines.pop();
    if (lines.length > maxLines) { lines = lines.slice(-maxLines); truncated = true; }
    return { lines, truncated };
  } finally { await file.close(); }
}

/** The Setup tab's view of a workspace's setup (workspace.setupInfo, as Local's engine answers it). */
export interface SetupInfo {
  hasCommand: boolean; command: string | null; state: "running" | "passed" | "failed" | "stopped" | null;
  log: string; truncated: boolean;
}

/** The whole saved setup log, already redacted and capped at MAX_LOG_BYTES as it was written. Line ends become CRLF
 * for the tab's terminal, which does not convert them. */
async function readSetupLog(directory: string, workspaceId: string): Promise<{ log: string; truncated: boolean }> {
  let file: FileHandle;
  try { file = await open(join(directory, "workspace-setup", `${workspaceId}.log`), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch { return { log: "", truncated: false }; }
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return { log: "", truncated: false };
    const length = Math.min(stat.size, MAX_LOG_BYTES), buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, 0);
    return { log: buffer.subarray(0, bytesRead).toString("utf8").replace(/\r?\n/g, "\r\n"), truncated: stat.size >= MAX_LOG_BYTES };
  } finally { await file.close(); }
}

export class WorkspaceSetup {
  private controller = new AbortController();
  private admission?: { expected: number; reply: Promise<{ startedAt: number }> };
  private currentRerun?: { expected: number; startedAt: number };
  private startupOperation?: Promise<void>;
  private manualOperation?: Promise<void>;
  private unborn: boolean;
  private activeStartedAt?: string;
  private current?: SetupStatus;
  private prior?: Promise<SetupStatus | undefined>;
  get repository(): string { return this.options.workspace.repository; }

  private queued = false;

  planStart(createdBranch: boolean): void {
    this.queued = createdBranch || existsSync(join(this.options.workspace.checkoutPath, ".git", "zeros-setup-required"));
  }

  get starting(): boolean {
    return this.queued || (this.running && !this.activeStartedAt && !this.noop) || !!this.admission || (this.planning && this.newer);
  }

  private newer = false;
  /** What a build ran already is no setup of this workspace, unless its code is newer than the build. */
  private get chosen(): RepositorySetupSelection | null {
    const { setup, setupScript, builtCommit } = this.options.workspace;
    return builtCommit && !this.newer ? null : selectRepositorySetup({ setupScript, inlineCommand: setup });
  }
  private plan?: Promise<boolean>;
  private planning = false;
  private newerOperation?: Promise<void>;

  /** In a new workspace from a build: compares what is really checked out, once the newest code is there, with the
   * build's commit. A commit that can't be read starts nothing. */
  planForNewerCode(createdBranch: boolean, fetched?: Promise<void>): void {
    const { builtCommit, setup, setupScript, checkoutPath } = this.options.workspace;
    if (this.plan || !createdBranch || this.unborn || !builtCommit || !selectRepositorySetup({ setupScript, inlineCommand: setup })) return;
    this.planning = true; this.options.activity();
    this.plan = (async () => {
      await fetched?.catch(() => {});
      const commits = await commandRunner(checkoutPath, this.options.gitEnvironment)("git", ["rev-parse", "HEAD^{commit}", `${builtCommit}^{commit}`],
        { readOnly: true }).then(result => result.stdout.trim().split("\n"), () => []);
      this.newer = commits.length === 2 && commits[0] !== commits[1];
      if (!this.newer) { this.planning = false; this.options.activity(); }
      return this.newer;
    })();
  }

  /** At most once per workspace: only a start that creates the branch plans it, and its status stays. */
  runForNewerCode(): Promise<void> { return this.newerOperation ??= this.runNewer().catch(() => { this.options.onStorageError?.(); }); }

  private async runNewer(): Promise<void> {
    if (!await this.plan) return;
    try {
      if (this.controller.signal.aborted) return;
      const previous = await this.readStatus();
      if (previous?.builtCommit) return;
      this.selection = this.chosen;
      // The start has just fetched the files of Git LFS.
      this.lfs = false; this.noop = false;
      this.bootstrap = operationEnvironment.getStore();
      this.running = true;
      await this.execute(undefined, { startedAt: Math.max(Date.now(), previous ? Date.parse(previous.startedAt) + 1 : 0),
        record: { builtCommit: this.options.workspace.builtCommit }, onRealDisk: true, admitted: () => { this.planning = false; } });
    } finally { this.planning = false; this.running = false; this.options.activity(); }
  }

  private async untilRealDisk(): Promise<void> {
    const { signal } = this.controller;
    if (signal.aborted) return;
    let stop!: () => void;
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    signal.addEventListener("abort", stop, { once: true });
    try { await Promise.race([this.options.homeOnRealDisk?.(), stopped]); }
    finally { signal.removeEventListener("abort", stop); }
  }

  get agentCommand(): string | undefined {
    if (this.unborn) return;
    const selection = this.selection ?? this.chosen;
    return selection?.kind === "script" ? selection.path : selection?.command;
  }

  async agentStatus(): Promise<CloudV2SetupStatus | undefined> {
    if (this.noop) return;
    const prior = this.current ?? await (this.prior ??= this.readStatus());
    return this.liveAgentStatus ?? (prior && !prior.noop && !prior.deferred ? wireStatus(prior, false) : undefined);
  }

  get liveAgentStatus(): CloudV2SetupStatus | undefined {
    const status = this.current;
    if (!status || status.noop || status.deferred) return;
    return wireStatus(status, this.running && status.startedAt === this.activeStartedAt);
  }

  async output(maxLines: number, maxBytes?: number) {
    const saved = await readSetupOutput(this.options.directory, this.options.workspace.id, maxLines, maxBytes).catch(() => undefined);
    return saved && { ...saved, lines: saved.lines.map(line => this.options.application?.text(line) ?? line) };
  }
  private running = false;
  get busy(): boolean { return this.running || this.planning || !!this.admission; }

  private readonly cancel = () => { this.controller.abort(); };
  constructor(private readonly options: SetupOptions) {
    this.unborn = !!options.unborn;
    options.signal?.addEventListener("abort", this.cancel, { once: true });
    if (options.signal?.aborted) this.cancel();
  }

  private selection: RepositorySetupSelection | null = null;
  private lfs = false;
  private noop = false;
  private noopRecorded = false;
  private deferredStart?: Promise<void>;
  private deferredRequest?: { operation: OperationEnvironment | undefined };

  /** Whether this workspace has a setup to run (a selected script or command, or Git LFS). A workspace without one has
   * no setup admission, so its restore marker is cleared by the restored history delivery instead. */
  selected(): boolean {
    return !this.unborn && (
      !!this.chosen ||
      usesGitLfs(this.options.workspace.checkoutPath));
  }

  start(createdBranch: boolean): void {
    this.queued = false;
    if (this.startupOperation || this.manualOperation || this.controller.signal.aborted) return;
    // The control plane can clone a checkout and restore its branch before this worker boots.
    const cloneMarker = join(this.options.workspace.checkoutPath, ".git", "zeros-setup-required");
    if (!createdBranch && !existsSync(cloneMarker)) return;
    this.bootstrap = operationEnvironment.getStore();
    if (!this.unborn) {
      this.selection = this.options.workspace.builtCommit ? null : this.chosen;
      this.lfs = usesGitLfs(this.options.workspace.checkoutPath);
    }
    this.noop = !this.selection && !this.lfs;
    if (this.noop && !this.options.recordNoop && !this.unborn) {
      // A later configuration should not turn this completed no-op into setup on wake.
      try { rmSync(cloneMarker, { force: true }); }
      catch { this.options.onStorageError?.(); }
      void this.startRunOnCreate();
      return;
    }
    this.running = true; this.options.activity();
    this.startupOperation = (this.noop ? this.recordNoop().then(() => this.startRunOnCreate()) : this.execute())
      .finally(() => { this.running = false; this.options.activity(); });
  }

  // The prior startedAt is both a precondition and the retry key. Persist it
  // with the new attempt before running anything, so a lost reply survives a wake.
  async rerun(expected: unknown, guard?: RerunGuard) {
    if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0)
      throw new WorkspaceError("VALIDATION_FAILED", "Choose a previous setup run.");
    if (this.admission?.expected === expected) return this.admission.reply;
    if (this.currentRerun?.expected === expected) return { startedAt: this.currentRerun.startedAt };
    if (this.busy) throw setupBusy();
    const reply = this.admitRerun(expected, guard);
    this.admission = { expected, reply };
    try { return await reply; }
    finally { this.admission = undefined; }
  }

  private async admitRerun(expected: number, guard?: RerunGuard) {
    const previous = await this.readStatus();
    const prior = previous && wireStatus(previous, false);
    if (previous?.rerunOf === expected && prior) return { startedAt: prior.startedAt };
    // The startup sequence can reach this repository during the disk read.
    // A deferred check can only start a run for a saved deferred record.
    if (this.running || (previous?.deferred && this.deferredStart)) throw setupBusy();
    if (!prior || previous?.deferred || prior.startedAt !== expected)
      throw new WorkspaceError("SETUP_CHANGED", "Setup changed. Refresh it before running again.");
    if (this.reportsClosed || this.options.signal?.aborted || !this.selected())
      throw new WorkspaceError("SETUP_UNAVAILABLE", "This repository has no setup available to run again.");
    guard?.check();
    this.selection = this.chosen;
    this.lfs = usesGitLfs(this.options.workspace.checkoutPath);
    this.noop = false;
    this.bootstrap = operationEnvironment.getStore();
    this.controller = new AbortController();
    const unsubscribe = guard?.onRevoke(this.cancel);
    const startedAt = Math.max(Date.now(), expected + 1);
    this.running = true;
    this.options.activity();
    const ready = new Promise<boolean>(resolve => {
      this.manualOperation = this.execute(undefined, { startedAt, record: { rerunOf: expected, ...(previous.builtCommit && { builtCommit: previous.builtCommit }) }, admitted: () => {
        this.currentRerun = { expected, startedAt };
        resolve(true);
      } }).finally(() => {
        unsubscribe?.();
        this.running = false;
        this.options.activity();
        if (this.currentRerun?.startedAt !== startedAt) resolve(false);
      });
    });
    this.bootstrap?.holdLeaseUntil?.(this.done());
    if (!await ready) throw new WorkspaceError("SETUP_UNAVAILABLE", "Setup could not be saved. Refresh it before trying again.");
    return { startedAt };
  }

  /** Resume a setup skipped solely because this checkout started unborn. */
  startDeferred(): Promise<void> {
    this.deferredRequest = { operation: operationEnvironment.getStore() };
    this.deferredStart ??= (async () => {
      try {
        // A newer HEAD can arrive while Git is still checking the previous one.
        while (this.deferredRequest) {
          const { operation } = this.deferredRequest;
          this.deferredRequest = undefined;
          await this.resumeDeferred(operation);
        }
      } finally { this.deferredStart = undefined; }
    })();
    return this.deferredStart;
  }

  private async resumeDeferred(operation: OperationEnvironment | undefined): Promise<void> {
    await this.startupDone();
    if (this.manualOperation || this.controller.signal.aborted || !(await this.readStatus())?.deferred) return;
    const run = commandRunner(this.options.workspace.checkoutPath, this.options.gitEnvironment);
    const head = await run("git", ["rev-parse", "--verify", "HEAD^{commit}"], { readOnly: true })
      .then(result => result.stdout.trim(), () => null);
    if (!head || this.controller.signal.aborted) return;
    this.selection = this.chosen;
    if (this.selection?.kind === "script") {
      const entry = await run("git", ["--no-replace-objects", "--literal-pathspecs", "ls-tree", "-z", head, "--", this.selection.path],
        { readOnly: true, timeout: 5_000, maxBuffer: 4096 }).catch(() => null);
      if (!entry?.stdout || this.controller.signal.aborted) return;
    }
    this.lfs = usesGitLfs(this.options.workspace.checkoutPath);
    if (!this.selection && !this.lfs) return;
    this.unborn = false;
    this.noop = false;
    this.bootstrap = operation;
    this.running = true; this.options.activity();
    // Read the script from the commit we checked even if HEAD moves during admission.
    this.startupOperation = this.execute(head).finally(() => { this.running = false; this.options.activity(); });
  }

  /** Startup and its bootstrap lease never wait for a later writer's manual attempt. */
  startupDone(): Promise<void> { return this.startupOperation?.catch(() => {}) ?? Promise.resolve(); }

  done(): Promise<void> { return this.manualOperation?.catch(() => {}) ?? this.startupDone(); }

  /** After start(): how this workspace's setup ended. `noop` is a confirmed no-op (nothing selected, no LFS); a file a
   * hard stop left running reads as interrupted; no readable status is `unknown`. */
  async outcome(): Promise<"succeeded" | "noop" | "failed" | "interrupted" | "unknown"> {
    await this.done();
    if (this.noop) return !this.options.recordNoop || this.noopRecorded ? "noop" : "unknown";
    const status = await this.readStatus();
    if (!status) return "unknown";
    return status.state === "running" ? "interrupted" : status.state;
  }

  /** What the Setup tab shows. A run a hard stop interrupted reads as stopped; it has no result. */
  async info(options: { statusOnly?: boolean; omitLog?: boolean } = {}): Promise<SetupInfo> {
    const status = await this.readStatus();
    const selection = this.unborn ? null : this.chosen;
    const state = this.running ? "running" : !status ? null
      : status.state === "succeeded" ? "passed" : status.state === "failed" ? "failed" : "stopped";
    const saved = options.statusOnly || options.omitLog ? { log: "", truncated: false }
      : await readSetupLog(this.options.directory, this.options.workspace.id);
    return { hasCommand: this.selected(), command: selection?.kind === "script" ? selection.path : selection?.command ?? null,
      state, ...saved };
  }

  private environment(): NodeJS.ProcessEnv {
    // Activated: the bootstrap lease's person and context (team sharing); none otherwise.
    const operation = this.bootstrap;
    return operation ? workerChildEnvironment(undefined, mergeGitEnvironment(this.options.gitEnvironment, operation.git), this.options.application?.variables, operation.zeros)
      : workerChildEnvironment(undefined, this.options.gitEnvironment, this.options.application?.variables);
  }
  private bootstrap?: OperationEnvironment;

  /** After each hello: the status file as the control plane should see it.
   * No file (setup never ran) reports nothing. */
  reportCurrent(): Promise<void> { return this.enqueueReport(() => this.readStatus()); }

  private reports = Promise.resolve();
  private reportsClosed = false;
  /** One chain, each read taken in turn, so an older read never lands after a newer report. */
  private enqueueReport(read: () => SetupStatus | undefined | Promise<SetupStatus | undefined>): Promise<void> {
    if (!this.options.report) return Promise.resolve();
    this.reports = this.reports.then(async () => {
      const status = await read();
      const wire = status && wireStatus(status, this.running && status.startedAt === this.activeStartedAt);
      if (wire) await this.sendReport(wire);
    }).catch(() => {});
    return this.reports;
  }
  private async sendReport(status: CloudV2SetupStatus): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try { await this.options.report!(status); return; }
      catch (error) {
        const code = (error as { status?: unknown } | null)?.status;
        const refused = typeof code === "number" && code >= 400 && code < 500 && code !== 408 && code !== 429;
        if (refused || attempt >= 2 || this.reportsClosed) return;
        await new Promise<void>(resolve => { const timer = setTimeout(resolve, 1_000 * 5 ** attempt); timer.unref?.(); });
      }
    }
  }
  private async readStatus(): Promise<SetupStatus | undefined> {
    const path = join(this.options.directory, "workspace-setup", `${this.options.workspace.id}.json`);
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { return await this.readStatusFile(file); } finally { await file.close(); }
    } catch { return undefined; }
  }

  private async readStatusFile(file: FileHandle): Promise<SetupStatus | undefined> {
    try {
      if ((await file.stat()).size > 64 * 1024) return undefined;
      const value = JSON.parse(await readFile(file, "utf8")) as SetupStatus;
      if (!value || typeof value !== "object" || value.workspaceId !== this.options.workspace.id) return undefined;
      this.newer ||= !!value.builtCommit;
      return value;
    } catch { return undefined; }
  }

  async dispose(): Promise<void> {
    // An in-flight report may finish; nothing retries after dispose, and the next hello reports the file.
    this.reportsClosed = true;
    this.cancel(); this.options.signal?.removeEventListener("abort", this.cancel);
    await this.admission?.reply.catch(() => {});
    await this.deferredStart;
    await Promise.all([this.startupOperation, this.manualOperation, this.newerOperation]);
  }

  private async startRunOnCreate(): Promise<void> {
    if (this.controller.signal.aborted) return;
    await this.options.startRunOnCreate?.().catch(() => {});
  }

  /** A recovery's control plane also holds turns. Persist its no-op proof so
   * a lost report can be replayed after the local turn hold is removed. */
  private async recordNoop(): Promise<void> {
    const directory = join(this.options.directory, "workspace-setup");
    let file: FileHandle | undefined;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try { file = await open(join(directory, `${this.options.workspace.id}.json`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      if (file) {
        const now = new Date().toISOString();
        await this.persist(file, { workspaceId: this.options.workspace.id, state: "succeeded", startedAt: now, finishedAt: now, exitCode: 0, noop: true,
          ...(this.unborn ? { deferred: true } : {}) });
      }
      const status = await this.readStatus();
      if (!status || wireStatus(status, false)?.state !== "succeeded") return;
      for (const path of [directory, this.options.directory]) {
        const parent = await open(path, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      }
      await this.options.onAdmitted?.("noop");
      this.noopRecorded = true;
      void this.reportCurrent();
    } catch { this.options.onStorageError?.(); }
    finally { await file?.close(); }
  }

  private async execute(deferredHead?: string, again?: Again): Promise<void> {
    const { workspace } = this.options;
    const deferred = deferredHead !== undefined;
    const directory = join(this.options.directory, "workspace-setup");
    const statusPath = join(directory, `${workspace.id}.json`);
    let staging: string | undefined;
    let statusFile: FileHandle | undefined, log: FileHandle | undefined, snapshot: FileHandle | undefined, source: RepositorySetupSource | undefined;
    let writes = Promise.resolve(), bytes = 0, received = 0, truncated = false;
    const application = this.options.application ?? new ApplicationEnvironment();
    const writeOutput = (text: string) => {
      if (bytes >= MAX_LOG_BYTES) return;
      const bounded = Buffer.from(text).subarray(0, MAX_LOG_BYTES - bytes); bytes += bounded.length;
      writes = writes.then(async () => { await log!.write(bounded); }).catch(() => { this.options.onStorageError?.(); });
    };
    let output = application.stream(writeOutput);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        const path = again ? `${statusPath}.${randomUUID()}` : statusPath;
        statusFile = await open(path, deferred
          ? constants.O_RDWR | constants.O_NOFOLLOW
          : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        if (again) staging = path;
        if (deferred && !(await this.readStatusFile(statusFile))?.deferred) return;
      }
      catch (error) {
        if (!again && (error as NodeJS.ErrnoException).code === "EEXIST") { await this.options.onAdmitted?.("setup"); return; }
        throw error;
      }
      const status: SetupStatus = { workspaceId: workspace.id, state: "running", startedAt: new Date(again?.startedAt ?? Date.now()).toISOString(), ...again?.record };
      this.activeStartedAt = status.startedAt;
      this.current = status;
      await this.persist(statusFile, status);
      if (staging) {
        // Replace the old admission without an absent-file window in which startup could claim it.
        await rename(staging, statusPath);
        staging = undefined;
        for (const suffix of ["log", "script"]) await rm(join(directory, `${workspace.id}.${suffix}`), { force: true });
      }
      // The restore marker can be removed only after both the admission file
      // and its directory entries are durable.
      for (const path of [directory, this.options.directory]) {
        const parent = await open(path, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      }
      if (!again) await this.options.onAdmitted?.("setup");
      void this.enqueueReport(() => ({ ...status }));
      if (again?.onRealDisk) {
        again.admitted();
        await this.untilRealDisk();
        // A file that was open before stays in the folder that the real one replaced.
        await statusFile.close(); statusFile = undefined;
        const path = `${statusPath}.${randomUUID()}`;
        statusFile = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        staging = path;
        await this.persist(statusFile, status);
        await rename(staging, statusPath);
        staging = undefined;
      }
      // Keep descriptors throughout execution: a checkout cannot redirect an
      // already admitted status/log write by replacing its pathname.
      log = await open(join(directory, `${workspace.id}.log`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      again?.admitted();
      let code: number | null = null, failed = false, timedOut = false;
      if (!this.controller.signal.aborted) {
        try { await this.options.beforeRun?.(); }
        catch (error) {
          if (!again) throw error;
          failed = true;
        }
      }
      if (!failed && !this.controller.signal.aborted) {
        const deadline = setTimeout(() => {
          if (this.controller.signal.aborted) return;
          timedOut = true; this.controller.abort();
        }, SETUP_TIMEOUT_MS);
        deadline.unref();
        try {
          if (this.selection?.kind === "script") {
            source = await RepositorySetupSource.read(workspace.checkoutPath, this.selection.path, this.options.gitEnvironment,
              this.controller.signal, deferredHead);
            source.assertCurrent();
            // Bash syntax errors can quote the source line even without tracing.
            const body = source.bytes.toString("utf8");
            output = application.stream(writeOutput, [body, ...body.split(/\r?\n/).map(line => line.trim())]);
            snapshot = await open(join(directory, `${workspace.id}.script`), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            await snapshot.writeFile(source.bytes); await snapshot.sync();
            const parent = await open(directory, "r");
            try { await parent.sync(); } finally { await parent.close(); }
            status.source = { path: source.path, commit: source.commit, blob: source.blob };
            await this.persist(statusFile, status);
          }
          const command = source ? "source /dev/fd/3" : this.selection?.kind === "command" ? this.selection.command : "";
          const script = this.lfs ? `${GIT_LFS_SETUP_STEP}${command ? `\n${command}` : ""}` : command;
          const args = ["-lc", `${SETUP_INSTALL_PATHS}\n${script}`, ...(source ? [join(workspace.checkoutPath, source.path)] : [])];
          if (this.controller.signal.aborted) throw new RepositorySetupError();
          source?.assertCurrent();
          code = await (this.options.runner ?? runSetup)("bash", args, {
            cwd: source?.cwd ?? workspace.checkoutPath, env: this.environment(), signal: this.controller.signal,
            ...(snapshot ? { scriptFd: snapshot.fd } : {}),
            output: chunk => {
              if (chunk.length > MAX_LOG_BYTES - received) truncated = true;
              if (received >= MAX_LOG_BYTES) return;
              const bounded = chunk.subarray(0, MAX_LOG_BYTES - received); received += bounded.length;
              output.push(bounded);
            },
          });
        } catch (error) { failed = true; if (error instanceof RepositorySetupError) status.reason = error.reason; }
        finally { clearTimeout(deadline); }
      }
      output.end(truncated); await writes;
      status.state = timedOut ? "failed" : this.controller.signal.aborted ? "interrupted" : !failed && code === 0 ? "succeeded" : "failed";
      status.finishedAt = new Date(Math.max(Date.now(), again?.startedAt ?? 0)).toISOString(); status.exitCode = timedOut ? null : code;
      if (timedOut) status.reason = "timed_out";
      await this.persist(statusFile, status);
      void this.enqueueReport(() => ({ ...status }));
      if (!again && status.state === "succeeded" && workspace.behavior?.auto_run_after_setup && !this.controller.signal.aborted)
        await this.options.startRun?.();
      if (!again && status.state === "succeeded") await this.startRunOnCreate();
    } catch { this.options.onStorageError?.(); }
    finally {
      if (staging) await rm(staging, { force: true }).catch(() => {});
      await writes; await source?.close().catch(() => {}); await snapshot?.close().catch(() => {}); await log?.close().catch(() => {}); await statusFile?.close().catch(() => {});
    }
  }

  private async persist(file: FileHandle, status: SetupStatus): Promise<void> {
    const body = Buffer.from(`${JSON.stringify(status)}\n`);
    await file.write(body, 0, body.length, 0); await file.truncate(body.length); await file.sync();
  }
}

/** The file's view as the control plane sees it. A run the file still calls
 * running, while none runs here, ended with its VM: interrupted. */
function wireStatus(status: SetupStatus, running: boolean): CloudV2SetupStatus | undefined {
  const startedAt = Date.parse(status.startedAt), finishedAt = status.finishedAt ? Date.parse(status.finishedAt) : undefined;
  const parsed = CloudV2SetupStatusSchema.safeParse({
    state: status.state === "running" && !running ? "interrupted" : status.state, startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(typeof status.exitCode === "number" ? { exitCode: status.exitCode } : {}),
    ...(status.reason ? { reason: status.reason } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}
