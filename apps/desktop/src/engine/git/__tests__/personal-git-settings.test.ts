// What Zeros reads from Git, and does with it, is the same whatever a person set in their own Git configuration.

import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { blame, closeState, createWorkspace, diff, discardHunk, getWorkspace, log, setStateRootForTesting, showCommit, stageHunk } from "..";
import { runGit } from "../git-exec";
import { applyArchiveSnapshotOntoCurrent, turnPatch } from "../turns-git";

const run = promisify(execFile);
const ours = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
let home: string;

/** Raw Git with no personal settings, to prepare a repository. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, env: { ...process.env, HOME: "/nonexistent", XDG_CONFIG_HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test",
    GIT_AUTHOR_DATE: "2026-01-05T10:00:00Z", GIT_COMMITTER_DATE: "2026-01-05T10:00:00Z" } });
  return stdout.trim();
}

/** Sets the person's own configuration, as `git config --global` would. */
async function personal(settings: Record<string, string>): Promise<void> {
  const file = path.join(home, ".gitconfig");
  await writeFile(file, "");
  for (const [key, value] of Object.entries(settings)) await git(home, "config", "--file", file, key, value);
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "zeros-personal-git-"));
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, "xdg");
});
afterEach(async () => {
  for (const [key, value] of Object.entries(ours)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});

const numbered = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, index) => line(index)).join("\n") + "\n";

