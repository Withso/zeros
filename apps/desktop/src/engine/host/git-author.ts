import { accountGitSetting, runGit } from "../git/git-exec";

export interface GitAuthor { name: string; email: string }

const WRITES_COMMIT = new Set(["git.commit", "git.merge", "git.continue", "git.cherryPick", "git.revert", "git.rebase"]);

export const writesCommit = (operation: string) => WRITES_COMMIT.has(operation);

/** Git would otherwise make up a name and email from the account and the computer. */
export async function hasGitAuthor(root: string): Promise<boolean> {
  try {
    for (const person of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"])
      await runGit(root, ["-c", "user.useConfigOnly=true", "var", person], { timeoutMs: 5_000 });
    return true;
  } catch { return false; }
}

/** The name and email this account's own Git has for a checkout, when the host's Git has none. `listed` comes last. */
export async function accountGitAuthor(root: string, listed?: GitAuthor): Promise<GitAuthor | undefined> {
  if (await hasGitAuthor(root)) return;
  const [name, email] = await Promise.all([accountGitSetting(root, "user.name"), accountGitSetting(root, "user.email")]);
  return name && email ? { name, email } : listed;
}

/** `listed`, for a checkout where neither the host's Git nor the account's own names anybody. */
export async function missingGitAuthor(root: string, listed: GitAuthor | undefined): Promise<GitAuthor | undefined> {
  return listed && await accountGitAuthor(root, listed) === listed ? listed : undefined;
}
