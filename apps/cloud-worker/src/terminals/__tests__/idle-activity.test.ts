import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../../worker";
import { CLIENT_A, FakeRelay, browserFrame, config } from "../../__tests__/worker-fixtures";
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
