import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage, PtyDataMessage } from "@zeros/protocol/messages";
import type { AppClient } from "../../agents";
import { browserFrame } from "../../__tests__/worker-fixtures";
import { repositoryFixture } from "../../workspace/__tests__/repository-fixture";
import type { TerminalMirror } from "../mirror";
import { Terminals, type TerminalProcess, type TerminalSpawnOptions } from "../service";

const services: Terminals[] = [];
afterEach(async () => { vi.useRealTimers(); for (const service of services.splice(0)) await service.dispose(); vi.restoreAllMocks(); });

const frame = (type: string, fields: Record<string, unknown> = {}) => browserFrame(type, fields) as unknown as BridgeMessage;
class Shell implements TerminalProcess {
  written: string[] = []; size: number[] = [];
  private data: (data: string) => void = () => {};
  private exit: (exit: { exitCode: number; signal?: number }) => void = () => {};
  constructor(readonly pid: number, readonly options: TerminalSpawnOptions) {}
  onData(hear: (data: string) => void) { this.data = hear; return { dispose() {} }; }
  onExit(hear: (exit: { exitCode: number; signal?: number }) => void) { this.exit = hear; return { dispose() {} }; }
  write(data: string) { this.written.push(data); }
  resize(cols: number, rows: number) { this.size = [cols, rows]; }
  kill() { this.exit({ exitCode: 0, signal: 9 }); }
  pause() {} resume() {}
  /** What a program that looks through the arguments doesn't see. */
  get text() { return this.options.args.join("\n").replace(/\\x([0-9a-f]{2})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16))); }
  get token() { return /7717;([0-9a-f]{32});start/.exec(this.text)![1]!; }
  start() { this.data(`Welcome\r\n\x1b]7717;${this.token};start4711\x07`); }
  print(data: string) { this.data(data); }
  finish(code: number) { this.data(`\x1b]7717;${this.token};${code}\x07$ `); }
  leave(code: number) { this.exit({ exitCode: code }); }
}

/** Without the timers of a real screen, so that a test can move the clock. */
class Screen {
  private text = "";
  write(data: string) { this.text += data; }
  async flush() {} resize() {} dispose() {} setScrollbackBytes() {}
  clear() { this.text = ""; }
  async snapshot() { return { data: this.text, bytes: this.text.length, truncated: false }; }
  async lines() { return { lines: this.text.split("\r\n"), truncated: false }; }
}

async function setup(options: Partial<ConstructorParameters<typeof Terminals>[1]> = {}) {
  const { scope, root } = await repositoryFixture(), shells: Shell[] = [];
  let opens: Promise<void> | undefined;
  const hold = () => { let open!: () => void; opens = new Promise<void>(resolve => { open = resolve; }); return open; };
  const notices: BridgeMessage[] = [], ended: number[] = [], terminated: number[] = [], rested: [number, number | undefined][] = [];
  const service = new Terminals(scope, { spawn: async spawn => { const shell = new Shell(5_000_000 + shells.length, spawn); shells.push(shell); await opens; return shell; },
    mirror: () => new Screen() as unknown as TerminalMirror,
    broadcast: message => { notices.push(message); }, terminate: pid => { terminated.push(pid); }, rest: (pid, before) => { rested.push([pid, before]); }, end: pid => { ended.push(pid); }, ...options });
  services.push(service);
  const window = (id: string) => {
    const frames: BridgeMessage[] = [], client: AppClient = { id, send: async message => { frames.push(message); } };
    const send = (type: string, fields: Record<string, unknown> = {}) => service.handle(client, frame(type, fields));
    const data = () => frames.filter((message): message is PtyDataMessage => message.type === "PTY_DATA");
    return {
      client, frames, send,
      run: (sessionId: string, text = "echo hi") => send("PTY_CREATE", { sessionId, command: { run: text } }),
      last: (type: string) => frames.filter(message => message.type === type).at(-1),
      async list() { await send("PTY_LIST"); const reply = frames.at(-1); return reply?.type === "PTY_LIST_RESULT" ? reply.terminals.map(terminal => terminal.sessionId) : []; },
      output: (sessionId: string) => data().filter(message => message.sessionId === sessionId && message.command).map(message => message.data).join(""),
      end: (sessionId: string) => data().find(message => message.sessionId === sessionId && message.commandEnd)?.commandEnd,
    };
  };
  return { service, scope, root, hold, shells, notices, ended, terminated, rested, window };
}

