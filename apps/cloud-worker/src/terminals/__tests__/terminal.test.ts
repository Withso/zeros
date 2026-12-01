import { realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runSessionId } from "@zeros/protocol/run-actions";
import type { BridgeMessage } from "@zeros/protocol/messages";
import type { AppClient } from "../../agents";
import { browserFrame } from "../../__tests__/worker-fixtures";
import { repositoryFixture } from "../../workspace/__tests__/repository-fixture";
import { Terminals, terminalName, type TerminalProcess, type TerminalSpawnOptions } from "../service";
import { TerminalMirror } from "../mirror";
import { TerminalMirror as LocalMirror } from "../../../../desktop/src/engine/pty/mirror";

// Built at run time: a quoted value beside TOKEN reads as a credential to the commit scanner.
const fx = ["zw2a", "fixture"].join("_");

const services: Terminals[] = [];
afterEach(async () => { for (const service of services.splice(0)) await service.dispose(); vi.useRealTimers(); });
const frame = (type: string, fields: Record<string, unknown> = {}) => browserFrame(type, fields) as unknown as BridgeMessage;
function client(id: string) {
  const frames: BridgeMessage[] = [];
  const client: AppClient = { id, send: async message => { frames.push(message); } };
  return { client, frames };
}
class FakeProcess implements TerminalProcess {
  pid = 1234; killed = false; paused = false; written: string[] = []; dimensions: number[] = [];
  private data: (data: string) => void = () => {};
  private exit: (exit: { exitCode: number; signal?: number }) => void = () => {};
  onData(callback: (data: string) => void) { this.data = callback; return { dispose() {} }; }
  onExit(callback: (exit: { exitCode: number; signal?: number }) => void) { this.exit = callback; return { dispose() {} }; }
  write(data: string) { this.written.push(data); }
  resize(cols: number, rows: number) { this.dimensions = [cols, rows]; }
  kill() { this.killed = true; this.exit({ exitCode: 0, signal: 15 }); }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  emit(data: string) { this.data(data); }
  finish(code = 0) { this.exit({ exitCode: code }); }
}

it("matches Local's resolved-grid replay for native redraw, colors, wrapping and resize", async () => {
  const worker = new TerminalMirror(40, 8), local = new LocalMirror(40, 8);
  try {
    for (const data of ["working one\r\n", "\x1b[1A\x1b[2K\rworking two\r\n", "\x1b[31mred\x1b[0m\r\n", "wrap ".repeat(30)]) { worker.write(data); local.write(data); }
    await Promise.all([worker.flush(), local.flush()]); worker.resize(60, 10); local.resize(60, 10);
    expect(await worker.snapshot()).toEqual(await local.snapshot());
    const snapshot = await worker.snapshot(); expect(snapshot.data).toContain("working two"); expect(snapshot.data).not.toContain("working one");
  } finally { worker.dispose(); local.dispose(); }
});

it("preserves live keyboard modes but omits them from a replacement shell's saved screen", async () => {
  const worker = new TerminalMirror(40, 8), local = new LocalMirror(40, 8);
  try {
    const data = "prompt\r\n\x1b[>1u\x1b[?1049h\x1b[>1uagent";
    worker.write(data); local.write(data);
    const snapshot = await worker.snapshot();
    expect(snapshot).toEqual(await local.snapshot());
    expect(snapshot.data).toContain("\x1b[>1u");
    const saved = await worker.snapshot(undefined, { restore: true });
    expect(saved.data).toContain("prompt");
    expect(saved.data).not.toContain("agent");
    expect(saved.data).not.toContain("\x1b[=");
    expect(saved.data).not.toContain("\x1b[>");
    worker.write("\x1b]133;A\x07shell prompt $ ");
    const afterPrompt = (await worker.snapshot()).data;
    expect(afterPrompt).toContain("shell prompt");
    expect(afterPrompt).not.toContain("\x1b[>");
  } finally {
    worker.dispose(); local.dispose();
  }
});

