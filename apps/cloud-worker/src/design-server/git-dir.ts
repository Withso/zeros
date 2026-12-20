import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { GitError } from "@zeros/design-engine/git-errors";

/** A checkout's Git directory: `.git` itself, or the target of a linked worktree's `gitdir:` pointer. */
export async function resolveGitdir(worktreePath: string): Promise<string> {
  const dotGit = path.join(worktreePath, ".git");
  let handle;
  try { handle = await open(dotGit, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (cause) {
    throw new GitError({ code: "WORKTREE_NOT_FOUND", message: `No .git at ${worktreePath}.`, cause });
  }
  try {
    const info = await handle.stat();
    if (info.isDirectory()) return dotGit;
    const pointer = info.isFile() && /^gitdir:\s*(.+)$/.exec((await handle.readFile("utf8")).trim());
    if (!pointer) throw new GitError({ code: "WORKTREE_NOT_FOUND", message: `.git at ${worktreePath} has no gitdir line.` });
    const target = pointer[1]!.trim();
    return path.isAbsolute(target) ? target : path.resolve(worktreePath, target);
  } finally {
    await handle.close();
  }
}
