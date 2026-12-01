import { createHash, randomUUID } from "node:crypto";
import { isRunSessionId, runActionOneShot, runSessionId, type RunAction } from "@zeros/protocol/run-actions";
import { mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createMessage, type BridgeMessage, type PtyCreateMessage, type PtySpawnFailure, type PtyTerminalInfo } from "@zeros/protocol/messages";
import type { AppClient } from "../agents";
import { RECENT_ACTIVITY_MS, WORKSPACE_IDLE_KEEP_AWAKE_MS } from "../activity";
import { workerChildEnvironment, mergeGitEnvironment } from "../drivers/shared/agent-environment";
import { CheckedFiles, descriptorPath } from "../workspace/checked-files";
import type { WorkspaceScope } from "../workspace/scope";
import { TerminalMirror } from "./mirror";
import { TERMINAL_PROCESS_TAG, TerminalProcessActivity, type TerminalProcessScope } from "./process-activity";
import { ClosedFailure, closedFailure, failingAs, failureLine } from "../sharing/closed-failure";

export interface TerminalProcess {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  pause(): void;
  resume(): void;
  onData(callback: (data: string) => void): { dispose(): void };
  onExit(callback: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
}
/** Team sharing (activated): who a client is, and the terminal lease a shell runs from. */
export interface TerminalPeople {
  /** The client's control-plane-authored person; a client without one opens nothing. */
  of(client: AppClient): string | undefined;
  lease(client: AppClient, terminalId: string, requestId: string): Promise<{ contextId: string; userId: string; git: Readonly<Record<string, string>>;
    zeros: Readonly<Record<string, string>>; application?: Readonly<Record<string, string>> }>;
  /** Called once when the context ends (revoked, refused, expired). */
  ended(contextId: string, listener: () => void): () => void;
  /** The shell is gone: the context's receipt. */
  retire(contextId: string): Promise<void>;
}
/** Why a shell could not start (closed class and code). */
class TerminalSpawnError extends ClosedFailure<PtySpawnFailure> {}
const as = <T>(failure: PtySpawnFailure, work: () => T | Promise<T>): Promise<T> => failingAs(failure, work);

export interface TerminalSpawnOptions { shell: string; args: string[]; cwd: string; cols: number; rows: number; env: NodeJS.ProcessEnv }
interface Options {
  spawn?: (options: TerminalSpawnOptions) => Promise<TerminalProcess>;
  mirror?: (cols: number, rows: number) => TerminalMirror;
  environment?: NodeJS.ProcessEnv;
  gitEnvironment?: NodeJS.ProcessEnv;
  currentGitEnvironment?(): NodeJS.ProcessEnv;
  applicationEnvironment?: Readonly<Record<string, string>>;
  currentApplicationEnvironment?: (cwd: string) => Readonly<Record<string, string>>;
  /** Read at each spawn: worker-owned ZEROS_* identity and API variables. */
  zerosEnvironment?: () => Readonly<Record<string, string>>;
  /** Scrubs delivered secrets from screens the worker writes to disk. */
  redact?: (text: string) => string;
  shellArgs?: string[];
  broadcast?: (frame: BridgeMessage) => void | Promise<void>;
  activity?: () => void;
  /** Private directory where restorable shells leave their last screen and
   * directory for the next worker on this disk. Without it nothing is kept. */
  records?: string;
  recordDelayMs?: number;
  /** The shell's live working directory; Linux exposes it under /proc. */
  workingDirectory?: (pid: number) => Promise<string>;
  people?: TerminalPeople;
  /** Worker journal: closed classes and codes only. */
  log?(line: string): void;
}
interface Session extends PtyTerminalInfo {
  action?: RunAction; endedAt?: number;
  native: TerminalProcess; mirror: TerminalMirror; descriptor?: FileHandle;
  cols: number; rows: number; owner?: AppClient;
  subscribers: Set<AppClient>; disposers: Array<{ dispose(): void }>;
  tail: Promise<void>; pendingBytes: number; paused: boolean; removed: boolean;
  attachments: number; hasOutput: boolean; exitPublished: boolean; lastActivityAt: number;
  processActivity: ProcessActivity;
  exit?: { exitCode: number; signal?: number }; retirement?: Promise<void>;
  /** Asked for restore and shared, so its screen and directory are kept. */
  restorable: boolean; restored: boolean; recordTimer?: ReturnType<typeof setTimeout>;
  /** Activated: the opener, the only person who may list, attach, type, resize or close it. */
  userId?: string; contextId?: string;
}
interface ProcessActivity extends TerminalProcessScope { sessionId: string; working: boolean; command?: symbol }
type DetachedProcess = Pick<ProcessActivity, "pid" | "tag" | "sessionId">;
const isDetachedProcess = (value: unknown): value is DetachedProcess => {
  if (!value || typeof value !== "object") return false;
  const process = value as Record<string, unknown>;
  return typeof process.pid === "number" && Number.isSafeInteger(process.pid) && process.pid > 0 &&
    typeof process.tag === "string" && /^[\da-f-]{36}$/.test(process.tag) && typeof process.sessionId === "string";
};
/** What a restorable shell leaves for the next worker on this disk. */
interface TerminalRecord { version: 1; sessionId: string; cwd: string; cols: number; rows: number; screen: string; savedAt: number }
const withoutApi = (values: Readonly<Record<string, string>> = {}): Record<string, string> => {
  const { ZEROS_API_URL: _url, ZEROS_API_TOKEN: _token, ...rest } = values;
  return rest;
};
const RECORD_DELAY_MS = 2_000, RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60_000, RECORD_LIMIT = 64, RECORD_MAX_BYTES = 1024 * 1024;
// Matches the desktop's own line for a shell it had to start again.
const RESTORED_NOTICE = "\r\n\x1b[2m--- Previous terminal session restored. Starting new shell... ---\x1b[0m\r\n";
const isRecord = (value: unknown): value is TerminalRecord => {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.version === 1 && typeof record.sessionId === "string" && typeof record.cwd === "string" && typeof record.screen === "string"
    && [record.cols, record.rows, record.savedAt].every(number => typeof number === "number" && Number.isFinite(number));
};
interface Pending { owner?: AppClient; userId?: string; cancelled: boolean; promise: Promise<Session> }

/** The workspace computer's name in its shells, as the owner chose it:
 * zeros@<number>-<the workspace's own repository names>. The number is stable
 * per workspace; names are reduced to characters safe inside a prompt. */
export function terminalName(workspaceId: string, repositories: readonly string[]): string {
  const number = 1000 + Number.parseInt(workspaceId.replace(/-/g, "").slice(0, 8), 16) % 9000;
  const names = repositories.map(repository => (repository.split("/").pop() ?? "").toLowerCase()
    .replace(/[^a-z0-9._]+/g, "-").replace(/^[-.]+|[-.]+$/g, "")).filter(Boolean);
  return `zeros@${Number.isFinite(number) ? number : 1000}-${names.join("+") || "workspace"}`;
}

/** Keep the ready hook in its own array slot so assigning a custom
 * PROMPT_COMMAND updates slot zero without losing activity tracking. */
const setupPrompt = (name: string): string => {
  const ready = "case \\$PS1 in *'133;A'*) ;; *) builtin printf '\\033]133;A\\007';; esac";
  return `PS1='\\[\\e]133;A\\a\\]\\[\\e[32m\\]${name}\\[\\e[0m\\]:\\[\\e[34m\\]\\w\\[\\e[0m\\]\\$ '; PS0+=$'\\e]133;C\\a'; PROMPT_COMMAND=("" "${ready}")`;
};

const dim = (value: number | undefined, fallback: number): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(500, Math.max(2, Math.floor(value))) : fallback;
const nativeSpawn = async ({ shell, args, cwd, cols, rows, env }: TerminalSpawnOptions): Promise<TerminalProcess> => {
  const pty = await import("node-pty");
  // node-pty sets PWD to the spawn cwd, so env passes the shell its own.
  const [file, argv] = env.PWD ? ["/usr/bin/env", [`PWD=${env.PWD}`, shell, ...args]] : [shell, args];
  return pty.spawn(file, argv, { cwd, cols, rows, env, name: "xterm-256color" });
};

/** Shared shells survive app disconnects. Each shell has a serialized screen
 * and subscription queue so replay and live bytes never overlap on reattach. */
const TERMINAL_OUTPUT_MAX_BYTES = 256 * 1024;
const PROCESS_CHECK_MS = 15_000;

export class Terminals {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, Pending>();
  private readonly retiredClients = new WeakSet<AppClient>();
  private readonly retiring = new Set<Promise<void>>();
  private readonly files: CheckedFiles;
  private readonly terminalProcesses = new TerminalProcessActivity();
  private readonly trackedProcesses = new Set<ProcessActivity>();
  private sampling?: Promise<void>;
  private processCheckTimer?: ReturnType<typeof setTimeout>;
  private processCheckFailedAt?: number;
  private lastPersonActivityAt = -Infinity;
  private disposed = false;
  constructor(private readonly scope: WorkspaceScope, private readonly options: Options = {}) {
    this.files = new CheckedFiles(scope);
    if (options.records) void this.pruneRecords(options.records);
  }

