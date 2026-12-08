import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEPLOY_DRAIN_GRACE_MS, DeployDrain, deployDrainWindowMs } from "./deploy-drain.js";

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

  it("ends a connection opened during the drain within what is left of the window, and never one that left first", async () => {
    const drain = new DeployDrain({ now, random: () => 1 }), gone = vi.fn(), late = vi.fn();
    drain.enroll(gone)();
    void drain.start(10_000);
    expect(drain.draining).toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    drain.enroll(late);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect([late.mock.calls.length, gone.mock.calls.length]).toEqual([1, 0]);
  });

  it("resolves at once with nothing enrolled, and ends everything at once for an empty window", async () => {
    await new DeployDrain({ now }).start(15_000);
    const drain = new DeployDrain({ now }), end = vi.fn();
    drain.enroll(end); drain.enroll(end);
    void drain.start(0);
    expect(end).toHaveBeenCalledTimes(2);
  });
});
