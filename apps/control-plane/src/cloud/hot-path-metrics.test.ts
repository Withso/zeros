import { afterEach, expect, it, vi } from "vitest";
import { HotPathMetrics, HOT_PATH_WINDOW_MS } from "./hot-path-metrics.js";

afterEach(() => vi.useRealTimers());

it("emits one record per active workspace window with counts, p50 and max only", () => {
  let now = 0;
  const observer = vi.fn();
  const metrics = new HotPathMetrics("relay_window", observer, () => now);
  const id = "6f2b7c1e-3b0a-4f7e-9d43-8a0b2b9c6d11";
  metrics.count(id, "frames", 3);
  metrics.duration(id, "authority", 10); metrics.duration(id, "authority", 30); metrics.duration(id, "authority", 20);
  metrics.max(id, "clients", 2); metrics.max(id, "clients", 1);
  expect(observer).not.toHaveBeenCalled();
  now += HOT_PATH_WINDOW_MS;
  metrics.count(id, "frames");
  expect(observer).toHaveBeenCalledExactlyOnceWith({ workspaceId: "6f2b7c1e", phase: "relay_window", durationMs: HOT_PATH_WINDOW_MS,
    counters: { frames: 3, authorityCount: 3, authorityMsP50: 20, authorityMsMax: 30, clientsMax: 2 } });
  metrics.close();
  expect(observer).toHaveBeenLastCalledWith(expect.objectContaining({ counters: { frames: 1 } }));
  metrics.count(id, "frames");
  metrics.close();
  expect(observer).toHaveBeenCalledTimes(2);
});

it("sweeps idle windows on its own and stops sweeping when nothing is open", () => {
  vi.useFakeTimers();
  const observer = vi.fn();
  const metrics = new HotPathMetrics("history_window", observer, () => Date.now());
  metrics.count("b:abcdef", "requests");
  vi.advanceTimersByTime(HOT_PATH_WINDOW_MS);
  expect(observer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: "b:abcdef", phase: "history_window", counters: { requests: 1 } }));
  expect(vi.getTimerCount()).toBe(0);
});

it("does nothing without an observer", () => {
  vi.useFakeTimers();
  const metrics = new HotPathMetrics("relay_window", undefined);
  metrics.count("x", "frames");
  expect(vi.getTimerCount()).toBe(0);
});

it("estimates the window median from a uniform sample after 256 durations", () => {
  let seed = 1;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const observer = vi.fn();
  const metrics = new HotPathMetrics("history_window", observer, () => 0, HOT_PATH_WINDOW_MS, random);
  for (let index = 0; index < 256; index++) metrics.duration("b:abcdef", "write", 1);
  for (let index = 0; index < 768; index++) metrics.duration("b:abcdef", "write", 100);
  metrics.close();
  expect(observer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ counters: { writeCount: 1024, writeMsP50: 100, writeMsMax: 100 } }));
});