  get busy(): boolean {
    const now = Date.now();
    return [...this.pending.keys()].some(id => this.withinKeepAwakeWindow(id, now)) ||
      [...this.sessions.values()].some(session => this.withinKeepAwakeWindow(session.sessionId, now) &&
        !session.exit && now - session.lastActivityAt < RECENT_ACTIVITY_MS) ||
      (this.processCheckFailedAt === undefined || now - this.processCheckFailedAt < PROCESS_CHECK_MS) &&
      [...this.trackedProcesses].some(process => this.withinKeepAwakeWindow(process.sessionId, now) &&
        (process.working || !process.closed && process.command !== undefined));
  }
  get runtimeBusy(): boolean { return this.pending.size > 0 || this.retiring.size > 0 || [...this.sessions.values()].some(session => !session.exit || session.pendingBytes > 0 || session.attachments > 0); }

  personActivity(at = Date.now()): void {
    at = Math.min(at, Date.now());
    if (at <= this.lastPersonActivityAt) return;
    this.lastPersonActivityAt = at;
    this.signalActivity();
  }

  private withinKeepAwakeWindow(sessionId: string, now = Date.now()): boolean {
    return !isRunSessionId(sessionId) && now - this.lastPersonActivityAt < WORKSPACE_IDLE_KEEP_AWAKE_MS;
  }

