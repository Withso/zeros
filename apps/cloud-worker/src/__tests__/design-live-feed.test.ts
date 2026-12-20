import { EventEmitter } from "node:events";
import type { CDPSession } from "playwright-core";
import { afterEach, expect, it, vi } from "vitest";
import { DesignLiveFeed } from "../design-live-feed";

afterEach(() => { vi.useRealTimers(); });

async function harness() {
  vi.useFakeTimers();
  const send = vi.fn(async (_method: string, _params?: unknown) => ({}));
  const events = Object.assign(new EventEmitter(), { send });
  const feed = new DesignLiveFeed(events as unknown as CDPSession);
  await feed.start();
  return {
    feed, send,
    picture: (data: string, sessionId: number) => events.emit("Page.screencastFrame", { data, sessionId }),
    next: () => feed.next(new AbortController().signal),
  };
}

it("holds one picture for a slow reader and suppresses duplicate pixels until the picture changes", async () => {
  const { feed, send, picture, next } = await harness();
  picture("one", 1);
  picture("overflow", 2);
  expect(send).toHaveBeenLastCalledWith("Page.screencastFrameAck", { sessionId: 2 });
  expect((await next())?.png).toBe("one");
  const pending = next();
  expect(next).toThrow(/Already receiving/);
  picture("one", 3);
  await vi.advanceTimersByTimeAsync(50);
  expect(send).toHaveBeenLastCalledWith("Page.screencastFrameAck", { sessionId: 1 });
  picture("two", 4);
  await vi.advanceTimersByTimeAsync(50);
  expect((await pending)?.png).toBe("two");
  await feed.pause();
  expect(vi.getTimerCount()).toBe(0);
});

it("releases reads on cancellation and pause without returning a retired session's pixels", async () => {
  const { feed, send, picture, next } = await harness();
  const cancel = new AbortController();
  const first = feed.next(cancel.signal);
  cancel.abort();
  expect(await first).toBeUndefined();
  const second = next();
  await feed.pause();
  expect(await second).toBeUndefined();
  picture("late", 7);
  expect(send).toHaveBeenLastCalledWith("Page.screencastFrameAck", { sessionId: 7 });
  expect(await next()).toBeUndefined();
  await feed.start();
  const resumed = next();
  picture("resumed", 8);
  expect((await resumed)?.png).toBe("resumed");
  await feed.pause();
  expect(vi.getTimerCount()).toBe(0);
});
