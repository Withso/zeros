import { randomUUID } from "node:crypto";
import { TerminalLimitError, WORKSPACE_TERMINALS, type TerminalChange, type TerminalQuery } from "../../../shared/remote-terminal-contract";

export interface IsolatedPty {
  ready?: Promise<void>;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal: string): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: () => void): void;
}
export type IsolatedShell = (directory: string, size: { cols: number; rows: number }, authorized: () => boolean) => IsolatedPty;
export interface HostTerminalScope {
  fullTerminal?: true;
  /** Whose closed space it opens in. */
  space?: string;
  controllerId: string;
  grantEpoch: number;
  workspaceId: string;
  bindingGeneration: number;
}
const unavailable = () => new Error("terminal-unavailable");
const owner = (s: HostTerminalScope) => JSON.stringify([s.controllerId, s.grantEpoch, s.workspaceId, s.bindingGeneration]);
const HOST_TERMINALS = 32;
// Keep work over nights and weekends, but a lost device must eventually free its slots and let the computer update.
const DEVICE_AWAY_MS = 7 * 24 * 60 * 60_000;
const LIMIT = 256 * 1024;

interface Active {
  controllerId: string;
  awayUntil: number;
  ready: boolean;
  pty: IsolatedPty;
  owner: string;
  output: string;
  next: number;
  live(): boolean;
  close(): void;
}

function forgetBefore(session: Active, position: number) {
  if (position > session.next) throw unavailable();
  const start = session.next - session.output.length;
  const shown = Math.max(0, position - start);
  session.output = stillShown(session.output.slice(0, shown)) + session.output.slice(shown);
}

/** What a cleared terminal goes on showing: the line its cursor is on, or a
 * full-screen program, in the modes set before it. */
