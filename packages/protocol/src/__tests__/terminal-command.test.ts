import { describe, expect, it, vi } from "vitest";
import {
  COMMAND_TERMINAL_LIMITS, dueCommandTerminals, stopTerminalCommand, TERMINAL_COMMAND_OUTPUT, TERMINAL_COMMAND_START_MS,
  TERMINAL_COMMAND_STOP_MS, TerminalCommand,
  type HiddenCommandTerminal, type TerminalCommandPart,
} from "../terminal-command";
import { execFile } from "node:child_process";
import { commandShell, commandShellLaunch, endCommandPrograms } from "../terminal-command-shell";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const token = "k7f3", start = `\x1b]7717;${token};start\x07`, end = (code: number) => `\x1b]7717;${token};${code}\x07`;
const printed = (parts: TerminalCommandPart[]) => parts.flatMap(part => part.end === undefined && part.command ? [part.data] : []).join("");
const shown = (parts: TerminalCommandPart[]) => parts.flatMap(part => part.end === undefined ? [part.data] : []).join("");

describe("what a command printed", () => {
  const whole = `Last login\r\ndirenv: loading\r\n${start}hi\r\n\x1b[31mred\x1b[0m${end(3)}$ `;

  it("is only what comes between the marks, wherever the output is split", () => {
    for (let size = 1; size <= whole.length; size++) {
      const command = new TerminalCommand(token), parts: TerminalCommandPart[] = [];
      for (let at = 0; at < whole.length; at += size) parts.push(...command.read(whole.slice(at, at + size)));
      expect(printed(parts)).toBe("hi\r\n\x1b[31mred\x1b[0m");
      expect(shown(parts)).toBe("Last login\r\ndirenv: loading\r\nhi\r\n\x1b[31mred\x1b[0m$ ");
      expect(parts.filter(part => part.end)).toEqual([{ end: { exitCode: 3 } }]);
      expect(command.state).toEqual({ output: "hi\r\n\x1b[31mred\x1b[0m", end: { exitCode: 3 } });
    }
  });

  it("goes on past marks that aren't its own", () => {
    const command = new TerminalCommand(token);
    const other = "\x1b]7717;another;0\x07\x1b]133;D;0\x07", unfinished = `\x1b]7717;${token};12x\x07`;
    expect(printed(command.read(`${start}a${other}b${unfinished}c`))).toBe(`a${other}b${unfinished}c`);
    expect(command.end).toBeUndefined();
    command.read(end(0));
    expect(command.end).toEqual({ exitCode: 0 });
  });

  it("ends with the shell's own code when the command replaced the shell", () => {
    const command = new TerminalCommand(token);
    command.read(`${start}replaced\x1b`);
    expect(command.closed(4)).toEqual([{ data: "\x1b", command: true }, { end: { exitCode: 4 } }]);
    expect(command.closed(9)).toEqual([]);
    expect(command.state).toEqual({ output: "replaced\x1b", end: { exitCode: 4 } });
  });

  it("has no code of its own when the shell left before it ran it", () => {
    const left = new TerminalCommand(token), stopped = new TerminalCommand(token);
    expect(left.closed(0)).toEqual([{ end: { exitCode: null, unstarted: true } }]);
    expect(left.state).toEqual({ output: "", end: { exitCode: null, unstarted: true } });
    stopped.stop();
    expect(stopped.closed(0)).toEqual([{ end: { exitCode: null, stopped: true } }]);
  });

  it("says that it was stopped, unless it was over before", () => {
    const stopped = new TerminalCommand(token), over = new TerminalCommand(token);
    stopped.read(start);
    expect(stopped.stop()).toBe(true);
    stopped.read(`^C${end(130)}`);
    expect(stopped.end).toEqual({ exitCode: 130, stopped: true });
    over.read(start + end(0));
    expect(over.stop()).toBe(false);
    expect(over.end).toEqual({ exitCode: 0 });
  });

  it("is asked to end, then interrupted, then ended for good, each time only while it runs", () => {
    vi.useFakeTimers();
    try {
      const stop = (left: (command: TerminalCommand) => void) => {
        const command = new TerminalCommand(token), calls: string[] = [];
        const shell = { signal: () => { calls.push("signal"); }, write: (data: string) => { calls.push(data); left(command); }, kill: () => { calls.push("kill"); command.closed(null); } };
        command.read(start);
        stopTerminalCommand(command, shell);
        stopTerminalCommand(command, shell);
        vi.advanceTimersByTime(TERMINAL_COMMAND_STOP_MS + 50);
        stopTerminalCommand(command, shell);
        const over = calls.length;
        vi.advanceTimersByTime(20_000);
        expect(calls).toHaveLength(over);
        return { calls, end: command.end };
      };
      expect(stop(command => command.read(end(130)))).toEqual({ calls: ["signal", "\x03"], end: { exitCode: 130, stopped: true } });
      const { calls, end: last } = stop(() => {});
      expect(last).toEqual({ exitCode: null, stopped: true });
      // The signal can get lost, so it is said until the end.
      expect(calls.filter((call, index) => call !== calls[index - 1])).toEqual(["signal", "\x03", "signal", "kill"]);
    } finally { vi.useRealTimers(); }
  });

  it("gets no key once its shell stops by itself, also when that is only read when the key is due", () => {
    vi.useFakeTimers();
    try {
      for (const cut of [0, 3, 12, 15]) {
        const command = new TerminalCommand(token), calls: string[] = [], stops = `\x1b]7717;${token};stop\x07`;
        command.read(`${start}go`);
        stopTerminalCommand(command, { signal: () => { calls.push("signal"); }, write: data => { calls.push(data); }, kill: () => { calls.push("kill"); } });
        vi.advanceTimersToNextTimer();
        expect(printed([...command.read(stops.slice(0, cut)), ...command.read(`${stops.slice(cut)}ne`)])).toBe("ne");
        vi.advanceTimersByTime(1_000);
        expect(calls).toEqual(["signal"]);
        command.read(end(130));
        expect(command.state).toEqual({ output: "gone", end: { exitCode: 130, stopped: true } });
      }
    } finally { vi.useRealTimers(); }
  });

  it("is asked again until its shell says that it heard it", () => {
    vi.useFakeTimers();
    try {
      const command = new TerminalCommand(token), signal = vi.fn();
      command.read(start);
      stopTerminalCommand(command, { signal, write: () => {}, kill: () => {} });
      vi.advanceTimersByTime(700);
      const asked = signal.mock.calls.length;
      expect(asked).toBeGreaterThan(2);
      command.read(`\x1b]7717;${token};stop\x07`);
      vi.advanceTimersByTime(5_000);
      expect(signal).toHaveBeenCalledTimes(asked);
    } finally { vi.useRealTimers(); }
  });

  it("leaves a shell that stops by itself the time to end what the command started", () => {
    vi.useFakeTimers();
    try {
      const command = new TerminalCommand(token), kill = vi.fn();
      command.read(start);
      stopTerminalCommand(command, { write: () => {}, kill });
      command.read(`\x1b]7717;${token};stop\x07`);
      vi.advanceTimersByTime(9_000);
      expect(kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_050);
      expect(kill).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("has what it left ended from outside when its shell said the end without a word of the stop", () => {
    const stops = `\x1b]7717;${token};stop\x07`, noted = `\x1b]7717;${token};start4711\x07`;
    const rest = (begin: string, then: (command: TerminalCommand) => void) => {
      const command = new TerminalCommand(token), ends = vi.fn();
      // Wherever the mark is split.
      for (const letter of begin) expect(shown(command.read(letter))).toBe("");
      stopTerminalCommand(command, { write: () => {}, rest: ends, kill: () => {} });
      then(command);
      return ends.mock.calls;
    };
    // The key was taken for the person's own, or the command was over by itself just then.
    for (const code of [130, 0]) expect(rest(noted, command => command.read(end(code)))).toEqual([[4711]]);
    expect(rest(start, command => command.read(end(130)))).toEqual([[undefined]]);
    expect(rest(noted, command => command.read(stops + end(130)))).toEqual([]);
    expect(rest(noted, command => command.closed(0))).toEqual([]);
    const over = new TerminalCommand(token), ends = vi.fn();
    over.read(noted + end(0));
    stopTerminalCommand(over, { write: () => {}, rest: ends, kill: () => {} });
    expect(ends).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("looks no longer than ten seconds for what it left, as a program may not end at all", () => {
    endCommandPrograms(4711, 4712);
    expect(vi.mocked(execFile).mock.calls).toEqual([["/bin/sh", expect.arrayContaining(["4711", "4712"]), expect.objectContaining({ timeout: 10_000, killSignal: "SIGKILL" }), expect.any(Function)]]);
  });

  it("is ended for good only after what its shell said was read", async () => {
    const waits = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const stopped = (left: (command: TerminalCommand) => { read?(): Promise<unknown> }) => {
      const command = new TerminalCommand(token), kill = vi.fn();
      command.read(start);
      stopTerminalCommand(command, { write: () => {}, kill, ...left(command) });
      return { kill, end: () => command.end };
    };
    // Its turn comes late, or the app is busy when it is time.
    const waiting = stopped(command => ({ read: async () => { command.read(end(130)); } }));
    const busy = stopped(command => {
      setTimeout(() => {
        setImmediate(() => command.read(end(130)));
        for (const until = Date.now() + 300; Date.now() < until;);
      }, TERMINAL_COMMAND_STOP_MS - 150);
      return {};
    });
    const deaf = stopped(() => ({ read: () => Promise.reject(new Error("no answer")) }));
    await waits(TERMINAL_COMMAND_STOP_MS + 400);
    expect(deaf.kill).toHaveBeenCalledOnce();
    for (const { kill, end: over } of [waiting, busy]) { expect(kill).not.toHaveBeenCalled(); expect(over()).toEqual({ exitCode: 130, stopped: true }); }
  });

  it("never runs once it was stopped, while its shell still starts", () => {
    const command = new TerminalCommand(token), calls: string[] = [];
    command.read("Update now? ");
    stopTerminalCommand(command, { signal: () => { calls.push("signal"); }, write: data => { calls.push(data); }, kill: () => { calls.push("kill"); command.closed(null); } });
    expect(calls).toEqual(["kill"]);
    expect(command.state).toEqual({ output: "", end: { exitCode: null, stopped: true } });
  });

  it("says that its shell has yet to run it, and that this one has said nothing for long", () => {
    vi.useFakeTimers();
    try {
      const command = new TerminalCommand(token), waits = () => [command.state.start, command.page(0, 100)!.start];
      expect(waits()).toEqual(["pending", "pending"]);
      vi.advanceTimersByTime(TERMINAL_COMMAND_START_MS - 1);
      // Files that print are still at work.
      command.read("loading\r\n");
      vi.advanceTimersByTime(TERMINAL_COMMAND_START_MS - 1);
      expect(waits()).toEqual(["pending", "pending"]);
      vi.advanceTimersByTime(1);
      expect(waits()).toEqual(["silent", "silent"]);
      // It starts after all, which is heard at once even when it prints nothing.
      expect(command.read(start)).toEqual([{ data: "", command: true }]);
      expect(waits()).toEqual([undefined, undefined]);
      vi.advanceTimersByTime(60_000);
      expect(command.state).toEqual({ output: "" });
    } finally { vi.useRealTimers(); }
  });

  it("keeps the latest part of output without end, from the start of a line", () => {
    const command = new TerminalCommand(token);
    command.read(start);
    for (let line = 0; line < 60_000; line++) command.read(`line ${line}\r\n`);
    const { output, truncated } = command.state;
    expect(truncated).toBe(true);
    expect(output.length).toBeLessThanOrEqual(TERMINAL_COMMAND_OUTPUT);
    expect(output.length).toBeGreaterThan(TERMINAL_COMMAND_OUTPUT * 0.9);
    expect(output).toMatch(/^\n?line \d+\r\n/);
    expect(output.endsWith("line 59999\r\n")).toBe(true);
  });

  it("still opens a full-screen program whose beginning is gone in the full screen", () => {
    const command = new TerminalCommand(token);
    command.read(`${start}\x1b[?1049h`);
    for (let line = 0; line < 60_000; line++) command.read(`cpu ${line}\r\n`);
    expect(command.state.output.startsWith("\x1b[?1049h")).toBe(true);
    command.read("\x1b[?1049l");
    for (let line = 0; line < 60_000; line++) command.read(`done ${line}\r\n`);
    expect(command.state.output).not.toContain("\x1b[?1049h");
  });

  it("is read in pages, the end with the last one", () => {
    const command = new TerminalCommand(token);
    command.read(`motd\r\n${start}one two${end(1)}$ `);
    expect(command.page(0, 3)).toEqual({ output: "one", next: 3, gap: false });
    expect(command.page(3, 3)).toEqual({ output: " tw", next: 6, gap: false });
    expect(command.page(6, 3)).toEqual({ output: "o", next: 7, gap: false, end: { exitCode: 1 } });
    expect(command.page(8, 3)).toBeNull();
  });
});

describe("the shell of a command", () => {
  it("is only one that can say where the command ends", () => {
    for (const [shell, kind] of [["/bin/bash", "bash"], ["/bin/zsh", "zsh"], ["-zsh", "zsh"], ["/opt/homebrew/bin/fish", "fish"], ["/usr/bin/bash-5.2", "bash"],
      ["/bin/sh", null], ["/usr/bin/nu", null], ["/bin/tcsh", null], ["C:\\Windows\\cmd.exe", null]] as const) expect(commandShell(shell)).toBe(kind);
    expect(commandShellLaunch("/bin/sh", ["-l"], "ls", token)).toBeNull();
  });
});

describe("terminals nobody opened", () => {
  const terminal = (fields: Partial<HiddenCommandTerminal>): HiddenCommandTerminal => ({ command: new TerminalCommand(token), open: true, ...fields });
  const { shells, kept, finishedMs, unattendedMs } = COMMAND_TERMINAL_LIMITS, now = 10 * unattendedMs;

  it("never ends a running command while an app is there, and one without an app after a day", () => {
    const watched = terminal({}), waiting = terminal({ unattendedSince: now - unattendedMs + 1 }), alone = terminal({ unattendedSince: now - unattendedMs });
    expect(dueCommandTerminals([watched, waiting, alone], now)).toEqual({ stop: [alone], close: [], forget: [] });
  });

  it("closes the oldest finished ones first and never counts one that runs", () => {
    const finished = Array.from({ length: kept + 1 }, (_, age) => terminal({ endedAt: now - age - 1 }));
    const due = dueCommandTerminals([...finished, ...Array.from({ length: 40 }, () => terminal({}))], now);
    expect(due.stop).toEqual([]);
    expect(due.close).toEqual(finished.slice(shells, kept));
    expect(due.forget).toEqual([finished[kept]]);
  });

  it("closes those that ended in the same moment in their order", () => {
    const finished = Array.from({ length: shells + 2 }, () => terminal({ endedAt: now }));
    expect(dueCommandTerminals(finished, now).close).toEqual([finished[1], finished[0]]);
    expect(dueCommandTerminals(finished, now).close[0]).toBe(finished[1]);
  });

  it("forgets a finished one after half a day", () => {
    const old = terminal({ endedAt: now - finishedMs, open: false });
    expect(dueCommandTerminals([old], now).forget).toEqual([old]);
  });
});
