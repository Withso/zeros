import { afterEach, expect, it, vi } from "vitest";
import { REREAD_MAX_MS, TranscriptRereads, transcriptNoticeReader } from "../transcript-rereads";

afterEach(() => vi.useRealTimers());

it("owes a read for a change noticed after the last successful read began", () => {
  const rereads = new TranscriptRereads();
  rereads.noticed("c");
  const first = rereads.started("c");
  rereads.noticed("c"); // arrives while the first read is out
  rereads.succeeded("c", first);
  expect(rereads.take("c")).toBe(true);
  const second = rereads.started("c");
  rereads.succeeded("c", second);
  expect(rereads.take("c")).toBe(false);
  // An older read finishing late cannot settle what a newer one already covered, nor reopen it.
  rereads.succeeded("c", first);
  expect(rereads.take("c")).toBe(false);
});

it("keeps retrying a failed read through a long outage, one paced retry at a time, capped at 30 s", () => {
  vi.useFakeTimers();
  const rereads = new TranscriptRereads(), times: number[] = [];
  const retry = () => { times.push(Date.now()); rereads.failed("c", retry); };
  const start = Date.now();
  rereads.failed("c", retry);
  rereads.failed("c", retry);
  expect(rereads.waiting("c")).toBe(true);
  vi.advanceTimersByTime(5 * 60_000);
  const gaps = times.map((at, index) => at - (index ? times[index - 1]! : start));
  expect(gaps.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
  expect(Math.max(...gaps)).toBe(REREAD_MAX_MS);
  // Still retrying at the end of the outage, every 30 s.
  expect(Date.now() - times.at(-1)!).toBeLessThanOrEqual(REREAD_MAX_MS);
  expect(rereads.waiting("c")).toBe(true);
});

it("honors a server retry delay even when more changes are noticed", () => {
  vi.useFakeTimers();
  const rereads = new TranscriptRereads(), retry = vi.fn();
  rereads.failed("c", retry, 35_000);
  rereads.noticed("c");
  rereads.failed("c", retry);
  vi.advanceTimersByTime(34_999);
  expect(retry).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(retry).toHaveBeenCalledOnce();
});

it("stops on success, when the transcript closes, on clear, and schedules nothing once disposed", () => {
  vi.useFakeTimers();
  const rereads = new TranscriptRereads(), retry = vi.fn();
  rereads.failed("a", retry); rereads.succeeded("a", rereads.started("a"));
  rereads.noticed("b"); rereads.failed("b", retry); rereads.forget("b");
  expect(rereads.take("b")).toBe(false);
  rereads.failed("c", retry); rereads.clear();
  rereads.dispose();
  rereads.failed("d", retry);
  vi.advanceTimersByTime(10 * 60_000);
  expect(retry).not.toHaveBeenCalled();
  expect(["a", "b", "c", "d"].some(id => rereads.waiting(id))).toBe(false);
});

it("reads once more after a read in flight when a change notice arrives during it, whichever path delivers the notice", async () => {
  const rereads = new TranscriptRereads(), inFlight = new Map<string, Promise<void>>();
  const releases: Array<() => void> = [];
  let reads = 0;
  // The provider's reconcile contract: join a read in flight; settle what it can show; read again for what it could not.
  const reconcile = (chatId: string): Promise<void> => {
    const existing = inFlight.get(chatId);
    if (existing) return existing;
    reads++;
    const generation = rereads.started(chatId);
    const request = new Promise<void>(resolve => releases.push(resolve)).then(() => {
      inFlight.delete(chatId);
      rereads.succeeded("c", generation);
      if (rereads.take(chatId)) return reconcile(chatId);
    });
    inFlight.set(chatId, request);
    return request;
  };
  const notice = transcriptNoticeReader(rereads, inFlight, chatId => { void reconcile(chatId); });
  notice("c");
  expect(reads).toBe(1);
  notice("c"); // the stream announces a newer revision while the first read is out
  releases.shift()!();
  await vi.waitFor(() => expect(reads).toBe(2));
  releases.shift()!();
  await Promise.resolve(); await Promise.resolve();
  expect(reads).toBe(2);
});
