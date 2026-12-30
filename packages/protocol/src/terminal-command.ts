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
/** Kept of what a command printed, its latest part. */
export const TERMINAL_COMMAND_OUTPUT = 256 * 1024;

/** `unattended`: nobody's app had been there for a day. */
export interface TerminalCommandEnd { exitCode: number | null; stopped?: true | "unattended" }
/** Where a command stands, for a view that attaches to it. `end` is absent while it runs. */
export interface TerminalCommandState { output: string; truncated?: true; end?: TerminalCommandEnd }
/** Output of the terminal in its order. `command`: printed by the command, not by the shell before or after it. */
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

// ── The shell ───────────────────────────────────────────

const OSC = 7717;
/** Ctrl+Z. The shell leads its terminal, so the programs in its group can't be suspended and only the shell hears it. */
export const TERMINAL_COMMAND_STOP_KEY = "\x1a";
export const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const fishQuote = (text: string) => `'${text.replace(/[\\']/g, "\\$&")}'`;

/**
 * Ends every program in the terminal of the shell that runs it, wherever a program was started from: asked first, and forced
 * after a second. Linux has /proc and not always ps, macOS only ps. Where neither can be seen it asks the shell's group,
 * and fails. It never touches a program outside this terminal, nor the one that leads it.
 */
const END_PROGRAMS = `
trap '' INT TERM TSTP
PATH=/usr/bin:/bin told=' ' turn=0 last=10
programs() {
  ids=''
  if [ -r /proc/$$/stat ]; then
    for at in /proc/$$ /proc/[0-9]*; do
      { read -r line < "$at/stat"; } 2>/dev/null || continue
      set -- \${line##*) }
      [ "$at" = /proc/$$ ] && { here=$4; continue; }
      [ "$4" = "$here" ] && [ "$1" != Z ] && [ "$2" != $$ ] || continue
      case \${at#/proc/} in $PPID|"$here") ;; *) ids="$ids \${at#/proc/}";; esac
    done
  else
    here=$(ps -o tty= -p $$) && list=$(ps -A -o pid= -o ppid= -o stat= -o tty=) || return
    set -- $here
    # Without a terminal, "?" would stand for every program that has none.
    case $1 in *[0-9]) here=$1;; *) return 1;; esac
    last=7 own=" $$ $PPID "
    while read -r id from state at; do
      [ "$at" = "$here" ] || continue
      case "$state $own" in Z*|*" $id "*) continue;; esac
      [ "$from" = $$ ] && own="$own$id " && continue
      [ "$from" != $PPID ] && case "$own" in *" $from "*) continue;; esac
      ids="$ids $id"
    done <<END
$list
END
  fi
  return 0
}
while programs || { kill -TERM 0; exit 1; }; [ "$ids" ]; do
  turn=$((turn + 1))
  for id in $ids; do
    if [ $turn -gt $last ]; then kill -KILL $id
    else case "$told" in *" $id "*) ;; *) told="$told$id "; kill -TERM $id;; esac; fi
  done 2>/dev/null
  sleep 0.1
done`;

/** Whoever stops it may send another signal before the end is heard, which would end the shell that follows. */
const SETTLE = "/bin/sleep 0.2";

/** Which of them a shell is, or null for one that can't start with a command. */
export function commandShell(shell: string): "bash" | "zsh" | "fish" | null {
  return /^(bash|zsh|fish)[-.\d]*$/.exec(shell.split("/").pop()!.replace(/^-/, ""))?.[1] as "bash" | "zsh" | "fish" | undefined ?? null;
}

/**
 * The arguments that make `shell` run `command` first and then be the terminal that `args` alone would open. Null for a
 * shell that can't. `token` stands in the arguments only, never in what the command inherits. `prompt`: the PROMPT_COMMAND
 * that a bash gets in its environment here, which running it may have used up. `stopKey`: nothing outside can signal this
 * bash, so TERMINAL_COMMAND_STOP_KEY does.
 */
