import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  dueCommandTerminals, stopTerminalCommand, TerminalCommand, type HiddenCommandTerminal, type TerminalCommandPart,
} from "@zeros/protocol/terminal-command";
import { commandShell, endCommandPrograms, TERMINAL_COMMAND_STOP_SIGNAL } from "@zeros/protocol/terminal-command-shell";
import type { PtyExitReason } from "@zeros/protocol/messages";
import { worktreesRoot } from "../git/state";
import type { TransportClient } from "../transport/types";
import { pickShell } from "./shell-setup";
import { endTerminalPrograms } from "./terminal-programs";

/** Whether this computer's terminals can start with a command. */
export const startsCommands = (): boolean => process.platform !== "win32" && commandShell(pickShell()) !== null;

/** A folder that Zeros keeps in step with a cloud workspace on this computer. Each repository in it says so itself. */
export function isSyncedFolder(folder: string): boolean {
  const says = (at: string) => { try { return fs.lstatSync(path.join(at, ".zeros-sync", "root.json")).isFile(); } catch { return false; } };
  const own = path.relative(path.join(path.dirname(worktreesRoot()), "cloud-sync"), folder);
  if ((own !== "" && own !== ".." && !own.startsWith(`..${path.sep}`) && !path.isAbsolute(own)) || says(folder)) return true;
  try { return fs.readdirSync(folder, { withFileTypes: true }).some(entry => entry.isDirectory() && says(path.join(folder, entry.name))); }
  catch { return false; }
}

export interface CommandTerminal extends HiddenCommandTerminal {
  sessionId: string;
  cwd: string;
  workspaceId: string | null;
  /** In no list, and only its viewers hear it. */
  hidden: boolean;
  /** Settles once its shell runs or was stopped before that, false when it couldn't start. */
  opening: Promise<boolean>;
  token: string;
  viewers: Map<string, TransportClient>;
  pid?: number;
  /** Closed for good; its shell may still be exiting. */
  gone: boolean;
}

interface Shells {
  pid(sessionId: string): number | undefined;
  write(sessionId: string, data: string): void;
  kill(sessionId: string): void;
  /** A part of the output that no shell printed: the end of a command whose shell went first. */
  tell(sessionId: string, part: TerminalCommandPart): void;
}

const SWEEP_MS = 5 * 60_000;

/** The Local terminals that started with a command. The PTY itself stays with `PtyService`, and one that was shown is in the
 * registry like any other. */