it("starts the workspace's own shell with the command, which only its viewers and no list know", async () => {
  const { service, shells, notices, window } = await setup({ environment: { PATH: "/usr/bin:/bin" } }), one = window("one"), two = window("two");
  await one.send("PTY_CREATE", { sessionId: "plain" });
  notices.length = 0;
  await one.run("a", "echo hi\necho there");
  // Its shell gets what any other gets here, and no program can read the command from the arguments.
  expect(shells[1]!.options.args.slice(-3)).toEqual(["/bin/bash", "-l", "-i"]);
  expect(shells[1]!.options.args.join("\n")).not.toContain("echo there");
  expect({ ...shells[1]!.options, shell: "", args: [], cwd: "" }).toEqual({ ...shells[0]!.options, shell: "", args: [], cwd: "" });
  expect(JSON.stringify(shells[1]!.options.env)).not.toContain(shells[1]!.token);
  expect(one.last("PTY_CREATED")).toMatchObject({ sessionId: "a", replay: "", command: { output: "" } });
  shells[1]!.start(); shells[1]!.print("hi\r\n"); shells[1]!.finish(3); await service.flush();
  expect(one.output("a")).toBe("hi\r\n");
  expect(one.end("a")).toEqual({ exitCode: 3 });
  expect(JSON.stringify(one.frames)).not.toContain("7717");
  expect(await two.list()).toEqual(["plain"]);
  expect(two.frames.filter(message => message.type === "PTY_DATA")).toEqual([]);
  expect(notices).toEqual([]);
  expect((await service.output({ maxLines: 50 }))?.terminalId).toBe("plain");
  expect(await service.output({ terminalId: "a", maxLines: 50 })).toBeUndefined();
});

it("runs once for the same id and gives a view that comes back all of its output", async () => {
  const { service, shells, hold, window } = await setup(), one = window("one");
  await Promise.all([one.run("a"), one.run("a")]);
  shells[0]!.start(); shells[0]!.print("first\r\n"); await service.flush();
  service.detach(one.client);
  shells[0]!.print("second\r\n"); shells[0]!.finish(0); await service.flush();
  const again = window("again");
  await again.send("PTY_CREATE", { sessionId: "a", cols: 10, rows: 5, command: { attach: true } });
  expect(shells).toHaveLength(1);
  expect(shells[0]!.size).toEqual([]);
  expect(again.last("PTY_CREATED")).toMatchObject({ reattached: true, command: { output: "first\r\nsecond\r\n", end: { exitCode: 0 } } });
  // Also while its shell still opens.
  const open = hold(), opening = again.run("b"), attached = window("attached");
  await expect.poll(() => shells.length).toBe(2);
  const attaching = attached.send("PTY_CREATE", { sessionId: "b", command: { attach: true } });
  open(); await Promise.all([opening, attaching]);
  expect(attached.last("PTY_CREATED")).toMatchObject({ sessionId: "b" });
});

it("never starts anything for a view that only attaches or shows, nor runs in another terminal", async () => {
  const { shells, window } = await setup(), one = window("one");
  await one.send("PTY_CREATE", { sessionId: "none", id: "ask-1", command: { attach: true } });
  await one.send("PTY_CREATE", { sessionId: "none", id: "ask-2", command: { show: true } });
  expect(one.frames).toMatchObject([{ type: "PTY_EXIT", reason: "not-found", requestId: "ask-1" }, { type: "PTY_EXIT", reason: "not-found", requestId: "ask-2" }]);
  await one.send("PTY_CREATE", { sessionId: "plain" });
  await one.send("PTY_CREATE", { sessionId: "plain", id: "ask-3", command: { run: "ls" } });
  expect(one.last("PTY_EXIT")).toMatchObject({ reason: "spawn-failed", requestId: "ask-3" });
  expect(shells).toHaveLength(1);
});

