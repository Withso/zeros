import { existsSync } from "node:fs";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { filterRunActionsForPlatform, normalizeRunPlatform, runActionOneShot } from "@zeros/protocol/run-actions";
import { REMOTE_SCRIPT_READS, type REMOTE_SCRIPT_FAILURES } from "@zeros/protocol/remote-scripts";
import { SpaceUnavailable, type HostSpaces } from "./spaces";
import { HostExecutionBoundary } from "../agents/containment/host-boundary";
import { resolveMcpServers } from "../agents/mcp-registry";
import { buildRepositoryScriptLaunch } from "../pty/shell-setup";
import { repositoryScriptEnv, resolveSetupCommand } from "../git/setup-hooks";
import { getWorkspaceMeta, recordSetupStart, SETUP_RESTORE_KEY, setWorkspaceMeta } from "../git/state";
import { resolveRepoScript, resolveRunActions } from "../settings/repo-scripts";
import type { HostSessionTripwire } from "./agent-sessions";
import type { HostGithubCommands } from "./github-commands";
import { WORKLOAD_OOM_SCORE, workloadGroup } from "./linux-groups";
import { ScriptLog } from "./script-log";
import { hostSupervisorScript } from "./supervisor-path";

export class ScriptFailure extends Error {
  constructor(readonly code: keyof typeof REMOTE_SCRIPT_FAILURES | "access-changed") { super(code); }
}

export interface ScriptScope {
  native: string;
  generation: number;
  cwd: string;
  account: string;
  owner: boolean;
  /** It runs in this person's closed space, not on the computer itself. */
  space?: true;
  current(): boolean;
  launch(): boolean;
}

const saved = z.strictObject({ operationId: z.uuid(), state: z.enum(["running", "stopped", "finished", "passed", "failed"]) });
type State = z.infer<typeof saved>["state"];
type Run = {
  scope: ScriptScope;
  operationId: string;
  actionId?: string;
  label?: { name: string; oneShot: boolean };
  /** Ends every process of it. */
  finish(): Promise<unknown>;
  stopping: boolean;
  log: ScriptLog;
  done: Promise<void>;
};

function meta(scope: ScriptScope, actionId?: string) {
  return JSON.stringify(["host-script", scope.generation, actionId]);
}
const actions = (cwd: string) => filterRunActionsForPlatform(resolveRunActions(cwd), normalizeRunPlatform(process.platform));
const maxActions = 128;
/** The slot of the repository's archive script. No action's id has a control character. */
const ARCHIVE = "\0archive";
const setup = (cwd: string) => resolveSetupCommand({ repoRoot: cwd, inlineCommand: resolveRepoScript(cwd, "setup") });
const canStop = (scope: ScriptScope, run: Run) => scope.owner || run.scope.account === scope.account;

export class HostScripts {
  private readonly running = new Map<string, Run>();
  private readonly logs = new Map<string, ScriptLog>();
  private readonly timer = setInterval(() => this.recheck(), 1000);
  private readonly boundary = new HostExecutionBoundary({ supervisorScript: hostSupervisorScript(), supervisorRuntime: process.execPath,
    linuxOomScoreAdj: WORKLOAD_OOM_SCORE, linuxGroup: () => workloadGroup("script") });
  private closed = false;
  /** `git` and `gh` on a person's own computer, for what runs outside a space. */
  github: Pick<HostGithubCommands, "script"> | null = null;

  constructor(private readonly detector: HostSessionTripwire, private readonly spaces?: HostSpaces) { this.timer.unref(); }

  get busy() { return this.running.size > 0; }

  inWorkspace(native: string) {
    return [...this.running.values()].some(run => run.scope.native === native);
  }

  /** One runs there on the computer itself. */
  outsideIn(native: string) {
    return [...this.running.values()].some(run => run.scope.native === native && !run.scope.space);
  }

  /** Whose scripts run there. */
  accountsIn(native: string): string[] {
    return [...new Set([...this.running.values()].filter(run => run.scope.native === native).map(run => run.scope.account))];
  }

