import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { GitError } from "@zeros/design-engine/git-errors";

/** A checkout's Git directory: `.git` itself, or the target of a linked worktree's `gitdir:` pointer. */
export async function resolveGitdir(worktreePath: string): Promise<string> {
  const dotGit = path.join(worktreePath, ".git");
  let info;
  try { info = await stat(dotGit); } catch (cause) {
    throw new GitError({ code: "WORKTREE_NOT_FOUND", message: `No .git at ${worktreePath}.`, cause });
  }
  if (info.isDirectory()) return dotGit;
  const pointer = /^gitdir:\s*(.+)$/.exec((await readFile(dotGit, "utf8")).trim());
  if (!pointer) throw new GitError({ code: "WORKTREE_NOT_FOUND", message: `.git at ${worktreePath} has no gitdir line.` });
  const target = pointer[1]!.trim();
  return path.isAbsolute(target) ? target : path.resolve(worktreePath, target);
}