it("is a normal terminal once it is shown, with its screen and the command's later output", async () => {
  const { service, shells, notices, window } = await setup(), one = window("one"), two = window("two");
  await one.run("a");
  shells[0]!.start(); shells[0]!.print("before\r\n"); await service.flush(); notices.length = 0;
  await one.send("PTY_CREATE", { sessionId: "a", cols: 120, rows: 40, command: { show: true } });
  expect(one.last("PTY_CREATED")).toMatchObject({ reattached: true, cols: 120, rows: 40, replay: expect.stringContaining("before") });
  expect(notices).toMatchObject([{ type: "PTY_TERMINALS_CHANGED" }]);
  expect(await two.list()).toEqual(["a"]);
  shells[0]!.print("after\r\n"); shells[0]!.finish(0); await service.flush();
  expect(one.output("a")).toBe("before\r\nafter\r\n");
  expect(one.end("a")).toEqual({ exitCode: 0 });
  // An app that doesn't know such terminals attaches as to any other.
  await two.send("PTY_CREATE", { sessionId: "a" });
  expect(two.last("PTY_CREATED")).toMatchObject({ reattached: true, replay: expect.stringContaining("after") });
  expect(two.last("PTY_CREATED")).not.toHaveProperty("command");
});

it("stops the command alone, and everything in its terminal when that doesn't help", async () => {
  const { service, shells, ended, terminated, rested, window } = await setup(), one = window("one");
  await one.run("a"); await one.run("b");
  for (const shell of shells) shell.start();
  await service.flush();
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  await one.send("PTY_KILL", { sessionId: "a", stop: true }); await one.send("PTY_KILL", { sessionId: "b", stop: true });
  expect(terminated).toEqual(shells.map(shell => shell.pid));
  vi.advanceTimersByTime(100);
  expect(shells.map(shell => shell.written)).toEqual([["\x03"], ["\x03"]]);
  shells[0]!.finish(130); await service.flush();
  vi.advanceTimersByTime(3_000); await service.flush();
  expect(ended).toEqual([shells[1]!.pid]);
  // The first one ended without a word of the stop, so what it left is ended from outside.
  expect(rested).toEqual([[shells[0]!.pid, 4711]]);
  expect([one.end("a"), one.end("b")]).toEqual([{ exitCode: 130, stopped: true }, { exitCode: null, stopped: true }]);
});

it.each([true, false])("ends a stopped shell for good only after what it said was read, and doesn't wait for that forever: %s", async arrive => {
  const { service, shells, ended, window } = await setup(), one = window("one"), slow = window("slow");
  await one.run("a"); await one.run("b");
  for (const shell of shells) shell.start();
  await service.flush();
  let arrives = () => {};
  for (const sessionId of ["a", "b"]) await slow.send("PTY_CREATE", { sessionId, command: { attach: true } });
  slow.client.send = () => new Promise<void>(resolve => { const last = arrives; arrives = () => { last(); resolve(); }; });
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  for (const sessionId of ["a", "b"]) await one.send("PTY_KILL", { sessionId, stop: true });
  for (const shell of shells) shell.print("bye\r\n");
  // Said in time, and still waits for its turn.
  shells[0]!.finish(130);
  const turn = () => new Promise(resolve => setImmediate(resolve));
  await turn(); vi.advanceTimersByTime(3_100); await turn();
  expect(ended).toEqual([]);
  if (arrive) { arrives(); await turn(); }
  else vi.advanceTimersByTime(1_000);
  expect(ended).toEqual(arrive ? [shells[1]!.pid] : shells.map(shell => shell.pid));
  slow.client.send = async () => {};
  arrives(); await service.flush();
  expect([one.end("a"), one.end("b")]).toEqual([{ exitCode: 130, stopped: true }, { exitCode: null, stopped: true }]);
});

