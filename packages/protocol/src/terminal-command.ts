/**
 * Terminals that start with a command, for the Local engine, the cloud worker and paired computers alike.
 *
 * The person's shell starts as for any terminal, says where the command's own output begins, runs it, says its exit code and
 * becomes an ordinary prompt in the same terminal. Those two marks carry a random value of this terminal, and whoever owns
 * the shell takes them out before anybody sees them.
 */

/** Announced by an engine or worker that starts, attaches to, shows and stops such terminals (`PtyCreateMessage.command`). */
export const TERMINAL_COMMANDS_CAPABILITY = "terminal-commands-v1";
export const TERMINAL_COMMAND_MAX = 8_192;
/** What Ctrl+C didn't end by then is ended for good, with everything it started. */
export const TERMINAL_COMMAND_STOP_MS = 3_000;
/** A shell that said TERMINAL_COMMAND_STOPS is well, and only a slow computer needs that long to end the rest. */
const TERMINAL_COMMAND_STOPS_MS = 10_000;
/** A shell that says nothing for this long and hasn't run its command doesn't seem busy with the person's files any more. */
export const TERMINAL_COMMAND_START_MS = 10_000;
/** Kept of what a command printed, its latest part. */
export const TERMINAL_COMMAND_OUTPUT = 256 * 1024;

/** `unattended`: nobody's app had been there for a day. `unstarted`: its shell left before it ran it. */
export interface TerminalCommandEnd { exitCode: number | null; stopped?: true | "unattended"; unstarted?: true }
/** Its shell has yet to run it. `silent`: and has said nothing for long, such as one that waits for an answer. */
export type TerminalCommandStart = "pending" | "silent";
/** Where a command stands, for a view that attaches to it. `end` is absent while it runs. */
export interface TerminalCommandState { output: string; truncated?: true; start?: TerminalCommandStart; end?: TerminalCommandEnd }
/** Output of the terminal in its order. `command`: printed by the command, not by the shell before or after it. Its first one is
 * empty when it starts without a word. */
export type TerminalCommandPart = { data: string; command?: true; end?: undefined } | { end: TerminalCommandEnd };
/** `run` starts a terminal that no list shows until `show`; on an id in use it only attaches. `attach` never starts one. */
export type TerminalCommandRequest = { run: string } | { attach: true } | { show: true };

/** Text that a shell runs as it stands here. */
export const isTerminalCommandText = (text: unknown): text is string => typeof text === "string" && !!text.trim() && text.length <= TERMINAL_COMMAND_MAX &&
  !text.includes("\0") && !/[\uD800-\uDFFF]/u.test(text);

export function isTerminalCommandRequest(value: unknown): value is TerminalCommandRequest {
  if (typeof value !== "object" || value === null) return false;
  const [[key, wanted] = [], ...more] = Object.entries(value);
  return !more.length && (key === "run" ? isTerminalCommandText(wanted) : (key === "attach" || key === "show") && wanted === true);
}

/** The number of the marks (`terminal-command-shell`). */
export const TERMINAL_COMMAND_MARK = 7717;
/** In one of them: a stopped command let go of its shell, which now only ends what is left. Nothing is in front any more. */
export const TERMINAL_COMMAND_STOPS = "stop";

// ── Its output ──────────────────────────────────────────

/** The latest output of one command, from the start of a line. */
export class TerminalCommandOutput {
  private chunks: string[] = [];
  private length = 0;
  private fullScreen = false;
  /** How much of its beginning is gone. */
  dropped = 0;

  add(data: string): void {
    this.chunks.push(data);
    this.length += data.length;
    // Some slack, so that a command that prints without end isn't copied at every chunk.
    if (this.length > TERMINAL_COMMAND_OUTPUT * 1.25) this.trim();
  }

