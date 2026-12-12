import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MEMORY_SERIES_INTERVAL_MS, procmemLine, settleWithin, startMemorySeries } from "../memory-series";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("memory series timer", () => {
  it("ticks every five minutes with one unreferenced timer and stops on quit", async () => {
    const tick = vi.fn(async () => {});
    const stop = startMemorySeries(tick);
    expect(MEMORY_SERIES_INTERVAL_MS).toBe(5 * 60_000);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(MEMORY_SERIES_INTERVAL_MS - 1);
    expect(tick).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * MEMORY_SERIES_INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(3);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * MEMORY_SERIES_INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it("never overlaps a slow tick and measures the next interval from its end", async () => {
    let finish!: () => void;
    const tick = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const stop = startMemorySeries(tick);
    await vi.advanceTimersByTimeAsync(MEMORY_SERIES_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(3 * MEMORY_SERIES_INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    finish();
    await vi.advanceTimersByTimeAsync(MEMORY_SERIES_INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(2);
    stop();
  });

  it("keeps ticking after a failed tick, and schedules nothing after a stop during a tick", async () => {
    let finish!: () => void;
    const tick = vi.fn()
      .mockRejectedValueOnce(new Error("metrics unavailable"))
      .mockImplementationOnce(() => { throw new Error("sync failure"); })
      .mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const stop = startMemorySeries(tick);
    await vi.advanceTimersByTimeAsync(3 * MEMORY_SERIES_INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(3);
    stop();
    finish();
    await vi.advanceTimersByTimeAsync(10 * MEMORY_SERIES_INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tells an in-flight tick once the series has stopped", async () => {
    const seen: boolean[] = [];
    let finish!: () => void;
    const stop = startMemorySeries(async active => {
      seen.push(active());
      await new Promise<void>(resolve => { finish = resolve; });
      seen.push(active());
    });
    await vi.advanceTimersByTimeAsync(MEMORY_SERIES_INTERVAL_MS);
    stop();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([true, false]);
  });
});

describe("bounded wait", () => {
  it("resolves the value in time, and undefined after the limit or on failure, leaving no timer", async () => {
    await expect(settleWithin(Promise.resolve(3), 5_000)).resolves.toBe(3);
    await expect(settleWithin(Promise.reject(new Error("unavailable")), 5_000)).resolves.toBeUndefined();
    const never = settleWithin(new Promise<number>(() => {}), 5_000);
    let settled: number | undefined | "pending" = "pending";
    void never.then(value => { settled = value; });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("procmem line", () => {
  const metrics = [
    { pid: 1, type: "Browser", memory: { workingSetSize: 300 * 1024, peakWorkingSetSize: 320 * 1024 } },
    { pid: 2, type: "Tab", memory: { workingSetSize: 2_000 * 1024, peakWorkingSetSize: 2_400 * 1024 } },
    { pid: 3, type: "Tab", memory: { workingSetSize: 100 * 1024, peakWorkingSetSize: 110 * 1024 } },
    { pid: 4, type: "GPU", memory: { workingSetSize: 100 * 1024, peakWorkingSetSize: 150 * 1024 } },
    { pid: 5, type: "Sandbox helper", memory: { workingSetSize: 10 * 1024, peakWorkingSetSize: 10 * 1024 } },
  ];

  it("keeps the compatible prefix and appends per-type peak", () => {
    expect(procmemLine(metrics)).toBe("[Zeros procmem] total=2510MB Tab=2/2100MB Browser=1/300MB GPU=1/100MB Sandbox helper=1/10MB " +
      "peak.Tab=2510MB peak.Browser=320MB peak.GPU=150MB peak.Sandboxhelper=10MB");
  });

  it("appends per-type footprint, Windows private bytes and main's own private/shared split when available", () => {
    const footprintByPid = new Map([[1, 200 * 1024 ** 2], [2, 700 * 1024 ** 2], [4, 60 * 1024 ** 2]]);
    const withPrivate = metrics.map(metric => metric.type === "GPU" ? { ...metric, memory: { ...metric.memory, privateBytes: 40 * 1024 } } : metric);
    const line = procmemLine(withPrivate, { footprintByPid, mainPrivateBytes: 180 * 1024 ** 2, mainSharedBytes: 90 * 1024 ** 2, reason: "periodic" });
    expect(line).toMatch(/^\[Zeros procmem\] total=2510MB Tab=2\/2100MB Browser=1\/300MB GPU=1\/100MB Sandbox helper=1\/10MB peak\.Tab=2510MB /);
    // Two of five processes have no footprint in this read; the coverage says the total is partial.
    expect(line).toContain(" footprint=960MB footprintCoverage=3/5 footprint.Tab=700MB footprint.Browser=200MB footprint.GPU=60MB ");
    expect(line).not.toContain("footprint.Sandboxhelper");
    expect(line).toContain(" private.GPU=40MB ");
    expect(line).toMatch(/ mainPrivate=180MB mainShared=90MB reason=periodic$/);
    expect(Buffer.byteLength(line)).toBeLessThan(1_000);
  });

  it("omits footprint fields when the read covers none of the processes", () => {
    const line = procmemLine(metrics, { footprintByPid: new Map([[99, 1024 ** 2]]), reason: "periodic" });
    expect(line).not.toContain("footprint");
    expect(procmemLine(metrics, { footprintByPid: new Map() })).not.toContain("footprint");
  });

  it("carries no names or paths", () => {
    // Electron's ProcessMetric also carries page and service names.
    const metric = { pid: 2, type: "Tab", name: "/Users/me/secret", serviceName: "secret", memory: { workingSetSize: 1024, peakWorkingSetSize: 1024 } };
    const line = procmemLine([metric]);
    expect(line).not.toContain("secret");
  });
});
