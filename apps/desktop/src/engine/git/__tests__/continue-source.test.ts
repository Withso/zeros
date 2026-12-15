// Create from a branch or pull request: a fresh workspace branch that starts
// at the source, publishes to it and targets the repository default (or the
// PR's base). Real repositories with a local bare `origin`.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  closeState,
  createWorkspace,
  getWorkspace,
  setStateRootForTesting,
  status,
} from "..";
import { pull, push } from "../ops";
import { renameBranch } from "../branch";
import { workspacePushEnvironment } from "../workspace-push-default";
import { copyWorkspacePushTarget, workspacePushTarget } from "../push-target";

const execFileAsync = promisify(execFile);
const identity = ["-c", "user.name=test", "-c", "user.email=test@test"];

describe("continuing a selected branch or pull request", () => {
  let workdir: string;
  let repoRoot: string;
  let origin: string;
  const git = async (args: string[], cwd = repoRoot) =>
    (await execFileAsync("git", args, { cwd })).stdout.trim();
  const commitFile = async (cwd: string, name: string) => {
    await writeFile(path.join(cwd, name), `${name}\n`);
    await git(["add", name], cwd);
    await git([...identity, "commit", "-qm", name], cwd);
    return git(["rev-parse", "HEAD"], cwd);
  };

  beforeEach(async () => {
    workdir = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-continue-")));
    repoRoot = path.join(workdir, "repo");
    origin = path.join(workdir, "origin.git");
    setStateRootForTesting(path.join(workdir, "state"));
    await mkdir(repoRoot, { recursive: true });
    await git(["init", "-q", "-b", "main"]);
    await git(["init", "-q", "--bare", "-b", "main", origin], workdir);
    await git(["remote", "add", "origin", origin]);
    // Pull rebases, which needs a committer identity on bare CI runners.
    await git(["config", "user.name", "test"]);
    await git(["config", "user.email", "test@test"]);
    await commitFile(repoRoot, "README.md");
    await git(["push", "-q", "-u", "origin", "main"]);
    await git(["remote", "set-head", "origin", "main"]);
    // The PR's branch, already checked out by another worktree.
    await git(["switch", "-qc", "topic/pr"]);
    await commitFile(repoRoot, "pr.txt");
    await git(["push", "-q", "origin", "HEAD:refs/heads/topic/pr", "HEAD:refs/pull/58/head"]);
    await git(["switch", "-q", "main"]);
    await git(["worktree", "add", "-q", path.join(workdir, "other"), "topic/pr"]);
  });

  afterEach(async () => {
    closeState();
    setStateRootForTesting(null);
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  });

  it("opens a PR linked on a fresh branch that pushes and pulls the PR's branch", async () => {
    const headSha = await git(["rev-parse", "topic/pr"]);
    const url = "https://github.com/acme/repo/pull/58";
    const created = await createWorkspace({
      repoRoot,
      baseBranch: "refs/pull/58/head",
      continueSource: true,
      basePullRequest: {
        number: 58, remote: "origin", headSha, targetBranch: "main", headBranch: "topic/pr", url,
      },
    });
    const workspace = getWorkspace(created.workspaceId);
    expect(created.status).toBe("in-review");
    expect(workspace.branch).not.toBe("topic/pr");
    expect(await git(["rev-parse", "HEAD"], created.path)).toBe(headSha);
    expect(workspace).toMatchObject({ baseBranch: "main", prNumber: 58, prUrl: url, status: "in-review" });
    expect(await status(created.workspaceId)).toMatchObject({
      upstream: "origin/topic/pr", pushBranch: "topic/pr",
    });

    const mine = await commitFile(created.path, "mine.txt");
    await expect(push({ workspaceId: created.workspaceId })).resolves.toMatchObject({
      remoteRef: "origin/topic/pr", ahead: 0, behind: 0,
    });
    expect(await git(["rev-parse", "refs/heads/topic/pr"], origin)).toBe(mine);
    await expect(git(["rev-parse", "--verify", `refs/heads/${workspace.branch}`], origin)).rejects.toThrow();

    // Another machine (its own clone, so this repository's refs don't see it)
    // pushes to the same PR branch first.
    const other = path.join(workdir, "elsewhere");
    await git(["clone", "-q", "--branch", "topic/pr", origin, other], workdir);
    await git(["config", "user.name", "test"], other);
    await git(["config", "user.email", "test@test"], other);
    const theirs = await commitFile(other, "theirs.txt");
    await git(["push", "-q", "origin", "topic/pr"], other);
    await commitFile(created.path, "second.txt");
    await expect(push({ workspaceId: created.workspaceId })).rejects.toThrow(
      "Someone else pushed to topic/pr. Pull their changes, then push again.",
    );
    // The refusal refreshes the source's tracking ref, so Pull is offered at once.
    expect(await status(created.workspaceId)).toMatchObject({ behind: 1 });
    await pull({ workspaceId: created.workspaceId, strategy: "rebase" });
    expect(await git(["merge-base", "--is-ancestor", theirs, "HEAD"], created.path)).toBe("");
    await expect(push({ workspaceId: created.workspaceId })).resolves.toMatchObject({ remoteRef: "origin/topic/pr" });

    // A rename keeps the destination.
    await renameBranch({ workspaceId: created.workspaceId, newName: "renamed-work" });
    await commitFile(created.path, "third.txt");
    await expect(push({ workspaceId: created.workspaceId })).resolves.toMatchObject({ remoteRef: "origin/topic/pr" });
  });

  it("lets an agent's plain git push publish to the source branch", async () => {
    await git(["fetch", "-q", "origin"]);
    const created = await createWorkspace({
      repoRoot, baseBranch: "refs/remotes/origin/topic/pr", continueSource: true, runRepoScripts: false,
    });
    const base = {
      PATH: process.env.PATH ?? "",
      HOME: workdir,
      GIT_CONFIG_GLOBAL: path.join(workdir, "global-git-config"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const env = await workspacePushEnvironment(created.path, base, getWorkspace(created.workspaceId));
    const mine = await commitFile(created.path, "mine.txt");
    await execFileAsync("git", ["push", "-q"], { cwd: created.path, env });
    expect(await git(["rev-parse", "refs/heads/topic/pr"], origin)).toBe(mine);
    // The checkout's own config is unchanged; only spawned processes get it.
    await expect(git(["config", "--get", "push.default"], created.path)).rejects.toThrow();
  });

  it("keeps a fork's pull request from reaching the base repository's same-named branch", async () => {
    // The base repository also has `topic/pr`; the fork's PR #58 shares the name.
    const baseTip = await git(["rev-parse", "topic/pr"]);
    await git(["switch", "-qc", "fork-head", "main"]);
    const forkHead = await commitFile(repoRoot, "fork.txt");
    await git(["push", "-q", "origin", "+HEAD:refs/pull/58/head"]);
    await git(["switch", "-q", "main"]);
    const created = await createWorkspace({
      repoRoot,
      baseBranch: "refs/pull/58/head",
      continueSource: true,
      runRepoScripts: false,
      basePullRequest: {
        number: 58, remote: "origin", headSha: forkHead, targetBranch: "main", headBranch: "topic/pr",
        headRepository: "contributor/repo",
      },
    });
    expect(await readFile(path.join(created.path, "fork.txt"), "utf8")).toBe("fork.txt\n");
    // It tracks the pull request's own ref, read-only.
    expect(await status(created.workspaceId)).toMatchObject({
      upstream: "origin/zeros/pull/58", sourceUpstream: "origin/zeros/pull/58", behind: 0,
      forkSource: { repository: "contributor/repo", branch: "topic/pr" },
    });
    expect((await status(created.workspaceId)).pushBranch).toBeUndefined();
    await commitFile(created.path, "mine.txt");
    await expect(push({ workspaceId: created.workspaceId })).rejects.toThrow(
      "This pull request's branch topic/pr is in contributor/repo.",
    );
    // An agent's plain push fails closed instead of reaching the base branch.
    const env = await workspacePushEnvironment(created.path, {
      PATH: process.env.PATH ?? "", HOME: workdir,
      GIT_CONFIG_GLOBAL: path.join(workdir, "global-git-config"), GIT_CONFIG_NOSYSTEM: "1",
    }, getWorkspace(created.workspaceId));
    await expect(execFileAsync("git", ["push"], { cwd: created.path, env })).rejects.toThrow();
    expect(await git(["rev-parse", "refs/heads/topic/pr"], origin)).toBe(baseTip);
    // Pull follows the pull request, not the base repository's branch.
    await git(["switch", "-q", "fork-head"]);
    const forkNext = await commitFile(repoRoot, "fork-next.txt");
    await git(["push", "-q", "origin", "+HEAD:refs/pull/58/head"]);
    await git(["switch", "-q", "main"]);
    // An ordinary fetch sees the fork's new commit, so Pull is offered.
    await git(["fetch", "-q", "origin"]);
    expect(await status(created.workspaceId)).toMatchObject({ behind: 1 });
    await pull({ workspaceId: created.workspaceId, strategy: "rebase" });
    expect(await git(["merge-base", "--is-ancestor", forkNext, "HEAD"], created.path)).toBe("");
    await expect(git(["merge-base", "--is-ancestor", baseTip, "HEAD"], created.path)).rejects.toThrow();
  });

  it("reports an unpublished local source as the push destination", async () => {
    await git(["branch", "local-only", "main"]);
    const created = await createWorkspace({ repoRoot, baseBranch: "refs/heads/local-only", continueSource: true });
    expect(await status(created.workspaceId)).toMatchObject({
      upstream: null, pushBranch: "local-only", pushRemote: "origin",
    });
  });

  it("refuses a push to another remote than the continued source's", async () => {
    await git(["fetch", "-q", "origin"]);
    const created = await createWorkspace({ repoRoot, baseBranch: "refs/remotes/origin/topic/pr", continueSource: true });
    await git(["remote", "add", "upstream", origin]);
    await commitFile(created.path, "mine.txt");
    await expect(push({ workspaceId: created.workspaceId, remote: "upstream" })).rejects.toThrow(
      "This workspace publishes to origin/topic/pr, not upstream.",
    );
  });

  it("carries the push destination to a replacement branch name", async () => {
    await git(["fetch", "-q", "origin"]);
    const created = await createWorkspace({ repoRoot, baseBranch: "refs/remotes/origin/topic/pr", continueSource: true });
    const { branch } = getWorkspace(created.workspaceId);
    await git(["branch", "replacement", branch]);
    await copyWorkspacePushTarget(repoRoot, branch, "replacement");
    expect(await workspacePushTarget(repoRoot, "replacement")).toEqual({
      remote: "origin", branch: "topic/pr", fork: null, pullRef: null,
    });
    expect(await git(["config", "--get", "branch.replacement.merge"])).toBe("refs/heads/topic/pr");
  });

  it.each([
    ["remote", "refs/remotes/origin/topic/pr"],
    ["local", "refs/heads/topic/pr"],
  ])("continues a %s branch and targets the repository default", async (_, baseBranch) => {
    await git(["fetch", "-q", "origin"]);
    const created = await createWorkspace({ repoRoot, baseBranch, continueSource: true });
    const workspace = getWorkspace(created.workspaceId);
    expect(workspace.branch).not.toBe("topic/pr");
    expect(workspace).toMatchObject({ baseBranch: "main", prNumber: null, status: "in-progress" });
    expect(await git(["rev-parse", "HEAD"], created.path)).toBe(await git(["rev-parse", "topic/pr"]));
    const mine = await commitFile(created.path, "mine.txt");
    await push({ workspaceId: created.workspaceId });
    expect(await git(["rev-parse", "refs/heads/topic/pr"], origin)).toBe(mine);
  });

  it("continues a branch into Create's chosen target instead of the default", async () => {
    await git(["push", "-q", "origin", "main:refs/heads/release"]);
    await git(["fetch", "-q", "origin"]);
    const created = await createWorkspace({
      repoRoot, baseBranch: "refs/remotes/origin/topic/pr", continueSource: true, targetBranch: "release",
    });
    const workspace = getWorkspace(created.workspaceId);
    expect(workspace).toMatchObject({ baseBranch: "release", prNumber: null });
    expect(await git(["rev-parse", "HEAD"], created.path)).toBe(await git(["rev-parse", "topic/pr"]));
    expect(await status(created.workspaceId)).toMatchObject({ pushBranch: "topic/pr" });
    // Picking the target itself as the source starts a plain branch from it.
    const plain = await createWorkspace({
      repoRoot, baseBranch: "refs/remotes/origin/release", continueSource: true, targetBranch: "release",
    });
    const fresh = getWorkspace(plain.workspaceId);
    expect(fresh.baseBranch).toBe("release");
    expect(await git(["config", "--get-regexp", "^branch\\..*\\.zerospushbranch$"]).catch(() => "")).not.toContain(fresh.branch);
  });

  it("targets Create's chosen branch for a continued pull request", async () => {
    await git(["push", "-q", "origin", "main:refs/heads/release"]);
    const headSha = await git(["rev-parse", "topic/pr"]);
    const created = await createWorkspace({
      repoRoot, baseBranch: "refs/pull/58/head", continueSource: true, targetBranch: "release",
      basePullRequest: { number: 58, remote: "origin", headSha, targetBranch: "main", headBranch: "topic/pr" },
    });
    expect(getWorkspace(created.workspaceId)).toMatchObject({ baseBranch: "release", prNumber: 58 });
  });

  it("refuses an unsafe target branch", async () => {
    await git(["fetch", "-q", "origin"]);
    await expect(createWorkspace({
      repoRoot, baseBranch: "refs/remotes/origin/topic/pr", continueSource: true, targetBranch: "--upload-pack=x",
    })).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it.each(["refs/remotes/origin/main", "refs/heads/main"])(
    "starts a plain branch from the default %s",
    async (baseBranch) => {
      const created = await createWorkspace({ repoRoot, baseBranch, continueSource: true });
      const workspace = getWorkspace(created.workspaceId);
      expect(workspace.baseBranch).toBe("main");
      expect(await git(["config", "--get-regexp", "^branch\\..*\\.zerospushbranch$"]).catch(() => "")).not.toContain(workspace.branch);
      await commitFile(created.path, "mine.txt");
      await expect(push({ workspaceId: created.workspaceId })).resolves.toMatchObject({
        remoteRef: `origin/${workspace.branch}`,
      });
    },
  );
});
