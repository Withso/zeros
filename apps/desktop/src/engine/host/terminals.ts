import { randomUUID } from "node:crypto";
import type { TerminalChange, TerminalQuery } from "../../../shared/remote-terminal-contract";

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
const LIMIT = 256 * 1024;

interface Active {
  ready: boolean;
  pty: IsolatedPty;
  owner: string;
  output: string;
  next: number;
  live(): boolean;
  close(): void;
}

/** The process lifetime belongs to a single grant and binding. Output is
 * bounded in memory, never broadcast or written to the operation journal. */
export class HostTerminals {
  private readonly sessions = new Map<string, Active>();
  private readonly draining = new Set<Promise<void>>();
  /** Each shell's folder until its process exits, closed or not. */
  private readonly running = new Map<Promise<void>, { directory: string; space: boolean; controllerId: string }>();
  private stopped = false;
  constructor(private readonly spawn?: IsolatedShell) {}

  get hasIsolatedShell() { return !!this.spawn; }

  recheck() {
    for (const session of this.sessions.values()) session.live();
  }

  /**
   * `options.spawn` starts something other than this registry's shell (a
   * provider's sign-in), `lifetimeMs` shortens its 30 minutes, and `exited`
   * runs once its process has.
   */
  async open(scope: HostTerminalScope, directory: string, size: { cols: number; rows: number }, authorized: () => boolean,
    options: { spawn?: IsolatedShell; lifetimeMs?: number; exited?: () => void; readyMs?: number } = {}) {
    if (this.stopped || this.draining.size >= 4 || !authorized()) {
      options.exited?.();
      throw unavailable();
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
    this.draining.add(ended);
    this.running.set(ended, { directory, space: scope.space !== undefined, controllerId: scope.controllerId });
    const deadline = performance.now() + Math.min(options.lifetimeMs ?? 30 * 60_000, 30 * 60_000);
    const monitor = setInterval(() => session.live(), 1000);
    monitor.unref();
    const forget = () => {
      clearInterval(monitor);
      session.output = "";
      return this.sessions.delete(terminalId);
    };
    const session: Active = {
      ready: false, pty, owner: owner(scope), output: "", next: 0,
      live: () => {
        if (!this.sessions.has(terminalId)) return false;
        try {
          if (!this.stopped && performance.now() < deadline && authorized()) return true;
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
      this.draining.delete(ended);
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
      case "PTY_WRITE": session.pty.write(command.params.data); break;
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
    return this.running.size > 0 || this.draining.size > 0 || this.sessions.size > 0;
  }

  async stop() {
    this.stopped = true;
    for (const session of this.sessions.values()) session.close();
    if (!this.draining.size) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(this.draining),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(unavailable()), 5000); }),
      ]);
    } finally { clearTimeout(timer); }
  }
}
