import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudWorkerScheduler, WORKER_SAFETY_POLL_MS, WorkerWakeSource } from "./worker-scheduler.js";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe("cloud worker durable deadlines", () => {
  it("skips empty claims and sleeps until a hinted durable deadline", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const deadline = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(250)
      .mockResolvedValueOnce(0).mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(60_000, run, vi.fn(), deadline, { readBeforeRun: true });
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500); worker.notify();
    await vi.advanceTimersByTimeAsync(249); expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(run).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it("jitters the fallback between 30 and 60 seconds and repairs a dropped wake", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValue(1);
    const run = vi.fn().mockResolvedValue(undefined);
    let due = false;
    const deadline = vi.fn(async () => due ? 0 : null);
    run.mockImplementation(async () => { due = false; });
    const worker = new CloudWorkerScheduler(60_000, run, vi.fn(), deadline, { readBeforeRun: true, jitter: true });
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    due = true; // Deliberately drop the transactional wake notification.
    await vi.advanceTimersByTimeAsync(29_999); expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(run).toHaveBeenCalledOnce();
    const reads = deadline.mock.calls.length;
    await vi.advanceTimersByTimeAsync(59_999); expect(deadline).toHaveBeenCalledTimes(reads);
    await vi.advanceTimersByTimeAsync(1); expect(deadline).toHaveBeenCalledTimes(reads + 1);
    await worker.stop(); random.mockRestore();
  });

  it("preserves notification and periodic behavior for workers without a deadline source", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const worker = new CloudWorkerScheduler(5_000, run, vi.fn());
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500); worker.notify();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(run.mock.calls).toEqual([[true], [false], [true]]);
    await worker.stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it("claims at a future durable deadline without waiting for the periodic scan", async () => {
    const run = vi.fn().mockResolvedValue(undefined), error = vi.fn();
    const deadline = vi.fn().mockResolvedValueOnce(250).mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(5_000, run, error, deadline);
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledExactlyOnceWith(true);
    await vi.advanceTimersByTimeAsync(249); expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); expect(run.mock.calls).toEqual([[true], [false]]);
    await vi.advanceTimersByTimeAsync(4_750); expect(run.mock.calls).toEqual([[true], [false], [true]]);
    expect(error).not.toHaveBeenCalled(); await worker.stop();
  });

  it("refreshes an earlier deadline after a coalesced notification without moving maintenance", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const deadline = vi.fn().mockResolvedValueOnce(4_000).mockResolvedValueOnce(100).mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(5_000, run, vi.fn(), deadline);
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    for (let i = 0; i < 50; i++) worker.notify();
    await vi.advanceTimersByTimeAsync(0); expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100); expect(run).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4_400);
    expect(run.mock.calls).toEqual([[true], [false], [false], [true]]);
    await worker.stop();
  });

  it("keeps one pending hint during a long tick and never overlaps claims", async () => {
    const active = deferred();
    const run = vi.fn().mockReturnValueOnce(active.promise).mockResolvedValue(undefined);
    const worker = new CloudWorkerScheduler(5_000, run, vi.fn(), async () => null);
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    worker.notify(); worker.notify();
    await vi.advanceTimersByTimeAsync(2_000); expect(run).toHaveBeenCalledOnce();
    active.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    await worker.stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it("does not postpone the periodic scan while reading a durable deadline", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const read = vi.fn().mockImplementationOnce(() => new Promise<null>(resolve => setTimeout(() => resolve(null), 2_000)))
      .mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(5_000, run, vi.fn(), read);
    worker.start(); await vi.advanceTimersByTimeAsync(5_000);
    expect(run.mock.calls).toEqual([[true], [true]]);
    await worker.stop();
  });

  it("bounds already-due or locked work instead of spinning", async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const worker = new CloudWorkerScheduler(5_000, run, vi.fn(), async () => 0);
    worker.start(); await vi.advanceTimersByTimeAsync(99); expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); expect(run).toHaveBeenCalledTimes(2);
    await worker.stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["query failure", "no eligible work", "invalid delay"])("retains periodic fallback for %s", async kind => {
    const run = vi.fn().mockResolvedValue(undefined), error = vi.fn();
    const read = vi.fn().mockImplementation(async () => {
      if (kind === "query failure") throw new Error("database unavailable");
      return kind === "invalid delay" ? NaN : null;
    });
    const worker = new CloudWorkerScheduler(5_000, run, error, read);
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_999); expect(run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); expect(run.mock.calls).toEqual([[true], [true]]);
    if (kind === "query failure") expect(error).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it("does not arm a deadline after stop while the deadline read is pending", async () => {
    let finish!: (delay: number) => void;
    const read = new Promise<number>(resolve => { finish = resolve; });
    const run = vi.fn().mockResolvedValue(undefined);
    const worker = new CloudWorkerScheduler(5_000, run, vi.fn(), () => read);
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    const stopping = worker.stop(); finish(250); await stopping;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });
});

