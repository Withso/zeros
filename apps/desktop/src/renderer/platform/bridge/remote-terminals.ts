import { parseRemoteScopedId, parseRemoteWorkspaceKey, remoteScopedId, remoteWorkspaceKey, type RemoteDestination, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { IDLE_TERMINAL_LINE, TERMINAL_BUFFER, TERMINAL_PAGE, TerminalLimitError, isTerminalLimit, terminalResults, type TerminalChange, type TerminalQuery } from "../../../../shared/remote-terminal-contract";
import { notifyRemoteRouter, type RemoteTerminalPort, type RemoteWireRecord } from "./remote-router";
import { RemoteCommands } from "./remote-commands";
import type { RemoteHostAgents, TerminalAgent } from "./remote-host-agents";
import { RemoteRefusedError, remoteUnavailableError, remoteUnsupportedError } from "./remote-unavailable";

type Size = { cols: number; rows: number };
type Change = { ok: boolean; reason?: string; error?: { code: string }; result?: unknown; operationId?: string };
type Page = { terminalId: string; output: string; next: number; gap: boolean };
interface Host {
  host(hostId: string): { name: string } | undefined;
  terminal(key: string, params: TerminalQuery): Promise<Page | { terminals: { terminalId: string }[] }>;
  operate(destination: RemoteDestination, operation: string, params: Record<string, unknown>): Promise<Change>;
  /** What became of a change whose answer got lost. */
  checkStatus(hostId: string, operationId: string): Promise<Change>;
  connected(value: unknown): boolean;
  readonly hostAgents: Pick<RemoteHostAgents, "connected" | "openTerminal" | "write" | "resize" | "cancel" | "output" | "runs">;
}

const WRITE_CHARS = 8192;
const FAST_MS = 50;
const IDLE_MS = 1_000;
/** Without new output for this long, a command is taken to have ended, or to wait. */
const RESTED_MS = 1_000;
/** Between two looks at the workspace: each asks the other computer several things. */
const LOOK_MS = 5_000;
/** The same for a command that goes on printing by itself. */
const PRINTING_LOOK_MS = 15_000;
const FOLLOW_MS = 3_000;
/** The host ends a shell once its controller may no longer use it. */
const ACCESS_ENDED = new Set(["capability-not-granted", "expired", "revoked", "unknown-workspace"]);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

interface Session {
  readonly id: string;
  readonly target: RemoteWorkspaceTarget;
  /** A sign-in on the computer itself, whose target names no workspace. */
  readonly signsIn?: TerminalAgent;
  /** The host's own name for the shell. Undefined before it opens and once it ended. */
  terminalId?: string;
  next: number;
  ended: boolean;
  closed: boolean;
  opening?: Promise<RemoteWireRecord>;
  /** Sent one at a time: two writes in flight could arrive the other way round. */
  waiting: ({ data: string } | { size: Size } | { clear: number })[];
  sending: boolean;
  reading: boolean;
  delay: number;
  timer?: ReturnType<typeof setTimeout>;
  /** When it last printed something the workspace wasn't looked at after. */
  printedAt?: number;
  /** A command was entered since the last look. */
  entered?: boolean;
  lookedAt?: number;
}

const clamp = (value: number, max: number) => Math.min(Math.max(Math.floor(value) || 0, 2), max);
const bounded = ({ cols, rows }: Size): Size => ({ cols: clamp(cols, 500), rows: clamp(rows, 200) });
const nameOf = (terminal: { id: string }) => parseRemoteScopedId(terminal.id)!.id;

/**
 * Shells on paired computers, for the ordinary terminal views. The host names
 * a shell and keeps its latest output, so a view asks for what follows the
 * last it showed, and only while it is shown.
 */
export class RemoteTerminals implements RemoteTerminalPort {
  private readonly sessions = new Map<string, Session>();
  private readonly shown = new Map<string, number>();
  private readonly signIns = new Map<string, { provider: TerminalAgent; failed(error: unknown): void }>();

  private closed = false;
  private readonly commands = new RemoteCommands({
    terminal: (key, params) => this.host.terminal(key, params),
    start: (target, params) => this.startCommand(target, params),
    change: (target, change) => this.change({ target }, change),
    connected: sessionId => this.host.connected(sessionId),
    accessEnded: reason => ACCESS_ENDED.has(reason),
  });

  constructor(private readonly host: Host) {}

  /** Names a sign-in on the computer itself, for a terminal view to open; `failed` hears why it didn't start. Killing it ends the sign-in. */
  signIn(hostId: string, provider: TerminalAgent, failed: (error: unknown) => void): { sessionId: string; cwd: string } {
    const target = { hostId, workspaceId: crypto.randomUUID() }, sessionId = remoteScopedId(target, "sign-in");
    this.signIns.set(sessionId, { provider, failed });
    return { sessionId, cwd: remoteWorkspaceKey(target) };
  }

  isSignIn(sessionId: string): boolean {
    return this.signIns.has(sessionId);
  }

  /** Opens a shell, or shows again the one this session already has. */
  create(sessionId: string, cwd: string, size: Size): Promise<RemoteWireRecord> {
    const target = this.target(sessionId);
    if (cwd !== remoteWorkspaceKey(target) || parseRemoteWorkspaceKey(cwd)?.relativePath !== "") throw remoteUnavailableError();
    let session = this.sessions.get(sessionId);
    if (!session) {
      const signsIn = this.signIns.get(sessionId)?.provider;
      session = { id: sessionId, target, ...(signsIn && { signsIn }), next: 0, ended: false, closed: false, waiting: [], sending: false, reading: false, delay: FAST_MS };
      const name = nameOf(session);
      if (UUID.test(name)) session.terminalId = name;
      this.sessions.set(sessionId, session);
    }
    const opened = session;
    return opened.opening ??= this.open(opened, bounded(size)).catch(error => {
      this.signIns.get(sessionId)?.failed(error);
      throw error;
    }).finally(() => {
      opened.opening = undefined;
      if (opened.closed) return;
      void this.send(opened);
      this.schedule(opened, FAST_MS);
    });
  }

  async command(sessionId: string, cwd: string, size: Size, run?: string): ReturnType<RemoteTerminalPort["command"]> {
    const target = this.target(sessionId);
    if (cwd !== remoteWorkspaceKey(target)) throw remoteUnavailableError();
    return run === undefined ? this.commands.find(sessionId) : this.commands.start(target, bounded(size), run);
  }

  stopCommand(sessionId: string): void {
    this.target(sessionId);
    this.commands.stop(sessionId);
  }

  watchCommand(sessionId: string): () => void {
    return this.commands.watch(sessionId);
  }

  async show(sessionId: string, cwd: string, size: Size): Promise<RemoteWireRecord | null> {
    const target = this.target(sessionId), terminalId = nameOf({ id: sessionId });
    if (this.sessions.has(sessionId)) return this.create(sessionId, cwd, size);
    try {
      await this.change({ target }, { operation: "PTY_CREATE", params: { ...bounded(size), terminalId } });
    } catch (error) {
      if (error instanceof RemoteRefusedError && error.reason === "failed") return null;
      throw error;
    }
    return this.create(sessionId, cwd, size);
  }

  private async open(session: Session, size: Size): Promise<RemoteWireRecord> {
    clearTimeout(session.timer);
    const created = { type: "PTY_CREATED", sessionId: session.id, pid: 0, cwd: remoteWorkspaceKey(session.target), ...size };
    if (session.terminalId) {
      const replay = await this.replay(session);
      if (replay !== null) session.waiting.push({ size });
      // A missing shell can still have a final page. Let the reader report its
      // exit after attachment. Only an explicit restart may create a new shell.
      return { ...created, reattached: true, replay: replay ?? "" };
    }
    session.terminalId = undefined;
    session.waiting = [];
    const { terminalId } = terminalResults.PTY_CREATE.parse(await this.change(session, { operation: "PTY_CREATE", params: size }));
    Object.assign(session, { terminalId, next: 0, ended: false, delay: FAST_MS });
    // Its tab was closed while it opened.
    if (session.closed) void this.end(session, terminalId);
    return created;
  }

  /** All the host still holds, or null once the shell is gone. */
  private async replay(session: Session): Promise<string | null> {
    const terminalId = session.terminalId!;
    try {
      let replay = "", after = 0;
      // Attach after one buffer even if printing never stops. Live reads continue from here.
      for (let i = 0; i < TERMINAL_BUFFER / TERMINAL_PAGE; i++) {
        const page = await this.page(session, terminalId, after);
        // Leave the last page for the normal reader to report the exit after attachment.
        if (page.output === IDLE_TERMINAL_LINE) break;
        replay = page.gap && after > 0 ? page.output : replay + page.output;
        after = page.next;
        if (!page.output) break;
      }
      session.next = after;
      return replay;
    } catch (error) {
      if (await this.gone(session, terminalId)) return null;
      throw error;
    }
  }

  write(sessionId: string, data: string): void {
    const session = this.live(sessionId);
    if (/[\r\n]/.test(data)) Object.assign(session, { printedAt: undefined, entered: true });
    const last = session.waiting.at(-1);
    if (last && "data" in last) last.data += data;
    else session.waiting.push({ data });
    void this.send(session);
  }

  /** The view was cleared: the host forgets what it had shown, so opening it again doesn't bring that back. */
  clear(sessionId: string): void {
    const session = this.live(sessionId);
    if (session.signsIn || session.opening) return;
    session.waiting.push({ clear: session.next });
    void this.send(session);
  }

  resize(sessionId: string, size: Size): void {
    const session = this.live(sessionId);
    if ("size" in (session.waiting.at(-1) ?? {})) session.waiting.pop();
    session.waiting.push({ size: bounded(size) });
    void this.send(session);
  }

  kill(sessionId: string): void {
    this.target(sessionId);
    const session = this.sessions.get(sessionId);
    this.commands.drop(sessionId);
    const name = parseRemoteScopedId(sessionId)!.id;
    const terminalId = session ? session.terminalId : UUID.test(name) ? name : undefined;
    if (session) this.drop(session);
    this.signIns.delete(sessionId);
    if (terminalId) void this.end(session ?? { id: sessionId, target: this.target(sessionId) }, terminalId);
  }

  watch(sessionId: string): () => void {
    this.shown.set(sessionId, (this.shown.get(sessionId) ?? 0) + 1);
    this.wake(sessionId);
    let watching = true;
    return () => {
      if (!watching) return;
      watching = false;
      const left = this.shown.get(sessionId)! - 1;
      if (left) this.shown.set(sessionId, left);
      else this.shown.delete(sessionId);
    };
  }

  /** The names the views know a workspace's shells by. One that ended stays until its tab is closed. */
  async named(target: RemoteWorkspaceTarget, terminalIds: readonly string[]): Promise<{ sessionId: string; exited?: true }[]> {
    const here = () => [...this.sessions.values()].filter(({ target: { hostId, workspaceId } }) => hostId === target.hostId && workspaceId === target.workspaceId);
    // One listed before its own create answered would otherwise look like another shell.
    await Promise.allSettled(here().map(session => session.opening));
    const known = here();
    const names = new Set(known.map(session => session.terminalId));
    return [
      ...known.map(({ id, ended }) => ended ? { sessionId: id, exited: true as const } : { sessionId: id }),
      ...terminalIds.filter(id => !names.has(id)).map(id => ({ sessionId: remoteScopedId(target, id) })),
    ];
  }

  /** The host's connection or grant changed. */
  accessChanged(hostId: string, listed: boolean, workspaceId?: string): void {
    this.commands.accessChanged(hostId, listed, workspaceId);
    for (const session of [...this.sessions.values()]) {
      if (session.target.hostId !== hostId || (workspaceId !== undefined && session.target.workspaceId !== workspaceId)) continue;
      if (listed) this.wake(session.id);
      else this.drop(session);
    }
  }

  close(): void {
    this.closed = true;
    this.commands.close();
    for (const session of [...this.sessions.values()]) this.drop(session);
    this.shown.clear();
    this.signIns.clear();
  }

  private target(sessionId: string): RemoteWorkspaceTarget {
    let parsed: ReturnType<typeof parseRemoteScopedId>;
    try {
      parsed = parseRemoteScopedId(sessionId);
    } catch {
      throw remoteUnavailableError();
    }
    if (!parsed) throw remoteUnavailableError();
    return { hostId: parsed.hostId, workspaceId: parsed.workspaceId };
  }

  private live(sessionId: string): Session {
    this.target(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session?.terminalId && !session?.opening) throw remoteUnavailableError();
    return session;
  }

  private drop(session: Session): void {
    session.closed = true;
    session.waiting = [];
    clearTimeout(session.timer);
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
  }

  private async page(session: Session, terminalId: string, after: number): Promise<Page> {
    return session.signsIn ? this.host.hostAgents.output(session.target.hostId, terminalId, after)
      : await this.host.terminal(remoteWorkspaceKey(session.target), { terminalId, after }) as Page;
  }

  private async change(session: Pick<Session, "target" | "signsIn">, change: TerminalChange): Promise<unknown> {
    if (session.signsIn) return this.changeSignIn(session.target.hostId, session.signsIn, change);
    const { operation, params } = change;
    return this.resultOf(session.target.hostId, operation, await this.host.operate({ kind: "workspace", ...session.target }, operation, params));
  }

  /** A computer that couldn't answer in time is asked what became of it, so that nothing runs there that nobody knows of. */
  private async startCommand(target: RemoteWorkspaceTarget, params: Size & { command: string }): Promise<unknown> {
    const { hostId } = target, sent = await this.host.operate({ kind: "workspace", ...target }, "PTY_CREATE", params);
    if (sent.reason !== "uncertain" || !sent.operationId) return this.resultOf(hostId, "PTY_CREATE", sent);
    while (!this.closed && this.host.host(hostId)) {
      const asked = this.host.connected(remoteWorkspaceKey(target)) ? await this.host.checkStatus(hostId, sent.operationId).catch(() => undefined) : undefined;
      const status = asked?.ok ? asked.result as { state: string; result?: unknown; error?: { code: string } } : undefined;
      if (status?.state === "succeeded") return status.result;
      if (status ? status.state !== "accepted" : asked && asked.reason !== "uncertain")
        return this.resultOf(hostId, "PTY_CREATE", { ok: false, reason: "failed", error: status?.error });
      await new Promise(resolve => setTimeout(resolve, FOLLOW_MS));
    }
    throw remoteUnavailableError();
  }

  private resultOf(hostId: string, operation: TerminalChange["operation"], { ok, reason, result, error }: Change): unknown {
    if (ok) return result;
    if (operation === "PTY_CREATE" && reason === "failed" && isTerminalLimit(error?.code)) {
      throw new TerminalLimitError(error.code, this.host.host(hostId)?.name);
    }
    if (reason === "unsupported") throw remoteUnsupportedError(operation);
    throw new RemoteRefusedError(reason ?? "refused");
  }

  private changeSignIn(hostId: string, provider: TerminalAgent, { operation, params }: TerminalChange): Promise<unknown> {
    const { hostAgents } = this.host;
    switch (operation) {
      case "PTY_CREATE": return hostAgents.openTerminal(hostId, provider, params);
      case "PTY_WRITE": return "data" in params ? hostAgents.write(hostId, params.terminalId, params.data) : Promise.resolve();
      case "PTY_RESIZE": return hostAgents.resize(hostId, params.terminalId, params);
      case "PTY_KILL": return hostAgents.cancel(hostId, params);
    }
  }

  private async end(session: Pick<Session, "id" | "target" | "signsIn">, terminalId: string): Promise<void> {
    await this.change(session, { operation: "PTY_KILL", params: { terminalId } }).catch(() => { /* It ended, or the host ends it with the connection. */ });
  }

  private async send(session: Session): Promise<void> {
    if (session.sending || session.opening) return;
    session.sending = true;
    try {
      while (session.terminalId && !session.closed && session.waiting.length) {
        const { terminalId } = session;
        const next = session.waiting[0]!;
        if ("size" in next) {
          session.waiting.shift();
          await this.change(session, { operation: "PTY_RESIZE", params: { terminalId, ...next.size } });
          continue;
        }
        if ("clear" in next) {
          session.waiting.shift();
          // An older host refuses this and keeps its copy. What was typed after it still goes.
          await this.change(session, { operation: "PTY_WRITE", params: { terminalId, clear: next.clear } }).catch(() => {});
          continue;
        }
        const data = firstPart(next.data);
        next.data = next.data.slice(data.length);
        if (!next.data) session.waiting.shift();
        await this.change(session, { operation: "PTY_WRITE", params: { terminalId, data: data.replace(/[\uD800-\uDFFF]/gu, "\uFFFD") } });
        this.wake(session.id);
      }
    } catch {
      // It may have run, so it isn't sent again, and what was typed after it would mean something else without it.
      session.waiting = [];
      this.wake(session.id);
    } finally {
      session.sending = false;
    }
  }

  private wake(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.delay = FAST_MS;
    this.schedule(session, 0);
  }

  private schedule(session: Session, delay: number): void {
    clearTimeout(session.timer);
    if (!session.reading && this.readable(session)) session.timer = setTimeout(() => void this.read(session), delay);
  }

  private readable(session: Session): boolean {
    return !!session.terminalId && !session.opening && !session.closed && this.shown.has(session.id) &&
      (session.signsIn ? this.host.hostAgents.connected(session.target.hostId) : this.host.connected(session.id));
  }

  private async read(session: Session): Promise<void> {
    if (session.reading || !this.readable(session)) return;
    const terminalId = session.terminalId!;
    session.reading = true;
    let full = false;
    try {
      const page = await this.page(session, terminalId, session.next);
      if (session.terminalId !== terminalId || session.closed || session.opening) return;
      // Programs can print the same words. Only the host's live list confirms an exit.
      if (!session.signsIn && page.output === IDLE_TERMINAL_LINE) {
        const live = await this.host.terminal(remoteWorkspaceKey(session.target), {});
        if (session.terminalId !== terminalId || session.closed || session.opening) return;
        if ("terminals" in live && !live.terminals.some(t => t.terminalId === terminalId)) {
          this.exited(session, true);
          return;
        }
      }
      session.next = page.next;
      full = page.output.length === TERMINAL_PAGE;
      if (page.output) {
        session.delay = FAST_MS;
        session.printedAt = Date.now();
        // What came before is lost, so the screen starts over.
        notifyRemoteRouter({ type: "PTY_DATA", sessionId: session.id, data: page.gap ? `\x1bc${page.output}` : page.output });
      } else this.look(session);
    } catch {
      session.delay = IDLE_MS;
      if (!await this.gone(session, terminalId)) return;
      let idle = false;
      if (!session.signsIn) {
        // A list that arrived after a failed read says nothing about the
        // ending. Retry that page until the host answers or denies access.
        try {
          idle = (await this.page(session, terminalId, session.next)).output === IDLE_TERMINAL_LINE;
        } catch (error) {
          if (!(error instanceof RemoteRefusedError && (error.reason === "failed" || ACCESS_ENDED.has(error.reason)))) return;
        }
      }
      if (session.terminalId === terminalId && !session.closed && !session.opening) this.exited(session, idle);
    } finally {
      session.reading = false;
      this.schedule(session, full ? 0 : session.delay);
      session.delay = Math.min(session.delay * 2, IDLE_MS);
    }
  }

  private exited(session: Session, idle = false) {
    Object.assign(session, { ended: true, terminalId: undefined, waiting: [] });
    notifyRemoteRouter({ type: "PTY_EXIT", sessionId: session.id, exitCode: null, signal: null, idle });
  }

  /** A host doesn't say when files change, so the panels read them again after a command. */
  private look(session: Session): void {
    const { signsIn, printedAt, entered, lookedAt } = session, now = Date.now();
    if (signsIn || printedAt === undefined || (!entered && lookedAt === undefined) || now - printedAt < RESTED_MS) return;
    if (lookedAt !== undefined && now - lookedAt < (entered ? LOOK_MS : PRINTING_LOOK_MS)) return;
    Object.assign(session, { printedAt: undefined, entered: false, lookedAt: now });
    notifyRemoteRouter({ type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds: [remoteWorkspaceKey(session.target)] });
  }

  /** Whether a shell that could not be read has ended. A lost connection says nothing about it. */
  private async gone(session: Session, terminalId: string): Promise<boolean> {
    try {
      if (session.signsIn) return !await this.host.hostAgents.runs(session.target.hostId, terminalId);
      const listed = await this.host.terminal(remoteWorkspaceKey(session.target), {});
      return "terminals" in listed && !listed.terminals.some(row => row.terminalId === terminalId);
    } catch (error) {
      return error instanceof RemoteRefusedError && ACCESS_ENDED.has(error.reason);
    }
  }
}

/** At most one write, never half of a character. */
function firstPart(data: string): string {
  const last = data.charCodeAt(WRITE_CHARS - 1);
  return data.slice(0, data.length > WRITE_CHARS && last >= 0xd800 && last <= 0xdbff ? WRITE_CHARS - 1 : WRITE_CHARS);
}