  sampleCommandActivity(): Promise<void> | undefined {
    if (this.sampling) return this.sampling;
    if (this.disposed) return;
    const tracked = [...this.trackedProcesses].filter(process => this.withinKeepAwakeWindow(process.sessionId));
    if (!tracked.length) return;
    const snapshot = tracked.map(process => ({ ...process }));
    this.sampling = this.terminalProcesses.sample(snapshot).then(({ working, foreground }) => {
      this.processCheckFailedAt = undefined;
      for (const [i, process] of tracked.entries()) {
        if (process.closed !== snapshot[i].closed) continue;
        process.working = working.has(process.tag);
        if (process.closed && !process.working) this.trackedProcesses.delete(process);
        if (!process.working && foreground.has(process.pid) && process.command === snapshot[i].command) process.command = undefined;
      }
    }, () => {
      if (this.processCheckFailedAt === undefined) {
        this.processCheckFailedAt = Date.now();
        this.options.log?.("terminal process activity: process list unavailable");
      }
    }).finally(() => { this.sampling = undefined; this.armProcessCheck(); });
    return this.sampling;
  }

  private signalActivity(): void {
    this.options.activity?.();
    this.armProcessCheck();
  }

  private armProcessCheck(): void {
    if (this.disposed || this.processCheckTimer || !this.trackedProcesses.size || !this.busy) return;
    const now = Date.now();
    let delay = PROCESS_CHECK_MS;
    for (const process of this.trackedProcesses) {
      if (this.withinKeepAwakeWindow(process.sessionId, now)) {
        delay = Math.min(delay, this.lastPersonActivityAt + WORKSPACE_IDLE_KEEP_AWAKE_MS - now);
        break;
      }
    }
    for (const session of this.sessions.values()) {
      if (session.exit || !this.withinKeepAwakeWindow(session.sessionId, now)) continue;
      const remaining = session.lastActivityAt + RECENT_ACTIVITY_MS - now;
      if (remaining > 0) delay = Math.min(delay, remaining);
    }
    this.processCheckTimer = setTimeout(() => {
      this.processCheckTimer = undefined;
      void Promise.resolve(this.sampleCommandActivity()).then(() => this.signalActivity());
    }, delay);
    this.processCheckTimer.unref?.();
  }

  async handle(client: AppClient, frame: BridgeMessage): Promise<void> {
    if (this.disposed || this.retiredClients.has(client)) return;
    switch (frame.type) {
      case "PTY_CREATE": {
        try { await this.create(client, frame); }
        catch (error) {
          const failure = closedFailure<PtySpawnFailure>("io_error", error);
          this.options.log?.(failureLine("terminal spawn", failure));
          if (!this.retiredClients.has(client)) await client.send(createMessage({ type: "PTY_EXIT", source: "engine", sessionId: frame.sessionId, exitCode: 1, signal: null, reason: "spawn-failed", failure: failure.failure }));
        }
        return;
      }
      case "PTY_LIST": {
        let terminals: PtyTerminalInfo[] = [];
        try {
          this.scope.assertId(frame.workspaceId);
          const person = this.options.people?.of(client);
          terminals = [...this.sessions.values()].filter(session => !session.owner && !session.removed && (!this.options.people || session.userId === person)).map(({ sessionId, workspaceId, cwd, createdAt, exit }) => ({ sessionId, workspaceId, cwd, createdAt, ...(exit ? { exited: true } : {}) }));
        } catch { /* A foreign workspace has no terminals here. */ }
        await client.send(createMessage({ type: "PTY_LIST_RESULT", source: "engine", requestId: frame.id, terminals })); return;
      }
      case "PTY_KILL": {
        const pending = this.pending.get(frame.sessionId);
        if (pending && (!pending.owner || pending.owner === client) && (!this.options.people || pending.userId === this.options.people.of(client))) {
          pending.cancelled = true; await pending.promise.catch(() => {});
        }
        const session = this.access(client, frame.sessionId);
        if (session) await this.retire(session, true);
        return;
      }
      case "PTY_WRITE": {
        const session = this.access(client, frame.sessionId);
        if (session && !session.exit && frame.data) try {
          session.native.write(frame.data);
          if (frame.inputSource !== "auto" && !isRunSessionId(session.sessionId)) this.personActivity();
          this.activity(session);
        } catch { /* Exit owns the final status. */ }
        return;
      }
      case "PTY_RESIZE": {
        const session = this.access(client, frame.sessionId);
        if (session) await this.enqueue(session, async () => { this.resize(session, frame.cols, frame.rows); });
        return;
      }
    }
  }

