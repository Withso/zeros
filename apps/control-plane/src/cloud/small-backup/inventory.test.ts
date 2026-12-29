import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture, git } from "./fixture.test-helper.js";
import { discover, scanTree } from "./inventory.js";
import { readFile } from "./files.js";

async function inventory(source: ReturnType<typeof fixture>["source"], signal: AbortSignal) {
  const result = await discover(source, signal);
  const trees = [];
  for (const tree of result.trees) trees.push(await scanTree(tree, signal));
  return { ...result, trees };
}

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
  expect(trees[1]!.files[1]!.file).toMatchObject({ kind: "link" });
  const file = trees[0]!.files[0]!.file;
  if (typeof file !== "object") throw new Error("missing edit");
  writeFileSync(join(main, "file"), "same");
  expect(() => readFile(main, "file", file)).toThrow("backup_inconsistent");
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
