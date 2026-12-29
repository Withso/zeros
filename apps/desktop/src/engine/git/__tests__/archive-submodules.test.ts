import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { archiveWorkspace, changeCounts, closeState, createWorkspace, setStateRootForTesting, status } from "..";
import { removalChangeCount } from "../diff";
import { opSettingsWrite } from "../../settings/ops";
import * as files from "../files-to-copy";
import * as listings from "../nested-repositories";
import { ArchiveInspection } from "../archive-loss";
import { checkWorkspaceArchive, getWorkspace } from "../worktree";
import { getWorkspaceLifecycle, updateWorkspace } from "../state";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
let root: string, repoRoot: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-archive-submodules-")));
  repoRoot = path.join(root, "repo");
  setStateRootForTesting(path.join(root, "state"));
  for (const name of ["library", "repo"]) {
    mkdirSync(path.join(root, name));
    git(path.join(root, name), "init", "-q", "-b", "main");
    writeFileSync(path.join(root, name, "file"), "one\n");
    git(path.join(root, name), "add", "file");
    if (name === "repo") git(repoRoot, "submodule", "--quiet", "add", path.join(root, "library"), "sub");
    git(path.join(root, name), "commit", "-q", "-m", "first");
  }
  git(root, "init", "-q", "--bare", "-b", "main", "remote.git");
  git(repoRoot, "remote", "add", "origin", path.join(root, "remote.git"));
  git(repoRoot, "push", "-q", "-u", "origin", "main");
  git(repoRoot, "remote", "set-head", "origin", "main");
  opSettingsWrite("repo-local", { git: { archive_on_merge: true } }, repoRoot);
});
afterEach(() => { vi.unstubAllEnvs(); closeState(); setStateRootForTesting(null); rmSync(root, { recursive: true, force: true }); });

// Local workspaces, and so archiving, exist only on macOS and Linux.
const local = it.skipIf(process.platform === "win32");

function withOwnData(folder: string, sub: string) {
  const data = git(sub, "rev-parse", "--absolute-git-dir");
  rmSync(path.join(sub, ".git"));
  cpSync(data, path.join(sub, ".git"), { recursive: true });
  git(folder, "config", "--file", path.join(sub, ".git", "config"), "--unset", "core.worktree");
}

local("counts a new file inside a submodule for repository removal on a fresh read", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  git(folder, "submodule", "--quiet", "update", "--init");
  const ws = getWorkspace(workspaceId);
  writeFileSync(path.join(folder, "sub/.gitignore"), "*.tmp\n");
  git(path.join(folder, "sub"), "add", ".gitignore");
  git(path.join(folder, "sub"), "commit", "-q", "-m", "ignore");
  git(folder, "add", "sub");
  git(folder, "commit", "-q", "-m", "update");
  writeFileSync(path.join(folder, "sub/ignored.tmp"), "ignored");
  expect(await removalChangeCount(ws)).toBe(0);
  writeFileSync(path.join(folder, "sub/new"), "new");
  expect(await removalChangeCount(ws)).toBe(1);
});

local.each(["fetched", "not fetched", "with Git data of its own"])("shows a submodule's changes, and after a merge archives none that may hold unsaved work: %s", async kind => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  const sub = path.join(folder, "sub"), fetched = kind !== "not fetched", own = kind === "with Git data of its own";
  if (fetched) git(folder, "submodule", "--quiet", "update", "--init");
  if (own) withOwnData(folder, sub);
  updateWorkspace(workspaceId, { prNumber: 41, prState: "merged" });
  const archive = () => archiveWorkspace({ workspaceId, stashUncommitted: true, archiveInUse: () => false,
    mergedPullRequest: { number: 41, head: git(folder, "rev-parse", "HEAD") } });
  const shown = async () => [(await status(workspaceId)).unstaged, (await changeCounts(workspaceId)).unstaged];
  expect(await shown()).toEqual([[], 0]);
  if (fetched) {
    writeFileSync(path.join(sub, "file"), "unsaved work\n");
    // Counts asked for within 250 ms share one reading.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await shown()).toEqual(own ? [[], 0] : [[{ path: "sub", status: "modified" }], 1]);
    await expect(archive()).rejects.toThrow("unpublished or uncommitted changes");
    expect(readFileSync(path.join(sub, "file"), "utf8")).toBe("unsaved work\n");
    git(sub, "checkout", "-q", "file");
  }
  if (own) await expect(archive()).rejects.toThrow("unpublished or uncommitted changes");
  else {
    await archive();
    expect(existsSync(folder)).toBe(false);
  }
});

