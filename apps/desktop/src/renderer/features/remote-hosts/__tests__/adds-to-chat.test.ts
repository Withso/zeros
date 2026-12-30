// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId } from "@zeros/protocol/remote-host";

const h = vi.hoisted(() => ({ bridge: null as unknown, listeners: new Set<() => void>() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
import { useAddsToChat } from "../adds-to-chat";

const id = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;
const target = { hostId: id(1), workspaceId: id(2) }, chatId = remoteScopedId(target, id(3));
const row = { ...target, repository: { repositoryId: "web" } };

/** `rights` in this repository, and what the computer takes: now, and as it said last. */
const computer = (rights: string[], takes: boolean, { connected = true, before = takes } = {}) => ({
  host: () => ({ grant: { repositories: { web: rights } } }), connected: () => connected, takesFiles: () => before,
  readTakesFiles: async () => { if (connected) return takes; throw new Error("no answer"); },
  rows: { view: () => [row], subscribe: () => () => {} },
});
async function offers(chat: string | null, bridge: unknown) {
  h.bridge = bridge;
  let seen: unknown;
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => act(() => root.unmount()));
  const Probe = () => { seen = { words: useAddsToChat(chat, "words", true), file: useAddsToChat(chat, "file", true) }; return null; };
  await act(async () => root.render(createElement(Probe)));
  return { now: () => seen, change: (next: unknown) => act(async () => { h.bridge = next; for (const listener of [...h.listeners]) listener(); }) };
}
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => { h.bridge = null; });
const RUNS = ["read", "run-agent"], both = { words: true, file: true }, none = { words: false, file: false }, words = { words: true, file: false };

it.each([
  ["a chat on this Mac", "chat-1"], ["a Cloud chat", `cloud:${id(5)}:${id(6)}:chat-1`], ["no chat", null],
])("offers everything for %s", async (_name, chat) => {
  expect((await offers(chat, null)).now()).toEqual(both);
});

it("offers for a chat on another computer what this person may do and it takes", async () => {
  const at = await offers(chatId, computer(RUNS, true));
  expect(at.now()).toEqual(both);
  await at.change(computer(["read"], true));
  expect(at.now()).toEqual(none);
  await at.change(null);
  expect(at.now()).toEqual(none);
});

it("offers no files for an older computer, and while one is away what it said last", async () => {
  expect((await offers(chatId, computer(RUNS, false))).now()).toEqual(words);
  // It was updated since it answered last.
  expect((await offers(chatId, computer(RUNS, true, { before: false }))).now()).toEqual(both);
  expect((await offers(chatId, computer(RUNS, true, { connected: false }))).now()).toEqual(both);
  expect((await offers(chatId, computer(RUNS, false, { connected: false }))).now()).toEqual(words);
});

it("asks a computer that gives no answer again, less and less often, until it does or is away", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  let answers = false, asked = 0;
  const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const slow = (connected = true) => ({ ...computer(RUNS, true, { connected, before: false }), readTakesFiles: async () => { asked++; if (answers) return true; throw new Error("no answer"); } });
  const at = await offers(chatId, slow());
  expect([at.now(), asked]).toEqual([words, 1]);
  const seen: number[] = [];
  for (const wait of [499, 1, 999, 1, 1_999, 1]) { await later(wait); seen.push(asked); }
  expect(seen).toEqual([1, 2, 2, 3, 3, 4]);
  await later(10 * 60_000);
  const often = asked;
  await later(10 * 60_000);
  expect(asked - often).toBe(10);
  // Nobody asks one that isn't there, also when it went during a question. Connected again it is asked at once.
  let fail = () => {};
  await at.change({ ...slow(), readTakesFiles: () => { asked++; return new Promise<boolean>((_, no) => { fail = () => no(new Error("no answer")); }); } });
  await at.change(slow(false));
  fail();
  const before = asked;
  await later(10 * 60_000);
  expect(asked).toBe(before);
  await at.change(slow());
  expect([asked, at.now()]).toEqual([before + 1, words]);
  answers = true;
  await later(500);
  expect([asked, at.now()]).toEqual([before + 2, both]);
  await later(10 * 60_000);
  expect(asked).toBe(before + 2);
});

it("goes by what a computer said last where it was asked and gave no answer", async () => {
  const at = await offers(chatId, computer(RUNS, true, { before: false }));
  expect(at.now()).toEqual(both);
  await at.change({ ...computer(RUNS, false), readTakesFiles: async () => { throw new Error("no answer"); } });
  expect(at.now()).toEqual(words);
});
