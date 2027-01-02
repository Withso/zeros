import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { MacRefusedError } from "../../../../shared/mac-access";
import { MacAccess } from "../mac-access";

const account = randomUUID();
const config = { account, origin: "https://zeros-relay-staging.example.workers.dev", base: "https://example.test", selection: "all" as const };

it("does not open a host for a status read and ends its single run on disable", async () => {
  const refresh = vi.fn();
  const start = vi.fn(async ({ signal }: { signal: AbortSignal }) => ({
    hostId: account, ready: Promise.resolve(), ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), outcome: Promise.resolve(null), refresh, reachableSince: () => undefined,
  }));
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, start);
  const write = vi.fn();
  expect(runtime.active).toBe(false);
  expect(start).not.toHaveBeenCalled();
  await runtime.configure(config, write);
  expect(runtime.active).toBe(true);
  await runtime.configure({ ...config, selection: [] }, write);
  expect(start).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
  await runtime.stop();
  expect(start.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(runtime.active).toBe(false);
});

it.each([[new MacRefusedError("machine-limit"), { refused: "machine-limit" }], [new Error("no room"), {}]])("tells the app why it stays off, when that has words of its own: %s", async (error, said) => {
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, async () => { throw error; });
  const write = vi.fn(), id = randomUUID();
  await runtime.accept({ type: "host.macAccess", id, account, config }, write);
  expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{ type: "engine.macAccess", id, ok: false, ...said }]);
});

it("does not start when a disable overtakes a pending activation", async () => {
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const start = vi.fn(async ({ signal }: { signal: AbortSignal }) => ({
    hostId: account, ready, ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), outcome: Promise.resolve(null), refresh: vi.fn(), reachableSince: () => undefined,
  }));
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, start);
  const opening = runtime.configure(config, vi.fn());
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  const stopping = runtime.stop();
  finish();
  await expect(opening).rejects.toThrow();
  await stopping;
  expect(runtime.active).toBe(false);
});

it("answers a switch off before it gives the room back, and starts again only once that has settled", async () => {
  const start = vi.fn(async ({ signal }: { signal: AbortSignal }) => ({
    hostId: account, ready: Promise.resolve(), ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), outcome: Promise.resolve(null), refresh: vi.fn(), reachableSince: () => undefined,
  }));
  const settle: Array<() => void> = [];
  const release = vi.fn(() => new Promise<void>(resolve => { settle.push(resolve); }));
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, start, release);
  const write = vi.fn();
  await runtime.configure(config, write);
  const off = () => runtime.accept({ type: "host.macAccess", id: randomUUID(), account, config: null }, write);
  await off();
  expect(write.mock.calls.map(([line]) => JSON.parse(line))).toEqual([{ type: "engine.macAccess", id: expect.any(String), ok: true, projects: [], hostId: account }]);
  expect(release).toHaveBeenCalledOnce();

  // Off once more while it waits: it must not come on afterwards.
  const overtaken = runtime.configure(config, write), refused = expect(overtaken).rejects.toThrow();
  await off();
  const last = runtime.configure(config, write);
  expect(start).toHaveBeenCalledOnce();
  settle[0]!();
  await refused;
  await last;
  expect(start).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledOnce();
  await runtime.stop();
  expect(release).toHaveBeenCalledOnce();
});

/** Remote access whose connector can end by itself, on a clock of the test's own. */
function serving() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const runs: Array<{ account: string; projects(): unknown; signal: AbortSignal; die(): void; refresh: ReturnType<typeof vi.fn> }> = [], state = { fails: false, reachable: true };
  const start = vi.fn(async ({ signal, projects, accountId }: { signal: AbortSignal; projects(): unknown; accountId: string }) => {
    let die!: () => void;
    const ended = new Promise<void>(resolve => { die = resolve; signal.addEventListener("abort", () => resolve()); });
    const refresh = vi.fn(), since = performance.now();
    runs.push({ account: accountId, projects, signal, die, refresh });
    if (state.fails) throw new Error("It died before it was ready");
    return { hostId: account, ready: Promise.resolve(), ended, outcome: Promise.resolve(null), refresh, reachableSince: () => state.reachable ? since : undefined };
  });
  const unlist = vi.fn(), list = vi.fn(() => unlist), write = vi.fn();
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, start, vi.fn(async () => {}), list);
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { runtime, runs, state, list, unlist, write, pass,
    die: async () => { runs.at(-1)!.die(); await pass(0); },
    off: () => runtime.accept({ type: "host.macAccess", id: randomUUID(), account, config: null }, write) };
}

it("starts a connector that ended by itself again, each time after a longer wait until it stayed up for a minute", async () => {
  const { runtime, runs, state, list, die, pass } = serving();
  await runtime.configure(config, vi.fn());
  const waits = async (...seconds: number[]) => {
    for (const wait of seconds) {
      const before = runs.length;
      await die();
      await pass(wait * 1_000 - 1);
      expect(runs).toHaveLength(before);
      await pass(1);
      expect(runs).toHaveLength(before + 1);
    }
  };
  await waits(1, 3, 9, 27, 30, 30);
  expect(list).toHaveBeenCalledTimes(6);
  await pass(59_000);
  await waits(30);
  await pass(60_000);
  await waits(1, 3);
  state.reachable = false;
  await pass(120_000);
  await waits(9);
  await runtime.stop();
});