function stillShown(output: string): string {
  const last = (end: "h" | "l") => Math.max(...[47, 1047, 1049].map(mode => output.lastIndexOf(`\x1b[?${mode}${end}`)));
  const at = last("h") > last("l") ? last("h") : output.lastIndexOf("\n") + 1;
  const modes = new Map<string, string>();
  // eslint-disable-next-line no-control-regex -- terminal modes are escape sequences
  for (const [set, mode] of output.slice(0, at).matchAll(/\x1b\[\?([\d;]+)[hl]/g)) {
    modes.delete(mode);
    modes.set(mode, set);
  }
  return [...modes.values()].join("") + output.slice(at);
}

/** The process lifetime belongs to a single grant and binding. Output is
 * bounded in memory, never broadcast or written to the operation journal. */
export class HostTerminals {
  private readonly connected = new Set<string>();
  private readonly sessions = new Map<string, Active>();
  /** Each shell's folder until its process exits, closed or not. */
  private readonly running = new Map<Promise<void>, { directory: string; space: boolean; controllerId: string; owner: string }>();
  private stopped = false;
  constructor(private readonly spawn?: IsolatedShell) {}

  get hasIsolatedShell() { return !!this.spawn; }

  connectionChanged(controllerId: string, connected: boolean) {
    if (connected) this.connected.add(controllerId);
    else this.connected.delete(controllerId);
    const now = performance.now();
    for (const session of this.sessions.values()) {
      if (session.controllerId !== controllerId) continue;
      if (now >= session.awayUntil) session.close();
      else session.awayUntil = connected ? Infinity : now + DEVICE_AWAY_MS;
    }
  }

  recheck() {
    for (const session of this.sessions.values()) session.live();
  }

  /**
   * `options.spawn` starts something other than this registry's shell (a
   * provider's sign-in), `lifetimeMs` limits that sign-in, and `exited`
   * runs once its process has.
   */
  async open(scope: HostTerminalScope, directory: string, size: { cols: number; rows: number }, authorized: () => boolean,
    options: { spawn?: IsolatedShell; lifetimeMs?: number; exited?: () => void; readyMs?: number } = {}) {
    if (this.stopped || !authorized()) {
      options.exited?.();
      throw unavailable();
    }
    // Count even shells still starting or exiting. Reserve the slot before awaiting readiness.
    const key = owner(scope);
    const here = [...this.running.values()].filter(shell => shell.owner === key).length;
    if (here >= WORKSPACE_TERMINALS || this.running.size >= HOST_TERMINALS) {
      options.exited?.();
      throw new TerminalLimitError(here >= WORKSPACE_TERMINALS ? "workspace-terminal-limit" : "host-terminal-limit");
    }
    const terminalId = randomUUID();
    let pty: IsolatedPty;
    try {
      const spawn = options.spawn ?? this.spawn;
      if (!spawn) throw unavailable();
      pty = spawn(directory, size, authorized);
    } catch {
      options.exited?.();
      throw unavailable();
    }
    let finish!: () => void;
    const ended = new Promise<void>(resolve => { finish = resolve; });
    this.running.set(ended, { directory, owner: key, space: scope.space !== undefined, controllerId: scope.controllerId });
    const deadline = options.lifetimeMs === undefined ? Infinity : performance.now() + options.lifetimeMs;
    const monitor = setInterval(() => session.live(), 1000);
    monitor.unref();
    const forget = () => {
      clearInterval(monitor);
      session.output = "";
      return this.sessions.delete(terminalId);
    };
    const session: Active = {
      // A device can disconnect while the host prepares its checkout, before the shell opens.
      controllerId: scope.controllerId,
      awayUntil: this.connected.has(scope.controllerId) ? Infinity : performance.now() + DEVICE_AWAY_MS,
      ready: false, pty, owner: key, output: "", next: 0,
      live: () => {
        if (!this.sessions.has(terminalId)) return false;
        try {
          if (!this.stopped && performance.now() < Math.min(deadline, session.awayUntil) && authorized()) return true;
        } catch { /* loss of the authority store terminates the shell */ }
        session.close();
        return false;
      },
      close: () => {
        if (!forget()) return;
        try { pty.kill("SIGKILL"); } catch { /* only onExit confirms shutdown */ }
      },
    };
    this.sessions.set(terminalId, session);
    pty.onExit(() => {
      forget();
      this.running.delete(ended);
      finish();
      options.exited?.();
    });
    pty.onData(chunk => {
      if (!session.live()) return;
      session.next += chunk.length;
      session.output = (session.output + chunk).slice(-LIMIT);
    });
    let timeout: NodeJS.Timeout | undefined;
    try {
      if (pty.ready) {
        await Promise.race([pty.ready, ended, new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(unavailable()), options.readyMs ?? 5000);
        })]);
      }
      if (!session.live()) throw unavailable();
      session.ready = true;
      return { terminalId };
    } catch {
      session.close();
      throw unavailable();
    } finally { clearTimeout(timeout); }
  }

  private get(scope: HostTerminalScope, id: string) {
    const session = this.sessions.get(id);
    if (!session?.ready || session.owner !== owner(scope) || !session.live()) throw unavailable();
    return session;
  }

  control(scope: HostTerminalScope, command: Exclude<TerminalChange, { operation: "PTY_CREATE" }>) {
    const { terminalId } = command.params;
    const session = this.get(scope, terminalId);
    switch (command.operation) {
      case "PTY_WRITE":
        if ("clear" in command.params) forgetBefore(session, command.params.clear);
        else session.pty.write(command.params.data);
        break;
      case "PTY_RESIZE": session.pty.resize(command.params.cols, command.params.rows); break;
      case "PTY_KILL": session.close(); break;
    }
    return { terminalId };
  }

  list(scope: HostTerminalScope, query: TerminalQuery) {
    if (!("terminalId" in query)) {
      const terminals = [];
      for (const [terminalId, session] of this.sessions) {
        if (session.ready && session.owner === owner(scope) && session.live()) terminals.push({ terminalId });
      }
      return { terminals };
    }
    const { terminalId, after = 0 } = query;
    const session = this.get(scope, terminalId);
    if (after > session.next) throw unavailable();
    const start = session.next - session.output.length;
    const offset = Math.max(start, after);
    const output = session.output.slice(offset - start, offset - start + 32_768);
    return { terminalId, output, next: offset + output.length, gap: after < start };
  }

  /** This registry holds the terminal, open or still exiting. */
  has(terminalId: string): boolean {
    return this.sessions.has(terminalId);
  }

  /** A shell started in this folder has not exited yet. `outsideOnly`: one that isn't in a closed space. */
  usesDirectory(directory: string, outsideOnly = false): boolean {
    return [...this.running.values()].some(shell => shell.directory === directory && !(outsideOnly && shell.space));
  }

  /** The devices whose shells run in this folder. */
  controllersIn(directory: string): string[] {
    return [...new Set([...this.running.values()].filter(shell => shell.directory === directory).map(shell => shell.controllerId))];
  }

  get activeForUpdate(): boolean {
    return this.running.size > 0;
  }

  async stop() {
    this.stopped = true;
    for (const session of this.sessions.values()) session.close();
    if (!this.running.size) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(this.running.keys()),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unavailable()), 5000); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}
