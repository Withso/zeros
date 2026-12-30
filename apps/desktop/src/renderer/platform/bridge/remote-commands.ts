import { parseRemoteScopedId, remoteScopedId, remoteWorkspaceKey, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import type { TerminalCommandEnd, TerminalCommandStart, TerminalCommandState } from "@zeros/protocol/terminal-command";
import { TERMINAL_BUFFER, TERMINAL_PAGE, terminalResults, type TerminalChange, type TerminalQuery } from "../../../../shared/remote-terminal-contract";
import { notifyRemoteRouter } from "./remote-router";
import { RemoteRefusedError } from "./remote-unavailable";

type Size = { cols: number; rows: number };
type Page = { output: string; next: number; gap: boolean; start?: TerminalCommandStart; ended?: TerminalCommandEnd };
interface Host {
  terminal(key: string, params: TerminalQuery): Promise<object>;
  start(target: RemoteWorkspaceTarget, params: Size & { command: string }): Promise<unknown>;
  change(target: RemoteWorkspaceTarget, change: TerminalChange): Promise<unknown>;
  connected(sessionId: string): boolean;
  /** The host ended the terminal with the person's access. */
  accessEnded(reason: string): boolean;
}

const FAST_MS = 50;
const IDLE_MS = 1_000;
/** While nobody looks. A computer ends what nobody asked for in a day. */
const UNSEEN_MS = 10 * 60_000;

interface Command {
  readonly id: string;
  readonly target: RemoteWorkspaceTarget;
  readonly terminalId: string;
  next: number;
  /** Its shell hasn't run it yet. */
  start?: TerminalCommandStart;
  ended: boolean;
  reading: boolean;
  delay: number;
  /** Reads that the host refused in a row. */
  refused: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** What commands printed in terminals on paired computers, read closely while somebody looks. The terminals themselves are `RemoteTerminals`'. */
export class RemoteCommands {
  private readonly commands = new Map<string, Command>();
  /** How many look at each. A saved chat is on the screen before its computer has answered. */
  private readonly shown = new Map<string, number>();

  constructor(private readonly host: Host) {}

  async start(target: RemoteWorkspaceTarget, size: Size, command: string): Promise<{ sessionId: string; state: TerminalCommandState }> {
    const { terminalId } = terminalResults.PTY_CREATE.parse(await this.host.start(target, { ...size, command })), held = this.hold(target, terminalId);
    this.schedule(held, UNSEEN_MS);
    return { sessionId: held.id, state: { output: "", start: "pending" } };
  }

  /** Everything the host still has of it, or null once it is gone. */
  async find(sessionId: string): Promise<{ sessionId: string; state: TerminalCommandState } | null> {
    const { hostId, workspaceId, id } = parseRemoteScopedId(sessionId)!;
    const command = this.commands.get(sessionId) ?? this.hold({ hostId, workspaceId }, id);
    let output = "", after = 0, truncated = false, start: TerminalCommandStart | undefined, end: TerminalCommandEnd | undefined;
    try {
      // One buffer at most: a command may never stop printing, and the rest follows as it comes.
      for (let i = 0; i <= TERMINAL_BUFFER / TERMINAL_PAGE; i++) {
        const page = await this.page(command, after);
        truncated ||= page.gap;
        output = page.gap ? page.output : output + page.output;
        after = page.next;
        ({ start, ended: end } = page);
        if (end || !page.output) break;
      }
    } catch (error) {
      if (!(error instanceof RemoteRefusedError) || (error.reason !== "failed" && !this.host.accessEnded(error.reason))) throw error;
      this.forget(command);
      return null;
    }
    Object.assign(command, { next: after, start, ended: !!end, refused: 0 });
    this.schedule(command, this.shown.has(command.id) ? FAST_MS : UNSEEN_MS);
    return { sessionId, state: { output, ...(truncated && { truncated }), ...(start && { start }), ...(end && { end }) } };
  }

  stop(sessionId: string): void {
    const command = this.commands.get(sessionId);
    if (!command) return;
    void this.host.change(command.target, { operation: "PTY_KILL", params: { terminalId: command.terminalId, stop: true } })
      .catch(() => { /* It ended, or it ends with the connection. */ }).then(() => this.wake(sessionId));
  }

  watch(sessionId: string): () => void {
    this.shown.set(sessionId, (this.shown.get(sessionId) ?? 0) + 1);
    this.wake(sessionId);
    let looking = true;
    return () => {
      if (!looking) return;
      looking = false;
      const left = this.shown.get(sessionId)! - 1, command = this.commands.get(sessionId);
      if (left) this.shown.set(sessionId, left);
      else this.shown.delete(sessionId);
      if (!left && command) this.schedule(command, UNSEEN_MS);
    };
  }

  /** Its host answers again. */
  wake(sessionId: string): void {
    const command = this.commands.get(sessionId);
    if (!command) return;
    command.delay = FAST_MS;
    this.schedule(command, 0);
  }

  /** `listed`: the host is still paired and the workspace still open to this person. */
  accessChanged(hostId: string, listed: boolean, workspaceId?: string): void {
    for (const command of [...this.commands.values()]) {
      if (command.target.hostId !== hostId || (workspaceId !== undefined && command.target.workspaceId !== workspaceId)) continue;
      if (listed) this.wake(command.id);
      else this.lost(command);
    }
  }

  drop(sessionId: string): void {
    const command = this.commands.get(sessionId);
    if (command) this.forget(command);
  }

  close(): void {
    for (const command of [...this.commands.values()]) this.lost(command);
  }

  private hold(target: RemoteWorkspaceTarget, terminalId: string): Command {
    const command: Command = { id: remoteScopedId(target, terminalId), target, terminalId, next: 0, ended: false, reading: false, delay: FAST_MS, refused: 0 };
    this.commands.set(command.id, command);
    return command;
  }

  private forget(command: Command): void {
    clearTimeout(command.timer);
    if (this.commands.get(command.id) === command) this.commands.delete(command.id);
  }

  private lost(command: Command): void {
    this.forget(command);
    if (!command.ended) notifyRemoteRouter({ type: "PTY_EXIT", sessionId: command.id, exitCode: null, signal: null, reason: "not-found", aside: true });
  }

  private async page(command: Command, after: number): Promise<Page> {
    return await this.host.terminal(remoteWorkspaceKey(command.target), { terminalId: command.terminalId, after, command: true }) as Page;
  }

  private schedule(command: Command, delay: number): void {
    clearTimeout(command.timer);
    if (!command.reading && this.readable(command)) command.timer = setTimeout(() => void this.read(command), delay);
  }

  private readable(command: Command): boolean {
    return !command.ended && this.commands.get(command.id) === command && this.host.connected(command.id);
  }

  private async read(command: Command): Promise<void> {
    if (command.reading || !this.readable(command)) return;
    command.reading = true;
    const from = command.next;
    let full = false;
    try {
      const page = await this.page(command, from);
      // Found again meanwhile, with everything up to a later position.
      if (this.commands.get(command.id) !== command || command.next !== from) return;
      const started = !!command.start && !page.start;
      Object.assign(command, { next: page.next, start: page.start, refused: 0 });
      full = page.output.length === TERMINAL_PAGE;
      if (page.output || started) {
        command.delay = FAST_MS;
        notifyRemoteRouter({ type: "PTY_DATA", sessionId: command.id, data: page.output, command: true, aside: true, ...(page.gap && { clear: true }) });
      }
      if (page.ended) {
        command.ended = true;
        notifyRemoteRouter({ type: "PTY_DATA", sessionId: command.id, data: "", commandEnd: page.ended, aside: true });
      }
    } catch (error) {
      command.delay = IDLE_MS;
      const reason = error instanceof RemoteRefusedError ? error.reason : undefined;
      if (reason === "failed") command.refused++;
      if (command.refused > 1 || reason !== undefined && this.host.accessEnded(reason)) this.lost(command);
    } finally {
      command.reading = false;
      this.schedule(command, !this.shown.has(command.id) ? UNSEEN_MS : full ? 0 : command.delay);
      command.delay = Math.min(command.delay * 2, IDLE_MS);
    }
  }
}