export function commandShellArgs(shell: string, args: readonly string[], command: string, token: string,
  { prompt, stopKey }: { prompt?: string; stopKey?: boolean } = {}): string[] | null {
  const kind = commandShell(shell);
  if (!kind) return null;
  const start = args.includes("-i") ? args : [...args, "-i"];
  const mark = (what: string) => `\\033]${OSC};${token};${what}\\007`;
  if (kind === "fish") {
    // Its files run once more for the prompt, as those of the others do.
    const prompt = [shell, ...start].map(fishQuote).join(" ");
    return [...start, "-c", [
      // Its programs stay in the terminal's own group, as in the other shells.
      "status job-control none",
      // What a terminal's first prompt sets up, such as a folder's own variables.
      "emit fish_prompt",
      `function __zeros_end --on-event fish_exit; set -l code $status; set -q __zeros_stop; and set code 130; and /bin/sh -c ${fishQuote(END_PROGRAMS)} 2>/dev/null; printf '${mark("%s")}' $code >/dev/tty; set -q __zeros_stop; and ${SETTLE}; exec ${prompt} </dev/tty >/dev/tty 2>/dev/tty; end`,
      // Not \`exit\`: while \`read\` waits for an answer, that would only end the \`read\`.
      "function __zeros_interrupt --on-signal INT --on-signal TERM; set -g __zeros_stop 1; __zeros_end; end",
      `printf '${mark("start")}' >/dev/tty`,
      `eval ${fishQuote(command)}`,
    ].join("\n")];
  }
  const bash = kind === "bash";
  const terminal = "[ -t 0 ] && [ -t 1 ] && [ -t 2 ] || exec <>/dev/tty >&0 2>&0";
  const end = [
    "{ __zeros_code=$?; builtin set +xv; builtin trap - EXIT; builtin trap '' INT TERM TSTP; } 2>/dev/null",
    // A program that doesn't end keeps the end from being said, and is then ended with this shell.
    `{ [ -z "\${__zeros_stop-}" ] || /bin/sh -c ${shellQuote(END_PROGRAMS)} || builtin wait; } 2>/dev/null`,
    terminal,
    // Zsh says a code as it was asked for, such as -1.
    `builtin printf '${mark("%s")}' "$(( __zeros_code & 255 ))"`,
    `[ -z "\${__zeros_stop-}" ] || ${SETTLE}`,
    "builtin trap - INT TERM TSTP",
    // As the terminal would have started: what the command changed is in its folder and environment.
    `exec ${[...(prompt === undefined ? [] : ["/usr/bin/env", `PROMPT_COMMAND=${prompt}`]), shell, ...start].map(shellQuote).join(" ")}`,
  ].join("\n");
  const script = [
    // Its processes stay in the terminal's own group, so that Ctrl+C reaches the shell too and ends every line.
    bash ? "builtin set +m 2>/dev/null" : "builtin unsetopt login 2>/dev/null",
    // What a terminal's first prompt sets up, such as a folder's own variables.
    bash ? 'for __zeros_hook in "${PROMPT_COMMAND[@]-}"; do builtin eval "$__zeros_hook"; done; builtin unset __zeros_hook'
      : 'for __zeros_hook in precmd "${precmd_functions[@]}"; do (( ${+functions[$__zeros_hook]} )) && "$__zeros_hook"; done; builtin unset __zeros_hook',
    // An interactive bash says "logout" or "exit" when a command leaves it.
    ...(bash ? ['exit() { builtin exit "${1-$?}" 2>/dev/null; }'] : []),
    terminal,
    `builtin trap ${shellQuote(end)} EXIT`,
    `builtin trap '__zeros_stop=1; builtin exit 130${bash ? " 2>/dev/null" : ""}' INT TERM${stopKey ? " TSTP" : ""}`,
    `builtin printf '${mark("start")}'`,
    `builtin eval ${shellQuote(command)}`,
  ].join("\n");
  return [...start, ...(bash ? [] : ["+m"]), "-c", script];
}

// ── Its output ──────────────────────────────────────────

/** The latest output of one command, from the start of a line. */
class CommandOutput {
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
  private phase: "starting" | "running" | "after" = "starting";
  private held = "";
  private stopping: true | "unattended" | undefined;
  private readonly kept = new CommandOutput();
  end: TerminalCommandEnd | undefined;

  constructor(token: string) {
    this.startMark = `\x1b]${OSC};${token};start\x07`;
    this.endMark = `\x1b]${OSC};${token};`;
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
      const at = text.indexOf(this.startMark);
      if (at < 0) { this.hold(text, this.startMark, parts); return parts; }
      if (at) parts.push({ data: text.slice(0, at) });
      text = text.slice(at + this.startMark.length);
      this.phase = "running";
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
      if (/^\d{0,3}$/.test(rest)) {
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
    const parts: TerminalCommandPart[] = [];
    if (this.end) return parts;
    if (this.phase === "running") this.print(this.held, parts);
    else if (this.held) parts.push({ data: this.held });
    this.held = "";
    this.finish(exitCode, parts);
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
    return { output: start ? this.kept.prefix + data : data, ...(start ? { truncated: true as const } : {}), ...(this.end ? { end: this.end } : {}) };
  }

  /** The command's output from `after` on, at most `length` of it, for a view that asks in pages. */
  page(after: number, length: number): { output: string; next: number; gap: boolean; end?: TerminalCommandEnd } | null {
    if (after > this.kept.end) return null;
    const { data, start } = this.kept.read();
    const gap = after < start, at = Math.max(after, start), prefix = gap ? this.kept.prefix : "";
    const output = data.slice(at - start, at - start + length - prefix.length), next = at + output.length;
    return { output: prefix + output, next, gap, ...(this.end && next === this.kept.end ? { end: this.end } : {}) };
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
    this.phase = "after";
    this.end = { exitCode, ...(this.stopping ? { stopped: this.stopping } : {}) };
    parts.push({ end: this.end });
  }
}

/**
 * Stops a command: asks its shell to run no further line, presses Ctrl+C, and ends everything there if that didn't help. The
 * shell then ends what the command left running. One that still starts would run it all the same, so that ends at once.
 */
export function stopTerminalCommand(command: TerminalCommand, shell: { signal?(): void; write(data: string): void; kill(): void }, why: true | "unattended" = true): void {
  if (!command.stop(why)) return;
  const later = (ms: number, act: () => void) => {
    const timer: { unref?(): void } | number = setTimeout(() => { if (!command.end) act(); }, ms);
    if (typeof timer === "object") timer.unref?.();
  };
  if (command.starting) return shell.kill();
  shell.signal?.();
  // A key pressed while a shell starts a program can miss the program.
  later(50, () => shell.write("\x03"));
  // Bash forgets the first one where the command says itself what Ctrl+C does.
  later(150, () => shell.signal?.());
  later(TERMINAL_COMMAND_STOP_MS, () => shell.kill());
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