local.each(["fetched", "with Git data of its own", "whose Git hides new files", "with a person's Git that hides new files"])("asks before an archive by hand loses unsaved work: %s", async kind => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot }), sub = path.join(folder, "sub");
  git(folder, "submodule", "--quiet", "update", "--init");
  if (kind === "with Git data of its own") withOwnData(folder, sub);
  if (kind === "whose Git hides new files") git(sub, "config", "status.showUntrackedFiles", "no");
  if (kind.startsWith("with a person's Git")) {
    vi.stubEnv("HOME", root);
    vi.stubEnv("XDG_CONFIG_HOME", path.join(root, "xdg"));
    writeFileSync(path.join(root, ".gitconfig"), "[status]\n\tshowUntrackedFiles = no\n");
  }
  const archive = (confirmedSubmodules?: string[]) => archiveWorkspace({ workspaceId, stashUncommitted: true, confirmedSubmodules });
  writeFileSync(path.join(sub, "unsaved"), "work\n");
  await expect(archive()).rejects.toMatchObject({ context: { unsavedSubmodules: ["sub"] } });
  await expect(archive(["other"])).rejects.toMatchObject({ context: { unsavedSubmodules: ["sub"] } });
  expect(readFileSync(path.join(sub, "unsaved"), "utf8")).toBe("work\n");
  await archive(["sub"]);
  expect(existsSync(folder)).toBe(false);
});

local("asks before anything in the workspace is stopped", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot }), did: string[] = [];
  git(folder, "submodule", "--quiet", "update", "--init");
  writeFileSync(path.join(folder, "sub", "file"), "unsaved work\n");
  const archive = (confirmedSubmodules?: string[]) => archiveWorkspace({ workspaceId, stashUncommitted: true, confirmedSubmodules }, async mode => { did.push(mode); });
  await expect(archive()).rejects.toMatchObject({ context: { unsavedSubmodules: ["sub"] } });
  expect(did).toEqual([]);
  await archive(["sub"]);
  expect(did[0]).toBe("stop-processes");
});

local.each(["moved", "in a conflict"])("asks for the files of a submodule that is %s", async how => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot }), sub = path.join(folder, "sub"), start = git(folder, "rev-parse", "HEAD");
  git(folder, "submodule", "--quiet", "update", "--init");
  if (how === "moved") git(folder, "mv", "sub", "lib");
  else {
    // Two commits that are on the submodule's remote, each named by one side of a merge.
    for (const side of ["one", "two"]) {
      git(sub, "commit", "-q", "--allow-empty", "-m", side);
      git(sub, "push", "-q", "origin", `HEAD:refs/heads/${side}`);
      git(folder, "update-index", "--cacheinfo", `160000,${git(sub, "rev-parse", "HEAD")},sub`);
      if (side === "one") { git(folder, "tag", "side", git(folder, "commit-tree", git(folder, "write-tree"), "-p", start, "-m", side)); git(sub, "checkout", "-q", "HEAD~1"); }
      else git(folder, "commit", "-q", "-m", side);
    }
    expect(() => git(folder, "merge", "-q", "side")).toThrow();
  }
  const name = how === "moved" ? "lib" : "sub";
  writeFileSync(path.join(folder, name, "file"), "unsaved work\n");
  await expect(archiveWorkspace({ workspaceId, stashUncommitted: true })).rejects.toMatchObject({ context: { unsavedSubmodules: [name] } });
  expect(readFileSync(path.join(folder, name, "file"), "utf8")).toBe("unsaved work\n");
});