describe("event scheduling (WORKER_EVENT_SCHEDULING)", () => {
  const wakes = () => { const source = new WorkerWakeSource(); let up = true; source.attach({ healthy: () => up }); return { source, set: (value: boolean) => { up = value; } }; };

  it("reads an idle worker's deadline only at the safety interval while its LISTEN is up, and runs a hint at once", async () => {
    const { source } = wakes();
    const run = vi.fn().mockResolvedValue(undefined), deadline = vi.fn().mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(60_000, run, vi.fn(), deadline, { readBeforeRun: true, wakes: source });
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    expect(deadline).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(WORKER_SAFETY_POLL_MS - 1); expect(deadline).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); expect(deadline).toHaveBeenCalledTimes(2);
    deadline.mockResolvedValueOnce(0); worker.notify(); await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it("still wakes at a durable deadline inside the safety interval", async () => {
    const { source } = wakes();
    const run = vi.fn().mockResolvedValue(undefined), deadline = vi.fn().mockResolvedValueOnce(90_000).mockResolvedValueOnce(0).mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(60_000, run, vi.fn(), deadline, { readBeforeRun: true, wakes: source });
    worker.start(); await vi.advanceTimersByTimeAsync(89_999); expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(run).toHaveBeenCalledOnce();
    await worker.stop();
  });

  it("runs every worker when LISTEN drops and polls each minute until it is back", async () => {
    const { source, set } = wakes();
    const deadlines = [vi.fn().mockResolvedValue(null), vi.fn().mockResolvedValue(null)];
    const workers = deadlines.map(deadline => new CloudWorkerScheduler(60_000, vi.fn().mockResolvedValue(undefined), vi.fn(), deadline,
      { readBeforeRun: true, wakes: source }));
    for (const worker of workers) worker.start();
    await vi.advanceTimersByTimeAsync(5_000);
    set(false); source.changed(); await vi.advanceTimersByTimeAsync(0);
    for (const deadline of deadlines) expect(deadline).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    for (const deadline of deadlines) expect(deadline).toHaveBeenCalledTimes(3);
    set(true); source.changed(); await vi.advanceTimersByTimeAsync(0);
    for (const deadline of deadlines) expect(deadline).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(WORKER_SAFETY_POLL_MS - 1);
    for (const deadline of deadlines) expect(deadline).toHaveBeenCalledTimes(4);
    for (const worker of workers) await worker.stop();
  });

  it("keeps the one-minute fallback without a wake source", async () => {
    const deadline = vi.fn().mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(60_000, vi.fn(), vi.fn(), deadline, { readBeforeRun: true });
    worker.start(); await vi.advanceTimersByTimeAsync(60_000);
    expect(deadline).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it("reads at a hinted deadline without reading when the hint arrives", async () => {
    const { source } = wakes();
    const run = vi.fn().mockResolvedValue(undefined), deadline = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(0).mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(60_000, run, vi.fn(), deadline, { readBeforeRun: true, wakes: source });
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    worker.notifyAt(Date.now() + 30_000); await vi.advanceTimersByTimeAsync(29_999);
    expect(deadline).toHaveBeenCalledOnce();
    // The read before the sweep finds it due, and the read after it finds nothing.
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledOnce(); expect(deadline).toHaveBeenCalledTimes(3);
    await worker.stop();
  });

  it("ignores a hint later than a known deadline", async () => {
    const { source } = wakes();
    const deadline = vi.fn().mockResolvedValueOnce(20_000).mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(60_000, vi.fn().mockResolvedValue(undefined), vi.fn(), deadline, { readBeforeRun: true, wakes: source });
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    worker.notifyAt(Date.now() + 40_000); worker.notifyAt(Number.NaN);
    await vi.advanceTimersByTimeAsync(20_000); expect(deadline).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000); expect(deadline).toHaveBeenCalledTimes(2);
    await worker.stop();
  });

  it("keeps a hint that arrives while a read is in flight", async () => {
    const { source } = wakes();
    let release!: (value: number | null) => void;
    const deadline = vi.fn().mockReturnValueOnce(new Promise<number | null>(resolve => { release = resolve; })).mockResolvedValue(null);
    const worker = new CloudWorkerScheduler(60_000, vi.fn().mockResolvedValue(undefined), vi.fn(), deadline, { readBeforeRun: true, wakes: source });
    worker.start(); await vi.advanceTimersByTimeAsync(0);
    // The read started before the deadline was written, so it answers with a later one.
    worker.notifyAt(Date.now() + 10_000); release(5 * 60_000); await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000); expect(deadline).toHaveBeenCalledTimes(2);
    await worker.stop();
  });
});
