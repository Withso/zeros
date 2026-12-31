import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { TERMINAL_COMMANDS_CAPABILITY } from "@zeros/protocol/terminal-command";
import { endCommandPrograms } from "@zeros/protocol/terminal-command-shell";
import { ZerosEngine } from "../zeros-engine";
import { TerminalMirror } from "../pty/mirror";
import { PtyService, type PtyHandle, type PtySpawnRequest } from "../pty/service";
import type { EngineMessage } from "../types";
import type { TransportClient } from "../transport/types";

vi.mock("@zeros/protocol/terminal-command-shell", async original => ({ ...await original<object>(), endCommandPrograms: vi.fn() }));

let root: string;
const shellBefore = process.env.SHELL;
beforeEach(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-command-terminals-"))); process.env.SHELL = "/bin/bash"; });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
  if (shellBefore === undefined) delete process.env.SHELL; else process.env.SHELL = shellBefore;
});

type Sent = EngineMessage & Record<string, unknown>;

class Shell implements PtyHandle {
  pid = 4_000_000 + Math.floor(Math.random() * 1_000_000);
  written: string[] = [];
  killed = false;
  size: number[] = [];
  private data: (data: string) => void = () => {};
  private exit: (code: number | null, signal: number | null) => void = () => {};
  constructor(readonly request: PtySpawnRequest) {}
  spawned: (pid: number) => void = () => {};
  onSpawned(hear: (pid: number) => void) { this.spawned = hear; }
  onData(hear: (data: string) => void) { this.data = hear; }
  onExit(hear: (code: number | null, signal: number | null) => void) { this.exit = hear; }
  write(data: string) { this.written.push(data); }
  resize(cols: number, rows: number) { this.size = [cols, rows]; }
  kill() { this.killed = true; this.exit(0, 9); }
  get token() { return this.request.startCommand!.token; }
  start() { this.data(`Last login\r\n\x1b]7717;${this.token};start4711\x07`); }
  print(data: string) { this.data(data); }
  end(code: number) { this.data(`\x1b]7717;${this.token};${code}\x07$ `); }
  leave(code: number) { this.exit(code, null); }
}

function setup() {
  const engine = new ZerosEngine({ root, port: 29931 });
  const shells: Shell[] = [];
  const pty = new PtyService(root, request => { const shell = new Shell(request); shells.push(shell); return shell; }, (cols, rows) => new TerminalMirror(cols, rows));
  const state = engine as unknown as {
    pty: PtyService;
    bindTerminalOutput(): void;
    isProfileIdle(): boolean;
    router: { register(client: TransportClient): void };
    handleConnect(client: TransportClient): Promise<void>;
    handleDisconnect(client: TransportClient): void;
    dispatchMessage(message: unknown, client: TransportClient): Promise<void>;
  };
  state.pty = pty;
  state.bindTerminalOutput();
  const window = (id: string, kind: TransportClient["kind"] = "local") => {
    const sent: Sent[] = [];
    const client: TransportClient = { id, kind, send: message => { sent.push(message as Sent); }, close: () => {} };
    state.router.register(client);
    const send = (type: string, fields: Record<string, unknown>) =>
      state.dispatchMessage({ type, source: "browser", id: `${id}-${Math.random()}`, timestamp: 1, ...fields }, client);
    return {
      client, sent, send,
      of: (type: string, sessionId?: string) => sent.filter(message => message.type === type && (!sessionId || message.sessionId === sessionId)),
      run: (sessionId: string, text = "echo hi", fields: Record<string, unknown> = {}) => send("PTY_CREATE", { sessionId, cwd: root, cols: 100, rows: 20, command: { run: text }, ...fields }),
      async list() { await send("PTY_LIST", {}); return (sent.filter(message => message.type === "PTY_LIST_RESULT").at(-1)!.terminals as { sessionId: string }[]).map(terminal => terminal.sessionId); },
      output: (sessionId: string) => sent.filter(message => message.type === "PTY_DATA" && message.sessionId === sessionId && message.command === true).map(message => message.data).join(""),
      end: (sessionId: string) => sent.find(message => message.type === "PTY_DATA" && message.sessionId === sessionId && message.commandEnd)?.commandEnd,
    };
  };
  return { engine, state, pty, shells, window };
}