  private trim(): void {
    const text = this.chunks.join(""), from = text.length - TERMINAL_COMMAND_OUTPUT;
    if (from <= 0) return;
    const line = /[\r\n]/g;
    line.lastIndex = from;
    const cut = line.exec(text), at = cut && cut.index < from + 16_384 ? cut.index + 1 : from;
    // A program that has the whole screen still has it in what is left.
    // eslint-disable-next-line no-control-regex -- terminal modes are escape sequences
    for (const [, on] of text.slice(0, at).matchAll(/\x1b\[\?(?:47|1047|1049)([hl])/g)) this.fullScreen = on === "h";
    this.chunks = [text.slice(at)];
    this.length -= at;
    this.dropped += at;
  }

  /** What is kept, and where it starts in everything the command printed. */
  read(): { data: string; start: number } {
    this.trim();
    if (this.chunks.length > 1) this.chunks = [this.chunks.join("")];
    return { data: this.chunks[0] ?? "", start: this.dropped };
  }

  get prefix(): string { return this.fullScreen ? "\x1b[?1049h" : ""; }
  get end(): number { return this.dropped + this.length; }
}

/** Reads one terminal that started with a command. */
export class TerminalCommand {
  private readonly startMark: string;
  private readonly endMark: string;
  private readonly stopsMark = `${TERMINAL_COMMAND_STOPS}\x07`;
  private phase: "starting" | "running" | "after" = "starting";
  private held = "";
  private stopping: true | "unattended" | undefined;
  /** Its shell said TERMINAL_COMMAND_STOPS, or is gone: it needs to hear of no stop any more. */
  stops = false;
  /** The last program that was started in its terminal before it. What ran there already is not the command's. */
  before: number | undefined;
  /** Hears its end. */
  over?: () => void;
  /** When its shell last said something. */
  private heard = Date.now();
  private readonly kept = new TerminalCommandOutput();
  end: TerminalCommandEnd | undefined;

  constructor(token: string) {
    this.startMark = `\x1b]${TERMINAL_COMMAND_MARK};${token};start`;
    this.endMark = `\x1b]${TERMINAL_COMMAND_MARK};${token};`;
  }

  /** Its shell has yet to run it, as far as anybody can tell. */
  get starting(): boolean { return this.phase === "starting"; }

  /** What the shell printed, without the marks. Bytes that may begin a mark wait for the rest of it. */
  read(data: string): TerminalCommandPart[] {
    const parts: TerminalCommandPart[] = [];
    if (this.phase === "after") { if (data) parts.push({ data }); return parts; }
    let text = this.held + data;
    this.held = "";
    if (this.phase === "starting") {
      this.heard = Date.now();
      const at = text.indexOf(this.startMark);
      if (at < 0) { this.hold(text, this.startMark, parts); return parts; }
      if (at) parts.push({ data: text.slice(0, at) });
      text = text.slice(at);
      const mark = /^(\d{0,10})\x07/.exec(text.slice(this.startMark.length)); // eslint-disable-line no-control-regex -- the mark ends with BEL
      if (!mark) { this.held = text; return parts; }
      if (mark[1]) this.before = Number(mark[1]);
      text = text.slice(this.startMark.length + mark[0].length);
      this.phase = "running";
      if (!text) parts.push({ data: "", command: true });
    }
    for (let from = 0; ;) {
      const at = text.indexOf(this.endMark, from);
      if (at < 0) { this.hold(text, this.endMark, parts); return parts; }
      const rest = text.slice(at + this.endMark.length), code = /^(\d{1,3})\x07/.exec(rest); // eslint-disable-line no-control-regex -- the mark ends with BEL
      if (code) {
        this.print(text.slice(0, at), parts);
        this.finish(Number(code[1]), parts);
        if (rest.length > code[0].length) parts.push({ data: rest.slice(code[0].length) });
        return parts;
      }
      if (rest.startsWith(this.stopsMark)) {
        this.stops = true;
        text = text.slice(0, at) + rest.slice(this.stopsMark.length);
        from = at;
        continue;
      }
      if (/^\d{0,3}$/.test(rest) || this.stopsMark.startsWith(rest)) {
        this.print(text.slice(0, at), parts);
        this.held = text.slice(at);
        return parts;
      }
      from = at + 1;
    }
  }