export class CommandTerminals {
  private readonly terminals = new Map<string, CommandTerminal>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly shells: Shells, private readonly now: () => number = Date.now) {}

  get(sessionId: string): CommandTerminal | undefined {
    const terminal = this.terminals.get(sessionId);
    return terminal?.gone ? undefined : terminal;
  }

  /** Takes the id at once, so that asking again while the shell starts attaches to it. */
  begin(sessionId: string, cwd: string, workspaceId: string | null, client: TransportClient, open: (terminal: CommandTerminal) => Promise<boolean>): CommandTerminal {
    const token = randomUUID().replaceAll("-", "");
    const terminal: CommandTerminal = {
      sessionId, cwd, workspaceId, token, command: new TerminalCommand(token), hidden: true, open: true, gone: false,
      viewers: new Map([[client.id, client]]), opening: Promise.resolve(false),
    };
    this.terminals.set(sessionId, terminal);
    terminal.opening = open(terminal).catch(() => false).then(opened => {
      if (!opened && this.terminals.get(sessionId) === terminal) this.terminals.delete(sessionId);
      else if (terminal.gone || !terminal.open) this.shells.kill(sessionId);
      return opened && !terminal.gone;
    });
    this.timer ??= setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref?.();
    return terminal;
  }

  attach(terminal: CommandTerminal, client: TransportClient): void {
    terminal.viewers.set(client.id, client);
    terminal.unattendedSince = undefined;
  }

  detach(clientId: string): void {
    for (const terminal of this.terminals.values())
      if (terminal.viewers.delete(clientId) && !terminal.viewers.size) terminal.unattendedSince = this.now();
  }

  /** Who hears a terminal, or null for everyone. */
  viewers(sessionId: string): TransportClient[] | null {
    const terminal = this.terminals.get(sessionId);
    return !terminal || !terminal.hidden ? null : terminal.gone ? [] : [...terminal.viewers.values()];
  }

  /** Where a part of the output passes. */
  passed(sessionId: string, part: TerminalCommandPart): void {
    const terminal = this.terminals.get(sessionId);
    if (!terminal || !part.end) return;
    terminal.endedAt = this.now();
    this.sweep();
  }

  /** The shell is gone, or never ran. A killed one has no code. */
  exited(sessionId: string, exitCode: number | null, signal: number | null = null, reason?: PtyExitReason): void {
    const terminal = this.terminals.get(sessionId);
    if (!terminal) return;
    if (reason === "spawn-failed" || reason === "host-unavailable") { this.terminals.delete(sessionId); return; }
    // Nobody could see or stop what it left running. One that was shown is its person's once the command is over.
    if (terminal.open && terminal.pid && (terminal.hidden || !terminal.command.end)) endTerminalPrograms(terminal.pid);
    terminal.open = false;
    for (const part of terminal.command.closed(signal ? null : exitCode)) this.shells.tell(sessionId, part);
  }

  /** After its shell has told its viewers of the exit. */
  settled(sessionId: string): void {
    if (this.terminals.get(sessionId)?.gone) this.terminals.delete(sessionId);
  }

  stop(sessionId: string, why: true | "unattended" = true): void {
    const terminal = this.get(sessionId);
    if (!terminal) return;
    stopTerminalCommand(terminal.command, {
      signal: () => {
        const pid = this.shells.pid(sessionId);
        try { if (pid) process.kill(pid, TERMINAL_COMMAND_STOP_SIGNAL); } catch { /* it is over */ }
      },
      write: data => this.shells.write(sessionId, data),
      rest: before => { const pid = this.shells.pid(sessionId); if (pid) endCommandPrograms(pid, before); },
      kill: () => this.end(terminal),
    }, why);
  }

  /** Ends the shell and everything it started. What the command printed stays. */
  private end(terminal: CommandTerminal): void {
    const pid = this.shells.pid(terminal.sessionId);
    if (pid) endTerminalPrograms(pid);
    this.shells.kill(terminal.sessionId);
    terminal.open = false;
    this.exited(terminal.sessionId, null);
  }

  /** The person closed it, or nobody will ask for it again. Only one that no list shows. */
  close(sessionId: string): void {
    const terminal = this.get(sessionId);
    if (!terminal?.hidden) return;
    const { open } = terminal;
    terminal.gone = true;
    if (open) this.end(terminal);
    else this.terminals.delete(sessionId);
  }

  /** Over, and in no list: nothing is lost when it ends, so nothing waits for it. */
  idle(sessionId: string): boolean {
    const terminal = this.terminals.get(sessionId);
    return !!terminal?.hidden && (terminal.gone || !!terminal.command.end);
  }

  /** Whatever of a workspace that goes away no list shows. */
  under(owns: (folder: string) => boolean): string[] {
    return [...this.terminals.values()].filter(terminal => terminal.hidden && owns(terminal.cwd)).map(terminal => terminal.sessionId);
  }

  sweep(): void {
    const all = [...this.terminals.values()].filter(terminal => !terminal.gone), now = this.now();
    const hidden = dueCommandTerminals(all.filter(terminal => terminal.hidden), now);
    for (const terminal of hidden.stop) this.stop(terminal.sessionId, "unattended");
    for (const terminal of hidden.close) this.end(terminal);
    for (const terminal of hidden.forget) this.close(terminal.sessionId);
    for (const terminal of dueCommandTerminals(all.filter(terminal => !terminal.hidden), now).forget) this.terminals.delete(terminal.sessionId);
    if (!this.terminals.size) { clearInterval(this.timer); this.timer = undefined; }
  }

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.terminals.clear();
  }
}