  private active(scope: ScriptScope, actionId?: string) {
    return this.running.get(JSON.stringify([scope.native, meta(scope, actionId)]));
  }

  offersSetup(scope: ScriptScope, id: string) {
    return getWorkspaceMeta(scope.native, SETUP_RESTORE_KEY) === id &&
      !!resolveRepoScript(scope.cwd, "setup") && scope.current() && scope.launch();
  }

  private latest(scope: ScriptScope, actionId?: string) {
    const active = this.active(scope, actionId);
    if (active) return { operationId: active.operationId, state: "running", mayStop: !active.stopping && canStop(scope, active) };
    if (!actionId && getWorkspaceMeta(scope.native, SETUP_RESTORE_KEY)) return null;
    const value = getWorkspaceMeta(scope.native, meta(scope, actionId));
    if (!value) return null;
    const { operationId, state } = saved.parse(JSON.parse(value));
    // Only this boot owns live supervisors. A previous boot's receipt is never a restart request.
    return { operationId, state: state === "running" ? "stopped" : state, mayStop: false };
  }

  async read(scope: ScriptScope, operation: keyof typeof REMOTE_SCRIPT_READS,
    params: { includeRestore?: true; operationId?: string; cursor?: number; actionId?: string; statusOnly?: boolean; omitLog?: boolean }) {
    const { cwd } = scope;
    if (!scope.current()) return null;
    if (operation === "mcp.gateway.status") return { running: false, servers: [] };
    if (operation === "mcp.resolveComposed") {
      const { servers, gatewayBackends } = resolveMcpServers();
      return { servers: [...servers, ...gatewayBackends].filter(server => !this.detector.scan(server.name))
        .map(({ name, transport }) => ({ name, transport: transport ?? "http" })) };
    }
    if (operation === "workspace.runInfo") {
      return { actions: this.available(scope).map(row => ({ ...row, latest: this.latest(scope, row.actionId) })) };
    }
    const hasCommand = operation === "workspace.setupInfo" && !!await setup(cwd);
    if (!scope.current()) return null;
    const latest = this.latest(scope, params.actionId);
    if (params.operationId && params.operationId !== latest?.operationId) return null;
    const log = latest && (this.active(scope, params.actionId)?.log ?? this.logs.get(JSON.stringify([scope.native, meta(scope, params.actionId)])));
    const output = log && log.operationId === latest?.operationId && scope.launch() ? log.page(params.cursor ?? 0) : null;
    if (operation === "workspace.runLog") return output;
    if (params.operationId && !output) return null;
    const setupRestoreId = params.includeRestore && !latest && hasCommand && resolveRepoScript(cwd, "setup") &&
      getWorkspaceMeta(scope.native, SETUP_RESTORE_KEY);
    return { hasCommand, latest, ...(setupRestoreId && { setupRestoreId }), ...(!params.statusOnly && !params.omitLog && output && { output }) };
  }

  private available(scope: ScriptScope) {
    const choices = new Map<string, { actionId: string; name: string; oneShot: boolean }>();
    // Editing settings cannot push a running action's Stop beyond the reply limit.
    for (const run of this.running.values()) {
      if (run.actionId && run.label && this.active(scope, run.actionId) === run)
        choices.set(run.actionId, { actionId: run.actionId, ...run.label });
    }
    for (const action of actions(scope.cwd)) {
      if (choices.size === maxActions) break;
      if (choices.has(action.id) || this.detector.scan(action.name) || this.detector.scan(action.id)) continue;
      const item = { actionId: action.id, name: action.name, oneShot: runActionOneShot(action) };
      if (REMOTE_SCRIPT_READS["workspace.runInfo"].result.safeParse({ actions: [{ ...item, latest: null }] }).success)
        choices.set(action.id, item);
    }
    return [...choices.values()];
  }