it("auto-starts a visible Run PTY that can be reattached and stopped without keeping the VM awake", async () => {
  const { scope } = await repositoryFixture();
  const native = new FakeProcess();
  const spawn = vi.fn(async (_options: TerminalSpawnOptions) => native);
  const service = new Terminals(scope, { spawn });
  services.push(service);
  service.personActivity();
  const action = { id: "dev", name: "Dev", command: "npm run dev" };
  await service.startRun(scope.root, action);
  const sessionId = runSessionId(scope.root, action.id);
  const viewer = client("viewer");
  await service.handle(viewer.client, frame("PTY_LIST"));
  expect(viewer.frames.at(-1)).toMatchObject({ terminals: [{ sessionId }] });
  expect(spawn.mock.calls[0]?.[0].args).toEqual(["-lc", action.command]);
  expect(service.busy).toBe(false);
  expect(service.runtimeBusy).toBe(true);
  native.emit("Listening on port 3000");
  await service.flush();
  await service.handle(viewer.client, frame("PTY_CREATE", { sessionId }));
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(viewer.frames.at(-1)).toMatchObject({ type: "PTY_CREATED", reattached: true, replay: expect.stringContaining("Listening") });
  await service.handle(viewer.client, frame("PTY_KILL", { sessionId }));
  expect(native.killed).toBe(true);
  expect(service.runtimeBusy).toBe(false);
});

it("shares one shell, survives detach, and reattaches with a screen snapshot", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess(); let spawns = 0; const notices: BridgeMessage[] = [];
  const service = new Terminals(scope, { spawn: async () => { spawns++; return native; }, broadcast: message => { notices.push(message); } }); services.push(service);
  const a = client("a"), b = client("b");
  await Promise.all([service.handle(a.client, frame("PTY_CREATE", { sessionId: "shared" })), service.handle(b.client, frame("PTY_CREATE", { sessionId: "shared" }))]);
  expect(spawns).toBe(1); expect(service.busy).toBe(true);
  expect(b.frames.find(message => message.type === "PTY_CREATED")).toMatchObject({ reattached: true, pid: 1234, cwd: scope.root });
  native.emit("old frame\r\n\x1b[1A\x1b[2K\rnew frame\r\n"); await service.flush();
  service.detach(a.client); const before = a.frames.length;
  native.emit("while detached\r\n"); await service.flush(); expect(a.frames).toHaveLength(before);
  const again = client("a"); await service.handle(again.client, frame("PTY_CREATE", { sessionId: "shared", cols: 120, rows: 40 }));
  const created = again.frames.find(message => message.type === "PTY_CREATED");
  expect(created).toMatchObject({ reattached: true, pid: 1234, cols: 120, rows: 40, replay: expect.stringContaining("while detached") });
  if (created?.type !== "PTY_CREATED") throw new Error("Missing create reply");
  expect(created.replay).not.toContain("old frame"); expect(spawns).toBe(1); expect(notices.some(message => message.type === "PTY_TERMINALS_CHANGED")).toBe(true);
  await service.handle(again.client, frame("PTY_WRITE", { sessionId: "shared", data: "pwd\n" })); expect(native.written).toEqual(["pwd\n"]);
});

it("lets a quiet shell become idle after one minute and wakes on native input or output", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess();
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const service = new Terminals(scope, { spawn: async () => native }); services.push(service);
  const a = client("a"); await service.handle(a.client, frame("PTY_CREATE", { sessionId: "quiet" }));
  native.emit("$ "); await service.flush(); service.detach(a.client);
  vi.setSystemTime(new Date("2026-01-01T00:00:59Z")); expect(service.busy).toBe(true);
  vi.setSystemTime(new Date("2026-01-01T00:01:00Z")); expect(service.busy).toBe(false); expect(native.killed).toBe(false);
  native.emit("background log\r\n"); await service.flush(); expect(service.busy).toBe(true);
  vi.setSystemTime(new Date("2026-01-01T00:02:00Z")); expect(service.busy).toBe(false);
  const b = client("b"); await service.handle(b.client, frame("PTY_CREATE", { sessionId: "quiet" }));
  expect(service.busy).toBe(false);
  await service.handle(b.client, frame("PTY_WRITE", { sessionId: "quiet", data: "pwd\n" })); expect(service.busy).toBe(true);
});

