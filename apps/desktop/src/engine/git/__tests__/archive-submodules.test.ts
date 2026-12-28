import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removalChangeCount } from "../diff";
import { getWorkspace, archiveWorkspace, changeCounts, closeState, createWorkspace, setStateRootForTesting, status } from "..";
import { opSettingsWrite } from "../../settings/ops";
import { updateWorkspace } from "../state";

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
