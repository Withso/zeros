import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { archiveWorkspace, changeCounts, closeState, createWorkspace, setStateRootForTesting, status } from "..";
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
afterEach(() => { closeState(); setStateRootForTesting(null); rmSync(root, { recursive: true, force: true }); });

// Local workspaces, and so archiving, exist only on macOS and Linux.
it.skipIf(process.platform === "win32").each(["fetched", "not fetched", "with Git data of its own"])("shows a submodule's changes, and after a merge archives none that may hold unsaved work: %s", async kind => {
  const { workspaceId, path: folder } = await createWorkspace({ repoRoot });
  const sub = path.join(folder, "sub"), fetched = kind !== "not fetched", own = kind === "with Git data of its own";
  if (fetched) git(folder, "submodule", "--quiet", "update", "--init");
  if (own) {
    const data = git(sub, "rev-parse", "--absolute-git-dir");
    rmSync(path.join(sub, ".git"));
    cpSync(data, path.join(sub, ".git"), { recursive: true });
    git(folder, "config", "--file", path.join(sub, ".git", "config"), "--unset", "core.worktree");
  }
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