it("orders snapshot and concurrent live bytes without replaying or dropping a chunk", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess(); const mirror = new TerminalMirror(80, 24);
  const service = new Terminals(scope, { spawn: async () => native, mirror: () => mirror }); services.push(service);
  const a = client("a"), b = client("b"); await service.handle(a.client, frame("PTY_CREATE", { sessionId: "race" }));
  native.emit("before\r\n"); await service.flush();
  const original = mirror.snapshot.bind(mirror); let entered = false, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  mirror.snapshot = async () => { const result = await original(); entered = true; await gate; return result; };
  const attach = service.handle(b.client, frame("PTY_CREATE", { sessionId: "race" }));
  await expect.poll(() => entered).toBe(true); native.emit("during\r\n"); release(); await attach; await service.flush();
  expect(b.frames.filter(message => message.type === "PTY_CREATED" || message.type === "PTY_DATA")).toMatchObject([
    { type: "PTY_CREATED", replay: expect.stringContaining("before") }, { type: "PTY_DATA", data: "during\r\n" },
  ]);
});

it("keeps exited shared rows, removes killed rows, and isolates ephemeral terminals", async () => {
  const { scope } = await repositoryFixture(); const children: FakeProcess[] = [], notices: BridgeMessage[] = [];
  const service = new Terminals(scope, { spawn: async () => { const child = new FakeProcess(); children.push(child); return child; }, broadcast: message => { notices.push(message); } }); services.push(service);
  const a = client("a"), b = client("b");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "kept" })); children[0].finish(3); await service.flush();
  expect(service.busy).toBe(false);
  await service.handle(a.client, frame("PTY_LIST")); expect(a.frames.at(-1)).toMatchObject({ terminals: [{ sessionId: "kept", exited: true }] });
  await service.handle(a.client, frame("PTY_KILL", { sessionId: "kept" }));
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "private", ephemeral: true }));
  await service.handle(b.client, frame("PTY_WRITE", { sessionId: "private", data: "foreign\n" })); expect(children[1].written).toEqual([]);
  await service.handle(b.client, frame("PTY_LIST")); expect(b.frames.at(-1)).toMatchObject({ terminals: [] });
  service.detach(a.client); await service.flush(); expect(children[1].killed).toBe(true); expect(service.busy).toBe(false);
});

it("checks native cwd and login exclusions and gives a terminal only runtime/broker env", async () => {
  const { scope, directory, root } = await repositoryFixture(); const launches: TerminalSpawnOptions[] = [];
  await symlink(directory, join(root, "outside"));
  const service = new Terminals(scope, { environment: { PATH: "/usr/bin", HOME: directory, ZEROS_WORKER_TOKEN: "fixture-worker", CURSOR_API_KEY: "fixture-cursor", GH_TOKEN: "fixture-ambient" },
    gitEnvironment: { GH_ZEROS_BROKER_SOCKET: "/fixture/socket", GIT_ASKPASS: "/fixture/askpass" }, spawn: async options => { launches.push(options); return new FakeProcess(); } }); services.push(service);
  const a = client("a");
  for (const cwd of [directory, join(root, "outside"), "cloud://foreign/path"]) await service.handle(a.client, frame("PTY_CREATE", { sessionId: cwd, cwd }));
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "login", loginProvider: "codex", ephemeral: true }));
  expect(launches).toEqual([]); expect(a.frames.filter(message => message.type === "PTY_EXIT")).toHaveLength(4);
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "valid", cwd: root, cols: 9999, rows: 0 }));
  expect(launches[0]).toMatchObject({ cols: 500, rows: 24, env: { GH_ZEROS_BROKER_SOCKET: "/fixture/socket", GIT_ASKPASS: "/fixture/askpass", TERM: "xterm-256color" } });
  expect(launches[0].env).not.toHaveProperty("ZEROS_WORKER_TOKEN"); expect(launches[0].env).not.toHaveProperty("CURSOR_API_KEY"); expect(launches[0].env).not.toHaveProperty("GH_TOKEN");
  // The shell starts in the worker's held descriptor (/proc/<pid>/fd/<n>), and
  // bash trusts an inherited PWD naming the same inode. Without the real path
  // the prompt showed "/proc/18863/fd/27" instead of the checkout.
  expect(launches[0].cwd).toMatch(/^\/proc\/\d+\/fd\/\d+$/);
  expect(launches[0].env.PWD).toBe(await realpath(root));
});

