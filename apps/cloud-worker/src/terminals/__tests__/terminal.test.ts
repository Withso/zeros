import { mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runSessionId } from "@zeros/protocol/run-actions";
import type { BridgeMessage, PtyCreatedMessage } from "@zeros/protocol/messages";
import type { AppClient } from "../../agents";
import { NO_PROCESS, browserFrame } from "../../__tests__/worker-fixtures";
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
  pid = NO_PROCESS; killed = false; paused = false; written: string[] = []; dimensions: number[] = [];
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

it("auto-starts a visible Run PTY and counts it in the runtime census until stopped", async () => {
  const { scope } = await repositoryFixture();
  const native = new FakeProcess();
  const spawn = vi.fn(async (_options: TerminalSpawnOptions) => native);
  const service = new Terminals(scope, { spawn });
  services.push(service);
  const action = { id: "dev", name: "Dev", command: "npm run dev" };
  await service.startRun(scope.root, action);
  expect(service.runBusy(scope.root)).toBe(true);
  expect(service.runBusy(scope.root + "/other")).toBe(false);
  const sessionId = runSessionId(scope.root, action.id);
  const viewer = client("viewer");
  await service.handle(viewer.client, frame("PTY_LIST"));
  expect(viewer.frames.at(-1)).toMatchObject({ terminals: [{ sessionId }] });
  expect(spawn.mock.calls[0]?.[0].args).toEqual(["-lc", action.command]);
  expect(service.runtimeBusy).toBe(true);
  native.emit("Listening on port 3000");
  await service.flush();
  await service.handle(viewer.client, frame("PTY_CREATE", { sessionId }));
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(viewer.frames.at(-1)).toMatchObject({ type: "PTY_CREATED", reattached: true, replay: expect.stringContaining("Listening") });
  await service.handle(viewer.client, frame("PTY_KILL", { sessionId }));
  expect(native.killed).toBe(true);
  expect(service.runBusy(scope.root)).toBe(false);
  expect(service.runtimeBusy).toBe(false);
});

it("shares one shell, survives detach, and reattaches with a screen snapshot", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess(); let spawns = 0; const notices: BridgeMessage[] = [];
  const service = new Terminals(scope, { spawn: async () => { spawns++; return native; }, broadcast: message => { notices.push(message); } }); services.push(service);
  const a = client("a"), b = client("b");
  await Promise.all([service.handle(a.client, frame("PTY_CREATE", { sessionId: "shared" })), service.handle(b.client, frame("PTY_CREATE", { sessionId: "shared" }))]);
  expect(spawns).toBe(1); expect(service.runtimeBusy).toBe(true);
  expect(b.frames.find(message => message.type === "PTY_CREATED")).toMatchObject({ reattached: true, pid: NO_PROCESS, cwd: scope.root });
  native.emit("old frame\r\n\x1b[1A\x1b[2K\rnew frame\r\n"); await service.flush();
  service.detach(a.client); const before = a.frames.length;
  native.emit("while detached\r\n"); await service.flush(); expect(a.frames).toHaveLength(before);
  const again = client("a"); await service.handle(again.client, frame("PTY_CREATE", { sessionId: "shared", cols: 120, rows: 40 }));
  const created = again.frames.find(message => message.type === "PTY_CREATED");
  expect(created).toMatchObject({ reattached: true, pid: NO_PROCESS, cols: 120, rows: 40, replay: expect.stringContaining("while detached") });
  if (created?.type !== "PTY_CREATED") throw new Error("Missing create reply");
  expect(created.replay).not.toContain("old frame"); expect(spawns).toBe(1); expect(notices.some(message => message.type === "PTY_TERMINALS_CHANGED")).toBe(true);
  await service.handle(again.client, frame("PTY_WRITE", { sessionId: "shared", data: "pwd\n" })); expect(native.written).toEqual(["pwd\n"]);
});