  /** A line that isn't the shell's, such as why a program ended, at this point of the output. */
  note(data: string): TerminalCommandPart[] {
    const parts: TerminalCommandPart[] = [];
    if (this.phase === "running") this.print(data, parts); else parts.push({ data });
    return parts;
  }

  /** The shell is gone. A command that replaced it, or that took its last word, ends with the shell's own code. */
  closed(exitCode: number | null): TerminalCommandPart[] {
    this.stops = true;
    const parts: TerminalCommandPart[] = [];
    if (this.end) return parts;
    if (this.phase === "running") this.print(this.held, parts);
    else if (this.held) parts.push({ data: this.held });
    this.held = "";
    // The code of a shell that never ran it says nothing of it.
    this.finish(this.starting ? null : exitCode, parts);
    return parts;
  }

  /** From here on its end counts as stopped, whatever code it has. False when it is over, or being stopped already. */
  stop(why: true | "unattended" = true): boolean {
    if (this.end || this.stopping) return false;
    this.stopping = why;
    return true;
  }

  get state(): TerminalCommandState {
    const { data, start } = this.kept.read();
    return { output: start ? this.kept.prefix + data : data, ...(start ? { truncated: true as const } : {}), ...this.waits, ...(this.end ? { end: this.end } : {}) };
  }

  private get waits(): Pick<TerminalCommandState, "start"> {
    return this.starting ? { start: Date.now() - this.heard < TERMINAL_COMMAND_START_MS ? "pending" : "silent" } : {};
  }

  /** The command's output from `after` on, at most `length` of it, for a view that asks in pages. */
  page(after: number, length: number): { output: string; next: number; gap: boolean; start?: TerminalCommandStart; end?: TerminalCommandEnd } | null {
    if (after > this.kept.end) return null;
    const { data, start } = this.kept.read();
    const gap = after < start, at = Math.max(after, start), prefix = gap ? this.kept.prefix : "";
    const output = data.slice(at - start, at - start + length - prefix.length), next = at + output.length;
    return { output: prefix + output, next, gap, ...this.waits, ...(this.end && next === this.kept.end ? { end: this.end } : {}) };
  }

  private hold(text: string, mark: string, parts: TerminalCommandPart[]): void {
    let keep = Math.min(text.length, mark.length - 1);
    while (keep && !mark.startsWith(text.slice(-keep))) keep--;
    const shown = keep ? text.slice(0, -keep) : text;
    this.held = keep ? text.slice(-keep) : "";
    if (this.phase === "running") this.print(shown, parts);
    else if (shown) parts.push({ data: shown });
  }

  private print(data: string, parts: TerminalCommandPart[]): void {
    if (!data) return;
    this.kept.add(data);
    parts.push({ data, command: true });
  }

