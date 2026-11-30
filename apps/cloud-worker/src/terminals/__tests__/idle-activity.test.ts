import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../../worker";
import { CLIENT_A, FakeRelay, browserFrame, config } from "../../__tests__/worker-fixtures";
import { repositoryFixture } from "../../workspace/__tests__/repository-fixture";

const fixture = vi.hoisted(() => ({
  root: "",
  processes: new Map<string, string>(),
  output: (_data: string) => {},
}));

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readdir: (path: string, ...args: []) => path === "/proc" ? Promise.resolve([...fixture.processes.keys()]) : fs.readdir(path, ...args),
    readFile: (path: string, ...args: ["utf8"]) => {
      const pid = /^\/proc\/(\d+)\/stat$/.exec(path)?.[1];
      return pid ? Promise.resolve(fixture.processes.get(pid)) : fs.readFile(path, ...args);
    },
    realpath: (path: string, ...args: []) => path.startsWith("/proc/self/fd/") ? fs.realpath(fixture.root) : fs.realpath(path, ...args),
  };
});

vi.mock("node-pty", () => ({
  spawn: () => ({
    pid: 100,
    write: () => {}, resize: () => {}, kill: () => {}, pause: () => {}, resume: () => {},
    onData: (output: (data: string) => void) => { fixture.output = output; return { dispose: () => {} }; },
    onExit: () => ({ dispose: () => {} }),
  }),
}));

const workers: CloudWorker[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.dispose();
  vi.useRealTimers();
  fixture.processes.clear();
});

it.each<{ kind: string; sessionId: string; command?: [string, string] }>([
  { kind: "Bash builtin", sessionId: "terminal" },
  { kind: "terminal command", sessionId: "terminal", command: ["101", "101 (quiet job) S 100 101 100 34817 101"] },
  { kind: "Run script", sessionId: "pty-run-build", command: ["101", "101 (quiet build) S 100 101 100 34817 101"] },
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
