import { afterEach, expect, it, vi } from "vitest";
import { REREAD_MAX_MS, TranscriptRereads } from "../transcript-rereads";

afterEach(() => vi.useRealTimers());

it("asks for a fresh read after one that was already in flight when the refresh came", () => {
  const rereads = new TranscriptRereads();
  expect(rereads.take("c")).toBe(false);
  rereads.requested("c"); rereads.requested("c");
  expect(rereads.take("c")).toBe(true);
  expect(rereads.take("c")).toBe(false);
});

it("keeps retrying a failed read through a long outage, one paced retry at a time, capped at 30 s", () => {
  vi.useFakeTimers();
  const rereads = new TranscriptRereads(), times: number[] = [];
  const retry = () => { times.push(Date.now()); rereads.failed("c", retry); };
  const start = Date.now();
  rereads.failed("c", retry);
  rereads.failed("c", retry); // one owner: a second failure report while waiting adds nothing
  expect(rereads.waiting("c")).toBe(true);
  vi.advanceTimersByTime(5 * 60_000);
  const gaps = times.map((at, index) => at - (index ? times[index - 1]! : start));
  expect(gaps.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
  expect(Math.max(...gaps)).toBe(REREAD_MAX_MS);
  expect(times.length).toBeGreaterThan(10);
});

it("stops on success, when the transcript closes, and on clear", () => {
  vi.useFakeTimers();
  const rereads = new TranscriptRereads(), retry = vi.fn();
  rereads.failed("a", retry); rereads.succeeded("a");
  rereads.failed("b", retry); rereads.requested("b"); rereads.forget("b");
  expect(rereads.take("b")).toBe(false);
  rereads.failed("c", retry); rereads.clear();
  vi.advanceTimersByTime(10 * 60_000);
  expect(retry).not.toHaveBeenCalled();
  expect(["a", "b", "c"].some(id => rereads.waiting(id))).toBe(false);
});
