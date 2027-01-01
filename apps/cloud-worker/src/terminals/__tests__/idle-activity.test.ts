import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../../worker";
import { CLIENT_A, CLIENT_B, FakeRelay, browserFrame, config } from "../../__tests__/worker-fixtures";
import { repositoryFixture } from "../../workspace/__tests__/repository-fixture";

const fixture = vi.hoisted(() => ({
  root: "",
  processes: new Map<string, string>(),
  environment: {} as NodeJS.ProcessEnv,
  detached: new Set<string>(),
  onKill: () => {},
  output: (_data: string) => {},
  writes: [] as string[],
}));

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    stat: (path: string, ...args: []) => /^\/proc\/\d+$/.test(path) ? Promise.resolve({ uid: process.getuid?.() }) : fs.stat(path, ...args),
    readdir: (path: string, ...args: []) => {
      if (path !== "/proc") return fs.readdir(path, ...args);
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
      if (command) return Promise.resolve("vite\0");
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

// Its shells are made up, and so is the number that the end of one would signal.
vi.mock("../processes", () => ({ endTerminalProcesses: () => {} }));

const workers: CloudWorker[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fixture.processes.clear();
  fixture.environment = {};
  fixture.detached.clear();
  fixture.onKill = () => {};
  fixture.writes.length = 0;
});

const foregroundShell = "100 (bash) S 1 100 100 34817 100";

async function bootTerminal(sessionId = "terminal", programActivity = false) {
  const { scope, state, root } = await repositoryFixture();
  fixture.root = root;
  fixture.processes.set("100", foregroundShell);
  const relay = new FakeRelay();
  const program = vi.fn();
  if (programActivity) Object.assign(relay, { reportProgramActivity: program });
  const worker = new CloudWorker({ directory: state, transport: relay, prepareCheckout: async () => {} });
  workers.push(worker);
  vi.useFakeTimers({ toFake: ["Date"] });
  const start = Date.now(), intervals = vi.spyOn(globalThis, "setInterval");
  worker.start();
  await relay.receive({ ...config, workspace: scope.workspace });
  const heartbeat = intervals.mock.calls.find(([, delay]) => delay === 55_000)![0] as () => void;
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId }));
  expect(relay.bridge("PTY_CREATED")).toHaveLength(1);
  const reports = () => relay.frames.filter(frame => frame.t === "idle").map(frame => frame.t === "idle" && frame.idle);
  return { relay, reports, start, heartbeat, worker, program };
}

it.each(["terminal", "pty-run-build"])("reports idle at 15 minutes with a running dev server in %s", async sessionId => {
  const f = await bootTerminal(sessionId);
  fixture.processes.set("101", "101 (vite) S 100 101 100 34817 101");
  fixture.output("watching files\r\n");
  await expect.poll(() => f.relay.bridge("PTY_DATA").length).toBe(1);
  vi.setSystemTime(f.start + 15 * 60_000);
  await f.heartbeat();
  expect(f.reports()).not.toContain(false);
});

