import { afterEach, expect, it, vi } from "vitest";
import { PUSH_SIGNALS_REPORT_MS } from "@zeros/protocol/cloud-v2-relay";
import type { CloudRuntimeUpdateReply, CloudRuntimeUpdateRequest } from "@zeros/protocol/cloud-v2-relay";
import { randomUUID } from "node:crypto";
import { CloudWorker } from "../../worker";
import { CLIENT_A, CLIENT_B, FakeRelay, browserFrame, config } from "../../__tests__/worker-fixtures";
import { repositoryFixture } from "../../workspace/__tests__/repository-fixture";

const fixture = vi.hoisted(() => ({
  root: "",
  processes: new Map<string, string>(),
  commands: new Map<string, string[]>(),
  environment: {} as NodeJS.ProcessEnv,
  detached: new Set<string>(),
  processListUnavailable: false,
  onKill: () => {},
  output: (_data: string) => {},
  writes: [] as string[],
}));

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readdir: (path: string, ...args: []) => {
      if (path !== "/proc") return fs.readdir(path, ...args);
      if (fixture.processListUnavailable) return Promise.reject(Object.assign(new Error("test proc unavailable"), { code: "EIO" }));
      return Promise.resolve([...fixture.processes.keys(), "999"]);
    },
    readFile: (path: string, ...args: ["utf8"]) => {
      const pid = /^\/proc\/(\d+)\/stat$/.exec(path)?.[1];
      if (pid) {
        const value = fixture.processes.get(pid);
        return value === undefined ? Promise.reject(Object.assign(new Error("process gone"), { code: "ENOENT" })) : Promise.resolve(value);
      }
      const child = /^\/proc\/(\d+)\/environ$/.exec(path)?.[1];
      if (child) {
        const env = fixture.detached.has(child) ? fixture.environment : {};
        return Promise.resolve(Object.entries(env).map(([key, value]) => `${key}=${value}\0`).join(""));
      }
      const command = /^\/proc\/(\d+)\/cmdline$/.exec(path)?.[1];
      if (command) return Promise.resolve((fixture.commands.get(command) ?? []).join("\0") + "\0");
      return fs.readFile(path, ...args);
    },
    realpath: (path: string, ...args: []) => path.startsWith("/proc/self/fd/") ? fs.realpath(fixture.root) : fs.realpath(path, ...args),
  };
});

vi.mock("node-pty", () => ({
  spawn: (_shell: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    fixture.environment = options.env;
    return {
      pid: 100,
      write: (data: string) => fixture.writes.push(data), resize: () => {}, kill: () => fixture.onKill(), pause: () => {}, resume: () => {},
      onData: (output: (data: string) => void) => { fixture.output = output; return { dispose: () => {} }; },
      onExit: () => ({ dispose: () => {} }),
    };
  },
}));

const workers: CloudWorker[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fixture.processes.clear();
  fixture.commands.clear();
  fixture.environment = {};
  fixture.detached.clear();
  fixture.processListUnavailable = false;
  fixture.onKill = () => {};
  fixture.writes.length = 0;
});

const foregroundShell = "100 (bash) S 1 100 100 34817 100";

it.each([
  { comm: "ssh-agent", detached: true },
  { comm: "git-credential-", detached: true, args: ["git-credential-cache--daemon", "/fixture/socket"] },
  { comm: "java", detached: false, args: ["/usr/bin/java", "org.gradle.launcher.daemon.bootstrap.GradleDaemon"] },
  { comm: "java", detached: false, args: ["/usr/bin/java", "com.google.devtools.build.lib.bazel.BazelServer"] },
  { comm: "java", detached: true, args: ["/usr/bin/java", "-jar", "/fixture/A-server.jar", "--max_idle_secs=10800"] },
])("allows the workspace to sleep with an idle $comm service", async ({ comm, detached, args }) => {
  const { at } = await bootTerminal();
  const commandPid = "101";
  fixture.processes.set(commandPid, detached
    ? `${commandPid} (${comm}) S 1 101 101 0 -1`
    : `${commandPid} (${comm}) S 100 101 100 34817 100`);
  if (detached) fixture.detached.add(commandPid);
  if (args) fixture.commands.set(commandPid, args);
  expect(await at(5 * 60_000)).toBe(true);
});

