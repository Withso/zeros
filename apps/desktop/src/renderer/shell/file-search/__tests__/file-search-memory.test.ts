// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

import { NO_OPTIONS, type FileSearchQuery } from "../file-search-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const KEY = "zeros:file-search-recents:v1";
const query = (text: string, more: Partial<FileSearchQuery> = {}): FileSearchQuery => ({ text, ...NO_OPTIONS, ...more });
/** What another start of the app finds. */
const restart = async () => {
  vi.resetModules();
  return import("../file-search-memory");
};
const recents = (memory: Awaited<ReturnType<typeof restart>>, folder: string) => {
  let shown: readonly FileSearchQuery[] = [];
  function Probe() { shown = memory.useRecentSearches(folder); return null; }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe)));
  return { get now() { return shown.map(({ text }) => text); }, get queries() { return shown; } };
};

beforeEach(() => localStorage.clear());

it("keeps the last five searches of each workspace, also after a restart", async () => {
  const memory = await restart(), a = recents(memory, "/a");
  act(() => { for (const text of ["1", "2", "3", "4", "5", "6"]) memory.addRecentSearch("/a", query(text)); });
  expect(a.now).toEqual(["6", "5", "4", "3", "2"]);
  act(() => memory.addRecentSearch("/a", query("4", { matchCase: true })));
  expect(a.now).toEqual(["4", "6", "5", "3", "2"]);
  act(() => memory.addRecentSearch("/b", query("other")));
  const again = await restart();
  expect(recents(again, "/a").queries[0]).toEqual(query("4", { matchCase: true }));
  expect(recents(again, "/b").now).toEqual(["other"]);
});

it("clears those of one workspace", async () => {
  const memory = await restart(), a = recents(memory, "/a"), b = recents(memory, "/b");
  act(() => { memory.addRecentSearch("/a", query("1")); memory.addRecentSearch("/b", query("2")); });
  act(() => memory.clearRecentSearches("/a"));
  expect([a.now, b.now]).toEqual([[], ["2"]]);
  expect(localStorage.getItem(KEY)).not.toContain("/a");
});

it("forgets a workspace that is deleted", async () => {
  const memory = await restart(), a = recents(memory, "/a"), b = recents(memory, "/b");
  act(() => { for (const folder of ["/a", "/b"]) memory.addRecentSearch(folder, query("word")); });
  memory.keepFileSearchView("/a", { ...memory.fileSearchView("/a"), text: "word" });
  memory.keepFileSearchView("/c", { ...memory.fileSearchView("/c"), text: "word" });
  act(() => memory.forgetFileSearches((folder) => folder !== "/b"));
  expect([a.now, b.now, memory.fileSearchView("/a").text, memory.fileSearchView("/c").text]).toEqual([[], ["word"], "", ""]);
  expect(localStorage.getItem(KEY)).not.toContain("/a");
});

it.each(["{", "{}", "[1]", '[["/a",[{"words":"x"}]]]', "null"])("starts over from %s", async (stored) => {
  localStorage.setItem(KEY, stored);
  const memory = await restart(), a = recents(memory, "/a");
  expect(a.now).toEqual([]);
  act(() => memory.addRecentSearch("/a", query("1")));
  expect(a.now).toEqual(["1"]);
});

it("keeps where the last search stood until the window closes, for the last eight workspaces", async () => {
  const memory = await restart();
  expect(memory.fileSearchView("/0")).toMatchObject({ text: "", found: null });
  const view = { ...memory.fileSearchView("/0"), text: "cookie", selected: "a.ts:4" };
  for (let at = 0; at < 8; at += 1) memory.keepFileSearchView(`/${at}`, view);
  memory.keepFileSearchView("/0", view);
  memory.keepFileSearchView("/8", view);
  expect(memory.fileSearchView("/0")).toBe(view);
  expect(memory.fileSearchView("/1").text).toBe("");
  expect(localStorage.length).toBe(0);
});
