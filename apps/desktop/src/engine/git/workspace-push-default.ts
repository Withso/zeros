import { GitError } from "./errors";
import { runGit } from "./git-exec";

/** Git applies this only while the pushed branch has no upstream. */
export async function installWorkspacePushDefault(worktreePath: string): Promise<void> {
  const key = "push.autoSetupRemote";
  try {
    await runGit(worktreePath, ["config", "--get", key]);
    return;
  } catch (error) {
    // Exit 1 with no diagnostic means the key was absent across Git's scopes.
    if (!(error instanceof GitError) || error.context?.exitCode !== 1 || error.context.stderr !== "") return;
  }
  // Linked worktrees share repository config. Keep the default out of the
  // user's global config and leave checkout usable if Git cannot write it.
  await runGit(worktreePath, ["config", "--local", key, "true"]).catch(() => {});
}
