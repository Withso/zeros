import { randomUUID } from "node:crypto";
import { IDLE_TERMINAL_LINE, TERMINAL_BUFFER, TERMINAL_PAGE, TerminalLimitError, WORKSPACE_TERMINALS, type TerminalChange, type TerminalQuery } from "../../../shared/remote-terminal-contract";

export interface IsolatedPty {
  ready?: Promise<void>;
  pause?(): void;
  resume?(): void;
  idle?(): Promise<boolean>;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal: string): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: () => void): void;
}
export type IsolatedShell = (directory: string, size: { cols: number; rows: number }, authorized: () => boolean) => IsolatedPty;
export interface HostTerminalScope {
  /** Settles when a paced output page leaves the host. */
  answer?: Promise<void>;
  accountId?: string;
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
const QUIET = 10 * 60_000;
const IDLE_LIMIT = 4 * 60 * 60_000;
const LOOK_MS = 30_000;
const person = (s: HostTerminalScope) => s.accountId ? "account:" + s.accountId : "device:" + s.controllerId;

const READER_MS = 5_000;
interface Reader { after: number; next: number; until: number }

/** Each window asks from the end of its last answer. Match those positions
 * independently, even for two windows using the same connection. */
class Readers {
  private windows: Reader[] = [];
  private timer?: NodeJS.Timeout;
  private paused = false;
  constructor(private readonly pty: IsolatedPty, private readonly position: () => number) {}

  read(after: number, next: number, answer?: Promise<void>) {
    const index = this.windows.findIndex(w => w.next === after && w.until !== Infinity);
    if (index >= 0) this.windows.splice(index, 1);
    if (this.windows.length >= 32) this.windows.shift();
    const reader = { after, next, until: answer ? Infinity : performance.now() + READER_MS };
    this.windows.push(reader);
    this.update();
    if (answer) void answer.then(() => {
      if (!this.windows.includes(reader)) return;
      reader.until = performance.now() + READER_MS;
      this.update();
    });
  }

  release() {
    this.windows = [];
    this.update();
  }