it.each(["nohup", "setsid"])("reports idle with a surviving %s job after its terminal closes", async kind => {
  const f = await bootTerminal();
  fixture.processes.set("101", kind === "nohup" ? "101 (quiet job) S 1 101 100 34817 100" : "101 (quiet job) S 1 101 101 0 -1");
  fixture.detached.add("101");
  fixture.onKill = () => fixture.processes.delete("100");
  await f.relay.request(CLIENT_A, browserFrame("PTY_KILL", { sessionId: "terminal" }));
  vi.setSystemTime(f.start + 15 * 60_000);
  await f.heartbeat();
  expect(f.reports()).not.toContain(false);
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

const stat = (parent: number, ticks: number, start: number) =>
  `100 (a name) with spaces) S ${parent} 0 0 0 0 0 0 0 0 0 ${ticks} 0 0 0 0 0 1 0 ${start}`;

it.skipIf(process.platform !== "linux")("starts the sampler only by request and counts new terminal bytes once", async () => {
  const off = await bootTerminal();
  expect(off.worker["programs"]).toBeUndefined();
  const { worker, program } = await bootTerminal("second", true);
  fixture.processes.set("100", stat(process.pid, 0, 10));
  fixture.processes.set("101", stat(100, 0, 11));
  const monitor = worker["programs"]!;
  await monitor.sample();
  fixture.output("progress");
  await monitor.sample();
  await monitor.sample();
  expect(program).toHaveBeenCalledTimes(1);
  fixture.processes.set("101", stat(100, 301, 11));
  await monitor.sample();
  expect(program).toHaveBeenCalledTimes(2);
});

it.skipIf(process.platform !== "linux")("keeps counting a busy terminal job detached before the first sample", async () => {
  const { worker, program, relay } = await bootTerminal("terminal", true);
  await relay.request(CLIENT_A, browserFrame("PTY_KILL", { sessionId: "terminal" }));
  fixture.processes.delete("100");
  fixture.detached.add("101");
  const monitor = worker["programs"]!;
  fixture.processes.set("101", stat(1, 0, 101));
  await monitor.sample();
  fixture.processes.set("101", stat(1, 400, 101));
  await monitor.sample();
  expect(program).toHaveBeenCalledTimes(1);
});

/** A Mac's own terminal socket: the control plane never sees these frames, so the worker's report is all it learns. */
async function directTerminal() {
  const { scope, state, root } = await repositoryFixture();
  fixture.root = root;
  const relay = new FakeRelay();
  const worker = new CloudWorker({ directory: state, transport: relay, prepareCheckout: async () => {} });
  workers.push(worker);
  worker.start();
  await relay.receive({ ...config, workspace: scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A, terminal: true });
  await relay.receive({ t: "open", clientId: CLIENT_B });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const reports = () => relay.frames.flatMap(frame => frame.t === "idle" ? [frame.idle] : []);
  await vi.waitFor(() => expect(reports()).toEqual([true]));
  const type = (fields: Record<string, unknown>, client = CLIENT_A) => relay.request(client, browserFrame("PTY_WRITE", { sessionId: "terminal", ...fields }));
  await relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "terminal" }));
  return { relay, reports, type };
}

it.each([["a key", { data: "l", inputSource: "user" }], ["a key from an older app", { data: "l" }]])("counts %s on a direct terminal at once, and until one minute after the last", async (_name, fields) => {
  const f = await directTerminal();
  await f.type(fields);
  await vi.waitFor(() => expect(f.reports()).toEqual([true, false]));
  await vi.advanceTimersByTimeAsync(59_000);
  await f.type(fields);
  await vi.advanceTimersByTimeAsync(59_000);
  expect(f.reports()).toEqual([true, false]);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(f.reports()).toEqual([true, false, true]));
  await f.type(fields);
  await vi.waitFor(() => expect(f.reports()).toEqual([true, false, true, false]));
});

it("counts a command a person runs on a direct terminal", async () => {
  const f = await directTerminal();
  await f.relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "command", command: { run: "npm test" } }));
  await vi.waitFor(() => expect(f.reports()).toEqual([true, false]));
});

it("does not count a prompt that only stands there, a terminal's own answers, or what an app does to show it", async () => {
  const f = await directTerminal();
  fixture.output("$ ");
  await f.type({ data: "\x1b[1;1R", inputSource: "auto" });
  const cleared = f.type({ data: "", clear: true });
  await vi.advanceTimersByTimeAsync(5_000);
  await cleared;
  for (const command of [{ attach: true }, { show: true }]) await f.relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "terminal", command }));
  await f.relay.request(CLIENT_A, browserFrame("PTY_RESIZE", { sessionId: "terminal", cols: 90, rows: 30 }));
  await f.relay.request(CLIENT_A, browserFrame("PTY_LIST", {}));
  await vi.waitFor(() => expect(f.relay.bridge("PTY_DATA").map(entry => entry.frame)).toContainEqual(expect.objectContaining({ data: "$ " })));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(f.reports()).toEqual([true]);
});

it("leaves typing over the relay to the relay's own mark", async () => {
  const f = await directTerminal();
  await f.type({ data: "l", inputSource: "user" }, CLIENT_B);
  expect(fixture.writes).toContain("l");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(f.reports()).toEqual([true]);
});
