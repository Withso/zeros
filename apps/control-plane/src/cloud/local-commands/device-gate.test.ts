import { describe, expect, it } from "vitest";
import { HttpError } from "../../authz.js";
import { DeviceTopicGate, deviceRetryMs, transientDeviceFailure } from "./device-gate.js";

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe("the device topic's per-replica gate", () => {
  it("runs at most `limit` at once, in arrival order, and hands a released slot to the next", async () => {
    const gate = new DeviceTopicGate(2, 0), started: number[] = [], holds = Array.from({ length: 5 }, deferred);
    const runs = holds.map((hold, index) => gate.run(async () => { started.push(index); await hold.promise; return index; }));
    await settle();
    expect(started).toEqual([0, 1]);
    holds[1]!.resolve(); await settle();
    expect(started).toEqual([0, 1, 2]);
    holds[0]!.resolve(); holds[2]!.resolve(); await settle();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    holds[3]!.resolve(); holds[4]!.resolve();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3, 4]);
    expect([gate.peak, gate.waited]).toEqual([2, 3]);
    // Every slot came back: two more start at once.
    const again = deferred(), seen: number[] = [];
    const more = [gate.run(async () => { seen.push(1); await again.promise; }), gate.run(async () => { seen.push(2); await again.promise; })];
    await settle(); expect(seen).toEqual([1, 2]);
    again.resolve(); await Promise.all(more);
  });

  it("releases its slot when the work fails", async () => {
    const gate = new DeviceTopicGate(1, 0);
    await expect(gate.run(async () => { throw new Error("pool timeout"); })).rejects.toThrow("pool timeout");
    expect(await gate.run(async () => "next")).toBe("next");
  });

  it("drops a waiter whose stream stopped, without taking a slot", async () => {
    const gate = new DeviceTopicGate(1, 0), hold = deferred(), controller = new AbortController();
    const first = gate.run(() => hold.promise);
    let ran = false;
    const queued = gate.run(async () => { ran = true; }, controller.signal);
    controller.abort();
    await expect(queued).rejects.toBeDefined();
    hold.resolve(); await first;
    expect(ran).toBe(false);
    expect(await gate.run(async () => "free")).toBe("free");
  });

  it("spreads callers by its jitter only while it is full", async () => {
    const gate = new DeviceTopicGate(1, 200, () => 1), hold = deferred();
    const at = Date.now();
    await gate.run(async () => undefined);
    expect(Date.now() - at).toBeLessThan(100);
    const first = gate.run(() => hold.promise);
    const start = Date.now(), second = gate.run(async () => Date.now() - start);
    setTimeout(() => hold.resolve(), 10);
    await first;
    expect(await second).toBeGreaterThanOrEqual(190);
  });

  it("serves a priority caller ahead of every other waiter, in arrival order among priorities, with no jitter", async () => {
    const gate = new DeviceTopicGate(1, 10_000, () => 1), hold = deferred(), started: string[] = [];
    const first = gate.run(() => hold.promise);
    const normal = gate.run(async () => { started.push("normal"); });
    const urgent = [gate.run(async () => { started.push("a"); }, undefined, true), gate.run(async () => { started.push("b"); }, undefined, true)];
    await settle();
    hold.resolve();
    await Promise.all([first, ...urgent]);
    // The normal caller is still in its 10 s jitter; neither priority caller paid it.
    expect(started).toEqual(["a", "b"]);
    await gate.run(async () => undefined);
    void normal;
  });

  it("lets the oldest other caller go after three priority grants in a row, however many priority callers keep arriving", async () => {
    const gate = new DeviceTopicGate(1, 0), started: string[] = [];
    const hold = deferred();
    const first = gate.run(() => hold.promise);
    const normal = gate.run(async () => { started.push("normal"); });
    const runs: Array<Promise<unknown>> = [];
    for (let index = 0; index < 5; index++) runs.push(gate.run(async () => { started.push(`p${index}`); }, undefined, true));
    await settle();
    hold.resolve();
    await Promise.all([first, normal, ...runs]);
    expect(started).toEqual(["p0", "p1", "p2", "normal", "p3", "p4"]);
  });

  it("promotes a waiting caller when its own hint arrives: out of its jitter, and ahead of the queue", async () => {
    const gate = new DeviceTopicGate(1, 0), hold = deferred(), started: number[] = [];
    const first = gate.run(() => hold.promise);
    let promote!: () => void;
    const runs = [0, 1, 2, 3].map(index => gate.run(async () => { started.push(index); }, undefined, false,
      index === 3 ? done => { promote = done; } : undefined));
    await settle();
    promote();
    hold.resolve();
    await Promise.all([first, ...runs]);
    expect(started).toEqual([3, 0, 1, 2]);
    const jittery = new DeviceTopicGate(1, 10_000, () => 1), busy = deferred();
    const holding = jittery.run(() => busy.promise);
    let wake!: () => void, ran = false;
    const late = jittery.run(async () => { ran = true; }, undefined, false, done => { wake = done; });
    await settle();
    wake(); busy.resolve();
    await Promise.all([holding, late]);
    expect(ran).toBe(true);
  });

  it("retries what may pass and never a refusal, backing off from 1 s to 30 s with jitter", () => {
    expect(transientDeviceFailure(new Error("timeout exceeded when trying to connect"))).toBe(true);
    expect(transientDeviceFailure(new HttpError(503, "unavailable", "x"))).toBe(true);
    expect(transientDeviceFailure(new HttpError(401, "unauthorized", "x"))).toBe(false);
    expect(transientDeviceFailure(new HttpError(409, "conflict", "x"))).toBe(false);
    expect([1, 2, 3, 6, 9].map(attempt => deviceRetryMs(attempt, () => 0.5))).toEqual([1_000, 2_000, 4_000, 30_000, 30_000]);
    expect(deviceRetryMs(1, () => 0)).toBe(750);
    expect(deviceRetryMs(1, () => 1)).toBe(1_250);
  });
});
