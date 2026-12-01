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
}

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
  const [remote, fork] = await Promise.all([
    configValue(cwd, `branch.${branch}.remote`),
    configValue(cwd, `branch.${branch}.zerosPushFork`),
  ]);
  return { remote, branch: pushBranch, fork };
}

/** Record where a new workspace branch publishes, and track it so status
 *  reports ahead/behind against the source branch. */
export async function setWorkspacePushTarget(
  repoRoot: string,
  branch: string,
  target: { remote: string; branch: string; fork?: string | null },
): Promise<void> {
  assertSafeGitRef(target.branch, "push branch");
  await runGit(repoRoot, ["check-ref-format", `refs/heads/${target.branch}`]);
  const set = (key: string, value: string) =>
    runGit(repoRoot, ["config", `branch.${branch}.${key}`, value]);
  await set("remote", target.remote);
  await set("merge", `refs/heads/${target.branch}`);
  await set("zerosPushBranch", target.branch);
  if (target.fork) await set("zerosPushFork", target.fork);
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
  return /\[rejected\]|non-fast-forward|fetch first|stale info/i.test(stderr);
}

export function pushRejectedError(branch: string, cause: unknown): GitError {
  return new GitError({
    code: "GIT_COMMAND_FAILED",
    message: `Someone else pushed to ${branch}. Pull their changes, then push again.`,
    remediation: "Use Pull, then Push.",
    cause,
  });
}
