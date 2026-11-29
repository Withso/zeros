import path from "node:path";
import {
  EMPTY_GIT_BLAME,
  GIT_BLAME_ARGS,
  isGitBlameUnavailable,
  parseGitBlame,
  type GitBlameResult,
} from "@zeros/protocol/git-review-actions";
import { GitError } from "./errors";
import { runGitRead } from "./git-exec";
import { resolveRepoForGitOp } from "./worktree";

/** Long histories are slow to walk; the gutter is optional, the reply path is not. */
const BLAME_TIMEOUT_MS = 20_000;

/** Who last changed each line of a working-tree file. A file or branch with no
 *  history has nothing to annotate, which is an empty result, not a failure. */
export async function blame(
  workspaceId: string,
  filePath: string,
): Promise<GitBlameResult> {
  if (
    !filePath ||
    filePath.includes("\0") ||
    path.isAbsolute(filePath) ||
    filePath.split(/[\\/]/).includes("..")
  ) {
    throw new GitError({
      code: "VALIDATION_FAILED",
      message: "blame: the file must be inside the workspace",
    });
  }
  const ws = await resolveRepoForGitOp(workspaceId);
  try {
    const { stdout } = await runGitRead(ws.path, [...GIT_BLAME_ARGS, filePath], {
      timeoutMs: BLAME_TIMEOUT_MS,
    });
    return parseGitBlame(stdout);
  } catch (error) {
    const stderr =
      error instanceof GitError ? String(error.context?.stderr ?? "") : "";
    if (isGitBlameUnavailable(stderr)) return EMPTY_GIT_BLAME;
    throw error;
  }
}
