import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as commands from "../git-exec";
import { upsertRepoByRoot } from "../../db/projects";
import { clean, closeState, discardFiles, setStateRootForTesting, status, unstagePaths } from "..";
import { discardPath } from "../../../renderer/shell/workbench/tabs/discard-file";

const forget = vi.hoisted(() => vi.fn(() => true));
vi.mock("../../../renderer/shell/workbench/tabs/code-editor/draft-journal", () => ({
  editorDraftStamp: () => 42, forgetEditorDraft: forget,
}));
vi.mock("@/renderer/platform/git", () => ({
  gitStatus: status, gitDiscard: discardFiles, gitUnstage: unstagePaths,
  gitClean: (args: Parameters<typeof discardFiles>[0]) => clean({ ...args, confirm: true }),
}));

let dir: string, root: string;
const file = (name: string) => join(root, name);
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const write = (name: string, body = "keep\n") => writeFileSync(file(name), body);
const discard = (...paths: string[]) => discardFiles({ workspaceId: root, paths });

beforeEach(() => {
  forget.mockClear();
  dir = mkdtempSync(join(tmpdir(), "file-discard-"));
  root = join(dir, "repo");
  mkdirSync(root);
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture");
  setStateRootForTesting(join(dir, "state"));
  upsertRepoByRoot({ repoRoot: root, repoSlug: "repo" });
});

afterEach(() => {
  vi.restoreAllMocks();
  closeState();
  setStateRootForTesting(null);
  rmSync(dir, { recursive: true, force: true });
});

function seed() {
  mkdirSync(file("d"));
  for (const name of ["d/b", "a", "old", "selected"]) write(name, name + "\n");
  git("add", ".");
  git("commit", "-qm", "base");
  write("selected", "also selected\n");
}

function snapshot() {
  function entries(folder: string): unknown[] {
    return readdirSync(folder, { withFileTypes: true }).filter(e => e.name !== ".git").map(e => {
      const path = join(folder, e.name);
      return [e.name, e.isDirectory() ? entries(path) : e.isSymbolicLink() ? readlinkSync(path) : readFileSync(path)];
    });
  }
  return { disk: entries(root), index: readFileSync(file(".git/index")) };
}

async function refused(action: () => Promise<unknown>) {
  const before = snapshot();
  const result = await action().catch(error => error);
  expect.soft(snapshot()).toEqual(before);
  expect(result).toMatchObject({ code: "GIT_STATE_CHANGED", message: "Discarding could delete other files." });
  expect(forget).not.toHaveBeenCalled();
}

it.each(["untracked", "staged", "ignored", "index only"])("protects a child (%s)", async kind => {
  seed();
  rmSync(file("a"));
  mkdirSync(file("a"));
  write("a/new");
  if (kind === "ignored") write(".git/info/exclude", "/a/new\n");
  if (kind === "staged" || kind === "index only") git("add", "a/new");
  if (kind === "index only") rmSync(file("a"), { recursive: true });
  await refused(() => discard("selected", "a"));
});

it.each(["file", "ignored", "folder", "hard link"])("protects a reused rename source (%s)", async kind => {
  seed();
  git("mv", "old", "new");
  if (kind === "folder") mkdirSync(file("old"));
  if (kind === "hard link") linkSync(file("new"), file("old"));
  else write(kind === "folder" ? "old/child" : "old");
  if (kind === "ignored") write(".git/info/exclude", "/old\n");
  await refused(() => discard("selected", "old", "new"));
  await refused(() => discard("old"));
});

it.each(["untracked", "ignored", "staged", "index only", "symlink"])("protects a parent (%s)", async kind => {
  seed();
  rmSync(file("d"), { recursive: true });
  if (kind === "symlink") symlinkSync(dir, file("d"));
  else write("d");
  if (kind === "ignored") write(".git/info/exclude", "/d\n");
  if (kind === "staged" || kind === "index only") git("add", "d");
  if (kind === "index only") rmSync(file("d"));
  await refused(() => discard("selected", "d/b"));
});

it.each([true, undefined])("keeps a staged addition and draft when a folder replaces it (expectedNew %s)", async expectedNew => {
  seed();
  write("n");
  git("add", "n");
  rmSync(file("n"));
  mkdirSync(file("n"));
  write("n/x");
  await refused(() => discardPath(root, "n", { cwd: root, expectedNew }));
});

it("checks all clean paths before deleting any file", async () => {
  seed();
  write("first");
  mkdirSync(file("folder"));
  write("folder/file");
  await refused(() => clean({ workspaceId: root, paths: ["first", "folder"], confirm: true }));
});

