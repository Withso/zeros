import { afterEach, expect, it, vi } from "vitest";
import { CloneProgress } from "../clone-progress";

afterEach(() => vi.useRealTimers());

it("reports only the current stage and its own figures across split records", () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const progress = new CloneProgress(send);
  progress.feed("Cloning into 'secret'...\nReceiving obj");
  progress.feed("ects:  62% (62/100), 1.20 GiB | 4.10 MiB/s\r");
  expect(send).toHaveBeenLastCalledWith({ stage: "receiving", percent: 62, bytes: 1.2 * 1024 ** 3, speed: 4.1 * 1024 ** 2 });
  progress.feed("Resolving deltas:  3% (3/90)\r");
  expect(send).toHaveBeenLastCalledWith({ stage: "unpacking", percent: 3 });
  vi.advanceTimersByTime(125_000);
  progress.feed("Updating files:  7% (5/70)\r");
  expect(send).toHaveBeenLastCalledWith({ stage: "writing", percent: 7 });
  vi.advanceTimersByTime(125_000);
  expect(progress.controller.signal.aborted).toBe(false);
  expect(JSON.stringify(send.mock.calls)).not.toContain("secret");
  progress.dispose();
});

it("warns after 20 awake seconds but never aborts a transfer for quiet progress output", () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const progress = new CloneProgress(send);
  for (let i = 1; i < 10; i++) {
    vi.advanceTimersByTime(19_000);
    progress.feed(`Receiving objects: ${i}% (${i}/100)\r`);
  }
  vi.advanceTimersByTime(19_999);
  expect(send.mock.lastCall?.[0]).not.toHaveProperty("quiet");
  vi.advanceTimersByTime(1);
  expect(send.mock.lastCall?.[0]).toMatchObject({ percent: 9, quiet: 20 });
  progress.feed("Receiving objects: 10% (10/100)\r");
  expect(send.mock.lastCall?.[0]).not.toHaveProperty("quiet");
  progress.suspend();
  vi.advanceTimersByTime(600_000);
  progress.resume();
  vi.advanceTimersByTime(59_999);
  expect(progress.controller.signal.aborted).toBe(false);
  vi.advanceTimersByTime(1);
  expect(progress.controller.signal.aborted).toBe(false);
  progress.dispose();
});

it("warns if receiving stalls even at 100% and clears the hint on unpacking", () => {
  vi.useFakeTimers();
  const send = vi.fn();
  const progress = new CloneProgress(send);
  vi.advanceTimersByTime(20_000);
  expect(send.mock.lastCall?.[0].quiet).toBe(20);
  progress.feed("remote: Counting objects: 16%\r");
  expect(send.mock.lastCall?.[0].quiet).toBeUndefined();
  progress.feed("Receiving objects: 100% (15/15), 800 bytes | 21.00 KiB/s, done.\n");
  vi.advanceTimersByTime(20_000);
  expect(progress.current).toMatchObject({ stage: "receiving", percent: 100, quiet: 20 });
  progress.feed("Resolving deltas: 100% (10/10), done.\n");
  vi.advanceTimersByTime(95_000);
  expect(progress.current).toEqual({ stage: "unpacking", percent: 100 });
  expect(progress.controller.signal.aborted).toBe(false);
  progress.dispose();
});