it("keeps trying when a new connector doesn't start either", async () => {
  const { runtime, runs, state, die, pass } = serving();
  await runtime.configure(config, vi.fn());
  state.fails = true;
  await die();
  await pass(1_000 + 3_000);
  expect(runs).toHaveLength(3);
  state.fails = false;
  await pass(9_000);
  expect(runs).toHaveLength(4);
  expect(runtime.active).toBe(true);
  await runtime.stop();
});

it("leaves the first start to whoever pressed the switch", async () => {
  const { runtime, runs, state, pass } = serving();
  state.fails = true;
  await expect(runtime.configure(config, vi.fn())).rejects.toThrow();
  await pass(60_000);
  expect(runs).toHaveLength(1);
});

it("either comes back or never went on, whenever it ends while the switch goes on", async () => {
  const { runtime, runs, pass } = serving(), results = new Set<boolean>();
  for (let steps = 0; steps < 12; steps += 1) {
    const before = runs.length, on = runtime.configure(config, vi.fn()).then(() => true, () => false);
    while (runs.length === before) await null;
    for (let step = 0; step < steps; step += 1) await null;
    runs[before]!.die();
    const went = await on;
    results.add(went);
    await pass(1_000);
    expect(runs.length - before, `after ${steps} steps`).toBe(went ? 2 : 1);
    await runtime.stop();
  }
  expect(results.size).toBe(2);
});

it.each(["the switch", "the app's end"])("stays off after %s while it waits", async how => {
  const { runtime, runs, unlist, die, pass, off } = serving();
  await runtime.configure(config, vi.fn());
  await die();
  expect(unlist).not.toHaveBeenCalled();
  if (how === "the switch") await off();
  else await runtime.stop();
  expect(unlist).toHaveBeenCalledOnce();
  await pass(120_000);
  expect(runs).toHaveLength(1);
});

it("serves the projects chosen while it waited, once", async () => {
  const { runtime, runs, write, die, pass } = serving(), project = randomUUID();
  await runtime.configure(config, write);
  await die();
  await runtime.configure({ ...config, selection: [project] }, write);
  expect(runs).toHaveLength(1);
  await pass(60_000);
  expect(runs.map(run => run.projects())).toEqual([new Set([project]), new Set([project])]);
  await runtime.stop();
});

it("keeps the switch on when projects are chosen just as the connector ends", async () => {
  const { runtime, runs, state, die, pass } = serving();
  await runtime.configure(config, vi.fn());
  state.fails = true;
  await die();
  vi.advanceTimersByTime(1_000);
  await expect(runtime.configure({ ...config, selection: [] }, vi.fn())).resolves.toBeUndefined();
  state.fails = false;
  await pass(3_000);
  expect(runs.at(-1)!.projects()).toEqual(new Set());
  await runtime.stop();
});

it("serves another account at once instead of the one that waited", async () => {
  const { runtime, runs, die, pass } = serving(), other = randomUUID();
  await runtime.configure(config, vi.fn());
  await die();
  await runtime.configure({ ...config, account: other }, vi.fn());
  await pass(120_000);
  expect(runs.map(run => run.account)).toEqual([account, other]);
  await runtime.stop();
});

it("takes the word that every device goes, and says so when it can't be done", async () => {
  const gone = { machineId: null, devices: [] }, readDevices = vi.fn((_profile: unknown, remove?: string) => {
    if (remove !== "all") throw new Error("unexpected");
    return gone;
  });
  const start = vi.fn(async ({ signal, opened }: { signal: AbortSignal; opened?(devices: (remove?: string) => never): void }) => {
    opened?.(() => { throw new Error("serving"); });
    return { hostId: account, ready: Promise.resolve(), ended: new Promise<void>(resolve => signal.addEventListener("abort", () => resolve())), outcome: Promise.resolve(null), refresh: vi.fn(), reachableSince: () => undefined };
  });
  const runtime = new MacAccess({ data: "/unused", profileKey: randomBytes(32), ports: {} as never }, start, async () => {}, undefined, () => null, readDevices);
  const write = vi.fn(), id = randomUUID(), all = () => runtime.accept({ type: "host.macDevices", id, account, remove: "all" }, write), said = () => JSON.parse(write.mock.lastCall![0]);
  await runtime.configure(config, write);
  await all();
  expect(said()).toEqual({ type: "engine.macDevices", id, devices: null });
  expect(readDevices).not.toHaveBeenCalled();
  await runtime.accept({ type: "host.macAccess", id: randomUUID(), account, config: null }, write);
  await all();
  expect(said()).toEqual({ type: "engine.macDevices", id, devices: gone });
});
