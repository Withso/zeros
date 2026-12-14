import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPLOY_DRAIN_GRACE_MS, DEPLOY_DRAIN_REOPENED_MS, DeployDrain, deployDrainWindowMs } from "./deploy-drain.js";

/** A seeded generator, so a spread is the same on every run. */
function seeded(seed: number): () => number {
  return () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };
}

describe("deploy drain (CLOUD_V2_DEPLOY_DRAIN)", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const now = () => performance.now();

  it("spreads its window inside CONTROL_PLANE_DRAIN_SECONDS, leaving 5 s for the rest of shutdown, at most 20 s", () => {
    expect([undefined, 0, 5_000, 15_000, 25_000, 120_000].map(deployDrainWindowMs)).toEqual([0, 0, 0, 10_000, 20_000, 20_000]);
  });

  it("ends every connection at its own point across the window, and resolves once the last has gone", async () => {
    const drain = new DeployDrain({ now }), ends: number[] = [];
    let started = 0;
    for (let index = 0; index < 600; index++) {
      const leave = drain.enroll(() => { ends.push(now() - started); setTimeout(leave, 3_000); });
    }
    let done = false;
    started = now();
    void drain.start(15_000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(ends.length).toBeLessThan(10);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ends).toHaveLength(600);
    expect(Math.max(...ends)).toBeLessThanOrEqual(15_000);
    // No three seconds of the window take more than a third of the connections.
    for (let from = 0; from < 15_000; from += 3_000) {
      const share = ends.filter(at => at >= from && at < from + 3_000).length / ends.length;
      expect(share, `${from} ms`).toBeGreaterThan(0.1);
      expect(share, `${from} ms`).toBeLessThan(0.34);
    }
    // Those ended late in the window are still going.
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(done).toBe(true);
  });

  it("stops waiting for a connection that never finishes ending, a grace after its window", async () => {
    const drain = new DeployDrain({ now }), end = vi.fn();
    drain.enroll(end);
    let done = false;
    void drain.start(1_000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1_000 + DEPLOY_DRAIN_GRACE_MS - 1);
    expect([end.mock.calls.length, done]).toEqual([1, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it("ends a connection that enrolls once the drain has begun at once, and never one that left first", async () => {
    const drain = new DeployDrain({ now, random: () => 1 }), gone = vi.fn(), late = vi.fn();
    drain.enroll(gone)();
    void drain.start(10_000);
    expect(drain.draining).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    drain.enroll(late);
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect([late.mock.calls.length, gone.mock.calls.length]).toEqual([1, 0]);
  });

  it("ends no more than an even share plus one in any second of the window", async () => {
    const drain = new DeployDrain({ now, random: seeded(7) }), ends: number[] = [];
    for (let index = 0; index < 150; index++) drain.enroll(() => { ends.push(now() - started); });
    const started = now();
    void drain.start(15_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ends).toHaveLength(150);
    const perSecond = new Map<number, number>();
    for (const at of ends) perSecond.set(Math.floor(at / 1_000), (perSecond.get(Math.floor(at / 1_000)) ?? 0) + 1);
    expect([...perSecond.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: 15 }, (_, second) => second));
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(150 / 15 + 1);
  });

  it("settles in bounded time when the clients it ends keep reopening here (an in-place restart)", async () => {
    // No other replica: every Mac it ends comes straight back, and is refused while the drain lasts.
    const drain = new DeployDrain({ now, random: seeded(3) }), ends: number[] = [];
    for (let index = 0; index < 40; index++) {
      const key = `device:${index}`;
      const leave = drain.enroll(() => {
        ends.push(now());
        setTimeout(() => { leave(); setTimeout(() => drain.reopened(key), 40); }, 10);
      }, key);
    }
    let done: number | undefined;
    const started = now();
    void drain.start(20_000).then(() => { done = now() - started; });
    await vi.advanceTimersByTimeAsync(20_000 + DEPLOY_DRAIN_GRACE_MS);
    expect(ends).toHaveLength(40);
    // The first close came back within the first second; the rest ended within DEPLOY_DRAIN_REOPENED_MS of it.
    const first = Math.min(...ends) - started;
    expect(first).toBeLessThan(1_000);
    expect(Math.max(...ends) - started).toBeLessThanOrEqual(first + 50 + DEPLOY_DRAIN_REOPENED_MS);
    expect(done).toBeDefined();
    expect(done!).toBeLessThanOrEqual(first + 50 + DEPLOY_DRAIN_REOPENED_MS + 20);
  });

  it("keeps its spread for a refused open from a client it has not ended", async () => {
    const drain = new DeployDrain({ now, random: () => 0.5 }), end = vi.fn();
    drain.enroll(end, "device:a");
    void drain.start(10_000);
    drain.reopened("device:b");
    drain.reopened("device:a");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(end).toHaveBeenCalledOnce();
  });

  it("resolves at once with nothing enrolled, and ends everything at once for an empty window", async () => {
    await new DeployDrain({ now }).start(15_000);
    const drain = new DeployDrain({ now }), end = vi.fn();
    drain.enroll(end); drain.enroll(end);
    void drain.start(0);
    expect(end).toHaveBeenCalledTimes(2);
  });
});