local("archives by hand without a question when a submodule holds nothing unsaved", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  git(folder, "submodule", "--quiet", "update", "--init");
  writeFileSync(path.join(folder, "own"), "kept in the archive\n");
  await archiveWorkspace({ workspaceId, stashUncommitted: true });
  expect(existsSync(folder)).toBe(false);
});

local("asks by hand, and refuses after a merge, when a commit exists only in the submodule", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot }), sub = path.join(folder, "sub");
  git(folder, "submodule", "--quiet", "update", "--init");
  git(sub, "commit", "-q", "--allow-empty", "-m", "only here");
  git(folder, "add", "sub");
  git(folder, "commit", "-q", "-m", "names it");
  expect((await status(workspaceId)).unstaged).toEqual([]);
  updateWorkspace(workspaceId, { prNumber: 41, prState: "merged" });
  await expect(archiveWorkspace({ workspaceId, stashUncommitted: true, archiveInUse: () => false,
    mergedPullRequest: { number: 41, head: git(folder, "rev-parse", "HEAD") } })).rejects.toThrow("unpublished or uncommitted changes");
  await expect(archiveWorkspace({ workspaceId, stashUncommitted: true })).rejects.toMatchObject({ context: { unsavedSubmodules: ["sub"] } });
  expect(existsSync(folder)).toBe(true);
  await archiveWorkspace({ workspaceId, stashUncommitted: true, confirmedSubmodules: ["sub"] });
  expect(existsSync(folder)).toBe(false);
});

local.each([false, true])("asks once about a clone's files and private commits (ignored: %s)", async ignored => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  const backend = path.join(folder, "backend");
  if (ignored) writeFileSync(path.join(repoRoot, ".git/info/exclude"), "backend/\n");
  git(folder, "clone", "-q", path.join(root, "library"), "backend");
  git(backend, "commit", "--allow-empty", "-qm", "private");
  writeFileSync(path.join(backend, "file"), "ours");
  const archive = () => archiveWorkspace({ stashUncommitted: true, workspaceId });
  const refusal = { context: { unsavedSubmodules: ["backend"], archiveLoss: { files: 1, commits: 1 } } };
  await expect(archive()).rejects.toMatchObject(refusal);
  updateWorkspace(workspaceId, { prNumber: 41, prState: "merged" });
  await expect(archiveWorkspace({ stashUncommitted: true, workspaceId, archiveInUse: () => false, mergedPullRequest: {
    number: 41, head: git(folder, "rev-parse", "HEAD"),
  } })).rejects.toThrow("unpublished or uncommitted changes");
  git(backend, "push", "-q", "origin", "HEAD:published");
  git(backend, "restore", "file");
  await archive();
  expect(existsSync(folder)).toBe(false);
});

local("keeps a linked worktree's commits in its outside repository and asks about files", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  const inner = path.join(folder, ".claude/worktrees/agent");
  git(repoRoot, "worktree", "add", "-q", "-b", "helper", inner);
  git(inner, "commit", "--allow-empty", "-qm", "safe");
  writeFileSync(path.join(inner, "new"), "work");
  await expect(archiveWorkspace({ stashUncommitted: true, workspaceId })).rejects.toMatchObject({
    context: { unsavedSubmodules: [".claude/worktrees/agent"], archiveLoss: { files: 1, commits: 0 } },
  });
  rmSync(path.join(inner, "new"));
  await archiveWorkspace({ stashUncommitted: true, workspaceId });
  expect(git(repoRoot, "log", "-1", "--format=%s", "helper")).toBe("safe");
});

