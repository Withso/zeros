import { expect, it, vi } from "vitest";
import { CheckoutLists } from "../checkout-lists";

it("shares a pending scan and never lets a late result replace the new index", async () => {
  const lists = new CheckoutLists();
  let finish!: (files: string[]) => void;
  const load = vi.fn(() => new Promise<string[]>(resolve => { finish = resolve; }));
  const old = lists.get("work", "one", load);
  const other = lists.get("work", "one", load);
  expect(load).toHaveBeenCalledOnce();
  expect(await lists.get("work", "two", async () => ["new"])).toEqual(["new"]);
  finish(["old"]);
  expect(await Promise.all([old, other])).toEqual([["old"], ["old"]]);
  expect(await lists.get("work", "two", load)).toEqual(["new"]);
  expect(load).toHaveBeenCalledOnce();
});

it("bounds the number and size of retained lists and retries failures", async () => {
  const lists = new CheckoutLists();
  const scan = vi.fn(async () => ["file"]);
  for (let i = 0; i < 9; i++) await lists.get(String(i), "index", scan);
  await lists.get("0", "index", scan);
  expect(scan).toHaveBeenCalledTimes(10);
  const huge = vi.fn(async () => Array<string>(60_000).fill("a".repeat(60)));
  for (let i = 0; i < 2; i++) expect(await lists.get("large", "index", huge)).toHaveLength(60_000);
  expect(huge).toHaveBeenCalledTimes(2);
  await expect(lists.get("work", "index", async () => { throw new Error("busy"); })).rejects.toThrow("busy");
  expect(await lists.get("work", "index", scan)).toEqual(["file"]);
});

it("shares one independent snapshot of the names extracted from the scan", async () => {
  const lists = new CheckoutLists();
  const output = "100644 blob 0\tsrc/文件 with spaces.ts\0" + "120000 link 0\tignored\0".repeat(1000);
  const names = [output.slice(output.indexOf("\t") + 1, output.indexOf("\0"))];
  const scan = vi.fn(async () => names);
  const first = await lists.get("work", "index", scan);
  names.length = 0;
  const next = await lists.get("work", "index", scan);
  expect(next).toEqual(["src/文件 with spaces.ts"]);
  expect(next).toBe(first);
  expect(scan).toHaveBeenCalledOnce();
});
