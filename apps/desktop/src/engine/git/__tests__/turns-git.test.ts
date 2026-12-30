// Tests for the per-turn git plumbing (snapshots, attribution, reset). Uses a
// real temp git repo (mirrors detach.test.ts). Covers the concurrency crux: a
// reset must restore THIS chat's authored change, preserve a concurrent
// non-overlapping edit (3-way merge), and CONFLICT rather than clobber on an
// overlapping edit.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import { chmod, truncate, mkdtemp, mkdir, rm, writeFile, readFile, rename, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  snapshotWorkingTree,
  snapshotRef,
  blobOid,
  turnFileDiffs,
  turnPatch,
  authoredPathsFromMessages,
  repoToplevel,
  applyTurnReset,
  applyTurnSpanReset,
  undoTurnReset,
  treesIdentical,
  deleteAllChatSnapshotRefs,
  pruneResetSnapshots,
  resolveTurnCommits,
} from "../turns-git";
import { checkTurnFiles, snapshotObstacle, type SkippedFile } from "@zeros/protocol/turns";
import type { AgentMessage } from "@zeros/protocol/agent-messages";

const exec = promisify(execFile);

async function initRepo(root: string): Promise<void> {
  await exec("git", ["init", "-q", "-b", "main"], { cwd: root });
  await exec("git", ["config", "user.email", "t@t"], { cwd: root });
  await exec("git", ["config", "user.name", "t"], { cwd: root });
  await writeFile(path.join(root, "seed.txt"), "seed\n");
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-q", "-m", "init"], { cwd: root });
}

function read(root: string, p: string): Promise<string> {
  return readFile(path.join(root, p), "utf8");
}

function toolMsg(
  toolKind: string,
  filePath: string,
  status: "completed" | "pending" = "completed",
): AgentMessage {
  return {
    id: `tool-${filePath}-${toolKind}`,
    kind: "tool",
    toolCallId: `${filePath}-${toolKind}`,
    title: toolKind,
    toolKind,
    status,
    rawInput: { file_path: filePath },
    createdAt: 1,
    updatedAt: 1,
  } as AgentMessage;
}