  /** Read-only agent view: one shared (not client-owned) terminal, by id or
   * the most recently active one. Bounded by the mirror's scrollback. */
  async output(input: { terminalId?: string; maxLines: number; kind?: "terminal" | "run_script"; userId?: string }): Promise<{ terminalId: string; lines: string[]; truncated: boolean } | undefined> {
    // Run scripts are ordinary shared PTYs; the desktop names them by run session id.
    // Activated: an agent sees only its own turn's person's shells.
    const shared = [...this.sessions.values()].filter(session => !session.owner && !session.removed && (!this.options.people || (!!input.userId && session.userId === input.userId)) &&
      (input.kind === undefined || (input.kind === "run_script") === isRunSessionId(session.sessionId)));
    const session = input.terminalId === undefined ? shared.sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]
      : shared.find(candidate => candidate.sessionId === input.terminalId);
    if (!session) return undefined;
    let result = { lines: [] as string[], truncated: false };
    await this.enqueue(session, async () => { result = await session.mirror.lines(input.maxLines, TERMINAL_OUTPUT_MAX_BYTES); });
    const redact = this.options.redact ?? (text => text);
    return { terminalId: session.sessionId, lines: result.lines.map(line => redact(line)), truncated: result.truncated };
  }

  runInfo(client: AppClient, ids: unknown) {
    const actions = Object.fromEntries((Array.isArray(ids) ? ids : []).flatMap(id => {
      const session = typeof id === "string" ? this.access(client, id) : undefined;
      if (!session?.action) return [];
      const oneShot = runActionOneShot(session.action);
      const state = !session.exit ? "running" : !oneShot ? "stopped" : session.exit.exitCode || session.exit.signal ? "failed" : "finished";
      return [[session.action.id, { state, live: !session.exit, oneShot, startedAt: session.createdAt, endedAt: session.endedAt ?? null }]];
    }));
    return { actions };
  }

  /** Every live PTY shell, for the memory watchdog's protected set. */
  shellPids(): Map<number, string> {
    return new Map([...this.sessions.values()].filter(session => !session.exit && !session.removed).map(session => [session.native.pid, session.sessionId]));
  }

