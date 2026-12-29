import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture, git } from "./fixture.test-helper.js";
import { captureSmallBackup } from "./capture.js";
import { restoreBranches, restoreEdits } from "./restore.js";

it("recovers two independent indexes and working folders, other branches and the whole stash log", async () => {
  const { main, second, fresh, source } = fixture();
  for (const value of ["one", "two"]) {
    writeFileSync(join(main, "file"), value);
    git(main, "stash", "push", "-qm", value);
  }
  git(main, "switch", "-qc", "away");
  writeFileSync(join(main, "file"), "other branch");
  git(main, "commit", "-qam", "other");
  git(main, "switch", "-q", "main");
  git(second, "commit", "-q", "--allow-empty", "-m", "second");
  for (const [tree, value] of [[main, "first"], [second, "second"]] as const) {
    writeFileSync(join(tree, "file"), value);
    git(tree, "add", "file");
    writeFileSync(join(tree, "file"), value + " later");
    writeFileSync(join(tree, "new\nfile"), Buffer.from([0, 255, value.length]), { mode: 0o755 });
    rmSync(join(tree, "removed"));
    writeFileSync(join(tree, ".env"), value);
    mkdirSync(join(tree, ".context"));
    writeFileSync(join(tree, ".context", "note"), value);
  }
  const before = git(main, "show-ref");
  const save = await captureSmallBackup([source]);
  expect(save.version).toBe(2);
  expect(save.omitted).toEqual([]);
  expect(git(main, "show-ref")).toBe(before);
  for (const [tree, name] of [[main, "main"], [second, "topic"]] as const) {
    const target = fresh(name + "-restore");
    const branches = await restoreBranches(save, "repo", target);
    expect(git(target, "show", "recovered/away:file")).toBe("other branch");
    expect(git(target, "stash", "list", "--format=%H")).toBe(git(main, "stash", "list", "--format=%H"));
    expect(git(target, "rev-parse", "recovered/" + name)).toBe(git(tree, "rev-parse", "HEAD"));
    await restoreEdits(branches, "recovered/" + name);
    expect(git(target, "show", ":file")).toBe(git(tree, "show", ":file"));
    for (const path of ["file", "new\nfile", ".env", ".context/note"]) {
      expect(readFileSync(join(target, path))).toEqual(readFileSync(join(tree, path)));
    }
    expect(statSync(join(target, ".env")).mode & 0o777).toBe(0o600);
    expect(statSync(join(target, "new\nfile")).mode & 0o111).toBeTruthy();
    expect(existsSync(join(target, "removed"))).toBe(false);
    expect(git(target, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  }
});
