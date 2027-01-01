import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import { commandRunner, type CommandRunner } from "../workspace/commands";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { CLIENT_A, FakeRelay, browserFrame, config } from "./worker-fixtures";

const workers: CloudWorker[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fixture(wrap?: (run: CommandRunner) => CommandRunner) {
  const files = await repositoryFixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-03T00:00:00Z"));
  const relay = new FakeRelay(), intervals = vi.spyOn(globalThis, "setInterval");
  const worker = new CloudWorker({ directory: files.state, transport: relay, prepareCheckout: async () => {}, drivers: {},
    workspaceServices: { watch: false, run: wrap?.(commandRunner(files.root)), lookupPr: async () => ({ prNumber: null, prState: null, prUrl: null }) } });
  workers.push(worker);
  worker.start();
  const heartbeat = intervals.mock.calls.find(([, delay]) => delay === 55_000)![0] as () => void;
  const minuteCheck = intervals.mock.calls.find(([, delay]) => delay === 60_000)![0] as () => void;
  await relay.receive({ ...config, workspace: files.scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const idle = () => relay.frames.filter(frame => frame.t === "idle").at(-1);
  async function op(op: string, params: Record<string, unknown> = {}) {
    const request = browserFrame("WORKSPACE_REQUEST", { op, params });
    await relay.request(CLIENT_A, request);
    return relay.response(request.id);
  }
  expect(idle()).toEqual({ t: "idle", idle: true });
  return { ...files, relay, worker, heartbeat, minuteCheck, idle, op };
}

it("does not classify a Files save as agent work before returning the successful write", async () => {
  const { root, op, idle } = await fixture();
  expect(await op("file.write", { path: "readme.txt", content: "saved draft\n" }))
    .toMatchObject({ type: "WORKSPACE_RESPONSE", result: { kind: "success" } });
  expect(await readFile(join(root, "readme.txt"), "utf8")).toBe("saved draft\n");
  expect(idle()).toEqual({ t: "idle", idle: true });
});

it.each([
  ["git.stage", { paths: ["readme.txt"] }],
  ["git.changeTarget", { newTarget: "main" }],
] as const)("does not classify explicit %s mutations as agent work", async (operation, params) => {
  const { op, idle } = await fixture();
  expect(await op(operation, params)).toMatchObject({ type: "WORKSPACE_RESPONSE" });
  expect(idle()).toEqual({ t: "idle", idle: true });
});

it("keeps runtime adoption fenced during a Git mutation without reporting agent work", async () => {
  let release!: () => void, entered = false;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const { op, heartbeat, idle, worker } = await fixture(run => async (program, args, options) => {
    if (program === "git" && args[0] === "add") { entered = true; await hold; }
    return run(program, args, options);
  });
  const writing = op("git.stage", { paths: ["readme.txt"] });
  try {
    await expect.poll(() => entered).toBe(true);
    expect(worker.runtimeCensus.requests).toBe(true);
    expect(idle()).toEqual({ t: "idle", idle: true });
    vi.setSystemTime(new Date("2026-11-03T00:11:00Z"));
    heartbeat();
    expect(idle()).toEqual({ t: "idle", idle: true });
  } finally { release(); await writing; }
  vi.setSystemTime(new Date("2026-11-03T00:12:00Z"));
  heartbeat();
  await expect.poll(idle).toEqual({ t: "idle", idle: true });
});

it("says within a minute that a step runs long, and that it's over", async () => {
  let release!: () => void, entered = false;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const { op, relay, minuteCheck } = await fixture(run => async (program, args, options) => {
    if (program === "git" && args[0] === "add") { entered = true; await hold; }
    return run(program, args, options);
  });
  const reports = () => relay.frames.flatMap(frame => frame.t === "idle" ? [frame.idle] : []);
  minuteCheck();
  expect(reports()).toEqual([true]);
  const writing = op("git.stage", { paths: ["readme.txt"] });
  try {
    await expect.poll(() => entered).toBe(true);
    expect(reports()).toEqual([true]);
    minuteCheck();
    await expect.poll(reports).toEqual([true, false]);
    minuteCheck();
    expect(reports()).toEqual([true, false]);
  } finally { release(); await writing; }
  minuteCheck();
  await expect.poll(reports).toEqual([true, false, true]);
});