describe("what Zeros reads", () => {
  let root: string, first: string, signed: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "zeros-personal-read-"));
    const write = (name: string, text: string) => writeFile(path.join(root, name), text);
    const text = (changed: Record<number, string> = {}) => numbered(40, index => changed[index] ?? (index % 5 === 2 ? "" : `line ${index}`));
    const module = path.join(root, "module");
    await mkdir(path.join(root, "sub"));
    await git(root, "init", "-q", "-b", "main");
    for (const name of ["module", "untouched"]) {
      const folder = path.join(root, name);
      await git(root, "init", "-q", "-b", "main", folder);
      await writeFile(path.join(folder, "f"), "1\n");
      await git(folder, "add", ".");
      await git(folder, "commit", "-q", "-m", "module");
      // As `git submodule` arranges it: Zeros reads no other Git data in a checkout.
      await git(root, "config", "-f", ".gitmodules", `submodule.${name}.path`, name);
      await git(root, "config", "-f", ".gitmodules", `submodule.${name}.url`, `https://example.com/${name}.git`);
    }
    await write("a.txt", text());
    await write("old.txt", numbered(30, index => `old ${index}`));
    await write("staged.txt", numbered(30, index => `staged ${index}`));
    // Two at once, and changed as they move, so that Git has to compare each with each.
    const move = async (from: string, to: string, change: number) => {
      for (const name of ["p", "q"]) {
        if (from) await git(root, "mv", `${name}${from}.txt`, `${name}${to}.txt`);
        await write(`${name}${to}.txt`, numbered(30, index => index < change ? `${name} changed ${index}` : `${name} ${index}`));
      }
    };
    await move("", "1", 0);
    await write("sub/deep.txt", numbered(12, index => `deep ${index}`));
    await write("z.txt", "z\n");
    await git(root, "-c", "advice.addEmbeddedRepo=false", "add", ".");
    await git(root, "submodule", "--quiet", "absorbgitdirs");
    await git(root, "commit", "-q", "-m", "first");
    first = await git(root, "rev-parse", "HEAD");
    await rename(path.join(root, "old.txt"), path.join(root, "moved.txt"));
    await move("1", "2", 1);
    await write("a.txt", text({ 3: "changed 3", 12: "changed 12" }));
    await write("sub/deep.txt", numbered(12, index => index === 4 ? "deeper" : `deep ${index}`));
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "Größe ändern");
    // A signed commit, without the program that signs: only its header counts here.
    const [header, ...rest] = (await git(root, "cat-file", "commit", "HEAD")).split("\n\n");
    const object = path.join(root, ".git", "signed-commit");
    await writeFile(object, `${header}\ngpgsig -----BEGIN SSH SIGNATURE-----\n U1NIU0lH\n -----END SSH SIGNATURE-----\n\n${rest.join("\n\n")}\n`);
    signed = await git(root, "hash-object", "-t", "commit", "-w", object);
    await git(root, "reset", "-q", "--soft", signed);
    await write("z.txt", "stashed\n");
    await git(root, "stash", "push", "-q", "-m", "über", "--", "z.txt");
    await write("a.txt", text({ 3: "again", 8: "near", 12: "changed 12" }));
    await write("sub/deep.txt", numbered(12, index => index === 4 ? "deepest" : `deep ${index}`));
    await write("z.txt", "z\nzz\n");
    await git(root, "mv", "staged.txt", "renamed.txt");
    await move("2", "3", 2);
    await git(root, "add", "p3.txt", "q3.txt");
    await writeFile(path.join(module, "f"), "2\n");
    await git(module, "commit", "-q", "-a", "-m", "module again");
    await write("new.txt", "new\n");
    // One whose only change is a file that its own Git doesn't know: `status` names it, `diff` doesn't.
    await writeFile(path.join(root, "untouched", "new"), "new\n");
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  const reads: Array<[args: (from: string) => string[], folder?: string]> = [
    [() => ["diff", "-U3", "HEAD"]],
    [() => ["diff", "--cached"]],
    [from => ["diff", from, "HEAD"]],
    [() => ["diff", "--no-color", "HEAD"], "sub"],
    [from => ["diff", "--raw", "--numstat", "-z", from]],
    [from => ["diff", "--name-status", "-z", from, "HEAD"]],
    [() => ["diff", "--name-only", "-z", "HEAD"], "sub"],
    [from => ["diff", "--binary", "--full-index", from, "HEAD"]],
    [() => ["diff-tree", "--no-commit-id", "-p", "-U3", "-r", "HEAD"]],
    [() => ["show", "--format=%H", "HEAD"]],
    [from => ["show", "--format=", from]],
    [() => ["log", "-z", "--format=%H%x1f%B", "HEAD"]],
    [() => ["stash", "list", "--format=%H%x00%gs"]],
    [() => ["reflog", "show", "--format=%H%x09%s", "HEAD"]],
    [() => ["blame", "--incremental", "HEAD", "--", "a.txt"]],
    [() => ["status", "--porcelain=v1", "-z"]],
    [() => ["status", "--porcelain=v1", "-z", "-uall"]],
    [() => ["status", "--porcelain=v2", "-z", "-uall", "--branch"]],
  ];
  const everything = async (read = async (cwd: string, args: string[]) => (await runGit(cwd, args, { readOnly: true })).stdout) => {
    const found: Record<string, string> = {};
    for (const [args, folder = "."] of reads) {
      const list = args(first);
      found[`${folder}: ${list.join(" ")}`] = await read(path.join(root, folder), list);
    }
    return found;
  };

  const settings: Record<string, string> = {
    "diff.noprefix": "true", "diff.mnemonicPrefix": "true", "diff.srcPrefix": "x/", "diff.dstPrefix": "y/",
    "diff.relative": "true", "diff.submodule": "log", "diff.ignoreSubmodules": "all", "diff.orderFile": "~/order", "diff.renames": "false", "status.renames": "false",
    "diff.renameLimit": "1", "status.renameLimit": "1", "status.showUntrackedFiles": "no",
    "diff.context": "0", "diff.interHunkContext": "20", "diff.suppressBlankEmpty": "true",
    "color.ui": "always", "color.diff": "always",
    "log.showSignature": "true", "log.showRoot": "false", "i18n.logOutputEncoding": "ISO-8859-1", "i18n.commitEncoding": "ISO-8859-1", "status.showStash": "true",
  };

  it.each([...Object.entries(settings).map(([key, value]) => ({ name: `${key}=${value}`, set: { [key]: value } })), { name: "all of them at once", set: settings }])(
    "stays the same with $name", async ({ set }) => {
      await writeFile(path.join(home, "order"), "z.txt\nsub/*\n");
      await personal({});
      const plain = await everything();
      expect(plain["sub: diff --name-only -z HEAD"]).toContain("a.txt");
      expect(plain[".: diff -U3 HEAD"]).toContain("diff --git a/a.txt b/a.txt");
      expect(plain[".: diff -U3 HEAD"]).toContain("rename to q3.txt");
      expect(plain[".: diff -U3 HEAD"]).toContain("+Subproject commit ");
      expect(plain[".: status --porcelain=v1 -z"]).toContain("?? new.txt");
      await personal(set);
      expect(await everything()).toEqual(plain);
    });

  it("is what Git itself says without any settings", async () => {
    await personal({});
    const zeros = () => everything(async (cwd, args) => (await runGit(cwd, args, { readOnly: true })).stdout.trim());
    const itself = await everything((cwd, args) => git(cwd, ...args)), read = await zeros();
    expect(read[".: status --porcelain=v1 -z -uall"]).toContain(" M untouched");
    expect(read["sub: diff --name-only -z HEAD"]).not.toContain("untouched");
    // Before 2.31, `diff` too named a submodule for a file that the submodule doesn't track. Zeros reads the newer form from both.
    if (!itself["sub: diff --name-only -z HEAD"]!.includes("untouched")) return expect(read).toEqual(itself);
    await rm(path.join(root, "untouched", "new"));
    try {
      expect(await zeros()).toEqual(await everything((cwd, args) => git(cwd, ...args)));
    } finally {
      await writeFile(path.join(root, "untouched", "new"), "new\n");
    }
  });

  it("leaves the settings of a Git that a person or an agent runs alone", async () => {
    await personal({ "diff.noprefix": "true" });
    await everything();
    const { stdout } = await run("git", ["diff", "HEAD"], { cwd: root });
    expect(stdout).toContain("diff --git a.txt a.txt");
  });
});

