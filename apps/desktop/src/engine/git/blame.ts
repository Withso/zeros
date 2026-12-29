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
  const [command, ...options] = GIT_BLAME_ARGS;
  const read = (...extra: string[]) => runGitRead(ws.path, [command, ...extra, ...options, filePath], { timeoutMs: BLAME_TIMEOUT_MS });
  const said = (error: unknown) => error instanceof GitError ? String(error.context?.stderr ?? "") : "";
  try {
    const { stdout } = await read().catch(error => {
      // A person's list of commits to skip (blame.ignoreRevsFile) often names a file that only some repositories have.
      if (/could not open object name list|invalid object name/i.test(said(error))) return read("--no-ignore-revs-file");
      throw error;
    });
    return parseGitBlame(stdout);
  } catch (error) {
    const stderr = said(error);
    if (isGitBlameUnavailable(stderr)) return EMPTY_GIT_BLAME;
    throw error;
  }
}