  /** Runs the repository's archive script to its end, at most this long. True once it passed. */
  async archive(scope: ScriptScope, operationId: string, { command, timeoutMs }: { command: string; timeoutMs: number }): Promise<boolean> {
    await this.start(scope, operationId, ARCHIVE, command);
    const run = this.active(scope, ARCHIVE);
    if (run) {
      const timer = setTimeout(() => void this.end(run).catch(() => {}), timeoutMs);
      try { await run.done; } finally { clearTimeout(timer); }
    }
    const last = this.latest(scope, ARCHIVE);
    return last?.operationId === operationId && last.state === "finished";
  }

  /** Nothing here waits for an archive script when the host stops. */
  endArchives(): void { for (const run of this.running.values()) if (run.actionId === ARCHIVE) void this.end(run).catch(() => {}); }

  async startRestored(scope: ScriptScope, operationId: string, id: string) {
    try {
      return await this.start(scope, operationId, undefined, undefined, id);
    } catch (error) {
      // Admission can fail before a run exists to save its own outcome.
      if (!this.closed && this.offersSetup(scope, id) && !this.active(scope))
        recordSetupStart(scope.native, () => setWorkspaceMeta(scope.native, meta(scope), JSON.stringify({ operationId, state: "failed" })));
      throw error;
    }
  }

  /** `given`: a command that is neither the setup nor an action. */
  async start(scope: ScriptScope, operationId: string, actionId?: string, given?: string, setupRestoreId?: string) {
    const { native, cwd } = scope;
    const valid = () => !this.closed && scope.current() && scope.launch();
    if (!valid()) throw new ScriptFailure("access-changed");
    const stale = () => setupRestoreId && !this.offersSetup(scope, setupRestoreId);
    if (this.active(scope, actionId) || stale()) return { alreadyRunning: true };
    const now = async () => given ?? (actionId ? actions(cwd).find(row => row.id === actionId)?.command : await setup(cwd));
    const command = await now();
    if (!command) throw new ScriptFailure("script-not-configured");

    if (!valid()) throw new ScriptFailure("access-changed");
    if (stale()) return { alreadyRunning: true };
    if (scope.space) return this.startInSpace(scope, operationId, command, valid, actionId, given !== undefined);
    this.detector.refresh(true);
    await this.detector.settled?.();
    if (!valid()) throw new ScriptFailure("access-changed");
    const own = await repositoryScriptEnv({ ZEROS_WORKSPACE_ID: native, ZEROS_WORKTREE_PATH: cwd });
    const { shell, args } = buildRepositoryScriptLaunch(command, false, true);
    // Windows ends a script with everything it started only through this small program (windows-terminal.cs).
    const [program, ...before] = process.platform === "win32" ? [join(__dirname, "terminal.exe"), "--script", shell] : [shell];
    if (![program, shell].every(file => existsSync(file))) throw new ScriptFailure("script-dependency-missing");
    const boundary = await this.boundary.prepare({ executionId: randomUUID(), actor: "repo-code-task", cwd, workspaceRoot: cwd })
      .catch(() => { throw new ScriptFailure("script-dependency-missing"); });
    const key = JSON.stringify([native, meta(scope, actionId)]);
    let started = false;
    try {
      if (!valid()) throw new ScriptFailure("access-changed");
      if (this.running.has(key)) return { alreadyRunning: true };
      const listed = given === undefined && actionId, label = listed ? this.available(scope).find(item => item.actionId === actionId) : undefined;
      if (listed && (!label || await now() !== command)) throw new ScriptFailure("script-not-configured");
      if (await now() !== command || !valid()) throw new ScriptFailure("access-changed");
      if (this.running.has(key) || stale()) return { alreadyRunning: true };
      const log = new ScriptLog(operationId, this.detector);
      const run: Run = { scope, operationId, actionId, label, log, finish: () => boundary.stopAndProve(), stopping: false, done: Promise.resolve() };
      // Claim synchronously through spawn. Another controller preparing the same action must check again here.
      this.running.set(key, run);
      try {
        this.save(run, "running");
        const child = await boundary.spawn({ command: program, args: [...before, ...args], cwd, env: this.github?.script(own) ?? own });
        started = true;
        child.stdin?.end();
        const drained = [child.stdout, child.stderr].map(pipe => {
          if (!pipe) return;
          pipe.setEncoding("utf8").on("data", data => log.push(data));
          return finished(pipe).catch(() => {});
        });
        run.done = child.wait().then(async exit => {
          await boundary.stopAndProve();
          await Promise.all(drained);
          this.over(key, run, exit.code);
        });
        void run.done.catch(() => {});
        return { alreadyRunning: false, operationId };
      } catch {
        this.running.delete(key);
        this.save(run, "failed");
        throw new ScriptFailure("script-dependency-missing");
      }
    } finally {
      if (!started) await boundary.stopAndProve();
    }
  }