it("never runs a command that is stopped before its shell got to it", async () => {
  let preparing = () => {};
  const { service, shells, ended, terminated, window } = await setup({ currentGitEnvironment: () => { preparing(); return {}; } }), one = window("one");
  await one.run("a"); shells[0]!.print("Update now? "); await service.flush();
  await one.send("PTY_KILL", { sessionId: "a", stop: true }); await service.flush();
  expect([ended, terminated, shells[0]!.written]).toEqual([[shells[0]!.pid], [], []]);
  expect(one.end("a")).toEqual({ exitCode: null, stopped: true });
  // While its environment is prepared: no shell opens.
  let stopping: Promise<void> | undefined;
  preparing = () => { stopping = one.send("PTY_KILL", { sessionId: "b", stop: true }); };
  await one.run("b"); await stopping;
  expect(shells).toHaveLength(1);
  expect(one.last("PTY_CREATED")).toMatchObject({ sessionId: "b", command: { output: "", end: { exitCode: null, stopped: true } } });
  expect(one.last("PTY_EXIT")).toMatchObject({ sessionId: "a" });
  expect(service.runtimeBusy).toBe(false);
});

it("ends one that is closed with all it started, and keeps what a command printed whose shell is gone", async () => {
  const { service, shells, ended, window } = await setup(), one = window("one");
  await one.run("a"); await one.run("b", "exec true");
  await one.send("PTY_KILL", { sessionId: "a" });
  expect(ended).toEqual([shells[0]!.pid]);
  await one.send("PTY_CREATE", { sessionId: "a", command: { attach: true } });
  expect(one.last("PTY_EXIT")).toMatchObject({ reason: "not-found" });
  shells[1]!.start(); shells[1]!.print("replaced\r\n"); shells[1]!.leave(4); await service.flush();
  expect(one.end("b")).toEqual({ exitCode: 4 });
  await one.send("PTY_CREATE", { sessionId: "b", command: { show: true } });
  expect(one.last("PTY_CREATED")).toMatchObject({ replay: expect.stringContaining("replaced"), command: { end: { exitCode: 4 } } });
  expect(one.last("PTY_EXIT")).toMatchObject({ sessionId: "b", exitCode: 4 });
  expect(shells).toHaveLength(2);
});

it("ends what a shell leaves running that goes with its command, and leaves the person's own terminal alone", async () => {
  const { service, shells, ended, window } = await setup(), one = window("one");
  await one.run("a", "sleep 300 & exec true"); shells[0]!.start();
  await one.run("b"); shells[1]!.start(); await one.send("PTY_CREATE", { sessionId: "b", command: { show: true } });
  await one.run("c", "sleep 300 & exec true"); shells[2]!.start(); await one.send("PTY_CREATE", { sessionId: "c", command: { show: true } });
  shells[1]!.finish(0); await service.flush();
  for (const shell of shells) shell.leave(4);
  // Before anybody hears of the end.
  expect(ended).toEqual([shells[0]!.pid, shells[2]!.pid]);
  await service.flush();
  expect([one.end("a"), one.end("b"), one.end("c")]).toEqual([{ exitCode: 4 }, { exitCode: 0 }, { exitCode: 4 }]);
});

it("neither keeps the workspace busy nor takes a place once its command is over", async () => {
  const { service, shells, window } = await setup(), one = window("one");
  for (let i = 0; i < 9; i++) { await one.run(`done-${i}`); shells[i]!.start(); shells[i]!.finish(0); }
  await service.flush();
  expect(service.runtimeBusy).toBe(false);
  // The newest eight keep their shell, for the arrow.
  expect([...service.shellPids().values()]).toEqual(Array.from({ length: 8 }, (_, i) => `done-${i + 1}`));
  for (let i = 0; i < 32; i++) await one.send("PTY_CREATE", { sessionId: `plain-${i}` });
  expect(one.last("PTY_CREATED")).toMatchObject({ sessionId: "plain-31" });
  await one.run("too-many");
  expect(one.last("PTY_EXIT")).toMatchObject({ sessionId: "too-many", failure: "limit" });
  expect(service.runtimeBusy).toBe(true);
});