it.each([
  { comm: "git-credential-", args: ["git-credential-manager", "get"] },
  { comm: "java", args: ["/usr/bin/java", "org.gradle.launcher.GradleMain", "build"] },
])("keeps the workspace busy with a running $comm command", async ({ comm, args }) => {
  const { at } = await bootTerminal();
  fixture.processes.set("101", `101 (${comm}) S 100 101 100 34817 101`);
  fixture.commands.set("101", args);
  expect(await at(5 * 60_000)).toBe(false);
});

async function bootTerminal(sessionId = "terminal", pushSignals = false, runtimeUpdate?: (input: CloudRuntimeUpdateRequest) => Promise<CloudRuntimeUpdateReply>) {
  const { scope, state, root } = await repositoryFixture();
  fixture.root = root;
  fixture.processes.set("100", foregroundShell);
  const relay = Object.assign(new FakeRelay(), { runtimeUpdate }), log = vi.fn();
  const worker = new CloudWorker({ directory: state, transport: relay, log, prepareCheckout: async () => {},
    ...(runtimeUpdate ? { runtimePermit: { arm: vi.fn(), revoke: vi.fn() } } : {}) });
  workers.push(worker);
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now(), intervals = vi.spyOn(globalThis, "setInterval");
  const timeouts = vi.spyOn(globalThis, "setTimeout");
  worker.start();
  await relay.receive({ ...config, workspace: scope.workspace, ...(pushSignals ? { pushSignals: 1 as const } : {}),
    ...(runtimeUpdate ? { runtimeUpdate: 1 as const } : {}) });
  const heartbeat = intervals.mock.calls.find(([, delay]) => delay === (pushSignals ? PUSH_SIGNALS_REPORT_MS : 55_000))![0] as () => void;
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId }));
  expect(relay.bridge("PTY_CREATED")).toHaveLength(1);
  const reports = () => relay.frames.filter(frame => frame.t === "idle").map(frame => frame.t === "idle" && frame.idle);
  const at = async (ms: number) => {
    vi.setSystemTime(start + ms);
    const before = reports().length;
    heartbeat();
    await expect.poll(() => reports().length).toBeGreaterThan(before);
    return reports().at(-1);
  };
  return { at, log, relay, reports, start, timeouts, worker, scope, state };
}

it("expires the person-activity window even with a quiet terminal job", async () => {
  const f = await bootTerminal();
  fixture.processes.set("101", "101 (quiet job) S 100 101 100 34817 101");
  expect(await f.at(119 * 60_000)).toBe(false);
  expect(await f.at(120 * 60_000)).toBe(true);
});

it("reports idle while a Run command is live and still counted for archive", async () => {
  const sessionId = "pty-run-build";
  const f = await bootTerminal(sessionId);
  await f.relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId, data: "quiet-job\r" }));
  fixture.processes.set("101", "101 (quiet build) S 100 101 100 34817 101");
  await f.relay.receive({ t: "close", clientId: CLIENT_A });
  vi.setSystemTime(f.start + 15 * 60_000);
  await f.worker["reportIdleHeartbeat"]();
  expect(f.worker.runtimeCensus.terminals).toBe(true);
  expect(f.reports()).toEqual([true]);
});

it("renews the terminal budget on person activity without letting output extend it", async () => {
  const f = await bootTerminal();
  fixture.processes.set("101", "101 (quiet job) S 100 101 100 34817 101");
  vi.setSystemTime(f.start + 60 * 60_000);
  await f.relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: "terminal", data: "p" }));
  expect(await f.at(179 * 60_000)).toBe(false);

  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  expect(await f.at(298 * 60_000)).toBe(false);
  vi.setSystemTime(f.start + 299 * 60_000 - 20_000);
  fixture.output("background output\r\n");
  await expect.poll(() => f.relay.bridge("PTY_DATA").length).toBe(1);
  expect(await f.at(299 * 60_000 + 1_000)).toBe(true);
});

it("delivers automatic, user, and legacy terminal writes in order", async () => {
  const { relay } = await bootTerminal();
  const auto = "\x1b[1;1R";
  const user = "\x1b[200~入力\x1b[201~";
  const legacy = "x";
  await relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: "terminal", data: auto, inputSource: "auto" }));
  await relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: "terminal", data: user, inputSource: "user" }));
  await relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: "terminal", data: legacy }));
  expect(fixture.writes).toEqual([auto, user, legacy]);
});