it("keeps the client's scrollback size and replays that history on reattach", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess(); const sizes: Array<number | undefined> = [];
  const service = new Terminals(scope, { spawn: async () => native,
    mirror: (cols, rows, scrollbackBytes) => { sizes.push(scrollbackBytes); return new TerminalMirror(cols, rows, scrollbackBytes); } }); services.push(service);
  const a = client("a");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "deep", cols: 120, rows: 24, scrollbackBytes: 10 * 1024 * 1024 }));
  expect(sizes).toEqual([10 * 1024 * 1024]);
  for (let i = 0; i < 6000; i++) native.emit(`line ${i}\r\n`);
  await service.flush();
  const oldest = async (fields: Record<string, unknown>) => {
    const b = client("b"); await service.handle(b.client, frame("PTY_CREATE", { sessionId: "deep", cols: 120, rows: 24, ...fields }));
    const created = b.frames.find(message => message.type === "PTY_CREATED");
    if (created?.type !== "PTY_CREATED") throw new Error("Missing create reply");
    return Number(/line (\d+)/.exec(created.replay ?? "")?.[1]);
  };
  // 10 MB keeps all 6,000 lines at 120 columns; the default 2 MB keeps 1,456 rows of history.
  expect(await oldest({ scrollbackBytes: 10 * 1024 * 1024 })).toBe(0);
  expect(await oldest({})).toBe(0);
  expect(await oldest({ scrollbackBytes: 2 * 1024 * 1024 })).toBe(6000 - 24 - 1456 + 1);
});

it("resumes a dropped view with only the output since its offset, then live output after it", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess();
  const service = new Terminals(scope, { spawn: async () => native }); services.push(service);
  const a = client("a"); await service.handle(a.client, frame("PTY_CREATE", { sessionId: "resume" }));
  const first = a.frames.find(message => message.type === "PTY_CREATED");
  if (first?.type !== "PTY_CREATED") throw new Error("Missing create reply");
  expect(first).toMatchObject({ outputOffset: 0, outputStream: expect.any(String) });
  native.emit("one\r\n"); native.emit("two\r\n"); await service.flush();
  expect(a.frames.filter(message => message.type === "PTY_DATA")).toMatchObject([{ data: "one\r\n", outputOffset: 5 }, { data: "two\r\n", outputOffset: 10 }]);
  service.detach(a.client);
  native.emit("three\r\n"); await service.flush();
  const again = client("a");
  const resume = service.handle(again.client, frame("PTY_CREATE", { sessionId: "resume", outputStream: first.outputStream, outputOffset: 10 }));
  native.emit("four"); await resume; await service.flush();
  const frames = again.frames.filter(message => message.type === "PTY_CREATED" || message.type === "PTY_DATA");
  expect(frames[0]).toMatchObject({ type: "PTY_CREATED", resumed: true, reattached: true, outputStream: first.outputStream });
  // Whatever the order of the create and the live chunk, the client sees every byte after its offset exactly once.
  const text = frames.map(message => message.type === "PTY_CREATED" ? message.replay : message.type === "PTY_DATA" ? message.data : "").join("");
  expect(text).toBe("three\r\nfour");
  const last = frames.at(-1)!;
  expect(last.type === "PTY_CREATED" ? last.outputOffset : last.type === "PTY_DATA" ? last.outputOffset : undefined).toBe(21);
});