  update() {
    if (!this.windows.length && !this.paused) return;
    clearTimeout(this.timer);
    const now = performance.now();
    this.windows = this.windows.filter(w => w.until > now);
    const behind = this.position() - Math.min(...this.windows.map(w => w.after));
    if (!this.paused && behind >= 128 * 1024 && this.pty.pause && this.pty.resume) {
      this.paused = true;
      this.pty.pause();
    }
    if (!this.paused) return;
    if (behind < 64 * 1024) {
      this.paused = false;
      this.pty.resume?.();
      return;
    }
    const until = Math.min(...this.windows.map(w => w.until));
    if (Number.isFinite(until)) this.timer = setTimeout(() => this.update(), Math.ceil(until - now)).unref();
  }
}

interface Closed { owner: string; person: string; next: number; until: number }

interface Active {
  person: string;
  ended: Promise<void>;
  activity: number;
  checked: number;
  checking?: Promise<boolean>;
  controllerId: string;
  awayUntil: number;
  ready: boolean;
  pty: IsolatedPty;
  readers: Readers;
  owner: string;
  output: string;
  next: number;
  live(): boolean;
  close(idle?: boolean): void;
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
  private readonly sessions = new Map<string, Active | Closed>();
  private readonly replacing = new Map<string, Promise<void> | undefined>();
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
      if (!("pty" in session) || session.controllerId !== controllerId) continue;
      if (!connected) session.readers.release();
      if (now >= session.awayUntil) session.close();
      else session.awayUntil = connected ? Infinity : now + DEVICE_AWAY_MS;
    }
  }

  recheck() {
    for (const session of this.sessions.values()) if ("pty" in session) session.live();
  }

  private inspect(session: Active): Promise<boolean> {
    if (!session.ready || !session.pty.idle || performance.now() - session.activity < QUIET) return Promise.resolve(false);
    const activity = session.activity;
    return session.checking ??= session.pty.idle().catch(() => false).then(idle => {
      if (!session.live() || activity !== session.activity) return false;
      if (!idle) session.activity = performance.now();
      else session.checked = performance.now();
      return idle;
    }).finally(() => { session.checking = undefined; });
  }

  private workspaceFull(scope: HostTerminalScope) {
    const key = owner(scope);
    return [...this.running.values()].filter(shell => shell.owner === key).length >= WORKSPACE_TERMINALS;
  }

  private hostFull() {
    // A synchronous exit can free a slot before the waiting open resumes.
    let used = this.running.size;
    for (const exit of this.replacing.values()) if (exit && !this.running.has(exit)) used++;
    return used >= HOST_TERMINALS;
  }

  private async makeRoom(scope: HostTerminalScope, allowed: () => boolean) {
    const who = person(scope);
    let timer: NodeJS.Timeout | undefined;
    try {
      const candidates = [...this.sessions.values()].filter((s): s is Active =>
        "pty" in s && s.person === who);
      const quiet = await Promise.all(candidates.map(s => this.inspect(s)));
      // The other window may already have freed a place during the process check.
      const here = this.workspaceFull(scope), now = performance.now();
      if (!here && !this.hostFull()) return;
      const oldest = candidates.filter((s, i) => quiet[i] && s.live() && now - s.activity >= QUIET &&
        s.checked >= s.activity && (!here || s.owner === owner(scope)))
        .sort((a, b) => a.activity - b.activity)[0];
      if (!oldest || !allowed()) return;
      this.replacing.set(who, oldest.ended);
      oldest.close(true);
      await Promise.race([oldest.ended, new Promise<void>(done => { timer = setTimeout(done, 3_000); })]);
    } finally { clearTimeout(timer); }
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
    const who = person(scope);
    if (options.lifetimeMs === undefined && !this.replacing.has(who) && (this.workspaceFull(scope) || this.hostFull())) {
      this.replacing.set(who, undefined);
      try { await this.makeRoom(scope, authorized); }
      finally { this.replacing.delete(who); }
      if (this.stopped || !authorized()) throw unavailable();
    }
    const full = this.workspaceFull(scope);
    if (full || this.hostFull()) {
      options.exited?.();
      throw new TerminalLimitError(full ? "workspace-terminal-limit" : "host-terminal-limit");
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
    const monitor = setInterval(() => {
      if (!session.live() || !session.pty.idle || !session.ready) return;
      const now = performance.now(), age = now - session.activity;
      if (age >= QUIET && !session.checking && (age >= IDLE_LIMIT || now - session.checked >= LOOK_MS)) {
        void this.inspect(session).then(idle => {
          if (idle && performance.now() - session.activity >= IDLE_LIMIT && session.live()) session.close(true);
        });
      }
    }, 1000);
    monitor.unref();
    const forget = () => {
      clearInterval(monitor);
      session.readers.release();
      session.output = "";
      return this.sessions.get(terminalId) === session && this.sessions.delete(terminalId);
    };
    const session: Active = {
      // A device can disconnect while the host prepares its checkout, before the shell opens.
      controllerId: scope.controllerId,
      awayUntil: this.connected.has(scope.controllerId) ? Infinity : performance.now() + DEVICE_AWAY_MS,
      person: who, ended, activity: performance.now(), checked: -Infinity,
      readers: new Readers(pty, () => session.next),
      ready: false, pty, owner: key, output: "", next: 0,
      live: () => {
        if (this.sessions.get(terminalId) !== session) return false;
        try {
          if (!this.stopped && performance.now() < Math.min(deadline, session.awayUntil) && authorized()) return true;
        } catch { /* loss of the authority store terminates the shell */ }
        session.close();
        return false;
      },
      close: idle => {
        if (!forget()) return;
        if (idle) {
          // Keep only a final position for each reader, never the shell or its scrollback.
          const now = performance.now();
          this.sessions.set(terminalId, { owner: key, person: who, next: session.next, until: now + DEVICE_AWAY_MS });
          const closed: string[] = [];
          for (const [id, entry] of this.sessions) {
            if (!("until" in entry)) continue;
            if (entry.until <= now) this.sessions.delete(id);
            else if (entry.person === who) closed.push(id);
          }
          if (closed.length > HOST_TERMINALS) this.sessions.delete(closed[0]!);
        }
        try { pty.kill("SIGKILL"); } catch { /* only onExit confirms shutdown */ }
      },
    };
    this.sessions.set(terminalId, session);
    // Startup scripts can fill the buffer before the opening window gets the id.
    if (this.connected.has(scope.controllerId)) session.readers.read(0, 0);
    pty.onExit(() => {
      forget();
      this.running.delete(ended);
      finish();
      options.exited?.();
    });
    pty.onData(chunk => {
      if (!session.live()) return;
      if (chunk) session.activity = performance.now();
      session.next += chunk.length;
      session.output = (session.output + chunk).slice(-TERMINAL_BUFFER);
      session.readers.update();
    });
    let timeout: NodeJS.Timeout | undefined;
    try {
      if (pty.ready) {
        await Promise.race([pty.ready, ended, new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(unavailable()), options.readyMs ?? 5000);
        })]);
      }
      if (!session.live()) throw unavailable();
      session.activity = performance.now();
      session.ready = true;
      return { terminalId };
    } catch {
      session.close();
      throw unavailable();
    } finally { clearTimeout(timeout); }
  }

  private get(scope: HostTerminalScope, id: string) {
    const session = this.sessions.get(id);
    if (!session || !("pty" in session) || !session.ready || session.owner !== owner(scope) || !session.live()) throw unavailable();
    return session;
  }

  control(scope: HostTerminalScope, command: Exclude<TerminalChange, { operation: "PTY_CREATE" }>) {
    const { terminalId } = command.params;
    const session = this.get(scope, terminalId);
    switch (command.operation) {
      case "PTY_WRITE":
        if ("clear" in command.params) forgetBefore(session, command.params.clear);
        else {
          session.activity = performance.now();
          session.pty.write(command.params.data);
        }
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
        if ("pty" in session && session.ready && session.owner === owner(scope) && session.live()) terminals.push({ terminalId });
      }
      return { terminals };
    }
    const { terminalId, after = 0 } = query;
    const closed = this.sessions.get(terminalId);
    if (closed && "until" in closed) {
      if (closed.owner !== owner(scope) || performance.now() >= closed.until || after > closed.next) throw unavailable();
      return { terminalId, output: IDLE_TERMINAL_LINE, next: closed.next + IDLE_TERMINAL_LINE.length, gap: after < closed.next };
    }
    const session = this.get(scope, terminalId);
    if (after > session.next) throw unavailable();
    const start = session.next - session.output.length;
    const offset = Math.max(start, after);
    const output = session.output.slice(offset - start, offset - start + TERMINAL_PAGE);
    session.readers.read(offset, offset + output.length, scope.answer);
    return { terminalId, output, next: offset + output.length, gap: after < start };
  }

  /** This registry holds the terminal, open or still exiting. */
  has(terminalId: string): boolean {
    const entry = this.sessions.get(terminalId);
    return !!entry && "pty" in entry;
  }

  /** A shell started in this folder has not exited yet. `outsideOnly`: one that isn't in a closed space. */
  usesDirectory(directory: string, outsideOnly = false): boolean {
    return [...this.running.values()].some(shell => shell.directory === directory && !(outsideOnly && shell.space));
  }

  /** The devices whose shells run in this folder. */
  controllersIn(directory: string): string[] {
    return [...new Set([...this.running.values()].filter(shell => shell.directory === directory).map(shell => shell.controllerId))];
  }

  get activeForUpdate(): boolean { return this.updateCount > 0; }

  get updateCount(): number {
    const now = performance.now();
    let idle = 0;
    for (const s of this.sessions.values())
      if ("pty" in s && !s.checking && s.checked >= s.activity && now - s.activity >= QUIET && now - s.checked < 2 * LOOK_MS) idle++;
    return Math.max(0, this.running.size - idle);
  }

  async stop() {
    this.stopped = true;
    for (const session of this.sessions.values()) if ("pty" in session) session.close();
    this.sessions.clear();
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