it("goes on without an app for a day, then ends and says so", async () => {
  const { service, shells, ended, window } = await setup(), one = window("one");
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  await one.run("a"); await one.run("b");
  for (const shell of shells) shell.start();
  await service.flush();
  service.detach(one.client);
  await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
  const back = window("back");
  await back.send("PTY_CREATE", { sessionId: "a", command: { attach: true } });
  await vi.advanceTimersByTimeAsync(61 * 60_000 + 5 * 60_000);
  await service.flush();
  expect(ended).toEqual([shells[1]!.pid]);
  await back.send("PTY_CREATE", { sessionId: "b", command: { attach: true } });
  expect(back.last("PTY_CREATED")).toMatchObject({ command: { end: { exitCode: null, stopped: "unattended" } } });
});

it("also ends one whose app was gone before it had the answer", async () => {
  const { service, shells, hold, ended, window } = await setup(), one = window("one"), open = hold();
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
  const opening = one.run("a");
  await vi.waitFor(() => expect(shells).toHaveLength(1));
  service.detach(one.client);
  open(); await opening;
  shells[0]!.start(); await service.flush();
  expect(one.last("PTY_CREATED")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(23 * 60 * 60_000);
  expect(ended).toEqual([]);
  await vi.advanceTimersByTimeAsync(61 * 60_000 + 5 * 60_000);
  expect(ended).toEqual([shells[0]!.pid]);
});

it("says in the command's own output why the computer ended a program", async () => {
  const { service, shells, window } = await setup(), one = window("one");
  await one.run("a"); shells[0]!.start(); await service.flush();
  await service.notice("a", "out of memory\r\n");
  expect(one.output("a")).toBe("out of memory\r\n");
});

it("runs in the real shell, keeps the workspace's prompt behind it and ends what ignores a hangup", async () => {
  const { scope, root } = await repositoryFixture();
  const service = new Terminals(scope, { environment: { PATH: "/usr/bin:/bin", HOME: root, USER: "fixture", SHELL: "/bin/bash" } }); services.push(service);
  const frames: BridgeMessage[] = [], client: AppClient = { id: "a", send: async message => { frames.push(message); } };
  const data = (sessionId: string) => frames.filter((message): message is PtyDataMessage => message.type === "PTY_DATA" && message.sessionId === sessionId);
  const printed = (sessionId: string) => data(sessionId).map(message => message.data).join("");
  await service.handle(client, frame("PTY_CREATE", { sessionId: "real", cols: 100, rows: 30, command: { run: "cd /tmp\nprintf 'one\\ntwo\\n'\nfalse" } }));
  await expect.poll(() => data("real").find(message => message.commandEnd)?.commandEnd, { timeout: 5_000 }).toEqual({ exitCode: 1 });
  expect(data("real").filter(message => message.command).map(message => message.data).join("")).toBe("one\r\ntwo\r\n");
  await expect.poll(() => printed("real"), { timeout: 5_000 }).toMatch(/\]133;A[^]*zeros@\d+-[^]*\/tmp/);
  await service.handle(client, frame("PTY_CREATE", { sessionId: "deaf", command: { run: "trap '' HUP INT TERM\n(echo up $BASHPID; exec sleep 300) &\nwait" } }));
  await expect.poll(() => printed("deaf"), { timeout: 5_000 }).toMatch(/up \d+/);
  const child = Number(/up (\d+)/.exec(printed("deaf"))![1]);
  await service.handle(client, frame("PTY_KILL", { sessionId: "deaf" }));
  await expect.poll(() => { try { process.kill(child, 0); return "alive"; } catch { return "gone"; } }, { timeout: 5_000 }).toBe("gone");
}, 20_000);