  private finish(exitCode: number | null, parts: TerminalCommandPart[]): void {
    this.end = { exitCode, ...(this.stopping ? { stopped: this.stopping } : this.starting ? { unstarted: true } : {}) };
    this.phase = "after";
    parts.push({ end: this.end });
    this.over?.();
  }
}

/** What stops the shell of a command. */
export interface TerminalCommandShell {
  /** Asks the shell itself to run no further line. */
  signal?(): void;
  write(data: string): void;
  /** Settles once what the shell said until now was read, where that takes its turn. */
  read?(): Promise<unknown>;
  /** Ends what the command left in the terminal (`endCommandPrograms`), and nothing that ran there before it. */
  rest?(before: number | undefined): void;
  /** Ends the shell with everything in its terminal. */
  kill(): void;
}

/**
 * Stops a command: asks its shell to run no further line, presses Ctrl+C, and ends everything there if that didn't help. The
 * shell then ends what the command left running, or `rest` does. One that still starts would run it all the same, so that ends at once.
 */
export function stopTerminalCommand(command: TerminalCommand, shell: TerminalCommandShell, why: true | "unattended" = true): void {
  if (!command.stop(why)) return;
  const later = (ms: number, act: () => void) => {
    const timer: { unref?(): void } | number = setTimeout(() => { if (!command.end) act(); }, ms);
    if (typeof timer === "object") timer.unref?.();
  };
  /** After what the shell said until then was read, also by an app that was busy. */
  const thereafter = (ms: number, act: () => void) => later(ms, () => later(0, act));
  if (command.starting) return shell.kill();
  // A shell that took the key for the person's own says the end without a word of the stop, and so does one whose command was over
  // just then. Both leave what runs in the background.
  command.over = () => { if (!command.stops) shell.rest?.(command.before); };
  shell.signal?.();
  // The shell leaves out the lines that the key interrupts, and with them a signal from before the program in front was gone. So it
  // is told until it says that it heard it.
  const again = () => later(150, () => { if (!command.stops) { shell.signal?.(); again(); } });
  again();
  const lastResort = (ms: number, due: () => boolean) => thereafter(ms, () => {
    let acts = true;
    const act = () => { if (acts && !command.end && due()) { command.stops = true; shell.kill(); } acts = false; };
    if (!shell.read) return act();
    void shell.read().then(act, act);
    // Not for long: whoever its output waits for may have gone.
    later(1_000, act);
  });
  // A key pressed while a shell starts a program can miss the program. It is only for that one: a Mac's terminal throws away what
  // nobody has read yet when the key comes, such as the end from a shell that stops by itself.
  const key = 50;
  thereafter(key, () => {
    if (!command.stops) shell.write("\x03");
    // From here on, as a busy app may press it late.
    lastResort(TERMINAL_COMMAND_STOP_MS - key, () => !command.stops);
    lastResort(TERMINAL_COMMAND_STOPS_MS - key, () => true);
  });
}

// ── How long one that nobody opened stays ───────────────

const HOUR = 60 * 60_000;
export const COMMAND_TERMINAL_LIMITS = {
  /** Their shells beyond the newest of them end first. What they printed stays. */
  shells: 8,
  kept: 32,
  finishedMs: 12 * HOUR,
  /** A command still running goes on this long after the last app that watched it left. */
  unattendedMs: 24 * HOUR,
} as const;

export interface HiddenCommandTerminal {
  command: TerminalCommand;
  /** When the command ended. */
  endedAt?: number;
  /** Since when no app has been there, or asked for it. */
  unattendedSince?: number;
  /** Its shell still runs. */
  open: boolean;
}

/** What is due among the terminals of one place that no list shows: `stop` a command nobody waits for, `close` the shell of
 * a finished one, `forget` one entirely. */
export function dueCommandTerminals<T extends HiddenCommandTerminal>(hidden: Iterable<T>, now: number): { stop: T[]; close: T[]; forget: T[] } {
  const due = { stop: [] as T[], close: [] as T[], forget: [] as T[] }, finished: T[] = [];
  for (const terminal of hidden) {
    if (terminal.endedAt !== undefined) finished.push(terminal);
    else if (terminal.unattendedSince !== undefined && now - terminal.unattendedSince >= COMMAND_TERMINAL_LIMITS.unattendedMs) due.stop.push(terminal);
  }
  finished.reverse().sort((a, b) => b.endedAt! - a.endedAt!);
  finished.forEach((terminal, index) => {
    if (index >= COMMAND_TERMINAL_LIMITS.kept || now - terminal.endedAt! >= COMMAND_TERMINAL_LIMITS.finishedMs) due.forget.push(terminal);
    else if (index >= COMMAND_TERMINAL_LIMITS.shells && terminal.open) due.close.push(terminal);
  });
  return due;
}
