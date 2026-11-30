import { afterEach, expect, it, vi } from "vitest";
import { REREAD_RETRIES, TranscriptRereads } from "../transcript-rereads";

afterEach(() => vi.useRealTimers());

it("asks for a fresh read after one that was already in flight when the refresh came", () => {
  const rereads = new TranscriptRereads();
  expect(rereads.take("c")).toBe(false);
  rereads.requested("c"); rereads.requested("c");
  expect(rereads.take("c")).toBe(true);
  expect(rereads.take("c")).toBe(false);
});

it("retries a failed read a few times, paced, and stops on success or clear", () => {
  vi.useFakeTimers();
  const rereads = new TranscriptRereads(), retry = vi.fn();
  rereads.failed("c", retry);
  rereads.failed("c", retry); // already waiting
  vi.advanceTimersByTime(999);
  expect(retry).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(retry).toHaveBeenCalledTimes(1);
  for (let attempt = 2; attempt <= REREAD_RETRIES + 1; attempt++) { rereads.failed("c", retry); vi.advanceTimersByTime(60_000); }
  expect(retry).toHaveBeenCalledTimes(REREAD_RETRIES);
  rereads.succeeded("c");
  rereads.failed("c", retry);
  rereads.clear();
  vi.advanceTimersByTime(60_000);
  expect(retry).toHaveBeenCalledTimes(REREAD_RETRIES);
});
