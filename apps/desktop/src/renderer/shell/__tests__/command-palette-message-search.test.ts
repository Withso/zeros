// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
const CLOUD = "cloud://org-a/one", THERE = "remote-key-of-a-workspace-there";
const everywhere = [...workspaces, { id: "c", path: CLOUD, repoRoot: CLOUD, repoSlug: "a/b", branch: "c", placement: "cloud", createdAt: 1 } as Workspace];
const there = [{ key: THERE, updatedAt: 1 }];
const hit = (chatId: string) => ({ chatId, msgId: "m", payload: JSON.stringify({ text: "the cookie line" }), createdAt: 1 });
let seen: ReturnType<typeof useCommandPaletteMessages>;
let root: ReturnType<typeof createRoot>;
interface Asked { ids: readonly string[]; query?: string; wide?: boolean }
const Palette = ({ ids, query = "cookie", wide = false }: Asked) => {
  seen = useCommandPaletteMessages(query, true, wide ? everywhere : workspaces, wide ? there : undefined, ids);
  return null;
};
const show = (ids: readonly string[], rest: Omit<Asked, "ids"> = {}) => act(async () => root.render(createElement(Palette, { ids, ...rest })));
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

describe("with the cloud and another computer", () => {
  const wide = { wide: true };
  /** How often each place was asked. */
  const asked = () => [undefined, CLOUD, THERE].map((folder) => io.search.mock.calls.filter((call) => call[2] === folder).length);
  /** Answers by hand, by place: the oldest open question first. */
  let open: Array<{ folder: string | undefined; answer: (chats?: string[]) => void; fail: () => void }>;
  const at = (folder: string | undefined) => open.splice(open.findIndex((question) => question.folder === folder), 1)[0]!;
  const answer = (folder: string | undefined, ...chats: string[]) => act(async () => at(folder).answer(chats));
  const fail = (folder: string | undefined) => act(async () => at(folder).fail());
  beforeEach(() => {
    open = [];
    io.search.mockImplementation((_query: string, _limit: number, folder: string | undefined) => new Promise((resolve, reject) => {
      open.push({ folder, answer: (chats = []) => resolve(chats.map(hit)), fail: () => reject(new Error("offline")) });
    }));
  });

  it("keeps what was found there while the chats here change, and asks only here again", async () => {
    await show(["a"], wide);
    await settle();
    await answer(undefined, "a");
    await answer(CLOUD, "cloud");
    await answer(THERE, "there");
    expect([found(), seen.loading]).toEqual([["a", "cloud", "there"], false]);

    await show(["a", "b"], wide);
    expect(found()).toEqual(["a", "cloud", "there"]);
    await settle();
    expect(found()).toEqual(["a", "cloud", "there"]);
    await answer(undefined, "a", "b");
    expect([found(), seen.loading]).toEqual([["a", "b", "cloud", "there"], false]);
    expect(asked()).toEqual([2, 1, 1]);
  });

  it("still takes the answer of a slow computer that was asked before the chats here changed", async () => {
    await show(["a"], wide);
    await settle();
    await answer(undefined, "a");
    await answer(CLOUD, "cloud");
    expect([found(), seen.loading]).toEqual([["a", "cloud"], true]);
    await show(["a", "b"], wide);
    await settle();
    await answer(undefined, "a", "b");
    await answer(THERE, "there");
    expect([found(), seen.loading]).toEqual([["a", "b", "cloud", "there"], false]);
    expect(asked()).toEqual([2, 1, 1]);
  });

  it("keeps saying that a computer didn't answer", async () => {
    await show(["a"], wide);
    await settle();
    await answer(undefined, "a");
    await answer(CLOUD);
    await fail(THERE);
    expect([found(), seen.missed, seen.failed]).toEqual([["a"], true, false]);
    await show(["a", "b"], wide);
    await settle();
    await answer(undefined, "a", "b");
    expect([found(), seen.missed, seen.failed]).toEqual([["a", "b"], true, false]);
  });

  it("asks everywhere again for other words, and shows none of the old rows", async () => {
    await show(["a"], wide);
    await settle();
    await answer(undefined, "a");
    await answer(CLOUD, "cloud");
    await show(["a"], { ...wide, query: "cookie line" });
    expect(found()).toEqual([]);
    await settle();
    expect(asked()).toEqual([2, 2, 2]);
    // The answer to the old words is too late.
    await answer(THERE, "there");
    await answer(undefined, "a");
    expect(found()).toEqual([]);
    // Rows from here and from the cloud come up together, as one list.
    await answer(CLOUD, "cloud");
    expect(found()).toEqual(["a", "cloud"]);
  });

  it("keeps what was found there when the first chats here are loaded late", async () => {
    await show([], wide);
    await settle();
    await answer(CLOUD, "cloud");
    await answer(THERE, "there");
    expect(asked()).toEqual([0, 1, 1]);
    await show(["a"], wide);
    expect(found()).toEqual(["cloud", "there"]);
    await settle();
    expect(found()).toEqual(["cloud", "there"]);
    await answer(undefined, "a");
    expect(found()).toEqual(["a", "cloud", "there"]);
  });

  it.each([["with chats here", ["a"]], ["with none here", []]])("fails only when nothing could be searched, %s, and tries everything again", async (_, ids) => {
    await show(ids, wide);
    await settle();
    if (ids.length) await fail(undefined);
    await fail(CLOUD);
    expect([seen.failed, seen.loading]).toEqual([false, true]);
    await fail(THERE);
    expect([seen.failed, seen.loading]).toEqual([true, false]);
    await act(async () => seen.retry());
    expect([seen.failed, seen.loading]).toEqual([false, true]);
    await settle();
    expect(asked()).toEqual([ids.length * 2, 2, 2]);
  });
});
