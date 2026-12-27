import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  FILE_SEARCH_ENDED_CODE, FILE_SEARCH_LIMIT, FileSearchPageSchema, fileSearchHitMatches,
  type FileSearchHit, type FileSearchPage, type FileSearchParams,
} from "../file-search";
import { FileSearches } from "../file-search-pages";

interface Run {
  request: FileSearchParams;
  push(path: string, hit: FileSearchHit): void;
  signal: AbortSignal;
  done(): void;
  fail(error: unknown): void;
}
const runs: Run[] = [];
const newSearches = () => new FileSearches((request, push, signal) =>
  new Promise<void>((resolve, reject) => { runs.push({ request, push, signal, done: resolve, fail: reject }); }));
let searches = newSearches();

const ask = (more: Partial<FileSearchParams> = {}) => searches.page({ workspaceId: "w", query: "q", searcher: "window", ...more });
const hit = (line: number, more: Partial<FileSearchHit> = {}): FileSearchHit =>
  ({ line, column: 1, text: `line ${line}`, ranges: [[0, 4]], ...more });
const push = (run: Run, count: number, path = "a.ts", first = 1) => {
  for (let line = first; line < first + count; line += 1) run.push(path, hit(line));
};
const lines = (page: FileSearchPage) => page.files.flatMap(({ path, hits }) => hits.map(({ line }) => `${path}:${line}`));
const ended = { code: FILE_SEARCH_ENDED_CODE };

beforeEach(() => { vi.useFakeTimers(); runs.length = 0; searches = newSearches(); });
afterEach(() => { vi.useRealTimers(); });

it("answers with the first lines at once and groups the lines of a file", async () => {
  const first = ask();
  push(runs[0]!, 30);
  push(runs[0]!, 20, "b.ts");
  const page = FileSearchPageSchema.parse(await first);
  expect(page.files.map(({ path, hits }) => [path, hits.length])).toEqual([["a.ts", 30], ["b.ts", 20]]);
  expect(page).toMatchObject({ cursor: expect.any(String) });

  push(runs[0]!, 5, "b.ts", 21);
  runs[0]!.done();
  expect(await ask({ cursor: page.cursor })).toEqual({ files: [{ path: "b.ts", hits: [21, 22, 23, 24, 25].map((line) => hit(line)) }] });
});

it("answers a slow search after 400 ms with what there is, also with nothing", async () => {
  const answered = vi.fn();
  const first = ask().then((page) => { answered(); return page; });
  await vi.advanceTimersByTimeAsync(399);
  expect(answered).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const empty = await first;
  expect(empty).toEqual({ files: [], cursor: expect.any(String) });

  const second = ask({ cursor: empty.cursor });
  push(runs[0]!, 3);
  await vi.advanceTimersByTimeAsync(400);
  expect(lines(await second)).toEqual(["a.ts:1", "a.ts:2", "a.ts:3"]);
});

it("answers at once when the search is done", async () => {
  const none = ask();
  runs[0]!.done();
  expect(await none).toEqual({ files: [] });
});

it("limits a page to 500 lines and to about 100,000 characters", async () => {
  const first = ask();
  push(runs[0]!, 600);
  for (let line = 1; line <= 400; line += 1) runs[0]!.push("long.js", hit(line, { text: "x".repeat(400) }));
  runs[0]!.done();
  const pages = [await first];
  while (pages.at(-1)!.cursor) pages.push(await ask({ cursor: pages.at(-1)!.cursor }));
  expect(pages.map((page) => lines(page).length)).toEqual([500, 348, 152]);
  expect(new Set(pages.flatMap(lines)).size).toBe(1_000);
});

it("gives the same lines for a cursor that is asked again", async () => {
  const first = ask();
  push(runs[0]!, 50);
  const { cursor } = await first;
  push(runs[0]!, 10, "b.ts");
  const second = ask({ cursor });
  await vi.advanceTimersByTimeAsync(400);
  const page = await second;
  push(runs[0]!, 10, "c.ts");
  expect(await ask({ cursor })).toEqual(page);
  runs[0]!.done();
  await vi.advanceTimersByTimeAsync(0);
  expect(await ask({ cursor })).toEqual(page);
  const last = await ask({ cursor: page.cursor });
  expect(last).toEqual({ files: [{ path: "c.ts", hits: expect.any(Array) }] });
  expect(await ask({ cursor: page.cursor })).toEqual(last);
});

