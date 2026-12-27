// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FILE_SEARCH_PATTERN_CODE, type FileSearchPage, type FileSearchParams } from "@zeros/protocol/file-search";

import { NO_OPTIONS, type FileSearchFound, type FileSearchQuery } from "../file-search-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
type Asked = Omit<FileSearchParams, "workspaceId">;
const asked: { cwd: string; search: Asked; answer: (page: FileSearchPage) => Promise<void>; fail: (error: unknown) => Promise<void> }[] = [];
vi.mock("../../../platform/git", () => ({
  searchWorkspaceText: (cwd: string, search: Asked) => new Promise((resolve, reject) => {
    const settle = (run: () => void) => act(async () => run());
    asked.push({ cwd, search, answer: (page) => settle(() => resolve(page)), fail: (error) => settle(() => reject(error)) });
  }),
}));
const { useFileSearch } = await import("../use-file-search");

const page = (paths: string[], more: Partial<FileSearchPage> = {}): FileSearchPage =>
  ({ files: paths.map((path) => ({ path, hits: [{ line: 1, column: 1, text: "cookie", ranges: [[0, 6]] }] })), ...more });
const query = (text: string, more: Partial<FileSearchQuery> = {}): FileSearchQuery => ({ text, ...NO_OPTIONS, ...more });
const pause = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

let root: Root, now: ReturnType<typeof useFileSearch>;
let props: { folder: string; query: FileSearchQuery; kept: FileSearchFound | null; enabled: boolean };
function Probe(given: typeof props) {
  now = useFileSearch(given.folder, given.query, given.kept, given.enabled);
  return null;
}
const show = (change: Partial<typeof props> = {}) => {
  props = { ...props, ...change };
  act(() => root.render(createElement(Probe, props)));
};
const paths = () => now.found?.files.map(({ path }) => path);

beforeEach(() => {
  vi.useFakeTimers();
  asked.length = 0;
  root = createRoot(document.createElement("div"));
  props = { folder: "/a", query: query(""), kept: null, enabled: true };
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("waits for a pause in the typing, and not after an option", async () => {
  show();
  expect(now).toMatchObject({ found: null, problem: null, running: false });
  for (const text of ["c", "co", "coo"]) { show({ query: query(text) }); await pause(150); }
  expect([asked.length, now.running]).toEqual([0, true]);
  await pause(50);
  expect(asked.map(({ cwd, search }) => [cwd, search.query, search.cursor])).toEqual([["/a", "coo", undefined]]);
  show({ query: query("coo", { matchCase: true }) });
  await pause(0);
  expect(asked[1]!.search).toMatchObject({ query: "coo", matchCase: true, searcher: asked[0]!.search.searcher });
});

it("adds page after page, and says when it stopped at the limit", async () => {
  show({ query: query("cookie") });
  await pause(200);
  await asked[0]!.answer(page(["a.ts"], { cursor: "1" }));
  expect([paths(), now.running, now.found!.limited]).toEqual([["a.ts"], true, false]);
  expect(asked[1]!.search.cursor).toBe("1");
  await asked[1]!.answer(page(["b.ts"], { limited: true }));
  expect([paths(), now.running, now.found!.limited]).toEqual([["a.ts", "b.ts"], false, true]);
});

it("keeps what was found until the next words have an answer, and drops late ones", async () => {
  show({ query: query("cookie") });
  await pause(200);
  await asked[0]!.answer(page(["a.ts"], { cursor: "1" }));
  show({ query: query("session") });
  await pause(200);
  expect([paths(), now.found!.query.text]).toEqual([["a.ts"], "cookie"]);
  await asked[1]!.answer(page(["late.ts"]));
  expect(paths()).toEqual(["a.ts"]);
  await asked[2]!.answer(page([]));
  expect([paths(), now.found!.query.text, now.running]).toEqual([[], "session", false]);
  show({ query: query("  ") });
  expect([now.found, now.running]).toEqual([null, false]);
});

it("doesn't show an empty first page as nothing found", async () => {
  show({ query: query("cookie") });
  await pause(200);
  await asked[0]!.answer(page([], { cursor: "1" }));
  expect([now.found, now.running]).toEqual([null, true]);
});

it("says what is wrong with a pattern without asking for it, and keeps the results before it", async () => {
  show({ query: query("a(b)", { regex: true }) });
  await pause(200);
  await asked[0]!.answer(page(["a.ts"]));
  show({ query: query("a(b", { regex: true }) });
  await pause(500);
  expect([asked.length, now.problem?.message, now.running, paths()]).toEqual([1, "This pattern isn’t finished: a ( is never closed.", false, ["a.ts"]]);
  // The same signs are plain text without the option.
  show({ query: query("a(b") });
  await pause(0);
  expect([asked.length, now.problem]).toEqual([2, null]);
});

it("passes on what the search tool says about a pattern", async () => {
  show({ query: query("[[}]", { regex: true }) });
  await pause(200);
  await asked[0]!.fail(Object.assign(new Error("This pattern can’t be read."), { code: FILE_SEARCH_PATTERN_CODE }));
  expect([now.problem, now.running]).toEqual([{ message: "This pattern can’t be read." }, false]);
});

it("keeps what it had when it breaks off, and starts over on Try again", async () => {
  show({ query: query("cookie") });
  await pause(200);
  await asked[0]!.answer(page(["a.ts"], { cursor: "1" }));
  await asked[1]!.fail(new Error("socket closed"));
  expect([paths(), now.problem, now.running]).toEqual([["a.ts"], { message: null }, false]);
  act(() => now.runNow());
  await pause(0);
  expect([now.problem, now.running, asked[2]!.search.cursor]).toEqual([null, true, undefined]);
  await asked[2]!.answer(page(["a.ts", "b.ts"]));
  expect([paths(), now.running]).toEqual([["a.ts", "b.ts"], false]);
});

it("asks again when it reopens, and changes the list once all of it is back", async () => {
  const kept: FileSearchFound = { query: query("cookie"), limited: false, files: page(["a.ts", "b.ts", "c.ts"]).files };
  show({ query: kept.query, kept });
  expect(paths()).toEqual(["a.ts", "b.ts", "c.ts"]);
  await pause(0);
  await asked[0]!.answer(page(["b.ts"], { cursor: "1" }));
  expect(paths()).toEqual(["a.ts", "b.ts", "c.ts"]);
  await asked[1]!.answer(page([]));
  expect(paths()).toEqual(["b.ts"]);
});

it("keeps the kept list when asking again fails", async () => {
  const kept: FileSearchFound = { query: query("cookie"), limited: false, files: page(["a.ts", "b.ts"]).files };
  show({ query: kept.query, kept });
  await pause(0);
  await asked[0]!.fail(new Error("socket closed"));
  expect([paths(), now.problem]).toEqual([["a.ts", "b.ts"], { message: null }]);
});

it("never asks where the files can't be searched, nor after it closed", async () => {
  show({ query: query("cookie"), enabled: false });
  await pause(500);
  expect([asked.length, now.running]).toEqual([0, false]);
  show({ enabled: true });
  act(() => root.unmount());
  await pause(500);
  expect(asked).toEqual([]);
  root = createRoot(document.createElement("div"));
});