describe("turns-git", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "zeros-turns-test-"));
    await initRepo(root);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("captures ordinary files beside a non-UTF8 name and a literal replacement character", async () => {
    await writeFile(Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]), "odd");
    await writeFile(path.join(root, "�"), "literal");
    await writeFile(path.join(root, "ok"), "normal");
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles: [] });
    expect(pre).toBeTruthy();
    expect(await blobOid(root, pre!, "ok")).toBeTruthy();
    expect(await blobOid(root, pre!, "�")).toBeTruthy();
  });

  it("blocks earlier deletions across a failed turn even when it has no attributed files", async () => {
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles: [] });
    await writeFile(path.join(root, "added"), "mine");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "one", "post"), { largeFiles: [] });
    const result = await applyTurnSpanReset(root, "c", [
      { paths: ["added"], preSnapshot: pre, postSnapshot: post },
      { paths: [], preSnapshot: null, postSnapshot: post },
    ]);
    expect(result.applied).toEqual([]);
    expect(await read(root, "added")).toBe("mine");
  });

  it("skips a file that grows past the limit and is staged in the same turn", async () => {
    const git = (...args: string[]) => exec("git", args, { cwd: root });
    const largeFiles: SkippedFile[] = [];
    const movie = path.join(root, "clip.mov");
    await writeFile(movie, "small");
    const beforeUntracked: string[] = [];
    const preSnapshot = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles, beforeUntracked });
    await truncate(movie, 50_000_001);
    await git("add", "clip.mov");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "one", "post"), { largeFiles, preSnapshot, beforeUntracked });
    expect(await blobOid(root, post!, "clip.mov")).toBeNull();
    expect(largeFiles).toMatchObject([{ path: "clip.mov" }]);
  });

  it("skips a file that grows past the limit and is committed before a restart", async () => {
    const git = (...args: string[]) => exec("git", args, { cwd: root });
    const largeFiles: SkippedFile[] = [];
    const movie = path.join(root, "clip.mov");
    await writeFile(movie, "small");
    const beforeUntracked: string[] = [];
    const preSnapshot = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles, beforeUntracked });
    await truncate(movie, 50_000_001);
    await git("add", "clip.mov");
    await git("commit", "-qm", "movie");
    vi.resetModules();
    const fresh = await import("../turns-git");
    const post = await fresh.snapshotWorkingTree(root, snapshotRef("c", "one", "post"), { largeFiles, preSnapshot, beforeUntracked: JSON.parse(JSON.stringify(beforeUntracked)) });
    expect(await blobOid(root, post!, "clip.mov")).toBeNull();
    expect(largeFiles).toMatchObject([{ path: "clip.mov" }]);
  });

  it("follows a skipped inode through a rename and shrink", async () => {
    const movie = path.join(root, "movie.mov"), clip = path.join(root, "clip.mov");
    await writeFile(movie, "video");
    await truncate(movie, 51_000_000);
    const largeFiles: SkippedFile[] = [];
    const beforeUntracked: string[] = [];
    const preSnapshot = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles, beforeUntracked });
    await rename(movie, clip);
    await writeFile(clip, "small");
    const saved: SkippedFile[] = JSON.parse(JSON.stringify(largeFiles));
    const post = await snapshotWorkingTree(root, snapshotRef("c", "one", "post"), { largeFiles: saved, preSnapshot, beforeUntracked });
    expect(await blobOid(root, post!, "clip.mov")).toBeNull();
    expect(saved).toContainEqual(expect.objectContaining({ path: "clip.mov", identity: expect.any(String) }));
  });

  it("skips a new 51 MB file before Git reads it, including warm-up and the nested repository retry", async () => {
    const file = path.join(root, "[movie].mov");
    await writeFile(file, "small");
    await snapshotWorkingTree(root, snapshotRef("c", "before", "pre"), { largeFiles: [] });
    await truncate(file, 51_000_000);
    await snapshotWorkingTree(root, "refs/zeros/warm", { warmOnly: true, largeFiles: [] });
    const blob = (await exec("git", ["hash-object", file], { cwd: root })).stdout.trim();
    await expect(exec("git", ["cat-file", "-e", blob], { cwd: root })).rejects.toThrow();
    await exec("git", ["init", "-q", "backend"], { cwd: root });
    await writeFile(path.join(root, "m.mov"), "still here");
    const skipped: SkippedFile[] = [];
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles: skipped });
    expect(pre).toBeTruthy();
    expect(skipped).toMatchObject([{ path: "[movie].mov" }, { path: "backend" }]);
    expect(await blobOid(root, pre!, "[movie].mov")).toBeNull();
    expect(await blobOid(root, pre!, "m.mov")).toBeTruthy();
    await expect(exec("git", ["cat-file", "-e", blob], { cwd: root })).rejects.toThrow();
  });

  it("keeps exactly 50,000,000 bytes and tracked files of any size, protecting a path skipped before staging", async () => {
    const git = (...args: string[]) => exec("git", args, { cwd: root });
    for (const [name, size] of [["limit", 50_000_000], ["over", 50_000_001], ["seed.txt", 51_000_000]] as const) {
      await writeFile(path.join(root, name), "data");
      await truncate(path.join(root, name), size);
    }
    const largeFiles: SkippedFile[] = [];
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles });
    expect(largeFiles.map(file => file.path)).toEqual(["over"]);
    for (const name of ["limit", "seed.txt"]) expect(await blobOid(root, pre!, name)).toBe((await git("hash-object", name)).stdout.trim());
    await writeFile(path.join(root, "over"), "staged");
    await git("add", "over");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "one", "post"), { largeFiles, preSnapshot: pre });
    expect(await blobOid(root, post!, "over")).toBeNull();
    expect((await git("show", ":over")).stdout).toBe("staged");
    const next = await snapshotWorkingTree(root, snapshotRef("c", "next", "pre"), { largeFiles: [] });
    expect(await blobOid(root, next!, "over")).toBeTruthy();
  });

  it("leaves an unreadable or stalled path out while allowing the rest of the prompt through", async () => {
    vi.useFakeTimers();
    try {
      const result = checkTurnFiles(["denied", "stalled", "ok"], [], "pre", async path => {
        if (path === "denied") throw new Error("unavailable");
        if (path === "stalled") return new Promise<never>(() => {});
        return { size: 42, mtimeMs: 1, ctimeMs: 1, isFile: () => true };
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await Promise.race([result, Promise.resolve("still pending")])).toEqual(["denied", "stalled"]);
    } finally { vi.useRealTimers(); }
  });

  it("keeps siblings when a nested repository has no commit, without touching the real index", async () => {
    await exec("git", ["init", "-q", "my [app]"], { cwd: root });
    await writeFile(path.join(root, "my [app]/file"), "mine");
    const pre = await snapshotWorkingTree(root, snapshotRef("nested", "one", "pre"), { largeFiles: [] });
    await writeFile(path.join(root, "my a"), "new");
    const post = await snapshotWorkingTree(root, snapshotRef("nested", "one", "post"), { largeFiles: [] });
    expect(pre).toBeTruthy();
    expect(post).toBeTruthy();
    expect(await turnFileDiffs(root, pre!, post!)).toMatchObject([{ path: "my a" }]);
    expect((await exec("git", ["ls-files"], { cwd: root })).stdout).toBe("seed.txt\n");
  });

  it("does not broaden a retry to a second repository or change the real index", async () => {
    for (const name of ["first", "second"]) await exec("git", ["init", "-q", name], { cwd: root });
    expect(await snapshotWorkingTree(root, snapshotRef("nested", "two", "pre"), { largeFiles: [] })).toBeNull();
    expect((await exec("git", ["ls-files"], { cwd: root })).stdout).toBe("seed.txt\n");
  });

  it("archives private Drive files, except one the person agreed to leave behind", async ({ skip }) => {
    const folder = path.join(root, ".context/drive"), locked = path.join(folder, "locked");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "kept"), "kept");
    await writeFile(locked, "locked");
    await writeFile(path.join(root, ".git/info/exclude"), "/.context/drive\n");
    await chmod(locked, 0);
    try {
      if (await readFile(locked).then(() => true, () => false)) skip("This account can read mode 000 files");
      const archive = (omitForcedPaths?: string[]) =>
        snapshotWorkingTree(root, "refs/zeros/archive/drive", { largeFiles: "keep", keepContext: true, omitForcedPaths });
      expect(await archive()).toBeNull();
      const saved = (await archive([".context/drive/locked"]))!;
      expect(await blobOid(root, saved, ".context/drive/kept")).toBeTruthy();
      expect(await blobOid(root, saved, ".context/drive/locked")).toBeNull();
    } finally { await chmod(locked, 0o600); }
  });

  it("retries an unreadable file without losing a readable turn edit", async ({ skip }) => {
    const report = path.join(root, "report.txt");
    await writeFile(report, "private");
    await chmod(report, 0);
    try {
      if (await readFile(report).then(() => true, () => false)) skip("This account can read mode 000 files");
      const pre = await snapshotWorkingTree(root, snapshotRef("unreadable", "one", "pre"), { largeFiles: [] });
      await writeFile(path.join(root, "seed.txt"), "edit");
      const post = await snapshotWorkingTree(root, snapshotRef("unreadable", "one", "post"), { largeFiles: [] });
      expect(pre).toBeTruthy();
      expect(post).toBeTruthy();
      expect(await turnFileDiffs(root, pre!, post!)).toMatchObject([{ path: "seed.txt" }]);
    } finally { await chmod(report, 0o600); }
  });

  it("only accepts a literal relative unreadable path from Git", () => {
    expect(snapshotObstacle('error: open("report [1].txt"): Permission denied')).toBe("report [1].txt");
    for (const name of ["/report", "../outside", ".git/config", "a/../file", ""]) {
      expect(snapshotObstacle(`error: open("${name}"): Permission denied`)).toBeUndefined();
    }
    expect(snapshotObstacle('error: open("report"): No space left on device')).toBeUndefined();
  });

  it("skips an authored path when its recorded snapshot object no longer exists", async () => {
    await writeFile(path.join(root, "a.txt"), "current file\n");
    const post = await snapshotWorkingTree(root, snapshotRef("missing", "turn", "post"), { largeFiles: [] });
    const result = await applyTurnSpanReset(root, "missing", [{ paths: ["a.txt"], preSnapshot: "a".repeat(40), postSnapshot: post }]);
    expect(result).toMatchObject({ applied: [], conflicts: [], skipped: [{ path: "a.txt", result: "skipped", reason: "no snapshot available" }] });
    expect(await read(root, "a.txt")).toBe("current file\n");
    expect(await undoTurnReset(root, "b".repeat(40), ["a.txt"]))
      .toEqual([{ path: "a.txt", result: "skipped", reason: "no snapshot available" }]);
    expect(await read(root, "a.txt")).toBe("current file\n");
  });

  it("never reads or merges a tracked file through an exchanged ancestor", async () => {
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested/file.txt"), "L1\nL2\nL3\n");
    const before = await snapshotWorkingTree(root, snapshotRef("safe", "one", "pre"), { largeFiles: [] });
    await writeFile(path.join(root, "nested/file.txt"), "L1\nL2\nX\n");
    const after = await snapshotWorkingTree(root, snapshotRef("safe", "one", "post"), { largeFiles: [] });
    const outside = await mkdtemp(path.join(tmpdir(), "zeros-turn-outside-"));
    try {
      await writeFile(path.join(outside, "file.txt"), "Y\nL2\nX\n");
      await rename(path.join(root, "nested"), path.join(root, "saved"));
      await symlink(outside, path.join(root, "nested"));
      const result = await applyTurnReset(root, "safe", ["nested/file.txt"], before, after);
      expect(result.applied).toHaveLength(0);
      expect(await readFile(path.join(outside, "file.txt"), "utf8")).toBe("Y\nL2\nX\n");
    } finally { await rm(outside, { recursive: true, force: true }); }
  });

  it("publishes a merge without mutating another hard link to the current inode", async () => {
    await writeFile(path.join(root, "file.txt"), "L1\nL2\nL3\n");
    const before = await snapshotWorkingTree(root, snapshotRef("hard", "one", "pre"), { largeFiles: [] });
    await writeFile(path.join(root, "file.txt"), "L1\nL2\nX\n");
    const after = await snapshotWorkingTree(root, snapshotRef("hard", "one", "post"), { largeFiles: [] });
    await writeFile(path.join(root, "file.txt"), "Y\nL2\nX\n");
    await link(path.join(root, "file.txt"), path.join(root, "other.txt"));
    await applyTurnReset(root, "hard", ["file.txt"], before, after);
    expect(await readFile(path.join(root, "other.txt"), "utf8")).toBe("Y\nL2\nX\n");
  });

  it("snapshots the work tree to a hidden ref and resolves blobs", async () => {
    await writeFile(path.join(root, "a.txt"), "one\n");
    const pre = await snapshotWorkingTree(root, snapshotRef("c1", "t1", "pre"), { largeFiles: [] });
    expect(pre).toMatch(/^[0-9a-f]{40,64}$/);

    await writeFile(path.join(root, "a.txt"), "one\ntwo\nthree\n");
    const post = await snapshotWorkingTree(
      root,
      snapshotRef("c1", "t1", "post"),
      { largeFiles: [] },
    );
    expect(post).toBeTruthy();

    // Snapshot refs are hidden under refs/zeros and don't move HEAD/branch.
    const { stdout: branch } = await exec("git", ["rev-parse", "HEAD"], {
      cwd: root,
    });
    const { stdout: ref } = await exec(
      "git",
      ["rev-parse", snapshotRef("c1", "t1", "pre")],
      { cwd: root },
    );
    expect(ref.trim()).toBe(pre);
    expect(branch.trim()).not.toBe(pre); // HEAD is the init commit, not a snapshot

    const oidPre = await blobOid(root, pre!, "a.txt");
    const oidPost = await blobOid(root, post!, "a.txt");
    expect(oidPre).toBeTruthy();
    expect(oidPost).toBeTruthy();
    expect(oidPre).not.toBe(oidPost);
    expect(await blobOid(root, pre!, "missing.txt")).toBeNull();
  });

  it("leaves untracked .context files out of turn snapshots but keeps tracked ones and archives", async () => {
    await mkdir(path.join(root, ".context", "shared"), { recursive: true });
    await writeFile(path.join(root, ".context", "shared", "plan.md"), "v1\n");
    await exec("git", ["add", ".context/shared/plan.md"], { cwd: root });
    await exec("git", ["commit", "-q", "-m", "share plan"], { cwd: root });

    const pre = (await snapshotWorkingTree(root, snapshotRef("c", "t", "pre"), { largeFiles: [] }))!;
    await mkdir(path.join(root, ".context", "task"), { recursive: true });
    await writeFile(path.join(root, ".context", "task", "notes.md"), "notes\n");
    await writeFile(path.join(root, ".context", "shared", "plan.md"), "v2\n");
    await writeFile(path.join(root, "a.txt"), "source\n");
    const post = (await snapshotWorkingTree(root, snapshotRef("c", "t", "post"), { largeFiles: [] }))!;

    const diffs = await turnFileDiffs(root, pre, post);
    expect(diffs.map((file) => file.path).sort()).toEqual([".context/shared/plan.md", "a.txt"]);
    expect(await blobOid(root, post, ".context/task/notes.md")).toBeNull();

    const reset = await applyTurnReset(root, "c", [".context/task/notes.md", "a.txt"], pre, post);
    expect(reset.conflicts).toHaveLength(0);
    expect(await read(root, ".context/task/notes.md")).toBe("notes\n");

    const archive = (await snapshotWorkingTree(root, "refs/zeros/archive/test", { largeFiles: [], keepContext: true }))!;
    expect(await blobOid(root, archive, ".context/task/notes.md")).toBeTruthy();
  });

  it("computes per-turn ± counts and a patch restricted to authored paths", async () => {
    await writeFile(path.join(root, "a.txt"), "1\n2\n");
    const pre = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "1\n2\n3\n4\n");
    await writeFile(path.join(root, "b.txt"), "noise\n"); // concurrent / unrelated
    const post = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t", "post"),
      { largeFiles: [] },
    ))!;

    const diffs = await turnFileDiffs(root, pre, post, ["a.txt"]);
    expect(diffs).toHaveLength(1); // b.txt excluded — not authored
    expect(diffs[0].path).toBe("a.txt");
    expect(diffs[0].additions).toBe(2);
    expect(diffs[0].deletions).toBe(0);

    const patch = await turnPatch(root, pre, post, ["a.txt"]);
    expect(patch).toContain("a.txt");
    expect(patch).not.toContain("b.txt");
  });

  it("keeps concurrent agents' different files in their own turns with no duplicates", async () => {
    await writeFile(path.join(root, "a.txt"), "before-a\n");
    await writeFile(path.join(root, "b.txt"), "before-b\n");
    const sharedPre = (await snapshotWorkingTree(
      root,
      snapshotRef("shared", "pre", "pre"),
      { largeFiles: [] },
    ))!;

    // Both agents overlap in wall-clock time and both changes are present by
    // the time either whole-tree post snapshot is captured.
    await writeFile(path.join(root, "a.txt"), "agent-a\n");
    await writeFile(path.join(root, "b.txt"), "agent-b\n");
    const postA = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t1", "post"),
      { largeFiles: [] },
    ))!;
    const postB = (await snapshotWorkingTree(
      root,
      snapshotRef("chatB", "t1", "post"),
      { largeFiles: [] },
    ))!;

    const filesA = await turnFileDiffs(root, sharedPre, postA, ["a.txt"]);
    const filesB = await turnFileDiffs(root, sharedPre, postB, ["b.txt"]);
    expect(filesA.map((file) => file.path)).toEqual(["a.txt"]);
    expect(filesB.map((file) => file.path)).toEqual(["b.txt"]);
    expect(new Set([...filesA, ...filesB].map((file) => file.path)).size).toBe(
      2,
    );
  });

  it("attributes authored files from edit/delete tool calls only", async () => {
    const msgs: AgentMessage[] = [
      toolMsg("read", "read-only.txt"), // not authored
      toolMsg("edit", "src/a.ts"),
      toolMsg("delete", "src/b.ts"),
      toolMsg("edit", "src/c.ts", "pending"), // never ran → excluded
    ];
    const authored = authoredPathsFromMessages(msgs, root);
    const paths = authored.map((a) => a.path).sort();
    expect(paths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(authored.find((a) => a.path === "src/b.ts")?.kind).toBe("delete");
  });

  it("attributes persisted shell deletions and reports their real removed lines", async () => {
    await writeFile(path.join(root, "victim.txt"), "one\ntwo\nthree\nfour\n");
    const pre = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "shell-delete", "pre"),
      { largeFiles: [] },
    ))!;
    await rm(path.join(root, "victim.txt"));
    const post = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "shell-delete", "post"),
      { largeFiles: [] },
    ))!;
    const execute = {
      id: "tool-rm",
      kind: "tool",
      toolCallId: "rm",
      title: "Delete victim.txt",
      toolKind: "execute",
      status: "completed",
      rawInput: { command: `rm '${path.join(root, "victim.txt")}'`, cwd: root },
      createdAt: 1,
      updatedAt: 1,
    } as AgentMessage;

    const authored = authoredPathsFromMessages([execute], root);
    expect(authored).toEqual([{ path: "victim.txt", kind: "delete" }]);
    expect(
      await turnFileDiffs(
        root,
        pre,
        post,
        authored.map((a) => a.path),
      ),
    ).toEqual([
      {
        path: "victim.txt",
        status: "deleted",
        additions: 0,
        deletions: 4,
      },
    ]);
  });

  it("recovers shell redirections and cd-relative mutations without treating reads as edits", () => {
    const execute = (id: string, command: string): AgentMessage =>
      ({
        id: `tool-${id}`,
        kind: "tool",
        toolCallId: id,
        title: command,
        toolKind: "execute",
        status: "completed",
        rawInput: { command, cwd: root },
        createdAt: 1,
        updatedAt: 1,
      }) as AgentMessage;
    const authored = authoredPathsFromMessages(
      [
        execute(
          "write",
          "mkdir -p src && cd src && printf 'hello\\n' > made.txt",
        ),
        execute("delete", "cd src; rm -- old.txt"),
        execute("read", "cat seed.txt"),
      ],
      root,
    );
    expect(authored.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "src/made.txt", kind: "edit" },
      { path: "src/old.txt", kind: "delete" },
    ]);
  });

  it("attributes every file in a shell apply_patch batch", () => {
    const command = String.raw`/bin/zsh -lc 'apply_patch <<'"'"'PATCH'"'"'
*** Begin Patch
*** Add File: london.md
+# London
*** Add File: new-york.md
+# New York
*** Update File: src/paris.md
@@
-Paris
+# Paris
*** Delete File: old/rome.md
*** Update File: tokyo.md
*** Move to: cities/tokyo.md
@@
-Tokyo
+# Tokyo
*** End Patch
PATCH'`;
    const execute = {
      id: "tool-apply-patch",
      kind: "tool",
      toolCallId: "apply-patch",
      title: "Apply patch",
      toolKind: "execute",
      status: "completed",
      rawInput: { command, cwd: root },
      createdAt: 1,
      updatedAt: 1,
    } as AgentMessage;

    expect(
      authoredPathsFromMessages([execute], root).sort((a, b) =>
        a.path.localeCompare(b.path),
      ),
    ).toEqual([
      { path: "cities/tokyo.md", kind: "renamed" },
      { path: "london.md", kind: "edit" },
      { path: "new-york.md", kind: "edit" },
      { path: "old/rome.md", kind: "delete" },
      { path: "src/paris.md", kind: "edit" },
      { path: "tokyo.md", kind: "renamed" },
    ]);
  });

  it("attributes every file in an inline git apply batch", () => {
    const command = String.raw`/bin/zsh -lc "git apply --recount - <<'PATCH'
diff --git a/src/existing.ts b/src/existing.ts
--- a/src/existing.ts
+++ b/src/existing.ts
@@ -1 +1 @@
-old
+new
diff --git a/src/created.ts b/src/created.ts
new file mode 100644
--- /dev/null
+++ b/src/created.ts
@@ -0,0 +1 @@
+created
diff --git a/src/deleted.ts b/src/deleted.ts
deleted file mode 100644
--- a/src/deleted.ts
+++ /dev/null
@@ -1 +0,0 @@
-deleted
diff --git a/src/old-name.ts b/src/new-name.ts
similarity index 100%
rename from src/old-name.ts
rename to src/new-name.ts
diff --git "a/src/with space.ts" "b/src/with space.ts"
--- "a/src/with space.ts"
+++ "b/src/with space.ts"
@@ -1 +1 @@
-old
+new
PATCH"`;
    const execute = {
      id: "tool-git-apply",
      kind: "tool",
      toolCallId: "git-apply",
      title: "Apply Git patch",
      toolKind: "execute",
      status: "completed",
      rawInput: { command, cwd: root },
      rawOutput: { exitCode: 0, output: null },
      createdAt: 1,
      updatedAt: 1,
    } as AgentMessage;

    expect(
      authoredPathsFromMessages([execute], root).sort((a, b) =>
        a.path.localeCompare(b.path),
      ),
    ).toEqual([
      { path: "src/created.ts", kind: "edit" },
      { path: "src/deleted.ts", kind: "delete" },
      { path: "src/existing.ts", kind: "edit" },
      { path: "src/new-name.ts", kind: "renamed" },
      { path: "src/old-name.ts", kind: "renamed" },
      { path: "src/with space.ts", kind: "edit" },
    ]);
  });

  it("attributes apply_patch bodies echoed through shell output", () => {
    const execute = {
      id: "tool-stdin-apply-patch",
      kind: "tool",
      toolCallId: "stdin-apply-patch",
      title: "Running /bin/zsh -lc apply_patch",
      toolKind: "execute",
      status: "completed",
      rawInput: { command: "/bin/zsh -lc apply_patch", cwd: root },
      rawOutput: {
        exitCode: 0,
        output: [
          "*** Begin Patch",
          "*** Update File: src/one.ts",
          "@@",
          "-old",
          "+new",
          "*** Add File: src/two.ts",
          "+new",
          "*** End Patch",
        ].join("\r\n"),
      },
      createdAt: 1,
      updatedAt: 1,
    } as AgentMessage;

    expect(
      authoredPathsFromMessages([execute], root).sort((a, b) =>
        a.path.localeCompare(b.path),
      ),
    ).toEqual([
      { path: "src/one.ts", kind: "edit" },
      { path: "src/two.ts", kind: "edit" },
    ]);
  });

  it("does not attribute a patch that a non-patch shell command only prints", () => {
    const execute = {
      id: "tool-print-patch",
      kind: "tool",
      toolCallId: "print-patch",
      title: "Print an example",
      toolKind: "execute",
      status: "completed",
      rawInput: { command: "printf 'example'", cwd: root },
      rawOutput: {
        exitCode: 0,
        output: [
          "*** Begin Patch",
          "*** Update File: unrelated.ts",
          "*** End Patch",
        ].join("\n"),
      },
      createdAt: 1,
      updatedAt: 1,
    } as AgentMessage;

    expect(authoredPathsFromMessages([execute], root)).toEqual([]);
  });

  it("never attributes the worktree root — a '.' pathspec would sweep in concurrent work", () => {
    const execute = (id: string, command: string): AgentMessage =>
      ({
        id: `tool-${id}`,
        kind: "tool",
        toolCallId: id,
        title: command,
        toolKind: "execute",
        status: "completed",
        rawInput: { command, cwd: root },
        createdAt: 1,
        updatedAt: 1,
      }) as AgentMessage;
    const authored = authoredPathsFromMessages(
      [
        execute("restore", "git restore ."),
        execute("checkout", "git checkout -- ."),
        execute("copy", `cp -r /tmp/seed ${root}`),
        execute("touch-root", "touch ."),
      ],
      root,
    );
    expect(authored).toEqual([]);
  });

  it("drops proposed or denied edits when the snapshots contain no persisted delta", async () => {
    const pre = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "denied", "pre"),
      { largeFiles: [] },
    ))!;
    const deniedPreview = {
      ...toolMsg("write", "never-created.txt"),
      status: "failed",
    } as AgentMessage;
    const authored = authoredPathsFromMessages([deniedPreview], root);
    const post = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "denied", "post"),
      { largeFiles: [] },
    ))!;
    expect(authored).toEqual([]);
    expect(
      await turnFileDiffs(
        root,
        pre,
        post,
        authored.map((a) => a.path),
      ),
    ).toEqual([]);
  });

  it("attributes an edit across EVERY adapter's tool shape (fidelity contract)", async () => {
    // One representative edit per adapter, taken from each translator's tool
    // construction. This is the guard that the Codex `changes[].path` regression
    // (edits silently recording 0 files) can't come back via another adapter:
    // a NEW edit shape must be ADDED here AND taught to pathsFromTool, or this
    // test fails. Sources:
    //   • Claude   — claude/translator.ts: Write/Edit/MultiEdit → kind "edit",
    //                rawInput.file_path.
    //   • Codex    — codex/app-server-translator.ts: fileChange → kind "edit",
    //                rawInput.changes[].path (one-or-MANY files per call).
    //   • Cursor   — cursor-sdk/translator.ts: edit/write → kind "edit",
    //                rawInput.path (+ diff or content).
    //   • ACP      — cross-adapter `locations[].path`, present even sans rawInput.
    const cases: Array<{
      name: string;
      kind: string;
      rawInput?: unknown;
      locations?: Array<{ path: string }>;
      expect: string[];
    }> = [
      {
        name: "claude",
        kind: "edit",
        rawInput: { file_path: "src/a.ts" },
        expect: ["src/a.ts"],
      },
      {
        name: "claude-write",
        kind: "write",
        rawInput: { file_path: "src/w.ts" },
        expect: ["src/w.ts"],
      },
      {
        name: "codex",
        kind: "edit",
        rawInput: { changes: [{ path: "a.md" }, { path: "src/b.ts" }] },
        expect: ["a.md", "src/b.ts"],
      },
      {
        name: "cursor-diff",
        kind: "edit",
        rawInput: { path: "src/c.ts", diff: "@@ -1 +1 @@" },
        expect: ["src/c.ts"],
      },
      {
        name: "cursor-write",
        kind: "edit",
        rawInput: { path: "src/d.ts", content: "x" },
        expect: ["src/d.ts"],
      },
      {
        name: "acp-locations",
        kind: "edit",
        locations: [{ path: "src/e.ts" }],
        expect: ["src/e.ts"],
      },
    ];
    const got = cases.map((c) => {
      const msg = {
        id: `tool-${c.name}`,
        kind: "tool",
        toolCallId: c.name,
        title: c.name,
        toolKind: c.kind,
        status: "completed",
        ...(c.rawInput !== undefined ? { rawInput: c.rawInput } : {}),
        ...(c.locations ? { locations: c.locations } : {}),
        createdAt: 1,
        updatedAt: 1,
      } as AgentMessage;
      return {
        name: c.name,
        paths: authoredPathsFromMessages([msg], root)
          .map((a) => a.path)
          .sort(),
      };
    });
    const want = cases.map((c) => ({
      name: c.name,
      paths: c.expect.slice().sort(),
    }));
    // Asserting the whole table at once names the offending adapter in the diff.
    expect(got).toEqual(want);
  });

  it.each(["Reset", "Undo"])("leaves a later ignored file alone during %s", async phase => {
    const file = path.join(root, "notes");
    await writeFile(file, "old\nsecond\nthird\n");
    const pre = await snapshotWorkingTree(root, snapshotRef("a", "one", "pre"), { largeFiles: [] });
    await writeFile(file, "new\nsecond\nthird\n");
    const post = await snapshotWorkingTree(root, snapshotRef("a", "one", "post"), { largeFiles: [] });
    const ignore = () => writeFile(path.join(root, ".gitignore"), "notes\n");
    if (phase === "Reset") await ignore();
    await writeFile(file, "new\nsecond\nmine\n");
    const reset = await applyTurnSpanReset(root, "a", [{ paths: ["notes"], preSnapshot: pre, postSnapshot: post }]);
    if (phase === "Undo") await ignore();
    const undone = await undoTurnReset(root, reset.preResetSnapshot!, reset.undoPaths!, reset.postResetSnapshot);
    expect(await read(root, "notes")).toBe((phase === "Reset" ? "new" : "old") + "\nsecond\nmine\n");
    expect(phase === "Reset" ? reset.skipped : undone).toMatchObject([{ path: "notes", result: "skipped" }]);
  });

  it("does not delete a file behind a gitlink in the safety copy", async () => {
    const pre = await snapshotWorkingTree(root, snapshotRef("a", "one", "pre"), { largeFiles: [] });
    const cwd = path.join(root, "inner");
    await mkdir(cwd);
    await writeFile(path.join(cwd, "notes"), "new");
    const post = await snapshotWorkingTree(root, snapshotRef("a", "one", "post"), { largeFiles: [] });
    await exec("git", ["init", "-q"], { cwd });
    await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "initial"], { cwd });
    const reset = await applyTurnSpanReset(root, "a", [{ paths: ["inner/notes"], preSnapshot: pre, postSnapshot: post }]);
    expect(await read(root, "inner/notes")).toBe("new");
    expect(reset.skipped).toMatchObject([{ path: "inner/notes" }]);
  });

  it("does not offer an inverse for a path missing from the post-reset copy", async () => {
    const file = path.join(root, "added");
    await writeFile(file, "initial");
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles: [] });
    const before = await fs.lstat(file);
    await writeFile(file, "changed");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "one", "post"), { largeFiles: [] });
    const stat = fs.lstat;
    let failed = false;
    vi.spyOn(fs, "lstat").mockImplementation(async (name, options) => {
      const result = await stat(name, options);
      if (!failed && name === file && result?.ino !== before.ino) {
        failed = true;
        throw new Error("transient failure");
      }
      return result;
    });
    const reset = await applyTurnSpanReset(root, "c", [{ paths: ["added"], preSnapshot: pre, postSnapshot: post }]);
    expect(failed).toBe(true);
    expect(reset.applied).toHaveLength(1);
    expect(reset.undoPaths).toEqual([]);
  });

  it("leaves a file alone when only its pre-reset check failed", async () => {
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "one", "pre"), { largeFiles: [] });
    const file = path.join(root, "added");
    await writeFile(file, "mine");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "one", "post"), { largeFiles: [] });
    const stat = fs.lstat;
    let failed = false;
    vi.spyOn(fs, "lstat").mockImplementation(async (name, options) => {
      if (!failed && name === file) {
        failed = true;
        throw new Error("transient failure");
      }
      return stat(name, options);
    });
    const reset = await applyTurnSpanReset(root, "c", [{ paths: ["added"], preSnapshot: pre, postSnapshot: post }]);
    expect(failed).toBe(true);
    expect(reset.applied).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("mine");
  });

  it("never deletes a large untracked file from a legacy reset or undo with no skip list", async () => {
    const pre = await snapshotWorkingTree(root, snapshotRef("old", "one", "pre"), { largeFiles: "keep" });
    const file = path.join(root, "movie");
    await writeFile(file, "");
    await truncate(file, 50_000_001);
    const post = await snapshotWorkingTree(root, snapshotRef("old", "one", "post"), { largeFiles: "keep" });
    const reset = await applyTurnSpanReset(root, "old", [{ paths: ["movie"], preSnapshot: pre, postSnapshot: post }]);
    expect(reset.applied).toEqual([]);
    expect(await undoTurnReset(root, pre!, ["movie"])).toMatchObject([{ result: "skipped" }]);
    expect((await exec("git", ["hash-object", file], { cwd: root })).stdout.trim()).toEqual(await blobOid(root, post!, "movie"));
  });

  it("reset (linear/fast path): restores the file to its pre-turn content", async () => {
    await writeFile(path.join(root, "a.txt"), "A\n");
    const pre = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t1", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "A\nB\n"); // the turn's edit
    const post = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t1", "post"),
      { largeFiles: [] },
    ))!;

    // current on disk == post (nobody else touched it) → exact restore.
    const res = await applyTurnReset(root, "c", ["a.txt"], pre, post);
    expect(res.conflicts).toHaveLength(0);
    expect(res.preResetSnapshot).toBeTruthy();
    expect(await read(root, "a.txt")).toBe("A\n");
  });

  it("reset (concurrent, non-overlapping): 3-way merge keeps the other edit", async () => {
    await writeFile(path.join(root, "a.txt"), "L1\nL2\nL3\n");
    const pre = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t1", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "L1\nL2\nX\n"); // this chat changed L3
    const post = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t1", "post"),
      { largeFiles: [] },
    ))!;
    // A concurrent chat then changes L1 (different line) on disk:
    await writeFile(path.join(root, "a.txt"), "Y\nL2\nX\n");

    const res = await applyTurnReset(root, "c", ["a.txt"], pre, post);
    expect(res.conflicts).toHaveLength(0);
    // This chat's L3 change reverted (X→L3); the concurrent L1 change (Y) kept.
    expect(await read(root, "a.txt")).toBe("Y\nL2\nL3\n");
  });

  it("reset (concurrent, overlapping): conflicts instead of clobbering", async () => {
    await writeFile(path.join(root, "a.txt"), "L1\n");
    const pre = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t1", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "CHAT\n"); // this chat
    const post = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t1", "post"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "OTHER\n"); // concurrent, SAME line

    const res = await applyTurnReset(root, "c", ["a.txt"], pre, post);
    expect(res.conflicts.map((c) => c.path)).toContain("a.txt");
    // The other chat's content is preserved, NOT clobbered.
    expect(await read(root, "a.txt")).toBe("OTHER\n");
  });

  it("span reset preserves another agent's edit interleaved between this chat's turns", async () => {
    await writeFile(path.join(root, "a.txt"), "L1\nL2\nL3\n");
    const pre1 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t1", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "L1\nL2\nA1\n");
    const post1 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t1", "post"),
      { largeFiles: [] },
    ))!;

    // Another agent changes a different line before chat A's next turn.
    await writeFile(path.join(root, "a.txt"), "OTHER\nL2\nA1\n");
    const pre2 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t2", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "OTHER\nA2\nA1\n");
    const post2 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t2", "post"),
      { largeFiles: [] },
    ))!;

    const res = await applyTurnSpanReset(root, "chatA", [
      { paths: ["a.txt"], preSnapshot: pre1, postSnapshot: post1 },
      { paths: ["a.txt"], preSnapshot: pre2, postSnapshot: post2 },
    ]);
    expect(res.conflicts).toEqual([]);
    expect(res.skipped).toEqual([]);
    expect(res.applied.map((item) => item.path)).toEqual(["a.txt"]);
    expect(await read(root, "a.txt")).toBe("OTHER\nL2\nL3\n");
  });

  it("span reset preflights pruned snapshots and never partially reverts a path", async () => {
    await writeFile(path.join(root, "a.txt"), "base\n");
    const pre2 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t2", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "later\n");
    const post2 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t2", "post"),
      { largeFiles: [] },
    ))!;

    const res = await applyTurnSpanReset(root, "chatA", [
      { paths: ["a.txt"], preSnapshot: null, postSnapshot: null },
      { paths: ["a.txt"], preSnapshot: pre2, postSnapshot: post2 },
    ]);
    expect(res.applied).toEqual([]);
    expect(res.skipped).toMatchObject([
      { path: "a.txt", result: "skipped", reason: "no snapshot available" },
    ]);
    expect(await read(root, "a.txt")).toBe("later\n");
  });

  it("span reset rolls a path back to its starting state when an older inverse conflicts", async () => {
    await writeFile(path.join(root, "a.txt"), "BASE\n");
    const pre1 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t1", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "TURN-1\n");
    const post1 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t1", "post"),
      { largeFiles: [] },
    ))!;

    // A concurrent overlapping edit exists before the later turn. Reverting t2
    // can succeed, but reverting t1 from that state must conflict.
    await writeFile(path.join(root, "a.txt"), "OTHER\n");
    const pre2 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t2", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "a.txt"), "TURN-2\n");
    const post2 = (await snapshotWorkingTree(
      root,
      snapshotRef("chatA", "t2", "post"),
      { largeFiles: [] },
    ))!;

    const res = await applyTurnSpanReset(root, "chatA", [
      { paths: ["a.txt"], preSnapshot: pre1, postSnapshot: post1 },
      { paths: ["a.txt"], preSnapshot: pre2, postSnapshot: post2 },
    ]);
    expect(res.applied).toEqual([]);
    expect(res.conflicts.map((item) => item.path)).toEqual(["a.txt"]);
    // The successful t2 inverse was rolled back after t1 conflicted.
    expect(await read(root, "a.txt")).toBe("TURN-2\n");
  });

  it("reset deletes a file the turn created (when undisturbed since)", async () => {
    const pre = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t1", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(root, "new.txt"), "created by turn\n");
    const post = (await snapshotWorkingTree(
      root,
      snapshotRef("c", "t1", "post"),
      { largeFiles: [] },
    ))!;

    const res = await applyTurnReset(root, "c", ["new.txt"], pre, post);
    expect(res.conflicts).toHaveLength(0);
    await expect(read(root, "new.txt")).rejects.toThrow(); // gone
  });

  it("anchors snapshot/attribution/reset at the worktree TOP when the agent ran in a subdir", async () => {
    // The chat folder is a SUBDIR of the worktree (a chat opened in a monorepo
    // package). Snapshotting from there with the empty scratch index would
    // capture only the subdir (prefix-stripped) and `<rev>:<path>` lookups would
    // miss — so everything must anchor at the top.
    const top = (await repoToplevel(root))!;
    expect(top).toBeTruthy();
    const sub = path.join(top, "pkg");
    await mkdir(sub, { recursive: true });
    await writeFile(path.join(sub, "app.ts"), "A\n");
    const pre = (await snapshotWorkingTree(
      top,
      snapshotRef("c", "t1", "pre"),
      { largeFiles: [] },
    ))!;
    await writeFile(path.join(sub, "app.ts"), "A\nB\n"); // the turn's edit
    const post = (await snapshotWorkingTree(
      top,
      snapshotRef("c", "t1", "post"),
      { largeFiles: [] },
    ))!;

    // The agent (cwd = sub) reports a subdir-relative path; attribution must
    // root it at the worktree top, and the whole-tree snapshot keeps that path.
    const authored = authoredPathsFromMessages(
      [toolMsg("edit", "app.ts")],
      sub,
      top,
    );
    expect(authored.map((a) => a.path)).toEqual(["pkg/app.ts"]);
    expect(await blobOid(top, post, "pkg/app.ts")).toBeTruthy();

    const res = await applyTurnReset(top, "c", ["pkg/app.ts"], pre, post);
    expect(res.skipped).toHaveLength(0);
    expect(res.conflicts).toHaveLength(0);
    expect(res.applied.map((o) => o.path)).toEqual(["pkg/app.ts"]);
    expect(await readFile(path.join(sub, "app.ts"), "utf8")).toBe("A\n"); // reverted
  });

  async function refsUnder(prefix: string): Promise<string[]> {
    const { stdout } = await exec(
      "git",
      ["for-each-ref", "--format=%(refname)", prefix],
      { cwd: root },
    );
    return stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  }

  it("deleteAllChatSnapshotRefs drops a chat's turn + reset refs (only that chat)", async () => {
    await writeFile(path.join(root, "a.txt"), "a\n");
    await snapshotWorkingTree(root, snapshotRef("chatA", "t1", "pre"), { largeFiles: [] });
    await snapshotWorkingTree(root, snapshotRef("chatA", "t1", "post"), { largeFiles: [] });
    await snapshotWorkingTree(root, snapshotRef("chatB", "t1", "pre"), { largeFiles: [] }); // other chat
    // A reset ref for chatA (the pre-reset escape-hatch snapshot).
    await applyTurnReset(root, "chatA", [], null, null);

    expect((await refsUnder("refs/zeros/")).length).toBeGreaterThan(0);
    await deleteAllChatSnapshotRefs(root, "chatA");

    expect(await refsUnder("refs/zeros/turns/chatA/")).toHaveLength(0);
    expect(await refsUnder("refs/zeros/resets/chatA/")).toHaveLength(0);
    // chatB's refs are untouched.
    expect((await refsUnder("refs/zeros/turns/chatB/")).length).toBe(1);
  });

  it("pruneResetSnapshots keeps only the newest N reset snapshots", async () => {
    await writeFile(path.join(root, "a.txt"), "a\n");
    // Distinct ref names (the prod stamp is Date.now(); the helper just needs
    // unique, sortable names) — create 4, keep 2.
    for (const stamp of [
      "0000000000001",
      "0000000000002",
      "0000000000003",
      "0000000000004",
    ]) {
      await snapshotWorkingTree(root, `refs/zeros/resets/chatA/${stamp}`, { largeFiles: [] });
    }
    expect(await refsUnder("refs/zeros/resets/chatA/")).toHaveLength(4);
    await pruneResetSnapshots(root, "chatA", 2);
    const kept = await refsUnder("refs/zeros/resets/chatA/");
    expect(kept).toHaveLength(2);
    // The two NEWEST (lexicographically largest stamps) survive.
    expect(kept.sort()).toEqual([
      "refs/zeros/resets/chatA/0000000000003",
      "refs/zeros/resets/chatA/0000000000004",
    ]);
  });

  it("treesIdentical: true across a no-op span, false once the tree changed", async () => {
    const a = await snapshotWorkingTree(root, snapshotRef("cT", "t1", "pre"), { largeFiles: [] });
    const b = await snapshotWorkingTree(root, snapshotRef("cT", "t1", "post"), { largeFiles: [] });
    expect(await treesIdentical(root, a!, b!)).toBe(true);
    await writeFile(path.join(root, "seed.txt"), "changed\n");
    const c = await snapshotWorkingTree(root, snapshotRef("cT", "t2", "post"), { largeFiles: [] });
    expect(await treesIdentical(root, a!, c!)).toBe(false);
    // Errors (bogus rev) resolve false — the conservative keep-the-refs answer.
    expect(await treesIdentical(root, a!, "0".repeat(40))).toBe(false);
  });

  it("reset syncs the staged copy when the index holds exactly the reverted blob", async () => {
    await writeFile(path.join(root, "a.txt"), "base\n");
    await exec("git", ["add", "a.txt"], { cwd: root });
    await exec("git", ["commit", "-q", "-m", "base"], { cwd: root });
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "t", "pre"), { largeFiles: [] });
    // Agent edits AND the edit gets staged verbatim; agent also creates + stages
    // a new file. Without the index sync, committing after the reset would
    // resurrect both.
    await writeFile(path.join(root, "a.txt"), "agent\n");
    await writeFile(path.join(root, "new.txt"), "brand new\n");
    await exec("git", ["add", "a.txt", "new.txt"], { cwd: root });
    const post = await snapshotWorkingTree(root, snapshotRef("c", "t", "post"), { largeFiles: [] });

    const res = await applyTurnSpanReset(root, "c", [
      { paths: ["a.txt", "new.txt"], preSnapshot: pre, postSnapshot: post },
    ]);
    expect(res.applied.map((o) => o.result).sort()).toEqual([
      "deleted",
      "restored",
    ]);
    expect(await read(root, "a.txt")).toBe("base\n");
    // Index synced: nothing staged vs HEAD, and the new file's entry is gone.
    const { stdout: cached } = await exec(
      "git",
      ["diff", "--cached", "--name-only"],
      { cwd: root },
    );
    expect(cached.trim()).toBe("");
    const { stdout: lsNew } = await exec("git", ["ls-files", "--", "new.txt"], {
      cwd: root,
    });
    expect(lsNew.trim()).toBe("");
  });

  it("reset leaves the user's OWN staged content alone (index ≠ reverted blob)", async () => {
    await writeFile(path.join(root, "a.txt"), "base\n");
    await exec("git", ["add", "a.txt"], { cwd: root });
    await exec("git", ["commit", "-q", "-m", "base"], { cwd: root });
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "t", "pre"), { largeFiles: [] });
    // The user staged their own intermediate version, THEN the agent wrote the
    // worktree (unstaged). The staged copy is the user's work — hands off.
    await writeFile(path.join(root, "a.txt"), "user staged\n");
    await exec("git", ["add", "a.txt"], { cwd: root });
    const { stdout: stagedOid } = await exec("git", ["rev-parse", ":0:a.txt"], {
      cwd: root,
    });
    await writeFile(path.join(root, "a.txt"), "agent\n");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "t", "post"), { largeFiles: [] });

    await applyTurnSpanReset(root, "c", [
      { paths: ["a.txt"], preSnapshot: pre, postSnapshot: post },
    ]);
    expect(await read(root, "a.txt")).toBe("base\n");
    const { stdout: stillStaged } = await exec(
      "git",
      ["rev-parse", ":0:a.txt"],
      { cwd: root },
    );
    expect(stillStaged.trim()).toBe(stagedOid.trim()); // untouched
  });

  it("takes file names literally when it unstages a file and when it shows its changes", async () => {
    // To Git, "b/[id].txt" is also a pattern, and "b/i.txt" matches it.
    const git = async (...args: string[]) => (await exec("git", args, { cwd: root })).stdout;
    const odd = "b/[id].txt", sibling = "b/i.txt";
    await mkdir(path.join(root, "b"));
    for (const file of [odd, sibling]) await writeFile(path.join(root, file), "base\n");
    await git("add", "-A");
    await git("commit", "-qm", "base");
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "t", "pre"), { largeFiles: [] });
    for (const file of [odd, sibling]) await writeFile(path.join(root, file), "changed\n");
    await git("add", "-A");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "t", "post"), { largeFiles: [] });

    expect(await turnPatch(root, pre!, post!, [odd])).not.toContain(sibling);
    const res = await applyTurnSpanReset(root, "c", [{ paths: [odd], preSnapshot: pre, postSnapshot: post }]);
    expect(res.applied).toMatchObject([{ path: odd, result: "restored" }]);
    expect(await git("status", "--porcelain")).toBe(`M  ${sibling}\n`);
  });

  it("span reset records a post-reset snapshot (undo's merge base)", async () => {
    await writeFile(path.join(root, "a.txt"), "before\n");
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "t", "pre"), { largeFiles: [] });
    await writeFile(path.join(root, "a.txt"), "agent\n");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "t", "post"), { largeFiles: [] });
    const res = await applyTurnSpanReset(root, "c", [
      { paths: ["a.txt"], preSnapshot: pre, postSnapshot: post },
    ]);
    expect(res.preResetSnapshot).toBeTruthy();
    expect(res.postResetSnapshot).toBeTruthy();
    // pre-reset snapshot holds the agent content (what undo restores)...
    expect(await blobOid(root, res.preResetSnapshot!, "a.txt")).not.toBe(
      await blobOid(root, res.postResetSnapshot!, "a.txt"),
    );
    // ...and the post-reset snapshot holds the tree the reset LEFT.
    expect(await blobOid(root, res.postResetSnapshot!, "a.txt")).toBe(
      await blobOid(root, pre!, "a.txt"),
    );
  });

  it("undo with a merge base preserves an edit made AFTER the reset (3-way)", async () => {
    await writeFile(path.join(root, "a.txt"), "l1\nl2\nl3\n");
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "t", "pre"), { largeFiles: [] });
    await writeFile(path.join(root, "a.txt"), "l1 agent\nl2\nl3\n");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "t", "post"), { largeFiles: [] });
    const res = await applyTurnSpanReset(root, "c", [
      { paths: ["a.txt"], preSnapshot: pre, postSnapshot: post },
    ]);
    expect(await read(root, "a.txt")).toBe("l1\nl2\nl3\n");
    // The user edits a DIFFERENT line between the reset and the undo.
    await writeFile(path.join(root, "a.txt"), "l1\nl2\nl3 user\n");

    const out = await undoTurnReset(
      root,
      res.preResetSnapshot!,
      ["a.txt"],
      res.postResetSnapshot,
    );
    expect(out[0].result).toBe("merged");
    // Agent line back AND the post-reset user edit kept.
    expect(await read(root, "a.txt")).toBe("l1 agent\nl2\nl3 user\n");
  });

  it("undo with a merge base CONFLICTS instead of clobbering an overlapping post-reset edit", async () => {
    await writeFile(path.join(root, "a.txt"), "l1\nl2\nl3\n");
    const pre = await snapshotWorkingTree(root, snapshotRef("c", "t", "pre"), { largeFiles: [] });
    await writeFile(path.join(root, "a.txt"), "l1 agent\nl2\nl3\n");
    const post = await snapshotWorkingTree(root, snapshotRef("c", "t", "post"), { largeFiles: [] });
    const res = await applyTurnSpanReset(root, "c", [
      { paths: ["a.txt"], preSnapshot: pre, postSnapshot: post },
    ]);
    // The user rewrites the SAME line the undo would bring back.
    await writeFile(path.join(root, "a.txt"), "l1 user\nl2\nl3\n");

    const out = await undoTurnReset(
      root,
      res.preResetSnapshot!,
      ["a.txt"],
      res.postResetSnapshot,
    );
    expect(out[0].result).toBe("conflict");
    // Disk untouched — the user's post-reset edit survives.
    expect(await read(root, "a.txt")).toBe("l1 user\nl2\nl3\n");
    // Legacy (no merge base) is the old blind restore — the documented fallback.
    const blind = await undoTurnReset(root, res.preResetSnapshot!, ["a.txt"]);
    expect(blind[0].result).toBe("restored");
    expect(await read(root, "a.txt")).toBe("l1 agent\nl2\nl3\n");
  });
});

describe("resolveTurnCommits", () => {
  it("keeps only commits that exist here, as full SHAs in the order printed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "zeros-turn-commits-"));
    try {
      await initRepo(root);
      await writeFile(path.join(root, "made.txt"), "made\n");
      await exec("git", ["add", "."], { cwd: root });
      await exec("git", ["commit", "-q", "-m", "made"], { cwd: root });
      const head = (await exec("git", ["rev-parse", "HEAD"], { cwd: root })).stdout.trim();
      const first = (await exec("git", ["rev-parse", "HEAD~1"], { cwd: root })).stdout.trim();
      const tree = (await exec("git", ["rev-parse", "HEAD^{tree}"], { cwd: root })).stdout.trim();
      expect(await resolveTurnCommits(root, [head.slice(0, 7), "1234567", first.slice(0, 9), head, tree.slice(0, 8), "--all"]))
        .toEqual([head, first]);
      expect(await resolveTurnCommits(root, [])).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