  /** Writes a worker line into a shell's screen, as its own output would be. */
  async notice(sessionId: string, text: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.removed) return;
    await this.enqueue(session, async () => {
      session.hasOutput = true; session.mirror.write(text); await session.mirror.flush();
      await this.publish(session, createMessage({ type: "PTY_DATA", source: "engine", sessionId: session.sessionId, data: text }));
    });
  }

  detach(client: AppClient): void {
    this.retiredClients.add(client);
    for (const pending of this.pending.values()) if (pending.owner === client) pending.cancelled = true;
    for (const session of this.sessions.values()) {
      session.subscribers.delete(client);
      if (session.owner === client) void this.retire(session, true);
    }
  }

  async flush(): Promise<void> {
    await Promise.all([...this.pending.values()].map(pending => pending.promise.catch(() => {})));
    await Promise.all([...this.sessions.values()].map(session => session.tail));
    await Promise.all(this.retiring);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.processCheckTimer);
    for (const pending of this.pending.values()) pending.cancelled = true;
    // A stopping VM takes its shells with it. Keep each restorable one's last
    // screen and directory first; the kills below then leave the records alone.
    await Promise.all([...this.sessions.values()].map(session => {
      clearTimeout(session.recordTimer); session.recordTimer = undefined;
      return this.enqueue(session, () => this.saveRecord(session));
    }));
    for (const session of this.sessions.values()) void this.retire(session, true);
    await this.flush();
  }

  private access(client: AppClient, id: string): Session | undefined {
    const session = this.sessions.get(id);
    return session && !session.removed && (!session.owner || session.owner === client) &&
      (!this.options.people || session.userId === this.options.people.of(client)) ? session : undefined;
  }

  /** A creator-only workspace uses its normal shared terminal registry even before a client connects. */
  async startRun(cwd: string, action: RunAction, folder = cwd): Promise<boolean> {
    if (this.options.people || this.disposed) throw new TerminalSpawnError("no_person");
    const sessionId = runSessionId(folder, action.id);
    const existing = this.sessions.get(sessionId);
    const alreadyRunning = !!existing && !existing.exit || this.pending.has(sessionId);
    await this.open(undefined, createMessage({ type: "PTY_CREATE", source: "engine", sessionId, cwd, cols: 80, rows: 24 }), action);
    return alreadyRunning;
  }

  private async open(client: AppClient | undefined, message: PtyCreateMessage, action?: RunAction): Promise<Session> {
    await as("invalid_request", () => {
      this.scope.assertId(message.workspaceId);
      if (message.loginProvider || !message.sessionId || message.sessionId.length > 1024 || message.sessionId.includes("\0")) throw new Error("Invalid terminal request.");
      // Validate a supplied cwd even when an id already refers to a live shell.
      this.scope.path(message.cwd ?? this.scope.root, true);
    });
    const people = this.options.people, userId = client && people?.of(client);
    if (people && !userId) throw new TerminalSpawnError("no_person");
    let session = this.sessions.get(message.sessionId);
    if (session?.owner && session.owner !== client) throw new TerminalSpawnError("private");
    if (session && people && session.userId !== userId) throw new TerminalSpawnError("private");
    if (session?.exit && (action || !session.action)) { await this.retire(session, false); session = undefined; }
    if (!session) {
      let pending = this.pending.get(message.sessionId);
      if (pending?.owner && pending.owner !== client) throw new TerminalSpawnError("private");
      if (pending && people && pending.userId !== userId) throw new TerminalSpawnError("private");
      if (!pending) {
        if (this.busyCount() >= 32) throw new TerminalSpawnError("limit");
        for (const old of this.sessions.values()) {
          if (this.sessions.size + this.pending.size < 64) break;
          if (old.exit) await this.retire(old, false);
        }
        pending = { ...(message.ephemeral ? { owner: client } : {}), ...(userId ? { userId } : {}), cancelled: false, promise: undefined! };
        this.pending.set(message.sessionId, pending);
        if (!isRunSessionId(message.sessionId)) this.personActivity();
        const current = pending;
        pending.promise = this.spawn(message, pending, people ? client : undefined, action).finally(() => {
          if (this.pending.get(message.sessionId) === current) this.pending.delete(message.sessionId);
          this.options.activity?.();
        });
        this.options.activity?.();
      }
      session = await pending.promise;
    }
    return session;
  }

  private async create(client: AppClient, message: PtyCreateMessage): Promise<void> {
    const current = await this.open(client, message);
    await this.enqueue(current, async () => {
      if (current.removed || this.retiredClients.has(client)) return;
      this.resize(current, message.cols, message.rows);
      // A restored shell is new, but its first client gets the saved screen
      // as a reattach, so the desktop repaints it and never relaunches a command.
      const reattached = !!current.action || current.attachments > 0 || current.restored;
      const replay = reattached || current.hasOutput ? await current.mirror.snapshot() : { data: "", bytes: 0, truncated: false };
      if (current.removed || this.retiredClients.has(client)) return;
      await client.send(createMessage({ type: "PTY_CREATED", source: "engine", requestId: message.id, sessionId: current.sessionId,
        pid: current.native.pid, cwd: current.cwd, cols: current.cols, rows: current.rows, reattached,
        replay: replay.data, replayBytes: replay.bytes, replayTruncated: replay.truncated }));
      if (this.retiredClients.has(client)) return;
      current.attachments++; current.subscribers.add(client);
      if (!isRunSessionId(current.sessionId)) this.personActivity();
      if (current.exitPublished && current.exit) await client.send(this.exitFrame(current));
    });
  }

  private async spawn(message: PtyCreateMessage, pending: Pending, opener?: AppClient, action?: RunAction): Promise<Session> {
    // Activated: the opener's lease comes first; its shell is theirs alone and leaves no screen for anyone else to restore.
    const lease = opener ? await as("lease_refused", () => this.options.people!.lease(opener, message.sessionId, message.id)) : undefined;
    if (lease && lease.userId !== pending.userId) { await this.options.people!.retire(lease.contextId).catch(() => {}); throw new TerminalSpawnError("lease_person_mismatch"); }
    try { return await this.start(message, pending, lease, action); }
    catch (error) { if (lease) await this.options.people!.retire(lease.contextId).catch(() => {}); throw error; }
  }

  private async start(message: PtyCreateMessage, pending: Pending, lease?: Awaited<ReturnType<TerminalPeople["lease"]>>, action?: RunAction): Promise<Session> {
    const restorable = message.restore === true && !pending.owner && !!this.options.records && !lease;
    const record = restorable ? await this.readRecord(message.sessionId) : undefined;
    // A client that didn't ask (an older desktop) starts this id over; an
    // earlier sleep's record must not come back after its next one.
    if (!restorable) { const path = this.recordPath(message.sessionId); if (path) await rm(path, { force: true }).catch(() => {}); }
    const descriptor = await as("cwd_unavailable", () => record ? this.files.directory(record.cwd).catch(() => this.files.directory(this.scope.root))
      : this.files.directory(message.cwd ?? this.scope.root));
    let native: TerminalProcess | undefined;
    try {
      const tag = randomUUID();
      const cwd = await as("cwd_unavailable", () => realpath(descriptorPath(descriptor)));
      const cols = dim(message.cols, record?.cols ?? 80), rows = dim(message.rows, record?.rows ?? 24);
      const application = this.options.currentApplicationEnvironment?.(cwd) ?? this.options.applicationEnvironment;
      const git = this.options.currentGitEnvironment?.() ?? this.options.gitEnvironment;
      const environment = await as("environment_invalid", () => lease
        ? workerChildEnvironment(this.options.environment, mergeGitEnvironment(git, lease.git), { ...application, ...lease.application },
          { ...withoutApi(this.options.zerosEnvironment?.()), ...lease.zeros })
        : workerChildEnvironment(this.options.environment, git, application, this.options.zerosEnvironment?.()));
      native = await as("pty_unavailable", () => (this.options.spawn ?? nativeSpawn)({ shell: "/bin/bash", args: action ? ["-lc", action.command] : this.options.shellArgs ?? ["-l"],
        // Keep the descriptor owned by the worker while the native fork chdirs.
        cwd: `/proc/${process.pid}/fd/${descriptor.fd}`, cols, rows,
        // bash keeps an inherited PWD that names its working directory, so the
        // prompt shows the checkout instead of the held descriptor's /proc path.
        env: { ...environment, TERM: "xterm-256color", PWD: cwd, [TERMINAL_PROCESS_TAG]: tag,
          PROMPT_COMMAND: setupPrompt(terminalName(this.scope.workspace.id, [this.scope.workspace.repository])) },
      }));
      await as("cwd_unavailable", () => this.files.assertDescriptor(descriptor));
      const mirror = await this.mirror(cols, rows, record);
      const processActivity = { pid: native.pid, tag, sessionId: message.sessionId, closed: false, working: false } satisfies ProcessActivity;
      const session: Session = { sessionId: message.sessionId, workspaceId: this.scope.workspace.id, cwd, createdAt: Date.now(), cols, rows,
        action, native, descriptor, mirror, processActivity, owner: pending.owner,
        subscribers: new Set(), disposers: [], tail: Promise.resolve(), pendingBytes: 0, paused: false, removed: false,
        attachments: 0, hasOutput: !!record, exitPublished: false, lastActivityAt: Date.now(), restorable, restored: !!record,
        ...(lease ? { userId: lease.userId, contextId: lease.contextId } : {}) };
      session.disposers.push(mirror.onShellActivity(running => {
        session.processActivity.command = running ? Symbol() : undefined;
        this.signalActivity();
      }), native.onData(data => this.data(session, data)), native.onExit(exit => this.exited(session, exit)));
      if (lease) {
        const stop = this.options.people!.ended(lease.contextId, () => { void this.retire(session, true); });
        session.disposers.push({ dispose: stop });
      }
      this.sessions.set(session.sessionId, session);
      this.trackedProcesses.add(processActivity);
      if (pending.cancelled || this.disposed) { await this.retire(session, true); return session; }
      if (!session.owner) this.changed(!!session.action);
      this.signalActivity();
      this.scheduleRecord(session);
      return session;
    } catch (error) {
      try { native?.kill(); } catch { /* Already gone. */ }
      await descriptor.close(); throw error;
    }
  }

  private data(session: Session, data: string): void {
    if (session.removed || session.exit || !data) return;
    this.activity(session); this.scheduleRecord(session);
    const bytes = Buffer.byteLength(data); session.pendingBytes += bytes;
    if (!session.paused && session.pendingBytes >= 256 * 1024) { session.paused = true; try { session.native.pause(); } catch { /* Exit may have won. */ } }
    void this.enqueue(session, async () => {
      try {
        // Bytes accepted before exit still belong before PTY_EXIT, including
        // one-shot shells whose registry row is already being retired.
        session.hasOutput = true; session.mirror.write(data); await session.mirror.flush();
        await this.publish(session, createMessage({ type: "PTY_DATA", source: "engine", sessionId: session.sessionId, data }));
      } finally {
        session.pendingBytes -= bytes;
        if (session.paused && session.pendingBytes < 128 * 1024 && !session.exit && !session.removed) { session.paused = false; try { session.native.resume(); } catch { /* Exit may have won. */ } }
      }
    });
  }

  private activity(session: Session): void { session.lastActivityAt = Date.now(); this.signalActivity(); }

  private exited(session: Session, exit: { exitCode: number; signal?: number }): void {
    if (session.exit) return;
    session.exit = exit;
    session.endedAt = Date.now();
    session.processActivity.closed = true;
    if (!this.withinKeepAwakeWindow(session.sessionId) && !session.processActivity.working) this.trackedProcesses.delete(session.processActivity);
    const inFlight = this.sampling;
    // Sample after closure, even if another check began before the shell exited.
    void Promise.resolve(inFlight).then(() => this.sampleCommandActivity()).then(() => this.signalActivity());
    // The shell is gone, so is its person's authority here.
    if (session.contextId) void this.options.people?.retire(session.contextId).catch(() => {});
    clearTimeout(session.recordTimer); session.recordTimer = undefined;
    // A shell that ended or was closed is not coming back. Only a stopping
    // worker's kills keep their records.
    if (session.restorable && !this.disposed) void this.enqueue(session, () => this.forgetRecord(session));
    void this.enqueue(session, async () => { session.exitPublished = true; await this.publish(session, this.exitFrame(session)); await this.closeDescriptor(session); });
    if (session.owner) void this.retire(session, false);
    else this.changed(!!session.action);
  }

  private exitFrame(session: Session): BridgeMessage {
    return createMessage({ type: "PTY_EXIT", source: "engine", sessionId: session.sessionId, exitCode: session.exit?.exitCode ?? 0, signal: session.exit?.signal ?? null });
  }
  private resize(session: Session, cols?: number, rows?: number): void {
    const width = dim(cols, session.cols), height = dim(rows, session.rows);
    if (session.cols === width && session.rows === height) return;
    if (!session.exit) try { session.native.resize(width, height); } catch { return; }
    session.cols = width; session.rows = height; session.mirror.resize(width, height);
  }
  private enqueue(session: Session, task: () => Promise<void>): Promise<void> {
    const result = session.tail.then(task); session.tail = result.catch(() => {}); return session.tail;
  }
  private async publish(session: Session, frame: BridgeMessage): Promise<void> {
    await Promise.all([...session.subscribers].filter(client => !this.retiredClients.has(client)).map(client => client.send(frame).catch(() => {})));
  }
  private retire(session: Session, kill: boolean): Promise<void> {
    if (session.retirement) return session.retirement;
    let finished!: () => void;
    const retirement = new Promise<void>(resolve => { finished = resolve; });
    // kill() may synchronously call the native exit handler, which also retires
    // ephemeral sessions. Publish the single cleanup promise before signalling.
    session.retirement = retirement; this.retiring.add(retirement);
    session.removed = true;
    if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
    if (kill && !session.exit) {
      try { session.native.kill(); } catch { /* Exit may have won the race. */ }
      this.exited(session, { exitCode: 0, signal: 15 });
    }
    void session.tail.then(async () => {
      for (const disposable of session.disposers) disposable.dispose();
      session.subscribers.clear(); session.mirror.dispose(); await this.closeDescriptor(session);
    }).catch(() => {}).finally(() => { this.retiring.delete(retirement); finished(); });
    if (!session.owner) this.changed(!!session.action);
    return retirement;
  }
  private async mirror(cols: number, rows: number, record?: TerminalRecord): Promise<TerminalMirror> {
    if (!record) return this.options.mirror?.(cols, rows) ?? new TerminalMirror(cols, rows);
    // Parse the saved screen at the size it was serialized at, then fit it.
    const mirror = this.options.mirror?.(dim(record.cols, cols), dim(record.rows, rows)) ?? new TerminalMirror(dim(record.cols, cols), dim(record.rows, rows));
    mirror.write(record.screen + RESTORED_NOTICE); await mirror.flush(); mirror.resize(cols, rows);
    return mirror;
  }
  private recordPath(sessionId: string): string | undefined {
    return this.options.records && join(this.options.records, `${createHash("sha256").update(sessionId).digest("hex")}.json`);
  }

  async saveDetachedActivity(path: string, handoffId: string): Promise<void> {
    const processes = [...this.trackedProcesses].filter(process => process.closed).map(({ pid, tag, sessionId }) => ({ pid, tag, sessionId }));
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ handoffId, lastPersonActivityAt: this.lastPersonActivityAt, processes }), { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }

  async restoreDetachedActivity(path: string, handoffId: string): Promise<void> {
    try {
      const record = JSON.parse(await readFile(path, "utf8"));
      if (record?.handoffId !== handoffId || !Array.isArray(record.processes)) return;
      if (typeof record.lastPersonActivityAt === "number" && Number.isFinite(record.lastPersonActivityAt))
        this.lastPersonActivityAt = Math.min(record.lastPersonActivityAt, Date.now());
      for (const process of record.processes.filter(isDetachedProcess)) this.trackedProcesses.add({ ...process, closed: true, working: false });
      await this.sampleCommandActivity();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.options.log?.("terminal process activity: handoff read failed");
    }
  }

  private scheduleRecord(session: Session): void {
    if (!session.restorable || session.recordTimer || session.removed || session.exit) return;
    session.recordTimer = setTimeout(() => {
      session.recordTimer = undefined;
      void this.enqueue(session, () => this.saveRecord(session));
    }, this.options.recordDelayMs ?? RECORD_DELAY_MS);
    session.recordTimer.unref?.();
  }
  private async saveRecord(session: Session): Promise<void> {
    const path = this.recordPath(session.sessionId);
    if (!path || !session.restorable || session.removed || session.exit) return;
    // The program that owned an alternate screen or modes dies with the VM.
    const screen = await session.mirror.snapshot(undefined, { restore: true });
    let cwd = session.cwd;
    try { cwd = this.scope.path(await (this.options.workingDirectory ?? (pid => readlink(`/proc/${pid}/cwd`)))(session.native.pid), true); }
    catch { /* Outside the checkout or unreadable: keep where it started. */ }
    if (session.exit && !this.disposed) return;
    const record = (text: string) => JSON.stringify({ version: 1, sessionId: session.sessionId, cwd, cols: session.cols, rows: session.rows,
      screen: text, savedAt: Date.now() } satisfies TerminalRecord);
    // A screen too large to keep still leaves the latest directory, never an older record.
    let body = record(this.options.redact?.(screen.data) ?? screen.data);
    if (Buffer.byteLength(body) > RECORD_MAX_BYTES) body = record("");
    await mkdir(this.options.records!, { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, body, { mode: 0o600, flag: "wx" }); await rename(temporary, path); }
    finally { await rm(temporary, { force: true }); }
  }
  private async forgetRecord(session: Session): Promise<void> {
    const path = this.recordPath(session.sessionId);
    if (path) await rm(path, { force: true });
  }
  private async readRecord(sessionId: string): Promise<TerminalRecord | undefined> {
    const path = this.recordPath(sessionId);
    if (!path) return undefined;
    try {
      const raw = await readFile(path, "utf8");
      const value: unknown = Buffer.byteLength(raw) > RECORD_MAX_BYTES ? undefined : JSON.parse(raw);
      if (isRecord(value) && value.sessionId === sessionId && Date.now() - value.savedAt < RECORD_MAX_AGE_MS) return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    }
    // Unreadable, foreign or stale: the new shell's own record replaces it.
    await rm(path, { force: true }).catch(() => {});
    return undefined;
  }
  /** Records outlive the shells that wrote them only until a client restores
   * them; bound what closed tabs leave behind while the VM slept. */
  private async pruneRecords(directory: string): Promise<void> {
    try {
      const kept: Array<{ path: string; at: number }> = [];
      for (const name of await readdir(directory)) {
        const path = join(directory, name), { mtimeMs } = await stat(path);
        if (/^[0-9a-f]{64}\.json$/.test(name) && Date.now() - mtimeMs < RECORD_MAX_AGE_MS) kept.push({ path, at: mtimeMs });
        else if (!name.endsWith(".tmp") || Date.now() - mtimeMs > 60_000) await rm(path, { force: true });
      }
      for (const old of kept.sort((a, b) => b.at - a.at).slice(RECORD_LIMIT)) await rm(old.path, { force: true });
    } catch { /* No records yet. */ }
  }
  private async closeDescriptor(session: Session): Promise<void> { const descriptor = session.descriptor; session.descriptor = undefined; await descriptor?.close(); }
  private busyCount(): number { return this.pending.size + [...this.sessions.values()].filter(session => !session.exit).length; }
  private changed(run = false): void {
    void Promise.resolve(this.options.broadcast?.(createMessage({ type: "PTY_TERMINALS_CHANGED", source: "engine" }))).catch(() => {});
    if (run) void Promise.resolve(this.options.broadcast?.(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["workspaces"] }))).catch(() => {});
  }
}