local("combines an unborn repository and a dirty submodule and preserves siblings", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  git(folder, "submodule", "--quiet", "update", "--init");
  writeFileSync(path.join(folder, "sub/file"), "work");
  git(folder, "init", "-q", "backend");
  writeFileSync(path.join(folder, "backend/file"), "mine");
  writeFileSync(path.join(folder, "sibling"), "kept");
  const names = ["backend", "sub"];
  await expect(archiveWorkspace({ stashUncommitted: true, workspaceId })).rejects.toMatchObject({
    context: { unsavedSubmodules: names, archiveLoss: { files: 2, commits: 0 } },
  });
  const result = await archiveWorkspace({ stashUncommitted: true, workspaceId, confirmedSubmodules: names });
  expect(git(repoRoot, "show", result.archiveSnapshot + ":sibling")).toBe("kept");
});

local("warns about local stashes, and commits pushed only inside the workspace", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  git(folder, "clone", "-q", path.join(root, "library"), "source");
  git(folder, "clone", "-q", path.join(folder, "source"), "client");
  writeFileSync(path.join(folder, "source/file"), "stash");
  git(path.join(folder, "source"), "add", "file");
  const src = path.join(folder, "source");
  git(src, "update-ref", "refs/stash", git(src, "commit-tree", git(src, "write-tree"), "-p", "HEAD", "-m", "saved"));
  git(src, "restore", "--staged", "--worktree", "file");
  await expect(archiveWorkspace({ stashUncommitted: true, workspaceId })).rejects.toMatchObject({
    context: { unsavedSubmodules: ["client", "source"] },
  });
});

local("asks once before omitting unreadable files and keeps readable files beside them", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  const names = ["report.txt", "staged.txt"];
  for (const name of [...names, "kept"]) writeFileSync(path.join(folder, name), name);
  git(folder, "add", "staged.txt");
  for (const name of names) chmodSync(path.join(folder, name), 0);
  const args = { workspaceId, stashUncommitted: true };
  await expect(archiveWorkspace(args)).rejects.toMatchObject({
    context: { unsavedSubmodules: names, archiveLoss: { unreadable: 2, unchecked: 0 } },
  });
  const result = await archiveWorkspace({ ...args, confirmedSubmodules: names });
  expect(git(repoRoot, "show", result.archiveSnapshot + ":kept")).toBe("kept");
  expect(git(repoRoot, "ls-tree", result.archiveSnapshot!, ...names)).toBe("");
});

local("does not inspect package copies in ignored dependency folders", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  writeFileSync(path.join(repoRoot, ".git/info/exclude"), "cache/\n");
  git(folder, "init", "-q", "cache/node_modules/pkg");
  writeFileSync(path.join(folder, "cache/node_modules/pkg/file"), "package");
  await archiveWorkspace({ workspaceId, stashUncommitted: true });
  expect(existsSync(folder)).toBe(false);
});

local("protects an ignored pages checkout at the root of dist without searching its children", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  writeFileSync(path.join(repoRoot, ".git/info/exclude"), "dist/\nnode_modules/\n");
  git(folder, "clone", "-q", path.join(root, "library"), "dist");
  writeFileSync(path.join(folder, "dist/file"), "unpublished pages");
  for (const name of ["dist/generated", "node_modules"]) {
    git(folder, "init", "-q", name);
    writeFileSync(path.join(folder, name, "file"), "package");
  }
  await expect(checkWorkspaceArchive({ workspaceId, stashUncommitted: true })).rejects.toMatchObject({
    context: { unsavedSubmodules: ["dist"], archiveLoss: { files: 1 } },
  });
});