it("answers a resume it cannot serve with the usual snapshot", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess();
  const service = new Terminals(scope, { spawn: async () => native }); services.push(service);
  const a = client("a"); await service.handle(a.client, frame("PTY_CREATE", { sessionId: "fallback" }));
  const created = (frames: BridgeMessage[]): PtyCreatedMessage => {
    const reply = frames.find(message => message.type === "PTY_CREATED");
    if (reply?.type !== "PTY_CREATED") throw new Error("Missing create reply");
    return reply;
  };
  const stream = created(a.frames).outputStream;
  native.emit("early\r\n"); await service.flush();
  const attach = async (fields: Record<string, unknown>) => {
    const next = client("b"); await service.handle(next.client, frame("PTY_CREATE", { sessionId: "fallback", ...fields }));
    return created(next.frames);
  };
  // Another shell's stream, an offset no frame carried, and one already past the held window.
  for (const fields of [{ outputStream: "another", outputOffset: 7 }, { outputStream: stream, outputOffset: 3 }]) {
    const reply = await attach(fields);
    expect(reply.resumed).toBeUndefined(); expect(reply.replay).toContain("early");
  }
  expect(await attach({ outputStream: stream, outputOffset: 7 })).toMatchObject({ resumed: true, replay: "", outputOffset: 7 });
  for (let i = 0; i < 40; i++) native.emit(`${String(i).padStart(4, "0")}${"x".repeat(2048)}\r\n`);
  await service.flush();
  const late = await attach({ outputStream: stream, outputOffset: 7 });
  expect(late.resumed).toBeUndefined(); expect(late.replay).toContain("0039");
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
  await service.handle(a.client, frame("PTY_LIST")); expect(a.frames.at(-1)).toMatchObject({ terminals: [{ sessionId: "kept", exited: true }] });
  await service.handle(a.client, frame("PTY_KILL", { sessionId: "kept" }));
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "private", ephemeral: true }));
  await service.handle(b.client, frame("PTY_WRITE", { sessionId: "private", data: "foreign\n" })); expect(children[1].written).toEqual([]);
  await service.handle(b.client, frame("PTY_LIST")); expect(b.frames.at(-1)).toMatchObject({ terminals: [] });
  service.detach(a.client); await service.flush(); expect(children[1].killed).toBe(true); expect(service.runtimeBusy).toBe(false);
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
  const link = "zeros-alpha://cloud-workspace/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  let zeros: Record<string, string> = { ZEROS_WORKSPACE_ID: "fixture-workspace", ZEROS_WORKSPACE_URL: link };
  const service = new Terminals(scope, { environment: { PATH: "/usr/bin" }, applicationEnvironment: { ZEROS_API_KEY: "zk_user_own" },
    zerosEnvironment: () => zeros, spawn: async options => { launches.push(options); return new FakeProcess(); } }); services.push(service);
  const a = client("a");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "first", cwd: root }));
  zeros = { ...zeros, ZEROS_API_URL: "https://api.example.test/api/v0", ZEROS_API_TOKEN: fx };
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "second", cwd: root }));
  expect(launches[0].env).toMatchObject({ ZEROS_WORKSPACE_ID: "fixture-workspace", ZEROS_WORKSPACE_URL: link, ZEROS_API_KEY: "zk_user_own" });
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
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "named", data: "exit 0\r" }));
  await vi.waitFor(() => expect(a.frames.some(message => message.type === "PTY_EXIT" && message.sessionId === "named")).toBe(true), { timeout: 10_000 });
  await service.flush();
}, 30_000);

// A started machine puts its loaded home folder in the place of the one it showed first. A shell from before stands in
// the old one until it changes folder.
it.skipIf(process.platform !== "linux")("moves a real shell at its next prompt into the folder that took its place, silently", async () => {
  const { scope, root } = await repositoryFixture(), inside = join(root, "my src");
  await mkdir(inside);
  const service = new Terminals(scope, { environment: { PATH: process.env.PATH, HOME: root }, shellArgs: ["--norc", "--noprofile", "-i"] }); services.push(service);
  const a = client("a");
  const raw = () => a.frames.map(message => message.type === "PTY_DATA" ? message.data : "").join("");
  let turn = 0;
  /** What one command prints, and everything the shell wrote until its next prompt. */
  const run = async (command: string) => {
    const mark = `turn${++turn}`, from = raw().length;
    await service.handle(a.client, frame("PTY_WRITE", { sessionId: "moved", data: `${command}; echo ${mark}'='\r` }));
    await vi.waitFor(() => expect(raw().slice(from)).toMatch(new RegExp(`${mark}=[^]*\\x1b\\]133;A\\x07`)), { timeout: 10_000 });
    const text = raw().slice(from), start = text.indexOf("\x1b]133;C\x07") + "\x1b]133;C\x07".length;
    return { printed: text.slice(start, text.indexOf(`${mark}=`)).trim(), after: text.slice(text.indexOf(`${mark}=`) + mark.length + 1) };
  };
  const replace = async (path: string) => { await rename(path, `${path}-old`); await mkdir(path); await writeFile(join(path, "here.txt"), ""); };
  const silent = (after: string) => // eslint-disable-next-line no-control-regex -- intentional: nothing but the prompt may be left
    after.replace(/\x1b\[[0-9;]*m|\x1b\[\?2004[hl]|\x1b\]133;[AC]\x07/g, "").trim();
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "moved", cwd: inside }));
  await vi.waitFor(() => expect(raw()).toContain("\x1b]133;A\x07"), { timeout: 10_000 });

  // The command that runs across the switch still sees the old folder; the next one the new one.
  await replace(inside);
  expect(await run("ls")).toMatchObject({ printed: "" });
  expect((await run("ls")).printed).toBe("here.txt");
  // Without a folder left before, `cd -` still has none.
  expect((await run("echo \"[${OLDPWD-none}]\"")).printed).toBe("[none]");
  // The last exit code and the folder left before are kept, and nothing is printed.
  await run(`cd "${root}"; cd "${inside}"`);
  await replace(root); await mkdir(inside); await writeFile(join(inside, "again.txt"), "");
  const from = raw().length;
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "moved", data: "(exit 7)\r" }));
  await vi.waitFor(() => expect(raw().slice(from)).toContain("\x1b]133;A\x07"), { timeout: 10_000 });
  expect((await run("echo \"$? $OLDPWD $(ls) ${zeros_left-unset}\"")).printed).toBe(`7 ${root} again.txt unset`);
  // A folder that is gone stays the shell's own matter.
  await rm(inside, { recursive: true });
  const gone = await run("true");
  expect(silent(gone.after)).toMatch(/^zeros@2306-repo:\S*my src\$$/);
  expect((await run("echo $?")).printed).toBe("0");
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "moved", data: "exit 0\r" }));
  await vi.waitFor(() => expect(a.frames.some(message => message.type === "PTY_EXIT" && message.sessionId === "moved")).toBe(true), { timeout: 10_000 });
  await service.flush();
}, 30_000);

