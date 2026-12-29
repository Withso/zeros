import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { captureSmallBackup } from "./capture.js";
import { FILE_LIMIT } from "./format.js";
import { fixture, git } from "./fixture.test-helper.js";

it("names skipped files privately, including Drive inside an older stash and an oversized committed object", async () => {
  const { main, second, source } = fixture();
  mkdirSync(join(main, ".context/drive"), { recursive: true });
  writeFileSync(join(main, ".context/drive/private"), "drive bytes");
  git(main, "add", "-f", ".context/drive/private");
  git(main, "stash", "push", "-qm", "one");
  writeFileSync(join(main, "file"), "newer");
  git(main, "stash", "push", "-qm", "two");
  writeFileSync(join(second, "oversize"), Buffer.alloc(FILE_LIMIT + 1));
  git(second, "add", "oversize");
  git(second, "commit", "-qm", "large");
  writeFileSync(join(main, "skip"), Buffer.alloc(FILE_LIMIT + 1));
  writeFileSync(join(main, "include"), Buffer.alloc(FILE_LIMIT));
  const save = await captureSmallBackup([source]);
  expect(save.omitted.map(o => [o.path, o.reason])).toEqual(expect.arrayContaining([
    ["skip", "file_limit"], ["oversize", "file_limit"], [".context/drive/private", "drive"],
  ]));
  expect([...save.data.values()].some(p => p.bytes.length === FILE_LIMIT)).toBe(true);
  expect([...save.data.values()].some(p => p.bytes.includes("drive bytes"))).toBe(false);
  expect(save.repositories[0]!.stashes).toEqual([git(main, "rev-parse", "stash@{0}")]);
});

it("budgets main folders together before linked ones, counting identical bytes only once", async () => {
  const a = fixture(), b = fixture();
  for (const [dir, n] of [[a.main, 1], [b.main, 2], [a.second, 3], [b.second, 4]] as const) {
    writeFileSync(join(dir, "one"), Buffer.alloc(FILE_LIMIT, n));
    writeFileSync(join(dir, "two"), Buffer.alloc(FILE_LIMIT, n + 10));
    writeFileSync(join(dir, "again"), Buffer.alloc(FILE_LIMIT, n));
  }
  const save = await captureSmallBackup([a.source, { ...b.source, id: "other" }]);
  expect(save.omitted).toHaveLength(6);
  expect(save.omitted.every(o => o.tree === "topic" && o.reason === "workspace_limit")).toBe(true);
  expect(save.data.size).toBe(4);
});

it("distinguishes an intentional clean stop and ignores touches without byte changes", async () => {
  const { main, source } = fixture();
  const clean = await captureSmallBackup([source]);
  expect(clean.data.size).toBe(0);
  const path = join(main, ".env");
  writeFileSync(path, "first");
  const first = await captureSmallBackup([source]);
  writeFileSync(path, "first");
  expect((await captureSmallBackup([source])).fingerprint).toBe(first.fingerprint);
  writeFileSync(path, "other");
  expect((await captureSmallBackup([source])).fingerprint).not.toBe(first.fingerprint);
  rmSync(path);
  expect((await captureSmallBackup([source])).fingerprint).toBe(clean.fingerprint);
});

it("drops the attempt when a wake is already waiting or arrives during capture", async () => {
  const { source } = fixture();
  const pending = new AbortController();
  const capture = captureSmallBackup([source], { wake: pending.signal });
  pending.abort();
  await expect(capture).rejects.toThrow(/^backup_wake$/);
  await expect(captureSmallBackup([source], { wake: pending.signal })).rejects.toThrow(/^backup_wake$/);
});

it("enforces the 15 second budget over the entire capture", async () => {
  const { source } = fixture();
  const expired = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(expired.signal);
  try {
    const result = captureSmallBackup([source]);
    expect(timer).toHaveBeenCalledWith(15_000);
    expired.abort();
    await expect(result).rejects.toThrow(/^backup_timeout$/);
  } finally { timer.mockRestore(); }
});

it("keeps the index version when the working copy alone is over the limit", async () => {
  const { main, source } = fixture();
  writeFileSync(join(main, "file"), "keep staged work");
  git(main, "add", "file");
  writeFileSync(join(main, "file"), Buffer.alloc(FILE_LIMIT + 1));
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toEqual([{ repository: "repo", tree: "main", path: "file", reason: "file_limit" }]);
  expect(save.data.has(git(main, "rev-parse", ":file"))).toBe(true);
});

it("prioritizes the most recently edited linked checkout when only one has room", async () => {
  const { main, second, source, root } = fixture();
  const third = join(root, "third");
  git(main, "worktree", "add", "-q", "-b", "third", third);
  for (let i = 0; i < 3; i++) writeFileSync(join(main, String(i)), Buffer.alloc(FILE_LIMIT, i));
  writeFileSync(join(second, "edit"), Buffer.alloc(FILE_LIMIT, 4));
  writeFileSync(join(third, "edit"), Buffer.alloc(FILE_LIMIT, 5));
  utimesSync(join(second, "edit"), 100, 100);
  utimesSync(join(third, "edit"), 200, 200);
  const save = await captureSmallBackup([source]);
  expect(save.omitted).toEqual([{ repository: "repo", tree: "topic", path: "edit", reason: "workspace_limit" }]);
  expect(save.packed.length).toBeLessThanOrEqual(20_000_000);
});
