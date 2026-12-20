import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKER_HEARTBEAT_INTERVAL_MS, startWorkerHeartbeat } from "../heartbeat";

describe("worker heartbeat", () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "zeros-heartbeat-")); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); rmSync(directory, { recursive: true, force: true }); });
  const beat = () => join(directory, "heartbeat", "beat");
  const read = () => readFileSync(beat(), "utf8");
  const temporary = () => join(directory, "heartbeat", `beat.${process.pid}.next`);

  it("writes this process's id at start and advances its sequence every interval", () => {
    const stop = startWorkerHeartbeat(directory);
    expect(read()).toBe(`pid=${process.pid} seq=1\n`);
    vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS);
    expect(read()).toBe(`pid=${process.pid} seq=2\n`);
    vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS * 2);
    expect(read()).toBe(`pid=${process.pid} seq=4\n`);
    expect(readdirSync(join(directory, "heartbeat"))).toEqual(["beat"]);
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

  it("removes its heartbeat while writes fail, so a stale beat never looks like a frozen worker, and beats again once they succeed", () => {
    const stop = startWorkerHeartbeat(directory);
    expect(read()).toBe(`pid=${process.pid} seq=1\n`);
    // The exclusive create of this process's own temporary file fails while something holds its name.
    mkdirSync(temporary());
    expect(() => vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS)).not.toThrow();
    expect(existsSync(beat())).toBe(false);
    expect(() => vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS)).not.toThrow();
    expect(existsSync(beat())).toBe(false);
    rmdirSync(temporary());
    vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS);
    expect(read()).toBe(`pid=${process.pid} seq=4\n`);
    stop();
  });

  it("replaces a stale temporary file of its own instead of writing through it", () => {
    mkdirSync(join(directory, "heartbeat"));
    writeFileSync(temporary(), "stale");
    const stop = startWorkerHeartbeat(directory);
    expect(existsSync(beat())).toBe(false);
    vi.advanceTimersByTime(WORKER_HEARTBEAT_INTERVAL_MS);
    expect(read()).toBe(`pid=${process.pid} seq=2\n`);
    stop();
  });

  it("does not throw when its directory cannot be created", () => {
    writeFileSync(join(directory, "blocked"), "");
    expect(() => startWorkerHeartbeat(join(directory, "blocked"))()).not.toThrow();
  });
});