local("walks ordinary folders once, skips ignored build trees and catches a new top-level folder at removal", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  const checked = [".venv", "target", "build", "dist", "src"];
  writeFileSync(path.join(repoRoot, ".git/info/exclude"), "cache/\nlate/\n");
  for (const name of [...checked, "node_modules"]) mkdirSync(path.join(folder, "cache", name, "deep"), { recursive: true });
  const scan = vi.spyOn(listings, "archiveDirectory");
  const includes = vi.spyOn(files, "resolveFilesToCopy");
  try {
    const args = { workspaceId, stashUncommitted: true };
    await checkWorkspaceArchive(args);
    await expect(archiveWorkspace(args, undefined, async () => {
      git(folder, "init", "-q", "late/backend");
      writeFileSync(path.join(folder, "late/backend/new"), "work");
      return { resume: vi.fn(), retire: vi.fn() };
    })).rejects.toMatchObject({ context: { unsavedSubmodules: ["late/backend"] } });
    expect(scan.mock.calls.map(([, name]) => name).filter(name => name.startsWith("cache/")).sort())
      .toEqual([...checked.map(name => "cache/" + name), "cache/src/deep"].sort());
    expect(includes).toHaveBeenCalledOnce();
  } finally { scan.mockRestore(); includes.mockRestore(); }
});

local("keeps completed counts when an ignored folder times out and refuses automatic archive", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  writeFileSync(path.join(repoRoot, ".git/info/exclude"), "cache/\n");
  mkdirSync(path.join(folder, "cache"));
  writeFileSync(path.join(folder, "cache/item"), "ignored");
  git(folder, "init", "-q", "backend");
  writeFileSync(path.join(folder, "backend/file"), "work");
  const original = listings.archiveDirectory;
  const slow = vi.spyOn(listings, "archiveDirectory").mockImplementation(async (...args) => {
    if (args[1] !== "cache") return original(...args);
    return new Promise(() => {});
  });
  const ws = getWorkspace(workspaceId), args = { workspaceId, stashUncommitted: true };
  try {
    await expect(new ArchiveInspection(750).check(ws, args)).rejects.toMatchObject({
      context: { unsavedSubmodules: ["backend", "cache"], archiveLoss: { files: 1, unchecked: 1 } },
    });
    await expect(new ArchiveInspection(300).check(ws, { ...args, mergedPullRequest: {
      number: 41, head: git(folder, "rev-parse", "HEAD"),
    } })).rejects.toThrow("unpublished or uncommitted changes");
  } finally { slow.mockRestore(); }
});

local("inspects repositories already listed while the include scan is still running", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  git(folder, "init", "-q", "backend");
  writeFileSync(path.join(folder, "backend/file"), "work");
  await expect(new ArchiveInspection(1_000).check(getWorkspace(workspaceId),
    { workspaceId, stashUncommitted: true }, () => new Promise(() => {}))).rejects.toMatchObject({
    context: { unsavedSubmodules: expect.arrayContaining(["backend"]), archiveLoss: { files: 1, unchecked: 1 } },
  });
});

local("rechecks work created by a hook, then accepts the new answer without repeating the hook", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  opSettingsWrite("workspace-local", { scripts: { archive: "echo cleanup" } }, folder);
  const runScript = vi.fn(async () => {
    git(folder, "init", "-q", "backend");
    writeFileSync(path.join(folder, "backend/file"), "new work");
  });
  const args = { workspaceId, stashUncommitted: true, confirmedSubmodules: ["previous"], runScript };
  await expect(archiveWorkspace(args)).rejects.toMatchObject({ context: { unsavedSubmodules: ["backend"] } });
  expect(getWorkspaceLifecycle(workspaceId)).toBeNull();
  expect(existsSync(folder)).toBe(true);
  await archiveWorkspace({ ...args, confirmedSubmodules: ["backend"],
    confirmedLoss: { files: 1, commits: 0, unchecked: 0, unreadable: 0 } });
  expect(runScript).toHaveBeenCalledTimes(1);
  expect(existsSync(folder)).toBe(false);
});