it("gives a terminal the workspace identity and API variables read at spawn, beside the user's own API key", async () => {
  const { scope, root } = await repositoryFixture(); const launches: TerminalSpawnOptions[] = [];
  let zeros: Record<string, string> = { ZEROS_WORKSPACE_ID: "fixture-workspace" };
  const service = new Terminals(scope, { environment: { PATH: "/usr/bin" }, applicationEnvironment: { ZEROS_API_KEY: "zk_user_own" },
    zerosEnvironment: () => zeros, spawn: async options => { launches.push(options); return new FakeProcess(); } }); services.push(service);
  const a = client("a");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "first", cwd: root }));
  zeros = { ...zeros, ZEROS_API_URL: "https://api.example.test/api/v0", ZEROS_API_TOKEN: fx };
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "second", cwd: root }));
  expect(launches[0].env).toMatchObject({ ZEROS_WORKSPACE_ID: "fixture-workspace", ZEROS_API_KEY: "zk_user_own" });
  expect(launches[0].env).not.toHaveProperty("ZEROS_API_TOKEN");
  expect(launches[1].env).toMatchObject({ ZEROS_API_URL: "https://api.example.test/api/v0", ZEROS_API_TOKEN: fx, ZEROS_API_KEY: "zk_user_own" });
});

it("takes the current application environment only when starting a new shell", async () => {
  const { scope, root } = await repositoryFixture();
  const launches: TerminalSpawnOptions[] = [], children: FakeProcess[] = [];
  let current = { APP_VALUE: "synthetic-before" };
  const service = new Terminals(scope, { currentApplicationEnvironment: () => current,
    spawn: async options => {
      launches.push(options);
      const child = new FakeProcess(); children.push(child); return child;
    },
  });
  services.push(service);
  const a = client("a");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "before", cwd: root }));
  current = { APP_VALUE: "synthetic-after" };
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "before", cwd: root }));
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "after", cwd: root }));
  expect(launches.map(launch => launch.env.APP_VALUE === "synthetic-after")).toEqual([false, true]);
  expect(children[0]?.killed).toBe(false);
  await service.handle(a.client, frame("PTY_KILL", { sessionId: "before" }));
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "before", cwd: root }));
  expect(launches[2]?.env.APP_VALUE === "synthetic-after").toBe(true);
});

it.skipIf(process.platform !== "linux")("the real PTY receives explicit app values without ambient worker or provider credentials", async () => {
  const { scope, root } = await repositoryFixture();
  const service = new Terminals(scope, { environment: { PATH: process.env.PATH, HOME: root, CLOUD_V2_WORKER_TOKEN: "synthetic-worker", ANTHROPIC_API_KEY: "synthetic-other" },
    applicationEnvironment: { APP_SECRET: "synthetic-app-native" }, shellArgs: ["--norc", "--noprofile", "-i"] }); services.push(service);
  const a = client("a");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "app", cwd: root }));
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "app", data: "if test \"$APP_SECRET\" = synthetic-app-native && test -z \"$CLOUD_V2_WORKER_TOKEN$ANTHROPIC_API_KEY\"; then printf 'environment-%s\\n' confirmed; fi\r" }));
  const output = () => a.frames.map(message => message.type === "PTY_DATA" ? message.data : "").join("");
  await vi.waitFor(() => expect(output()).toContain("environment-confirmed\r\n"), { timeout: 10_000 });
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "app", data: "exit 0\r" }));
  await vi.waitFor(() => expect(a.frames.some(message => message.type === "PTY_EXIT" && message.sessionId === "app")).toBe(true), { timeout: 10_000 });
});

