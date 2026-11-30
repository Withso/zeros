import { afterEach, expect, it, vi } from "vitest";
import { MessageChangeNotices } from "../message-change-notices";

afterEach(() => vi.useRealTimers());

it("announces each chat at once, then once per window while it keeps changing", () => {
  vi.useFakeTimers();
  const published: string[] = [];
  const notices = new MessageChangeNotices(chatId => published.push(chatId));
  notices.changed("a"); notices.changed("a"); notices.changed("b"); notices.changed("a");
  expect(published).toEqual(["a", "b"]);
  vi.advanceTimersByTime(250);
  expect(published).toEqual(["a", "b", "a"]);
  // Quiet for a full window: nothing more, and the next change is announced at once.
  vi.advanceTimersByTime(250);
  expect(published).toEqual(["a", "b", "a"]);
  vi.advanceTimersByTime(250);
  notices.changed("a");
  expect(published).toEqual(["a", "b", "a", "a"]);
  notices.dispose();
});

it("drops the trailing notice another notice already covered, and stops on dispose", () => {
  vi.useFakeTimers();
  const published: string[] = [];
  const notices = new MessageChangeNotices(chatId => published.push(chatId));
  notices.changed("a"); notices.changed("a");
  notices.announced("a");
  vi.advanceTimersByTime(250);
  expect(published).toEqual(["a"]);
  notices.changed("b"); notices.changed("b");
  notices.dispose();
  vi.advanceTimersByTime(1000);
  expect(published).toEqual(["a", "b"]);
  expect(vi.getTimerCount()).toBe(0);
});