local("asks about an unreadable ignored include before archive and keeps its readable neighbour", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  writeFileSync(path.join(repoRoot, ".git/info/exclude"), ".env*\n");
  writeFileSync(path.join(folder, ".env.local"), "cannot read");
  chmodSync(path.join(folder, ".env.local"), 0);
  writeFileSync(path.join(folder, ".env.other"), "keep");
  const args = { workspaceId, stashUncommitted: true };
  await expect(archiveWorkspace(args)).rejects.toMatchObject({
    context: { unsavedSubmodules: [".env.local"], archiveLoss: { unreadable: 1 } },
  });
  const result = await archiveWorkspace({ ...args, confirmedSubmodules: [".env.local"] });
  expect(git(repoRoot, "show", result.archiveSnapshot + ":.env.other")).toBe("keep");
  expect(git(repoRoot, "ls-tree", result.archiveSnapshot!, ".env.local")).toBe("");
});

local.each(["bare", "bare without config", "pointer"])("asks about an ignored %s instead of silently deleting its metadata", async kind => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  writeFileSync(path.join(folder, ".gitignore"), "backend/\n");
  if (kind !== "pointer") {
    git(folder, "init", "--bare", "-q", "backend");
    if (kind !== "bare") rmSync(path.join(folder, "backend/config"));
  }
  else { mkdirSync(path.join(folder, "backend")); writeFileSync(path.join(folder, "backend/.git"), "gitdir: missing\n"); }
  await expect(archiveWorkspace({ workspaceId, stashUncommitted: true })).rejects.toMatchObject({
    context: { unsavedSubmodules: ["backend"], archiveLoss: { unchecked: 1 } },
  });
});

local("looks below a clean submodule for ignored repositories", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  git(folder, "submodule", "--quiet", "update", "--init");
  const sub = path.join(folder, "sub");
  writeFileSync(path.join(git(sub, "rev-parse", "--absolute-git-dir"), "info/exclude"), "backend/\n");
  git(sub, "init", "-q", "backend");
  writeFileSync(path.join(sub, "backend/new"), "keep");
  await expect(archiveWorkspace({ workspaceId, stashUncommitted: true })).rejects.toMatchObject({
    context: { unsavedSubmodules: ["sub/backend"], archiveLoss: { files: 1 } },
  });
});

local.each(["hook", "watchers"])("a larger loss after stopping %s needs a new answer and leaves no journal", async when => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  git(folder, "init", "-q", "backend");
  writeFileSync(path.join(folder, "backend/a"), "mine");
  const more = () => writeFileSync(path.join(folder, "backend/b"), "extra");
  if (when === "hook") opSettingsWrite("workspace-local", { scripts: { archive: "echo cleanup" } }, folder);
  const args = { workspaceId, stashUncommitted: true, runScript: async () => more() };
  await expect(archiveWorkspace(args)).rejects.toMatchObject({ context: { archiveLoss: { files: 1 } } });
  const resume = vi.fn();
  await expect(archiveWorkspace({ ...args, confirmedSubmodules: ["backend"] }, undefined,
    async () => { if (when === "watchers") more(); return { resume, retire: vi.fn() }; })).rejects.toMatchObject({
    context: { unsavedSubmodules: ["backend"], archiveLoss: { files: 2 } },
  });
  if (when === "watchers") expect(resume).toHaveBeenCalledOnce();
  expect(getWorkspaceLifecycle(workspaceId)).toBeNull();
  expect(existsSync(folder)).toBe(true);
});

local.each(["empty", "staged"])("archives a safe %s repository without asking", async kind => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  if (kind === "empty") git(folder, "init", "-q", "empty");
  else { git(folder, "clone", "-q", path.join(root, "library"), "clean"); git(folder, "add", "clean"); }
  await archiveWorkspace({ workspaceId, stashUncommitted: true });
  expect(existsSync(folder)).toBe(false);
});

local("counts a shared commit only once when both worktrees go", async () => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  git(folder, "clone", "-q", path.join(root, "library"), "backend");
  const backend = path.join(folder, "backend");
  git(backend, "commit", "--allow-empty", "-qm", "private");
  git(backend, "worktree", "add", "-q", path.join(folder, "other"));
  await expect(archiveWorkspace({ workspaceId, stashUncommitted: true })).rejects.toMatchObject({ context: { archiveLoss: { commits: 1 } } });
});