describe("what Zeros does in a workspace", () => {
  let workdir: string, repoRoot: string, checkout: string, workspaceId: string;

  beforeEach(async () => {
    workdir = await mkdtemp(path.join(tmpdir(), "zeros-personal-workspace-"));
    repoRoot = path.join(workdir, "repo");
    setStateRootForTesting(path.join(workdir, "state"));
    await mkdir(repoRoot);
    await git(repoRoot, "init", "-q", "-b", "main");
    await git(repoRoot, "remote", "add", "origin", "https://example.com/test/settings.git");
    await writeFile(path.join(repoRoot, "a.txt"), "one\ntwo\nthree\n");
    await git(repoRoot, "add", ".");
    await git(repoRoot, "commit", "-q", "-m", "first");
    workspaceId = (await createWorkspace({ repoRoot })).workspaceId;
    checkout = getWorkspace(workspaceId).path;
  });
  afterEach(async () => {
    closeState();
    setStateRootForTesting(null);
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  });
  const text = (name = "a.txt") => readFile(path.join(checkout, name), "utf8");
  const changes = async () => (await diff({ workspaceId, rawPatch: true })).patch!;

  it.each([["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"]])("shows Changes, stages and discards a hunk with %s", async (key, value) => {
    await personal({ [key]: value });
    await writeFile(path.join(checkout, "a.txt"), "one\nTWO\nthree\n");
    const shown = await diff({ workspaceId, rawPatch: true });
    expect(shown.hunks.map(hunk => hunk.filePath)).toEqual(["a.txt"]);
    expect(shown.patch).toContain("diff --git a/a.txt b/a.txt\n");
    await stageHunk({ workspaceId, patch: shown.patch! });
    expect(await git(checkout, "show", ":a.txt")).toBe("one\nTWO\nthree");
    await discardHunk({ workspaceId, patch: shown.patch! });
    expect(await text()).toBe("one\ntwo\nthree\n");
  });

  it("brings the uncommitted work of an archived workspace back", async () => {
    await personal({ "diff.noprefix": "true" });
    const head = await git(checkout, "rev-parse", "HEAD");
    await writeFile(path.join(checkout, "a.txt"), "one\ntwo\nthree\nfour\n");
    const snapshot = await git(checkout, "stash", "create");
    await git(checkout, "reset", "-q", "--hard");
    expect(await applyArchiveSnapshotOntoCurrent(checkout, snapshot, head)).toBe("applied");
    expect(await text()).toBe("one\ntwo\nthree\nfour\n");
  });

  it("shows a turn's changes to a file with a letter outside English", async () => {
    await writeFile(path.join(checkout, "über.txt"), "a\n");
    await git(checkout, "add", ".");
    const before = await git(checkout, "stash", "create");
    await writeFile(path.join(checkout, "über.txt"), "b\n");
    const after = await git(checkout, "stash", "create");
    expect(await turnPatch(checkout, before, after, ["über.txt"])).toContain("diff --git a/über.txt b/über.txt\n");
  });

  it.each(["fix", "error"])("stages exactly the lines shown with apply.whitespace=%s", async value => {
    await personal({ "apply.whitespace": value });
    await writeFile(path.join(checkout, "a.txt"), "one\ntwo   \nthree\n");
    await stageHunk({ workspaceId, patch: await changes() });
    expect(await git(checkout, "show", ":a.txt")).toBe("one\ntwo   \nthree");
  });

  it("discards no older piece over a line whose indentation changed since", async () => {
    await personal({ "apply.ignoreWhitespace": "change" });
    await writeFile(path.join(checkout, "a.txt"), "one\n  TWO\nthree\n");
    const patch = await changes(), newer = "one\n\tTWO\nthree\n";
    await writeFile(path.join(checkout, "a.txt"), newer);
    await expect(discardHunk({ workspaceId, patch })).rejects.toThrow();
    expect(await text()).toBe(newer);
  });

  it("names who changed a line when the person's list of commits to skip isn't in this repository", async () => {
    const first = await git(checkout, "rev-parse", "HEAD");
    await personal({ "blame.ignoreRevsFile": ".git-blame-ignore-revs" });
    expect((await blame(workspaceId, "a.txt")).ranges).toEqual([{ sha: first, start: 1, count: 3 }]);
  });

  it("still skips the commits of a list that is there", async () => {
    const first = await git(checkout, "rev-parse", "HEAD");
    await writeFile(path.join(checkout, "a.txt"), "one\n  two\nthree\n");
    await git(checkout, "commit", "-q", "-a", "-m", "indent");
    await writeFile(path.join(checkout, ".git-blame-ignore-revs"), `${await git(checkout, "rev-parse", "HEAD")}\n`);
    await personal({ "blame.ignoreRevsFile": ".git-blame-ignore-revs" });
    expect(new Set((await blame(workspaceId, "a.txt")).ranges.map(range => range.sha))).toEqual(new Set([first]));
  });

  it("merges with the person's own settings", async () => {
    await writeFile(path.join(checkout, "long.txt"), numbered(30, index => `line ${index}`));
    await git(checkout, "add", ".");
    await git(checkout, "commit", "-q", "-m", "long");
    await git(checkout, "branch", "theirs");
    await appendFile(path.join(checkout, "long.txt"), "more\n");
    await git(checkout, "commit", "-q", "-a", "-m", "more");
    const branch = await git(checkout, "branch", "--show-current");
    await git(checkout, "switch", "-q", "theirs");
    await git(checkout, "mv", "long.txt", "moved.txt");
    await git(checkout, "commit", "-q", "-m", "move");
    await git(checkout, "switch", "-q", branch);
    const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
    const merge = () => runGit(checkout, ["merge", "--no-edit", "theirs"], { env, treatAsExpected: ["conflict"] });
    await personal({ "diff.renames": "false" });
    expect((await merge()).expectedError).toBe("conflict");
    await git(checkout, "merge", "--abort");
    await personal({});
    expect((await merge()).expectedError).toBeUndefined();
  });

  it("shows the files of the first commit", async () => {
    const [commit] = (await log({ workspaceId })).slice(-1);
    const shown = await showCommit(workspaceId, commit!.sha);
    expect(commit!.parents).toEqual([]);
    expect(shown.files).toEqual([{ path: "a.txt", status: "added" }]);
    expect(shown.patch).toContain("+two");
  });

  it("doesn't show the oldest commit of a shallow clone as one that added every file", async () => {
    await git(checkout, "commit", "-q", "--allow-empty", "-m", "second");
    const head = await git(checkout, "rev-parse", "HEAD");
    await writeFile(path.join(repoRoot, ".git", "shallow"), `${head}\n`);
    expect((await log({ workspaceId })).map(commit => commit.sha)).toEqual([head]);
    expect(await showCommit(workspaceId, head)).toEqual({ files: [], patch: "" });
  });
});
