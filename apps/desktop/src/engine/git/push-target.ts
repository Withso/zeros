// A workspace created from a branch or pull request gets its own fresh local
// branch, because Git lets only one worktree check out a branch. Pushes still
// continue the source: these per-branch config keys name the remote branch the
// workspace publishes to. `git branch -m` carries them with a rename, and
// deleting the branch removes them.
//
// Compatibility contract: `branch.<name>.zerosPushBranch` and
// `branch.<name>.zerosPushFork` are persisted in the repository's Git config.

import { assertSafeGitRef, runGit } from "./git-exec";
import { GitError } from "./errors";

export interface WorkspacePushTarget {
  /** The branch's configured remote, when Git records one. */
  remote: string | null;
  /** The remote branch pushes and pulls use. */
  branch: string;
  /** Set when the source lives in another repository (a fork's pull request). */
  fork: string | null;
  /** A fork's pull request ref on the base remote, e.g. `refs/pull/58/head`. */
  pullRef: string | null;
}

/** A remote name no repository defines. A fork workspace's plain `git push`
 *  resolves to it and fails, rather than reaching the base repository. */
export const FORK_PUSH_REFUSED_REMOTE = "zeros-fork-pull-request-push-unsupported";

async function configValue(cwd: string, key: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(cwd, ["config", "--get", key], { readOnly: true });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function workspacePushTarget(
  cwd: string,
  branch: string,
): Promise<WorkspacePushTarget | null> {
  const pushBranch = await configValue(cwd, `branch.${branch}.zerosPushBranch`);
  if (!pushBranch) return null;
  assertSafeGitRef(pushBranch, "push branch");
  const [remote, fork, pullRef] = await Promise.all([
    configValue(cwd, `branch.${branch}.remote`),
    configValue(cwd, `branch.${branch}.zerosPushFork`),
    configValue(cwd, `branch.${branch}.zerosPullRef`),
  ]);
  return { remote, branch: pushBranch, fork, pullRef };
}

/** Record where a new workspace branch publishes, and track it so status
 *  reports ahead/behind against the source branch. */
export async function setWorkspacePushTarget(
  repoRoot: string,
  branch: string,
  target: { remote: string; branch: string; fork?: string | null; pullRef?: string | null },
): Promise<void> {
  assertSafeGitRef(target.branch, "push branch");
  await runGit(repoRoot, ["check-ref-format", `refs/heads/${target.branch}`]);
  const set = (key: string, value: string) =>
    runGit(repoRoot, ["config", `branch.${branch}.${key}`, value]);
  await set("zerosPushBranch", target.branch);
  if (target.fork) {
    // A fork's head branch is not the base repository's same-named branch.
    // The branch tracks the pull request's own ref, read-only: a plain push
    // fails (pushRemote names no remote) instead of reaching the base.
    await set("zerosPushFork", target.fork);
    await set("pushRemote", FORK_PUSH_REFUSED_REMOTE);
    if (!target.pullRef) return;
    const pullRef = assertSafeGitRef(target.pullRef, "pull request ref");
    await set("zerosPullRef", pullRef);
    await trackPullRequestRef(repoRoot, target.remote, pullRef);
    await set("remote", target.remote);
    await set("merge", pullRef);
    return;
  }
  await set("remote", target.remote);
  await set("merge", `refs/heads/${target.branch}`);
}

/** Map `refs/pull/<n>/head` to a remote-tracking ref so Git reports a fork
 *  pull request's new commits like any upstream, and fetch it once now. */
async function trackPullRequestRef(repoRoot: string, remote: string, pullRef: string): Promise<void> {
  const number = /^refs\/pull\/([1-9][0-9]*)\/head$/.exec(pullRef)?.[1];
  if (!number) return;
  const tracking = `refs/remotes/${remote}/zeros/pull/${number}`;
  const refspec = `+${pullRef}:${tracking}`;
  const existing = await runGit(repoRoot, ["config", "--get-all", `remote.${remote}.fetch`], { readOnly: true })
    .then((result) => result.stdout.split("\n"), (): string[] => []);
  if (!existing.includes(refspec)) await runGit(repoRoot, ["config", "--add", `remote.${remote}.fetch`, refspec]);
  await runGit(repoRoot, ["fetch", "--no-tags", "--", remote, refspec], { timeoutMs: 15_000 }).catch(() => {});
}

/** Carry a workspace's publication settings to a replacement branch name. */
export async function copyWorkspacePushTarget(
  repoRoot: string,
  from: string,
  to: string,
): Promise<void> {
  if (from === to) return;
  const target = await workspacePushTarget(repoRoot, from);
  if (!target) return;
  await setWorkspacePushTarget(repoRoot, to, {
    remote: target.remote ?? "origin",
    branch: target.branch,
    fork: target.fork,
    pullRef: target.pullRef,
  });
}

export function forkPullUnavailableError(target: WorkspacePushTarget): GitError {
  return new GitError({
    code: "VALIDATION_FAILED",
    message: `This pull request's branch ${target.branch} is in ${target.fork}, and its pull request ref isn't recorded.`,
    remediation: "Fetch the pull request from GitHub in a terminal.",
  });
}

export function pushRemoteMismatchError(target: WorkspacePushTarget, remote: string): GitError {
  return new GitError({
    code: "VALIDATION_FAILED",
    message: `This workspace publishes to ${target.remote}/${target.branch}, not ${remote}.`,
    remediation: `Set the repository's remote back to ${target.remote}, or create a workspace from the branch on ${remote}.`,
  });
}

export function forkPushError(target: WorkspacePushTarget): GitError {
  return new GitError({
    code: "VALIDATION_FAILED",
    message: `This pull request's branch ${target.branch} is in ${target.fork}. Zeros can't push to another repository's fork.`,
    remediation: "Push from a clone of that fork, or ask its owner to allow maintainer edits.",
  });
}

/** Git's refusal when the remote branch moved since this workspace last saw
 *  it, e.g. another workspace pushed to the same pull request branch. */
export function isPushRejected(stderr: string): boolean {
  // With --porcelain the "[rejected]" line goes to stdout; Git's hint stays on stderr.
  return /\[rejected\]|non-fast-forward|fetch first|stale info|Updates were rejected/i.test(stderr);
}

export function pushRejectedError(branch: string, cause: unknown): GitError {
  return new GitError({
    code: "GIT_COMMAND_FAILED",
    message: `Someone else pushed to ${branch}. Pull their changes, then push again.`,
    remediation: "Use Pull, then Push.",
    cause,
  });
}