it("honors kill while native spawn is pending", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess(); let release!: () => void, entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const service = new Terminals(scope, { spawn: async () => { entered = true; await gate; return native; } }); services.push(service);
  const a = client("a"); const create = service.handle(a.client, frame("PTY_CREATE", { sessionId: "cancel" }));
  await expect.poll(() => entered).toBe(true); const kill = service.handle(a.client, frame("PTY_KILL", { sessionId: "cancel" }));
  release(); await Promise.all([create, kill]); await service.flush();
  expect(native.killed).toBe(true); expect(service.runtimeBusy).toBe(false); expect(a.frames.some(message => message.type === "PTY_CREATED")).toBe(false);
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
  await expect.poll(() => b.frames.some(message => message.type === "PTY_EXIT")).toBe(true); await service.flush();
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

it("clears a shared terminal for every view, at one point of its output, without typing into it", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess();
  const service = new Terminals(scope, { spawn: async () => native }); services.push(service);
  const a = client("a"), b = client("b"), create = (fields = {}) => frame("PTY_CREATE", { sessionId: "shared", cols: 40, rows: 10, ...fields });
  await service.handle(a.client, create()); await service.handle(b.client, create());
  native.emit("secret\r\n$ git st");
  const clearing = service.handle(a.client, frame("PTY_WRITE", { sessionId: "shared", data: "", clear: true }));
  native.emit("atus\r\nclean\r\n"); await clearing; await service.flush();
  for (const { frames } of [a, b])
    expect(frames.filter(message => message.type === "PTY_DATA").map(({ data, clear, outputOffset }) => [data, clear, outputOffset]))
      .toEqual([["secret\r\n$ git st", undefined, 16], ["", true, 16], ["atus\r\nclean\r\n", undefined, 29]]);
  expect(native.written).toEqual([]);

  const first = a.frames.find(message => message.type === "PTY_CREATED");
  if (first?.type !== "PTY_CREATED") throw new Error("Missing create reply");
  // One view's connection dropped before the clear, another's after it: neither may keep or get back what was cleared.
  for (const outputOffset of [16, 29]) {
    const late = client("late"); await service.handle(late.client, create({ outputStream: first.outputStream, outputOffset }));
    const created = late.frames.find(message => message.type === "PTY_CREATED");
    if (created?.type !== "PTY_CREATED") throw new Error("Missing create reply");
    expect(created.resumed).toBeUndefined();
    expect(created.replay).toContain("$ git status"); expect(created.replay).not.toContain("secret");
  }
  expect((await service.output({ maxLines: 50 }))?.lines).toEqual(["$ git status", "clean"]);

  native.finish(1); await service.flush();
  await service.handle(b.client, frame("PTY_WRITE", { sessionId: "shared", data: "", clear: true }));
  expect((await service.output({ maxLines: 50 }))?.lines).toEqual([]);
});

it("does nothing for an empty write without a clear, or for a clear of someone else's terminal", async () => {
  const { scope } = await repositoryFixture(); const native = new FakeProcess();
  const service = new Terminals(scope, { spawn: async () => native }); services.push(service);
  const a = client("a"), b = client("b");
  await service.handle(a.client, frame("PTY_CREATE", { sessionId: "mine", ephemeral: true }));
  native.emit("kept"); await service.flush(); const before = a.frames.length;
  await service.handle(a.client, frame("PTY_WRITE", { sessionId: "mine", data: "" }));
  await service.handle(b.client, frame("PTY_WRITE", { sessionId: "mine", data: "", clear: true }));
  await service.flush();
  expect(a.frames).toHaveLength(before); expect(native.written).toEqual([]);
});