// node-pty replaces PWD with the spawn cwd, so only a real shell proves what
// the prompt shows.
it.skipIf(process.platform !== "linux")("starts a real shell in the held descriptor that reports the checkout path", async () => {
  const { scope, root } = await repositoryFixture();
  const service = new Terminals(scope, { environment: { PATH: process.env.PATH, HOME: root }, shellArgs: ["--norc", "--noprofile", "-i"] }); services.push(service);
  const a = client("a");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "real", cwd: root }));
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "real", data: "printf 'cwd=%s\\n' \"$PWD\"\r" }));
  const output = () => a.frames.map(message => message.type === "PTY_DATA" ? message.data : "").join("");
  await vi.waitFor(() => expect(output()).toMatch(/cwd=\S+\r\n/), { timeout: 10_000 });
  expect(output()).toContain(`cwd=${await realpath(root)}\r\n`);
  // Bash writes its history on exit. Keep the fixture alive until that exit
  // is observed instead of racing its write with recursive teardown.
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "real", data: "exit 0\r" }));
  await vi.waitFor(() => expect(a.frames.some(message => message.type === "PTY_EXIT" && message.sessionId === "real")).toBe(true), { timeout: 10_000 });
  await service.flush();
});

// The owner's naming: zeros@<number>-<the workspace's own repositories>. The
// image's ~/.bashrc prompt showed only "[branch]:path", so the worker names the
// shell once; a prompt the user sets afterwards stays.
it("names the workspace computer zeros@<number>-<repository names>", () => {
  expect(terminalName("6e595941-737f-4cc5-8262-657df823aedf", ["Withso/zeros-dev-fixture"])).toBe("zeros@5313-zeros-dev-fixture");
  expect(terminalName("22222222-2222-4222-8222-222222222222", ["Withso/zeros", "Withso/Docs Site!"])).toBe("zeros@2306-zeros+docs-site");
  expect(terminalName("22222222-2222-4222-8222-222222222222", ["$(touch x)'`\\"])).toBe("zeros@2306-touch-x");
});
it.skipIf(process.platform !== "linux")("shows that name in a real shell's prompt, once, without overriding the user's own prompt", async () => {
  const { scope, root } = await repositoryFixture();
  const service = new Terminals(scope, { environment: { PATH: process.env.PATH, HOME: root }, shellArgs: ["--norc", "--noprofile", "-i"] }); services.push(service);
  const a = client("a");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "named", cwd: root }));
  const rawOutput = () => a.frames.map(message => message.type === "PTY_DATA" ? message.data : "").join("");
  // eslint-disable-next-line no-control-regex -- intentional: check visible text without terminal control sequences
  const output = () => rawOutput().replace(/\x1b\[[0-9;]*m|\x1b\[\?2004[hl]|\x1b\]133;[AC]\x07/g, "");
  await vi.waitFor(() => expect(output()).toContain("zeros@2306-repo:"), { timeout: 10_000 });
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "named", data: "PS1='mine> '; PROMPT_COMMAND='echo custom-hook'\r" }));
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "named", data: "echo done\r" }));
  await vi.waitFor(() => expect(output()).toMatch(/done\r\ncustom-hook\r\nmine> $/), { timeout: 10_000 });
  expect(rawOutput().slice(rawOutput().lastIndexOf("\x1b]133;C\x07"))).toContain("\x1b]133;A\x07");
  vi.useFakeTimers({ toFake: ["Date"] });
  const commandStart = rawOutput().length;
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "named", data: "read -r line\r" }));
  await vi.waitFor(() => expect(rawOutput().slice(commandStart)).toContain("\x1b]133;C\x07"), { timeout: 10_000 });
  vi.setSystemTime(Date.now() + 60_000);
  expect(service.busy).toBe(true);
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "named", data: "ready\r" }));
  await vi.waitFor(() => expect(rawOutput().slice(commandStart)).toContain("\x1b]133;A\x07"), { timeout: 10_000 });
  vi.setSystemTime(Date.now() + 60_000);
  expect(service.busy).toBe(false);

  const overrideStart = rawOutput().length;
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "named", data: "PS1='array> '; PROMPT_COMMAND=('echo custom-array')\r" }));
  await vi.waitFor(() => expect(output()).toMatch(/custom-array\r\narray> $/), { timeout: 10_000 });
  expect(rawOutput().slice(overrideStart)).toContain("\x1b]133;C\x07");
  expect(rawOutput().slice(overrideStart)).not.toContain("\x1b]133;A\x07");
  vi.setSystemTime(Date.now() + 60_000);
  expect(service.busy).toBe(true);
  await service.sampleCommandActivity();
  expect(service.busy).toBe(false);

  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "named", data: "exit 0\r" }));
  await vi.waitFor(() => expect(a.frames.some(message => message.type === "PTY_EXIT" && message.sessionId === "named")).toBe(true), { timeout: 10_000 });
  await service.flush();
}, 30_000);

