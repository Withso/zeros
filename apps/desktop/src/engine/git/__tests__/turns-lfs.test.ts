// Snapshots, Reset and Undo in a repository that keeps its pictures in Git LFS.
import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBlobImage } from "../blob-image";
import { closeGitCredentialBrokerForTesting } from "../credential-broker";
import { runGitRead } from "../git-exec";
import { fetchLfsFiles, lfsFilesSettled } from "../lfs-files";
import { applyTurnReset, snapshotWorkingTree, undoTurnReset } from "../turns-git";
import { hasGitLfs, lfsRepository, lfsServer, picture, sleep } from "./lfs-server";

describe.skipIf(!hasGitLfs)("turns in a repository with Git LFS", () => {
  let server: Awaited<ReturnType<typeof lfsServer>>, at: Awaited<ReturnType<typeof lfsRepository>>, root: string;
  const own = picture(), other = picture(), next = picture();
  beforeEach(async () => {
    server = await lfsServer();
    at = await lfsRepository(server.url, { ".gitattributes": "*.png filter=lfs diff=lfs merge=lfs -text\n*.csv filter=lfs diff=lfs merge=lfs\n" });
    root = at.ours;
    vi.stubEnv("HOME", at.home);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(at.home, "xdg"));
    await at.publish({ "own.png": own, "other.png": other, "table.csv": "a\nb\nc\nd\ne\n" });
    await at.git(root, "pull", "-q");
  });
  afterEach(async () => {
    await lfsFilesSettled(root);
    await closeGitCredentialBrokerForTesting();
    vi.unstubAllEnvs(); await server.close(); await at.remove();
  });
  let count = 0;
  const snapshot = async () => (await snapshotWorkingTree(root, `refs/zeros/turns/chat/t${count += 1}__pre`, { largeFiles: [] }))!;
  /** How Zeros saved a turn before: every picture whole. */
  const wholeSnapshot = async () => {
    const index = path.join(at.folder, "whole-index");
    const env = { ...at.env, GIT_INDEX_FILE: index };
    const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: root, env })).stdout.trim();
    await git("read-tree", "HEAD");
    await git("add", "-A");
    const commit = await git("commit-tree", await git("write-tree"), "-m", "zeros turn snapshot");
    await rm(index);
    return commit;
  };
  const file = (name: string) => readFile(path.join(root, name));
  const stored = (commit: string, name: string) => at.git(root, "cat-file", "-s", `${commit}:${name}`).then(Number);
  const listed = async () => (await runGitRead(root, ["status", "--porcelain"])).stdout;
  /** What the engine does after every operation that wrote files. */
  const arrive = async (since: number) => { fetchLfsFiles(root, { since }); await lfsFilesSettled(root); };

  it("saves only what changed, also when pictures arrive meanwhile", async () => {
    const before = await snapshot();
    await arrive(0);
    expect((await file("own.png")).equals(own)).toBe(true);
    const after = await snapshot();
    expect(await at.git(root, "diff", "--name-only", before, after)).toBe("");
    // Saved from the same cache.
    await writeFile(path.join(root, "own.png"), next);
    expect(await stored(await snapshot(), "own.png")).toBe(next.length);
    await writeFile(path.join(root, "other.png"), next);
    await at.git(root, "checkout", "-q", "own.png");
    const mixed = await snapshot();
    expect(await stored(mixed, "own.png")).toBeLessThan(200);
    expect(await stored(mixed, "other.png")).toBe(next.length);
  }, 30_000);

  it.each([
    ["now", () => snapshot(), () => snapshot()],
    ["before", () => wholeSnapshot(), () => wholeSnapshot()],
    ["before and now", () => wholeSnapshot(), () => snapshot()],
  ])("resets and undoes a picture of a turn that was saved %s", async (_, savePre, savePost) => {
    await arrive(0);
    const pre = await savePre();
    await writeFile(path.join(root, "own.png"), next);
    const post = await savePost();
    let since = Date.now();
    const reset = await applyTurnReset(root, "chat", ["own.png"], pre, post);
    expect(reset).toMatchObject({ applied: [{ path: "own.png", result: "restored" }], conflicts: [], skipped: [] });
    await arrive(since);
    expect((await file("own.png")).equals(own)).toBe(true);
    expect(await listed()).toBe("");
    since = Date.now();
    expect(await undoTurnReset(root, reset.preResetSnapshot!, ["own.png"], reset.postResetSnapshot)).toEqual([{ path: "own.png", result: "restored" }]);
    await arrive(since);
    expect((await file("own.png")).equals(next)).toBe(true);
    expect((await file("other.png")).equals(other)).toBe(true);
    expect(await listed()).toBe(" M own.png\n");
  }, 30_000);

  it("resets a picture that the turn committed, and stages no whole picture for an older turn", async () => {
    await arrive(0);
    const [pre, wholePre] = [await snapshot(), await wholeSnapshot()], index = () => at.git(root, "cat-file", "-s", ":own.png").then(Number);
    await writeFile(path.join(root, "own.png"), next);
    // Written in the same second as Git's list, it would look changed to a Git without filters.
    await sleep(1_100);
    await at.git(root, ...at.lfs, "commit", "-qam", "new picture");
    const [post, wholePost] = [await snapshot(), await wholeSnapshot()], committed = await at.git(root, "rev-parse", ":own.png");
    expect(await stored(post, "own.png")).toBeLessThan(200);
    let since = Date.now();
    const reset = await applyTurnReset(root, "chat", ["own.png"], wholePre, wholePost);
    expect(reset.applied).toEqual([{ path: "own.png", result: "restored" }]);
    expect((await file("own.png")).equals(own)).toBe(true);
    expect(await index()).toBeLessThan(200);
    await undoTurnReset(root, reset.preResetSnapshot!, ["own.png"], reset.postResetSnapshot);
    await arrive(since);
    expect((await file("own.png")).equals(next)).toBe(true);
    expect(await listed()).toBe("");
    since = Date.now();
    await applyTurnReset(root, "chat", ["own.png"], pre, post);
    await arrive(since);
    expect((await file("own.png")).equals(own)).toBe(true);
    expect(await at.git(root, "rev-parse", ":own.png")).not.toBe(committed);
    expect(await listed()).toBe("M  own.png\n");
  }, 30_000);

  it("keeps later edits in a text file, and touches nothing when an earlier version isn't here", async () => {
    await arrive(0);
    const pre = await snapshot();
    await writeFile(path.join(root, "table.csv"), "a\nb\nc\nd\nturn\n");
    const post = await snapshot();
    await writeFile(path.join(root, "table.csv"), "person\nb\nc\nd\nturn\n");
    expect((await applyTurnReset(root, "chat", ["table.csv"], pre, post)).applied).toEqual([{ path: "table.csv", result: "merged" }]);
    expect(await file("table.csv").then(String)).toBe("person\nb\nc\nd\ne\n");
    await writeFile(path.join(root, "table.csv"), "person\nb\nc\nd\nturn\n");
    await rm(path.join(root, ".git", "lfs", "objects"), { recursive: true });
    expect((await applyTurnReset(root, "chat", ["table.csv"], pre, post)).conflicts).toMatchObject([{ path: "table.csv" }]);
    expect(await file("table.csv").then(String)).toBe("person\nb\nc\nd\nturn\n");
  }, 30_000);

  it("merges no text file that isn't UTF-8, also when only its real content says so", async () => {
    const windows1252 = (text: string) => Buffer.from(text, "latin1"), later = Buffer.from("person\nb\nturn\n");
    await arrive(0);
    await writeFile(path.join(root, "table.csv"), windows1252("caf\u00e9\nb\nc\n"));
    await at.git(root, ...at.lfs, "commit", "-qam", "older encoding");
    const pre = await snapshot();
    expect(await stored(pre, "table.csv")).toBeLessThan(200);
    await writeFile(path.join(root, "table.csv"), "cafe\nb\nturn\n");
    const post = await snapshot();
    await writeFile(path.join(root, "table.csv"), later);
    expect(await applyTurnReset(root, "chat", ["table.csv"], pre, post))
      .toMatchObject({ applied: [], conflicts: [{ path: "table.csv", reason: "binary or unreadable; not auto-merged" }] });
    expect((await file("table.csv")).equals(later)).toBe(true);
  }, 30_000);

  it("shows the earlier picture of a turn", async () => {
    await arrive(0);
    const blob = await at.git(root, "rev-parse", `${await snapshot()}:own.png`), shown = async () => (await readBlobImage(root, "own.png", blob)).dataUrl;
    expect(await shown()).toBe(`data:image/png;base64,${own.toString("base64")}`);
    await rm(path.join(root, ".git", "lfs", "objects"), { recursive: true });
    expect(await shown()).toMatch(/^data:image\/png;base64,dmVyc2lvbiB/);
  }, 30_000);
});