it.each([
  { source: "auto", fields: { inputSource: "auto" }, data: "\x1b[1;1R", renews: false },
  { source: "user", fields: { inputSource: "user" }, data: "\x1b[200~入力\x1b[201~", renews: true },
  { source: "legacy", fields: {}, data: "x", renews: true },
])("applies the two-hour terminal deadline after a $source write", async ({ fields, data, renews }) => {
  const f = await bootTerminal();
  fixture.processes.set("101", "101 (quiet job) S 100 101 100 34817 101");
  const deadline = 120 * 60_000;
  const writeAt = deadline - 60_000;
  expect(await f.at(writeAt)).toBe(false);
  await f.relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: "terminal", data, ...fields }));
  expect(fixture.writes).toEqual([data]);
  expect(await f.at(deadline)).toBe(!renews);
});

it("uses the last known process sample for one failed interval and then falls back to recent activity", async () => {
  const f = await bootTerminal();
  fixture.processes.set("101", "101 (quiet job) S 100 101 100 34817 101");
  expect(await f.at(2 * 60_000)).toBe(false);
  fixture.processListUnavailable = true;
  expect(await f.at(2 * 60_000 + 15_000)).toBe(false);
  expect(await f.at(2 * 60_000 + 30_000)).toBe(true);
  expect(f.log).toHaveBeenCalledWith(expect.stringContaining("terminal process"));
});

it.each(["nohup", "setsid"])("keeps a surviving %s job active after closing its terminal tab", async kind => {
  const f = await bootTerminal();
  fixture.processes.set("101", kind === "nohup" ? "101 (quiet job) S 1 101 100 34817 100" : "101 (quiet job) S 1 101 101 0 -1");
  fixture.detached.add("101");
  fixture.onKill = () => fixture.processes.delete("100");
  await f.relay.request(CLIENT_A, browserFrame("PTY_KILL", { sessionId: "terminal" }));
  expect(await f.at(25 * 60_000)).toBe(false);
  expect(await f.at(119 * 60_000)).toBe(false);
  expect(await f.at(120 * 60_000)).toBe(true);
});

it("restores a detached job and its deadline on the same VM after an in-place update", async () => {
  const id = randomUUID(), sha256 = "b".repeat(64);
  const update = vi.fn(async ({ op }: CloudRuntimeUpdateRequest): Promise<CloudRuntimeUpdateReply> => {
    if (op === "status") return { status: "target", sha256 };
    if (op === "prepare") return { status: "prepared", id, sha256 };
    if (op === "commit") return { status: "committed", id };
    if (op === "activate") return { status: "activating", id };
    return { status: "cancelled", id };
  });
  const f = await bootTerminal("terminal", false, update);
  const ready = f.relay.bridge("ENGINE_READY")[0].frame;
  if (ready.type !== "ENGINE_READY" || !ready.instanceId) throw new Error("Missing runtime instance");
  fixture.processes.set("101", "101 (quiet job) S 1 101 101 0 -1");
  fixture.detached.add("101");
  fixture.onKill = () => fixture.processes.delete("100");
  await f.relay.request(CLIENT_A, browserFrame("PTY_KILL", { sessionId: "terminal" }));
  await f.relay.receive({ t: "close", clientId: CLIENT_A });
  expect(await f.at(5 * 60_000)).toBe(false);
  f.relay.handlers.runtimeUpdate?.();
  await vi.waitFor(() => expect(Object.values(f.worker.runtimeCensus).every(value => value === false)).toBe(true));
  vi.setSystemTime(f.start + 6 * 60_000);
  f.relay.handlers.runtimeUpdate?.();
  await vi.waitFor(() => expect(update).toHaveBeenCalledWith({ op: "activate", id }, expect.any(AbortSignal)));
  await f.worker.dispose();

  const relay = new FakeRelay(), next = new CloudWorker({ directory: f.state, transport: relay,
    runtimeResume: { instanceId: ready.instanceId, handoffId: id } });
  workers.push(next);
  vi.setSystemTime(f.start + 119 * 60_000);
  next.start();
  await relay.receive({ ...config, workspace: f.scope.workspace });
  await expect.poll(() => relay.frames.filter(frame => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: false });
  vi.setSystemTime(f.start + 120 * 60_000);
  const tick = f.timeouts.mock.calls.filter(([, delay]) => delay === 15_000).at(-1)?.[0] as (() => void) | undefined;
  expect(tick).toBeTypeOf("function");
  tick!();
  await expect.poll(() => relay.frames.filter(frame => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: true });
});