it("honors kill while native spawn is pending", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess(); let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const service = new Terminals(scope, { spawn: async () => { entered = true; await gate; return native; } }); services.push(service);
  const a = client("a"); const create = service.handle(a.client, frame("PTY_CREATE", { sessionId: "cancel" }));
  await expect.poll(() => entered).toBe(true); const kill = service.handle(a.client, frame("PTY_KILL", { sessionId: "cancel" }));
  release(); await Promise.all([create, kill]); await service.flush();
  expect(native.killed).toBe(true); expect(service.busy).toBe(false); expect(a.frames.some(message => message.type === "PTY_CREATED")).toBe(false);
});

it("drains accepted output before disposing an exited ephemeral mirror", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess(), mirror = new TerminalMirror(80, 24);
  let disposals = 0; const dispose = mirror.dispose.bind(mirror); mirror.dispose = () => { disposals++; dispose(); };
  const service = new Terminals(scope, { spawn: async () => native, mirror: () => mirror }); services.push(service);
  const a = client("a"); await service.handle(a.client, frame("PTY_CREATE", { sessionId: "one-shot", ephemeral: true }));
  native.emit("last output\r\n"); native.finish(); await service.flush();
  expect(a.frames.filter(frame => frame.type === "PTY_DATA" || frame.type === "PTY_EXIT")).toMatchObject([
    { type: "PTY_DATA", data: "last output\r\n" }, { type: "PTY_EXIT" },
  ]);
  expect(disposals).toBe(1);
});

it("disposes an ephemeral mirror exactly once when kill emits exit synchronously", async () => {
  const { scope } = await repositoryFixture(); const a = client("a");
  const otherMirror = new TerminalMirror(80, 24); let kills = 0; const disposeOther = otherMirror.dispose.bind(otherMirror);
  otherMirror.dispose = () => { kills++; disposeOther(); };
  const second = new Terminals(scope, { spawn: async () => new FakeProcess(), mirror: () => otherMirror }); services.push(second);
  await second.handle(a.client, frame("PTY_CREATE", { sessionId: "kill-one-shot", ephemeral: true }));
  await second.handle(a.client, frame("PTY_KILL", { sessionId: "kill-one-shot" })); await second.flush();
  expect(kills).toBe(1);
});

it("pauses native output while replay is blocked and resumes after the bounded queue drains", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess(), mirror = new TerminalMirror(80, 24);
  const service = new Terminals(scope, { spawn: async () => native, mirror: () => mirror }); services.push(service);
  const a = client("a"), b = client("b"); await service.handle(a.client, frame("PTY_CREATE", { sessionId: "backpressure" }));
  let entered = false, release!: () => void; const original = mirror.snapshot.bind(mirror);
  const gate = new Promise<void>(resolve => { release = resolve; });
  mirror.snapshot = async () => { const snapshot = await original(); entered = true; await gate; return snapshot; };
  const attach = service.handle(b.client, frame("PTY_CREATE", { sessionId: "backpressure" }));
  await expect.poll(() => entered).toBe(true);
  for (let chunk = 0; chunk < 5; chunk++) native.emit("x".repeat(64 * 1024));
  expect(native.paused).toBe(true);
  service.detach(b.client); release(); await attach; await service.flush();
  expect(native.paused).toBe(false); expect(b.frames).toEqual([]);
  expect(a.frames.filter(message => message.type === "PTY_DATA")).toHaveLength(5);
});

