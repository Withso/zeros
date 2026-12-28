// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";

const io = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("../../platform/bridge/active-bridge", async (original) => ({
  ...(await original<typeof import("../../platform/bridge/active-bridge")>()),
  getActiveBridge: () => ({}),
}));
vi.mock("../../platform/bridge/workspace-bridge", async (original) => ({
  ...(await original<typeof import("../../platform/bridge/workspace-bridge")>()),
  bridgeMessageSearch: (_bridge: unknown, ...args: unknown[]) => io.search(...args),
}));
import { MESSAGE_SEARCH_DEBOUNCE_MS, useCommandPaletteMessages } from "../command-palette-messages";

const workspaces = [{ id: "w", path: "/repo/w", repoRoot: "/repo", repoSlug: "a/b", branch: "w" } as Workspace];
const hit = (chatId: string) => ({ chatId, msgId: "m", payload: JSON.stringify({ text: "the cookie line" }), createdAt: 1 });
let seen: ReturnType<typeof useCommandPaletteMessages>;
let root: ReturnType<typeof createRoot>;
const Palette = ({ ids }: { ids: readonly string[] }) => {
  seen = useCommandPaletteMessages("cookie", true, workspaces, undefined, ids);
  return null;
};
const show = (ids: readonly string[]) => act(async () => root.render(createElement(Palette, { ids })));
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(MESSAGE_SEARCH_DEBOUNCE_MS); });
const found = () => seen.hits.map((row) => row.chatId);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  io.search.mockReset().mockImplementation(async (_query: string, _limit: number, _folder: unknown, ids: string[]) => ids.map(hit));
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends the chats it can open and searches again only when they change", async () => {
  await show(["a", "b"]);
  await settle();
  expect(io.search.mock.calls).toEqual([["cookie", 40, undefined, ["a", "b"]]]);
  expect([found(), seen.loading]).toEqual([["a", "b"], false]);

  // The same chats in a new list, as after every streamed answer.
  await show(["a", "b"]);
  await settle();
  expect(io.search).toHaveBeenCalledTimes(1);

  // A new chat: what is shown stays until the new answer is there.
  await show(["a", "b", "c"]);
  expect(found()).toEqual(["a", "b"]);
  await settle();
  expect(io.search).toHaveBeenCalledTimes(2);
  expect(found()).toEqual(["a", "b", "c"]);
});

it("finds the chats that weren't loaded yet when the search began", async () => {
  await show([]);
  await settle();
  expect(io.search).not.toHaveBeenCalled();
  expect([found(), seen.loading, seen.failed]).toEqual([[], false, false]);
  await show(["a"]);
  await settle();
  expect(found()).toEqual(["a"]);
});

it("drops the answer to an older list of chats", async () => {
  const answers: Array<() => void> = [];
  io.search.mockImplementation((_query: string, _limit: number, _folder: unknown, ids: string[]) =>
    new Promise((resolve) => answers.push(() => resolve(ids.map(hit)))));
  await show(["a", "gone"]);
  await settle();
  await show(["a"]);
  await settle();
  await act(async () => answers[1]!());
  await act(async () => answers[0]!());
  expect(found()).toEqual(["a"]);
});