it.each(["staged", "unstaged", "both", "deleted", "recreated"])("reverts a %s change", async kind => {
  seed();
  if (kind === "deleted" || kind === "recreated") git("rm", "a");
  else {
    write("a");
    if (kind !== "unstaged") git("add", "a");
  }
  if (kind === "both" || kind === "recreated") write("a", "later");
  await discard("a");
  expect(readFileSync(file("a"), "utf8")).toBe("a\n");
  expect(git("show", ":a")).toBe("a\n");
});

it.each([true, false])("restores a rename with later edits %s", async edited => {
  seed();
  git("mv", "old", "new");
  if (edited) write("new", "later");
  await discard("old", "new");
  expect(readFileSync(file("old"), "utf8")).toBe("old\n");
  expect(existsSync(file("new"))).toBe(false);
  expect(git("diff", "--cached")).toBe("");
});

it("removes literal names before the first commit and leaves other changes alone", async () => {
  const names = ["a b", ":name", "*", "-name", "two\nlines"];
  for (const name of [...names, "untouched"]) write(name);
  git("add", ".");
  await discard(...names);
  expect(git("ls-files")).toBe("untouched\n");
  for (const name of names) write(name);
  await clean({ workspaceId: root, paths: names, confirm: true });
  expect(readdirSync(root).sort()).toEqual([".git", "untouched"]);
});

it("discards a link itself without touching its target", async () => {
  seed();
  rmSync(file("a"));
  symlinkSync(dir, file("a"));
  await discard("a");
  expect(readFileSync(file("a"), "utf8")).toBe("a\n");
  symlinkSync(dir, file("link"));
  await clean({ workspaceId: root, paths: ["link"], confirm: true });
  expect(readdirSync(root)).not.toContain("link");
});

it.each([true, false])("discards a submodule pointer (staged %s) without changing its checkout", async staged => {
  seed();
  const first = git("rev-parse", "HEAD").trim();
  git("update-index", "--add", "--cacheinfo", "160000", first, "module");
  git("commit", "-qm", "submodule");
  git("clone", "-q", ".", "module");
  write("module/keep");
  if (staged) git("add", "module");
  await discard("module");
  expect(git("rev-parse", ":module").trim()).toBe(first);
  expect(readFileSync(file("module/keep"), "utf8")).toBe("keep\n");
});

it.runIf(process.platform === "darwin").each([["File.ts", "file.ts"], ["café", "cafe\u0301"]])(
  "discards a Mac alias rename from %s to %s", async (old, next) => {
    git("config", "core.precomposeunicode", "false");
    write(old, "original");
    git("add", "--", old);
    git("commit", "-qm", "base");
    git("mv", old, "temp");
    git("mv", "temp", next);
    expect(existsSync(file(old))).toBe(true);
    expect(git("ls-files", "-z")).toBe(next + "\0");
    write(next, "later");
    await discard(old, next);
    expect(readFileSync(file(old), "utf8")).toBe("original");
    expect(git("ls-files", "-z")).toBe(old + "\0");
  },
);

it("limits ordinary discard reads to the selection among many staged changes", async () => {
  seed();
  for (let i = 0; i < 500; i++) write("other-" + i);
  git("add", ".");
  const reads = vi.spyOn(commands, "runGitRead");
  await discard("selected");
  expect(readFileSync(file("selected"), "utf8")).toBe("selected\n");
  expect(reads).toHaveBeenCalled();
  for (const [, args] of reads.mock.calls) {
    if (args[0] !== "rev-parse") expect(args).toContain(":(literal)selected");
  }
  expect(git("diff", "--cached", "--name-only", "-z").split("\0")).toHaveLength(501);
});

it.each(["added", "intent to add"])("removes a confirmed new file before the first commit (%s)", async kind => {
  write("n");
  git("add", ...(kind === "added" ? [] : ["-N"]), "n");
  write("n", "later");
  await expect(discardPath(root, "n", { cwd: root, expectedNew: true })).resolves.toBe("removed");
  expect(existsSync(file("n"))).toBe(false);
  expect(git("ls-files")).toBe("");
});

it("refuses a missing directory path that would restore unselected children from HEAD", async () => {
  seed();
  git("rm", "-r", "d");
  await refused(() => discard("selected", "d"));
});

it("removes a newly staged submodule pointer without touching the checkout", async () => {
  seed();
  git("clone", "-q", ".", "module");
  write("module/keep");
  git("update-index", "--add", "--cacheinfo", "160000", git("rev-parse", "HEAD").trim(), "module");
  await discard("module");
  expect(git("ls-files", "--", "module")).toBe("");
  expect(readFileSync(file("module/keep"), "utf8")).toBe("keep\n");
});