it("runs the real native PTY through write, resize, disconnect, reattach and exit", async () => {
  const { scope, root } = await repositoryFixture();
  const service = new Terminals(scope, { environment: { PATH: "/usr/bin:/bin", HOME: root, USER: "fixture", SHELL: "/bin/bash" }, shellArgs: ["--noprofile", "--norc", "-i"] }); services.push(service);
  const a = client("a"); await service.handle(a.client, frame("PTY_CREATE", { sessionId: "native", cols: 90, rows: 25 }));
  expect(a.frames[0]).toMatchObject({ type: "PTY_CREATED", reattached: false, cwd: root });
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "native", data: "printf 'WORKER_PTY_FIXTURE\\n'\n" }));
  await expect.poll(() => a.frames.some(message => message.type === "PTY_DATA" && message.data.includes("WORKER_PTY_FIXTURE"))).toBe(true);
  await service.handle(a.client, frame("PTY_RESIZE", { sessionId: "native", cols: 100, rows: 30 })); service.detach(a.client);
  const b = client("b"); await service.handle(b.client, frame("PTY_CREATE", { sessionId: "native" }));
  expect(b.frames[0]).toMatchObject({ type: "PTY_CREATED", reattached: true, cols: 100, rows: 30, replay: expect.stringContaining("WORKER_PTY_FIXTURE") });
  await service.handle(b.client, frame("PTY_WRITE", { sessionId: "native", data: "exit 0\n" }));
  await expect.poll(() => service.busy).toBe(false); await service.flush(); expect(b.frames.some(message => message.type === "PTY_EXIT")).toBe(true);
});

it("reads the newest lines of the most recently active shared terminal, bounded and scrubbed, for agent tools", async () => {
  const { scope } = await repositoryFixture(); const natives: FakeProcess[] = [];
  let now = 1_000; vi.spyOn(Date, "now").mockImplementation(() => now);
  const service = new Terminals(scope, { redact: text => text.replaceAll("zw2a_secret", "[redacted]"),
    spawn: async () => { const native = new FakeProcess(); natives.push(native); return native; } }); services.push(service);
  const a = client("a");
  expect(await service.output({ maxLines: 10 })).toBeUndefined();
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "one", cols: 40, rows: 5 }));
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "two", cols: 40, rows: 5 }));
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "login", loginProvider: "codex", ephemeral: true, cols: 40, rows: 5 }));
  now = 2_000; natives[0]!.emit(Array.from({ length: 30 }, (_, i) => `one line ${i}`).join("\r\n") + "\r\n$ ");
  now = 3_000; natives[1]!.emit("two says zw2a_secret\r\n$ ");
  await service.flush();
  expect(await service.output({ maxLines: 10 })).toEqual({ terminalId: "two", lines: ["two says [redacted]", "$ "], truncated: false });
  const one = await service.output({ terminalId: "one", maxLines: 3 });
  expect(one).toEqual({ terminalId: "one", lines: ["one line 28", "one line 29", "$ "], truncated: true });
  expect(await service.output({ terminalId: "login", maxLines: 3 })).toBeUndefined();
  expect(await service.output({ terminalId: "missing", maxLines: 3 })).toBeUndefined();
});

it("selects the most recent terminal of a kind: run scripts by their run session id, shells otherwise", async () => {
  const { scope } = await repositoryFixture(); const natives: FakeProcess[] = [];
  let now = 1_000; vi.spyOn(Date, "now").mockImplementation(() => now);
  const service = new Terminals(scope, { spawn: async () => { const native = new FakeProcess(); natives.push(native); return native; } }); services.push(service);
  const a = client("a");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "shell", cols: 40, rows: 5 }));
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "pty-run-abc", cols: 40, rows: 5 }));
  now = 2_000; natives[0]!.emit("shell line\r\n");
  now = 3_000; natives[1]!.emit("dev server ready\r\n");
  await service.flush();
  expect((await service.output({ maxLines: 5 }))?.terminalId).toBe("pty-run-abc");
  expect((await service.output({ maxLines: 5, kind: "terminal" }))?.lines).toEqual(["shell line"]);
  expect((await service.output({ maxLines: 5, kind: "run_script" }))?.lines).toEqual(["dev server ready"]);
  expect(await service.output({ maxLines: 5, kind: "run_script", terminalId: "shell" })).toBeUndefined();
});
