import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKER_HEARTBEAT_INTERVAL_MS, startWorkerHeartbeat } from "../heartbeat";

describe("worker heartbeat", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "zeros-heartbeat-")); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); rmSync(directory, { recursive: true, force: true }); });
  const read = () => readFileSync(join(directory, "heartbeat"), "utf8");

  it("writes this process's id at start and advances its sequence every interval", () => {
    const stop = startWorkerHeartbeat(directory);
    expect(read()).toBe(`pid=${process.pid} seq=1\n`);
    vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS);
    expect(read()).toBe(`pid=${process.pid} seq=2\n`);
    vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS * 2);
    expect(read()).toBe(`pid=${process.pid} seq=4\n`);
    stop();
  });

  it("never keeps the process alive and stops advancing once stopped", () => {
    const interval = vi.spyOn(globalThis, "setInterval");
    const stop = startWorkerHeartbeat(directory);
    expect((interval.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS * 3);
    expect(read()).toBe(`pid=${process.pid} seq=1\n`);
    stop();
  });

  it("ignores a failed write and keeps beating once writes succeed again", () => {
    writeFileSync(join(directory, "heartbeat"), "pid=1 seq=9\n");
    mkdirSync(join(directory, "heartbeat.next"));
    let stop = () => {};
    expect(() => { stop = startWorkerHeartbeat(directory); }).not.toThrow();
    expect(() => vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS)).not.toThrow();
    expect(read()).toBe("pid=1 seq=9\n");
    rmdirSync(join(directory, "heartbeat.next"));
    vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS);
    expect(read()).toBe(`pid=${process.pid} seq=3\n`);
    stop();
  });

  it("does not throw when its directory is missing", () => {
    expect(() => startWorkerHeartbeat(join(directory, "missing"))()).not.toThrow();
  });
});
