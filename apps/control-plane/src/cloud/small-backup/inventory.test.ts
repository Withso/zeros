import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture, git } from "./fixture.test-helper.js";
import { inventory } from "./inventory.js";
import { readFile } from "./files.js";

it("includes hidden edits and ignored private files, excludes Drive and doesn't follow links", async () => {
  const { main, second, source } = fixture();
  git(main, "update-index", "--assume-unchanged", "file");
  writeFileSync(join(main, "file"), "edit");
  mkdirSync(join(second, ".context", "drive-private"), { recursive: true });
  writeFileSync(join(second, ".context/drive-private/note"), "ignored");
  writeFileSync(join(second, ".context/note"), "included");
  symlinkSync("file", join(second, ".env"));
  const { trees } = await inventory(source, new AbortController().signal);
  expect(trees.map(t => [t.name, ...t.files.map(f => f.path)])).toEqual([["main", "file"], ["topic", ".context/note", ".env"]]);
  expect(trees[1]!.files[1]!.file).toBe("unsafe");
  const file = trees[0]!.files[0]!.file;
  if (typeof file !== "object") throw new Error("missing edit");
  writeFileSync(join(main, "file"), "same");
  expect(() => readFile(main, "file", file)).toThrow("backup_inconsistent");
});

it("refuses a linked checkout outside the workspace or with an active index lock", async () => {
  const { main, second, source } = fixture();
  const signal = new AbortController().signal;
  await expect(inventory({ ...source, workspaceRoot: main }, signal)).rejects.toThrow("backup_inconsistent");
  writeFileSync(join(git(second, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
  await expect(inventory(source, signal)).rejects.toThrow("backup_inconsistent");
});

it("keeps a nested linked tree separate and leaves an independent clone alone", async () => {
  const { main, second, source } = fixture();
  git(main, "worktree", "move", second, join(main, "nested"));
  writeFileSync(join(main, "nested/.env"), "nested");
  git(main, "init", "-q", "separate");
  writeFileSync(join(main, "separate/note"), "elsewhere");
  const { trees } = await inventory(source, new AbortController().signal);
  expect(trees.map(t => [t.name, ...t.files.map(f => f.path)])).toEqual([["main"], ["topic", ".env"]]);
});

it("refuses a rebase marker reached through a link", async () => {
  const { main, source } = fixture();
  const state = join(main, ".git/rebase-merge");
  mkdirSync(state);
  symlinkSync(join(main, ".git/refs/heads/main"), join(state, "orig-head"));
  await expect(inventory(source, new AbortController().signal)).rejects.toThrow();
});