it("stops at exactly 2,000 matches", async () => {
  const several = (count: number) => ({ text: "x".repeat(400), ranges: Array.from({ length: count }, (_, at): [number, number] => [at, at + 1]) });
  const first = ask();
  for (let line = 1; line < 5; line += 1) runs[0]!.push("a.ts", hit(line, several(400)));
  runs[0]!.push("a.ts", hit(5, several(395)));
  expect(runs[0]!.signal.aborted).toBe(false);
  runs[0]!.push("a.ts", hit(6, several(80)));
  expect(runs[0]!.signal.aborted).toBe(true);
  runs[0]!.push("a.ts", hit(7));
  const page = await first;
  expect(page).toMatchObject({ limited: true });
  expect(page.cursor).toBeUndefined();
  expect(page.files[0]!.hits.map(fileSearchHitMatches)).toEqual([400, 400, 400, 400, 395, 5]);
});

it("goes on after a line with more matches than can be shown", async () => {
  const first = ask();
  runs[0]!.push("vendor.min.js", hit(1, { matches: FILE_SEARCH_LIMIT * 2 }));
  push(runs[0]!, 1, "src/a.ts");
  runs[0]!.done();
  const page = await first;
  expect([lines(page), page.limited]).toEqual([["vendor.min.js:1", "src/a.ts:1"], undefined]);
});

it("says that it stopped at the limit on the last page only", async () => {
  const first = ask();
  push(runs[0]!, FILE_SEARCH_LIMIT + 10);
  const pages = [await first];
  while (pages.at(-1)!.cursor) pages.push(await ask({ cursor: pages.at(-1)!.cursor }));
  expect(pages.map((page) => page.limited)).toEqual([undefined, undefined, undefined, true]);
  expect(pages.flatMap(lines)).toHaveLength(FILE_SEARCH_LIMIT);
});

it("ends a window's earlier search, also a page of it that still waits", async () => {
  const older = ask();
  const other = ask({ searcher: "another window" });
  const refused = expect(older).rejects.toMatchObject(ended);
  const newer = ask({ query: "qu" });
  await refused;
  expect(runs.map(({ signal }) => signal.aborted)).toEqual([true, false, false]);
  push(runs[0]!, 1, "old.ts");
  push(runs[2]!, 1, "new.ts");
  for (const run of runs) run.done();
  expect(lines(await newer)).toEqual(["new.ts:1"]);
  expect(await other).toEqual({ files: [] });
});

it("ends a search that nobody asks for during 15 seconds, and refuses its cursor", async () => {
  const first = ask();
  push(runs[0]!, 50);
  const { cursor } = await first;
  await vi.advanceTimersByTimeAsync(14_999);
  const second = ask({ cursor });
  await vi.advanceTimersByTimeAsync(400);
  await second;
  await vi.advanceTimersByTimeAsync(14_599);
  expect(runs[0]!.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(runs[0]!.signal.aborted).toBe(true);
  await expect(ask({ cursor })).rejects.toMatchObject(ended);
  expect(vi.getTimerCount()).toBe(0);
});

it("refuses a cursor it never gave", async () => {
  const first = ask();
  push(runs[0]!, 50);
  const id = (await first).cursor!.split(":")[0];
  for (const cursor of ["x", "x:0", `${id}:51`, `${id}:-1`, `${id}:0.5`, `${id}:x`])
    await expect(ask({ cursor })).rejects.toMatchObject(ended);
});

it("runs at most eight searches and ends the oldest for a ninth", async () => {
  const pages = Array.from({ length: 9 }, (_, index) => ask({ searcher: `window ${index}` }));
  await expect(pages[0]).rejects.toMatchObject(ended);
  expect(runs.map(({ signal }) => signal.aborted)).toEqual([true, ...Array<boolean>(8).fill(false)]);
  for (const run of runs) run.done();
  await Promise.all(pages.slice(1));
});

it("gives out the lines from before a failure, then the failure", async () => {
  const failure = Object.assign(new Error("No."), { code: "FILE_SEARCH_PATTERN" });
  const first = ask();
  push(runs[0]!, 2);
  runs[0]!.fail(failure);
  const page = await first;
  expect(lines(page)).toEqual(["a.ts:1", "a.ts:2"]);
  await expect(ask({ cursor: page.cursor })).rejects.toBe(failure);
  await expect(ask({ cursor: page.cursor })).rejects.toBe(failure);

  searches = new FileSearches(() => { throw failure; });
  await expect(ask()).rejects.toBe(failure);
});