it("renews the terminal budget on an interactive client disconnect", async () => {
  const f = await bootTerminal();
  fixture.processes.set("101", "101 (quiet job) S 100 101 100 34817 101");
  expect(await f.at(2 * 60_000)).toBe(false);
  vi.setSystemTime(f.start + 60 * 60_000);
  await f.relay.receive({ t: "close", clientId: CLIENT_A });
  expect(await f.at(179 * 60_000)).toBe(false);
  expect(await f.at(180 * 60_000)).toBe(true);
});

it("rechecks terminal activity between five-minute push-signals heartbeats", async () => {
  const f = await bootTerminal("terminal", true);
  fixture.processes.set("101", "101 (quiet job) S 100 101 100 34817 101");
  expect(await f.at(PUSH_SIGNALS_REPORT_MS)).toBe(false);
  fixture.processes.delete("101");
  vi.setSystemTime(f.start + PUSH_SIGNALS_REPORT_MS + 15_000);
  const tick = f.timeouts.mock.calls.filter(([, delay]) => delay === 15_000).at(-1)?.[0] as (() => void) | undefined;
  expect(tick).toBeTypeOf("function");
  tick!();
  await expect.poll(() => f.reports().at(-1)).toBe(true);
});

it.each<{ kind: string; sessionId: string; command?: [string, string] }>([
  { kind: "command with a Bash start marker and no foreground shell", sessionId: "terminal" },
  { kind: "terminal command", sessionId: "terminal", command: ["101", "101 (quiet job) S 100 101 100 34817 101"] },
  { kind: "background terminal command", sessionId: "terminal", command: ["101", "101 (quiet job) S 1 101 100 34817 100"] },
  { kind: "terminal child in a new process session", sessionId: "terminal", command: ["101", "101 (quiet job) S 100 101 101 0 -1"] },
  { kind: "terminal exec", sessionId: "terminal", command: ["100", "100 (quiet job) S 1 100 100 34817 100"] },
])("keeps a silent $kind busy, then allows its idle shell to sleep", async ({ sessionId, command }) => {
  const { scope, state, root } = await repositoryFixture();
  fixture.root = root;
  const shell = "100 (bash) S 1 100 100 34817 100";
  fixture.processes.set("100", shell);
  fixture.processes.set("200", "200 (outside) S 1 200 200 0 -1");
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: state, transport: relay, prepareCheckout: async () => {} });
  workers.push(worker);
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now();
  const intervals = vi.spyOn(globalThis, "setInterval");
  worker.start();
  const heartbeat = intervals.mock.calls.find(([, delay]) => delay === 55_000)![0] as () => void;
  await relay.receive({ ...config, workspace: scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId }));
  expect(relay.bridge("PTY_CREATED")).toHaveLength(1);
  await relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId, data: "quiet-job\r" }));
  if (command) await relay.receive({ t: "close", clientId: CLIENT_A });

  const reports = () => relay.frames.filter(frame => frame.t === "idle");
  expect(reports().at(-1)).toEqual({ t: "idle", idle: false });
  if (command) fixture.processes.set(...command);
  else {
    fixture.processes.set("100", "100 (bash) S 1 100 100 34817 -1");
    fixture.output("\x1b]133;");
    fixture.output("C\x07");
    await expect.poll(() => relay.bridge("PTY_DATA").length).toBe(2);
  }
  for (const mins of [5, 10, 15, 20, 25]) {
    const count = reports().length;
    vi.setSystemTime(start + mins * 60_000);
    heartbeat();
    await expect.poll(() => reports().length).toBe(count + 1);
    expect(reports().at(-1)).toEqual({ t: "idle", idle: false });
  }
  // A zombie job and unrelated VM processes don't count as work.
  fixture.processes.set("100", shell);
  fixture.processes.set("101", "101 (quiet job) Z 100 101 100 34817 100");
  if (!command) {
    fixture.output("\x1b]133;A\x07$ ");
    await expect.poll(() => relay.bridge("PTY_DATA").length).toBe(3);
    await relay.receive({ t: "close", clientId: CLIENT_A });
    vi.setSystemTime(start + 27 * 60_000);
  }
  heartbeat();
  await expect.poll(() => reports().at(-1)).toEqual({ t: "idle", idle: true });
});