  private over(key: string, run: Run, code: number | null) {
    run.log.finish();
    this.logs.set(key, run.log);
    if (this.logs.size > 64) this.logs.delete(this.logs.keys().next().value!);
    this.running.delete(key);
    this.save(run, run.stopping ? "stopped" : code !== 0 ? "failed" : run.actionId ? "finished" : "passed");
  }

  /** The command, its environment and its shell are the space's: nothing of the computer's own goes in with it. */
  private async startInSpace(scope: ScriptScope, operationId: string, command: string, valid: () => boolean, actionId?: string, given?: boolean) {
    const { native, cwd, account } = scope, key = JSON.stringify([native, meta(scope, actionId)]);
    const label = actionId && !given ? this.available(scope).find(item => item.actionId === actionId) : undefined;
    if (!this.spaces || (actionId && !given && !label)) throw new ScriptFailure("script-not-configured");
    if (this.running.has(key)) return { alreadyRunning: true };
    const log = new ScriptLog(operationId, this.detector);
    let stop: (() => void) | undefined;
    const run: Run = { scope, operationId, actionId, label, log, stopping: false, done: Promise.resolve(), finish: async () => { stop?.(); } };
    this.running.set(key, run);
    try {
      this.save(run, "running");
      const job = await this.spaces.command(native, account, cwd, command, text => log.push(text), () => valid() && !run.stopping);
      stop = job.stop;
      if (run.stopping) stop();
      run.done = job.over.then(code => this.over(key, run, code));
      void run.done.catch(() => {});
      return { alreadyRunning: false, operationId };
    } catch (error) {
      if (error instanceof SpaceUnavailable) log.push(error.message + "\n");
      this.over(key, run, 1);
      if (error instanceof SpaceUnavailable) return { alreadyRunning: false, operationId };
      throw new ScriptFailure("access-changed");
    }
  }

  private save(run: Run, state: State) {
    const write = () => setWorkspaceMeta(run.scope.native, meta(run.scope, run.actionId), JSON.stringify({ operationId: run.operationId, state }));
    if (!run.actionId && state === "running") recordSetupStart(run.scope.native, write);
    else write();
  }

  private async end(run: Run) {
    run.stopping = true;
    await run.finish();
    await run.done;
  }

  async stop(scope: ScriptScope, operationId: string, actionId?: string) {
    const run = this.active(scope, actionId);
    if (!run || run.operationId !== operationId) return { operationId, stopped: false };
    if (!canStop(scope, run)) throw new ScriptFailure("script-not-owned");
    if (!scope.current()) throw new ScriptFailure("access-changed");
    await this.end(run);
    return { operationId, stopped: true };
  }

  recheck() {
    if (this.running.size) this.detector.refresh();
    for (const run of this.running.values()) {
      try {
        if (run.scope.current() && run.scope.launch()) continue;
      } catch { /* No proof of access. */ }
      void this.end(run).catch(() => {});
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    // What ends from here on was stopped, however it ends.
    for (const run of this.running.values()) run.stopping = true;
    await Promise.all([...this.running.values()].map(run => this.end(run)));
    this.logs.clear();
  }
}