describe("a Local terminal that starts with a command", () => {
  it("is offered to this Mac's own windows, where the shell can do it", async () => {
    const { state, window } = setup(), own = window("own"), paired = window("paired", "cloud");
    const offered = async (at: ReturnType<typeof window>) => { await state.handleConnect(at.client); return (at.of("ENGINE_READY").at(-1)!.capabilities as string[]).includes(TERMINAL_COMMANDS_CAPABILITY); };
    expect(await offered(own)).toBe(true);
    expect(await offered(paired)).toBe(false);
    process.env.SHELL = "/bin/sh";
    expect(await offered(own)).toBe(false);
  });

  it("opens the terminal's own shell and tells only who started it what the command prints", async () => {
    const { shells, window } = setup(), one = window("one"), two = window("two");
    await one.run("a", "echo hi\necho there");
    expect(shells).toHaveLength(1);
    expect(shells[0]!.request).toMatchObject({ cwd: root, scrubEnv: false, startCommand: { text: "echo hi\necho there" } });
    expect(shells[0]!.request.command).toBeUndefined();
    expect(JSON.stringify(shells[0]!.request.env)).not.toContain(shells[0]!.token);
    expect(one.of("PTY_CREATED", "a")).toMatchObject([{ cols: 100, rows: 20, reattached: false, command: { output: "" } }]);
    shells[0]!.start(); shells[0]!.print("hi\r\n"); shells[0]!.end(3);
    expect(one.output("a")).toBe("hi\r\n");
    expect(one.end("a")).toEqual({ exitCode: 3 });
    expect(one.of("PTY_DATA", "a").map(message => message.data).join("")).toBe("Last login\r\nhi\r\n$ ");
    expect(two.sent).toEqual([]);
    expect(await two.list()).toEqual([]);
    expect(two.of("PTY_TERMINALS_CHANGED")).toEqual([]);
  });

  it("gives the command what any terminal of the person gets, no more and no less", async () => {
    const { shells, window } = setup(), one = window("one");
    await one.send("PTY_CREATE", { sessionId: "plain", cwd: root });
    await one.run("a");
    const { startCommand, ...request } = shells[1]!.request;
    expect(startCommand).toBeDefined();
    expect({ ...request, cols: 80, rows: 24 }).toEqual(shells[0]!.request);
  });

  it("runs once for the same id, however often it is asked, and shows a late window where it stands", async () => {
    const { shells, window } = setup(), one = window("one"), again = window("again");
    await Promise.all([one.run("a"), one.run("a")]);
    shells[0]!.start(); shells[0]!.print("first\r\n");
    await again.run("a", "echo other");
    expect(shells).toHaveLength(1);
    expect(again.of("PTY_CREATED", "a")).toMatchObject([{ reattached: true, command: { output: "first\r\n" } }]);
    shells[0]!.print("second\r\n"); shells[0]!.end(0);
    expect(again.output("a")).toBe("second\r\n");
    await again.send("PTY_CREATE", { sessionId: "a", command: { attach: true } });
    expect(again.of("PTY_CREATED", "a").at(-1)).toMatchObject({ command: { output: "first\r\nsecond\r\n", end: { exitCode: 0 } } });
    expect(shells[0]!.size).toEqual([]);
  });

  it("never starts anything for a window that only attaches or shows", async () => {
    const { shells, window } = setup(), one = window("one");
    await one.send("PTY_CREATE", { sessionId: "none", id: "ask-1", command: { attach: true } });
    await one.send("PTY_CREATE", { sessionId: "none", id: "ask-2", command: { show: true } });
    expect(shells).toEqual([]);
    expect(one.of("PTY_EXIT")).toMatchObject([{ reason: "not-found", requestId: "ask-1" }, { reason: "not-found", requestId: "ask-2" }]);
  });

  it("is a normal terminal for everyone once it is shown", async () => {
    const { shells, window } = setup(), one = window("one"), two = window("two");
    await one.run("a");
    shells[0]!.start(); shells[0]!.print("before\r\n");
    await one.send("PTY_CREATE", { sessionId: "a", cols: 120, rows: 40, command: { show: true } });
    expect(await two.list()).toEqual(["a"]);
    expect(two.of("PTY_TERMINALS_CHANGED")).toHaveLength(1);
    expect(one.of("PTY_CREATED", "a").at(-1)).toMatchObject({ reattached: true, cols: 120, rows: 40, replay: expect.stringContaining("before") });
    expect(shells[0]!.size).toEqual([120, 40]);
    shells[0]!.print("after\r\n"); shells[0]!.end(0);
    expect(two.output("a")).toBe("after\r\n");
    expect(one.end("a")).toEqual({ exitCode: 0 });
    await two.send("PTY_WRITE", { sessionId: "a", data: "ls\r" });
    expect(shells[0]!.written).toEqual(["ls\r"]);
    shells[0]!.leave(0);
    expect(two.of("PTY_EXIT", "a")).toHaveLength(1);
    expect(await two.list()).toEqual(["a"]);
  });

  it("keeps what a command printed whose shell is gone, also for the terminal", async () => {
    const { pty, shells, window } = setup(), one = window("one");
    await one.run("a", "exec true");
    shells[0]!.start(); shells[0]!.print("replaced\r\n"); shells[0]!.leave(4);
    expect(one.end("a")).toEqual({ exitCode: 4 });
    expect(pty.has("a")).toBe(false);
    await one.send("PTY_CREATE", { sessionId: "a", command: { show: true } });
    expect(shells).toHaveLength(1);
    expect(one.of("PTY_CREATED", "a").at(-1)).toMatchObject({ pid: 0, replay: "replaced\r\n", command: { end: { exitCode: 4 } } });
    expect(one.sent.at(-1)).toMatchObject({ type: "PTY_EXIT", sessionId: "a", exitCode: 4 });
    // Like any terminal whose shell ended: listed, and started anew when the person asks.
    expect(await one.list()).toEqual(["a"]);
    await one.send("PTY_CREATE", { sessionId: "a", cwd: root });
    expect(shells[1]!.request.startCommand).toBeUndefined();
    expect(one.of("PTY_CREATED", "a").at(-1)).toMatchObject({ reattached: false });
  });

  it.skipIf(process.platform !== "linux")("ends what a shell leaves running that goes with its command, and leaves the person's own terminal alone", async () => {
    const { shells, window } = setup(), one = window("one");
    const alive = (id: number) => { try { process.kill(id, 0); return true; } catch { return false; } };
    /** A shell that is gone, whose program goes on in its terminal. */
    const left = async (shell: Shell) => {
      const real = spawn("/bin/sh", ["-c", "sleep 300 >/dev/null 2>&1 & echo $!"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
      const program = await new Promise<number>(resolve => { let said = ""; real.stdout.on("data", data => { said += data; }); real.on("close", () => resolve(Number(said))); });
      onTestFinished(() => { if (alive(program)) process.kill(program, "SIGKILL"); });
      shell.spawned(real.pid!);
      return program;
    };
    await one.run("a"); shells[0]!.start();
    const hidden = await left(shells[0]!);
    expect(alive(hidden)).toBe(true);
    shells[0]!.leave(4);
    await vi.waitFor(() => expect([alive(hidden), one.end("a")]).toEqual([false, { exitCode: 4 }]));
    await one.run("b"); shells[1]!.start();
    await one.send("PTY_CREATE", { sessionId: "b", command: { show: true } });
    shells[1]!.end(0);
    const own = await left(shells[1]!);
    shells[1]!.leave(0);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(alive(own)).toBe(true);
  });

  it("stops the command and keeps the shell, and ends both when that doesn't help", async () => {
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    const { shells, window } = setup(), one = window("one");
    await one.run("a"); await one.run("b");
    vi.useFakeTimers();
    for (const shell of shells) shell.start();
    await one.send("PTY_KILL", { sessionId: "a", stop: true }); await one.send("PTY_KILL", { sessionId: "b", stop: true });
    expect(signal.mock.calls).toEqual(shells.map(shell => [shell.pid, "SIGUSR2"]));
    expect(shells.map(shell => shell.killed)).toEqual([false, false]);
    vi.advanceTimersByTime(100);
    expect(shells.map(shell => shell.written)).toEqual([["\x03"], ["\x03"]]);
    shells[0]!.end(130);
    vi.advanceTimersByTime(3_000);
    expect(shells.map(shell => shell.killed)).toEqual([false, true]);
    // The first one ended without a word of the stop, so what it left is ended from outside.
    expect(vi.mocked(endCommandPrograms).mock.calls).toEqual([[shells[0]!.pid, 4711]]);
    expect(one.end("a")).toEqual({ exitCode: 130, stopped: true });
    expect(one.end("b")).toEqual({ exitCode: null, stopped: true });
  });

  it("never runs a command that is stopped before its shell got to it", async () => {
    const { pty, shells, window } = setup(), one = window("one"), late = window("late");
    // Its shell still reads the person's own files.
    await one.run("a");
    shells[0]!.print("Update now? ");
    await one.send("PTY_KILL", { sessionId: "a", stop: true });
    expect(shells[0]).toMatchObject({ killed: true, written: [] });
    expect(one.end("a")).toEqual({ exitCode: null, stopped: true });
    // Its environment is still being prepared.
    const opening = one.run("b");
    await one.send("PTY_KILL", { sessionId: "b", stop: true });
    await opening;
    expect([shells.length, pty.list()]).toEqual([1, []]);
    expect(one.of("PTY_CREATED", "b")).toMatchObject([{ command: { output: "", end: { exitCode: null, stopped: true } } }]);
    expect(one.of("PTY_EXIT", "b")).toEqual([]);
    await late.send("PTY_CREATE", { sessionId: "b", command: { attach: true } });
    expect(late.of("PTY_CREATED", "b")).toMatchObject([{ command: { end: { exitCode: null, stopped: true } } }]);
  });

  it("ends one that is closed, also while its shell still opens", async () => {
    const { pty, shells, window } = setup(), one = window("one");
    await one.run("a");
    await one.send("PTY_KILL", { sessionId: "a" });
    expect(shells[0]!.killed).toBe(true);
    await one.send("PTY_CREATE", { sessionId: "a", command: { attach: true } });
    expect(one.of("PTY_EXIT").at(-1)).toMatchObject({ reason: "not-found" });
    const opening = one.run("b");
    await one.send("PTY_KILL", { sessionId: "b" });
    await opening;
    expect(pty.list()).toEqual([]);
  });

  it("goes on without its window for a day, then ends and says so", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(process, "kill").mockReturnValue(true);
    const { engine, state, shells, window } = setup(), one = window("one");
    await one.run("a"); await one.run("b");
    for (const shell of shells) shell.start();
    state.handleDisconnect(one.client);
    const sweep = () => (engine as unknown as { commands: { sweep(): void } }).commands.sweep();
    now += 23 * 60 * 60_000; sweep();
    const back = window("one");
    await back.send("PTY_CREATE", { sessionId: "a", command: { attach: true } });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    now += 60 * 60_000; sweep();
    vi.advanceTimersByTime(3_100);
    expect(shells.map(shell => shell.killed)).toEqual([false, true]);
    await back.send("PTY_CREATE", { sessionId: "b", command: { attach: true } });
    expect(back.of("PTY_CREATED", "b").at(-1)).toMatchObject({ command: { end: { exitCode: null, stopped: "unattended" } } });
  });

  it("holds nothing up once its command is over", async () => {
    const { engine, state, shells, window } = setup(), one = window("one");
    Object.assign(engine, { running: true });
    await one.run("a");
    shells[0]!.start();
    expect(state.isProfileIdle()).toBe(false);
    shells[0]!.end(0);
    expect(state.isProfileIdle()).toBe(true);
    await one.send("PTY_CREATE", { sessionId: "a", command: { show: true } });
    expect(state.isProfileIdle()).toBe(false);
  });

  it("keeps no workspace from being archived once its command is over, and ends there before that", async () => {
    const { state, pty, shells, window } = setup(), one = window("one");
    const { workspace } = state as unknown as { workspace: { workspaceIdForCwd(cwd: string): string | null; workspaceArchiveInUse(id: string, cwd: string): boolean;
      workspaceProcessReaper(id: string, cwd: string, mode: "idle-only" | "stop-processes"): Promise<void> } };
    await one.run("done"); await one.run("busy");
    for (const shell of shells) shell.start();
    vi.spyOn(workspace, "workspaceIdForCwd").mockImplementation(cwd => cwd === root ? "ws_run" : null);
    shells[0]!.end(0);
    expect(workspace.workspaceArchiveInUse("ws_run", root)).toBe(true);
    shells[1]!.end(0);
    expect(workspace.workspaceArchiveInUse("ws_run", root)).toBe(false);
    await workspace.workspaceProcessReaper("ws_run", root, "idle-only");
    expect(pty.list()).toEqual([]);
    await one.send("PTY_CREATE", { sessionId: "done", command: { attach: true } });
    expect(one.of("PTY_EXIT").at(-1)).toMatchObject({ reason: "not-found" });
  });

  it("opens only in the folder that was asked for", async () => {
    const { shells, window } = setup(), one = window("one"), elsewhere = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-elsewhere-")));
    try {
      const run = async (cwd: string) => { const before = shells.length; await one.run(`in-${Math.random()}`, "pwd", { cwd }); return shells.slice(before).map(shell => shell.request.cwd); };
      expect(await run(elsewhere)).toEqual([]);
      expect(await run(path.join(root, "gone"))).toEqual([]);
      expect(one.of("PTY_EXIT")).toMatchObject([{ exitCode: null, requestId: expect.any(String) }, { exitCode: null, requestId: expect.any(String) }]);
      mkdirSync(path.join(elsewhere, "app/.zeros-sync"), { recursive: true });
      writeFileSync(path.join(elsewhere, "app/.zeros-sync/root.json"), "{}");
      expect(await run(path.join(elsewhere, "app"))).toEqual([path.join(elsewhere, "app")]);
      expect(await run(elsewhere)).toEqual([elsewhere]);
    } finally { rmSync(elsewhere, { recursive: true, force: true }); }
  });

  it("isn't for a paired device, nor for the id of another terminal", async () => {
    const { pty, shells, window } = setup(), paired = window("paired", "cloud"), one = window("one");
    await paired.run("a");
    pty.create({ sessionId: "plain", resolvedCwd: root });
    await one.run("plain");
    await one.run("mine");
    await paired.send("PTY_CREATE", { sessionId: "mine", command: { attach: true } });
    await paired.send("PTY_WRITE", { sessionId: "mine", data: "x" });
    await paired.send("PTY_KILL", { sessionId: "mine", stop: true });
    expect(shells).toHaveLength(2);
    expect(shells[1]!.written).toEqual([]);
    expect(paired.of("PTY_CREATED")).toEqual([]);
    expect(one.of("PTY_CREATED").map(message => message.sessionId)).toEqual(["mine"]);
  });
});
