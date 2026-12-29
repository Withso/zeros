import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { SmallBackup } from "./format.js";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture, git } from "./fixture.test-helper.js";
import { captureSmallBackup } from "./capture.js";
import { available, remember } from "./retention.js";
import { restoreBranches, restoreEdits, restoreProjectFiles } from "./restore.js";

// Decode only this fixture's compressed bytes, so a missing manifest field
// can't be masked by restoring from the original in-memory objects.
function unpack({ packed, fingerprint, madeAt }: SmallBackup): SmallBackup {
  const bytes = gunzipSync(packed);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(fingerprint);
  let offset = bytes.indexOf(10) + 1;
  const { parts, ...manifest } = JSON.parse(bytes.toString("utf8", 0, offset));
  const data: SmallBackup["data"] = new Map();
  for (const [id, type, length] of parts) {
    data.set(id, { type, bytes: bytes.subarray(offset, offset + length) });
    offset += length;
  }
  expect(offset).toBe(bytes.length);
  return { ...manifest, madeAt, packed, data, fingerprint };
}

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
  const save = unpack(await captureSmallBackup([source]));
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

it("preserves a paused rebase's original tip, conflict bytes and all three index stages", async () => {
  const { main, second, source, fresh } = fixture();
  for (const [root, value] of [[main, "left"], [second, "right"]] as const) {
    writeFileSync(join(root, "file"), value);
    git(root, "commit", "-qam", value);
  }
  const original = git(second, "rev-parse", "HEAD");
  expect(() => git(second, "rebase", "main")).toThrow();
  const stages = git(second, "ls-files", "--unmerged");
  expect(stages.split("\n")).toHaveLength(3);
  const save = unpack(await captureSmallBackup([source]));
  const target = fresh();
  const recovery = await restoreBranches(save, "repo", target);
  const branch = "recovered/detached-" + git(second, "rev-parse", "HEAD").slice(0, 12);
  expect(git(target, "rev-parse", branch + "-original")).toBe(original);
  await restoreEdits(recovery, branch);
  expect(git(target, "ls-files", "--unmerged")).toBe(stages);
  expect(readFileSync(join(target, "file"))).toEqual(readFileSync(join(second, "file")));
  expect(git(second, "ls-files", "--unmerged")).toBe(stages);
  expect(existsSync(join(target, ".git/rebase-merge"))).toBe(false);
});

it("stops before changing a destination with a missing prerequisite or existing work", async () => {
  const { source, fresh, root } = fixture();
  const save = unpack(await captureSmallBackup([source]));
  git(root, "init", "-q", "missing");
  await expect(restoreBranches(save, "repo", join(root, "missing"))).rejects.toThrow("backup_git_failed");
  expect(git(join(root, "missing"), "branch", "--list")).toBe("");
  const target = fresh();
  git(target, "branch", "recovered/main");
  const restored = await restoreBranches(save, "repo", target);
  expect(restored.trees.has("recovered/main-2")).toBe(true);
  writeFileSync(join(target, ".env"), "existing");
  await expect(restoreEdits(restored, "recovered/main-2")).rejects.toThrow();
  expect(readFileSync(join(target, ".env"), "utf8")).toBe("existing");
});

it("can keep the newest partial beside a complete save without reviving intentionally removed files", async () => {
  const { main, fresh, source } = fixture();
  writeFileSync(join(main, ".env"), "previous");
  writeFileSync(join(main, "drop"), "removed deliberately");
  const complete = await captureSmallBackup([source]);
  rmSync(join(main, "drop"));
  writeFileSync(join(main, ".env"), Buffer.alloc(5_000_001));
  writeFileSync(join(main, "new"), "newer");
  const partial = await captureSmallBackup([source]);
  writeFileSync(join(main, "new"), "latest");
  const latest = await captureSmallBackup([source]);
  const lastUse = Date.UTC(2026, 5, 1);
  const prior = remember(undefined, complete, lastUse);
  const pair = remember(remember(prior, partial, lastUse), latest, lastUse);
  expect(pair.older === complete && pair.latest === latest).toBe(true);
  const end = lastUse + 14 * 86_400_000;
  expect(available(pair, end - 1) === pair).toBe(true);
  expect(available(pair, end)).toBeUndefined();
  expect(remember(pair, latest, end).older).toBeUndefined();
  expect(remember(undefined, latest, lastUse).older).toBeUndefined();
  const target = fresh();
  const restored = await restoreBranches(pair.latest, "repo", target, pair.older);
  expect([...restored.trees.keys()]).toEqual(["recovered/main", "recovered/topic", "recovered/older-main"]);
  await restoreEdits(restored, "recovered/main");
  expect(readFileSync(join(target, "new"), "utf8")).toBe("latest");
  expect(existsSync(join(target, ".env"))).toBe(false);
  const other = fresh("from-older");
  await restoreEdits(await restoreBranches(pair.latest, "repo", other, pair.older), "recovered/older-main");
  expect(readFileSync(join(other, ".env"), "utf8")).toBe("previous");
  expect(existsSync(join(other, "drop"))).toBe(false);
  rmSync(join(main, ".env"));
  rmSync(join(main, "new"));
  const empty = remember(pair, await captureSmallBackup([source]), lastUse);
  expect(empty.older).toBeUndefined();
  expect(empty.latest.data.size).toBe(0);
});

it("keeps project files separate from identically named repository files and ignores both Drive folders", async () => {
  const { root, source, main, fresh } = fixture();
  for (const dir of [root, main]) {
    for (const folder of ["drive", "drive-private"]) {
      mkdirSync(join(dir, ".context", folder), { recursive: true });
      writeFileSync(join(dir, ".context", folder, "ignored"), "excluded");
    }
    writeFileSync(join(dir, ".context/note"), dir === root ? "project" : "checkout");
  }
  writeFileSync(join(root, ".env"), "project-only");
  const save = await captureSmallBackup([source], { projectRoot: root });
  expect([...save.data.values()].some(p => p.bytes.includes("excluded"))).toBe(false);
  const output = join(root, "project-recovery");
  mkdirSync(output);
  const target = fresh("project-recovery/first");
  const branches = await restoreBranches(save, source.id, target);
  await restoreEdits(branches, "recovered/main");
  await restoreProjectFiles(save, output);
  expect(readFileSync(join(target, ".context/note"), "utf8")).toBe("checkout");
  expect(readFileSync(join(output, ".context/note"), "utf8")).toBe("project");
  expect(readFileSync(join(output, ".env"), "utf8")).toBe("project-only");
  await expect(restoreProjectFiles(save, output)).rejects.toThrow();
});

it("can open both recovered branches in one clone once the first edit has been committed", async () => {
  const { main, second, source, fresh } = fixture();
  writeFileSync(join(main, "file"), "one");
  writeFileSync(join(second, "file"), "two");
  const target = fresh();
  const restored = await restoreBranches(await captureSmallBackup([source]), "repo", target);
  await restoreEdits(restored, "recovered/main");
  expect(readFileSync(join(target, "file"), "utf8")).toBe("one");
  git(target, "commit", "-qam", "first edit");
  await restoreEdits(restored, "recovered/topic");
  expect(readFileSync(join(target, "file"), "utf8")).toBe("two");
  expect(git(target, "show", "recovered/main:file")).toBe("one");
});
