import { RemoteGithubBranchSchema } from "@zeros/protocol/remote-github";
import { refExists } from "../git/default-branch";
import { runGitRead } from "../git/git-exec";
import { offlineDefaultBranch } from "../git/worktree";
import { resolveRepoGit } from "../settings/repo-git";
import { fetchBranch, type PublishBinding } from "./publish-branch";
import { githubRemotes } from "./published-branch";

const HEADS = "refs/heads/", REMOTES = "refs/remotes/";

/** The branch that a base names, `main` also for `origin/main`. Null: a ref that is no branch. */
async function branchNamed(root: string, remote: string, base: string): Promise<string | null> {
  if (base.startsWith(HEADS)) return base.slice(HEADS.length);
  for (const prefix of [`${REMOTES}${remote}/`, `${remote}/`])
    if (base.startsWith(prefix) && !await refExists(root, HEADS + base)) return base.slice(prefix.length);
  return base.startsWith("refs/") ? null : base;
}

/** Fetches the branch that a new workspace would begin from. Only the ref that keeps what GitHub has of it moves. */
export async function fetchBase(root: string, base: string | undefined, target: Extract<PublishBinding["target"], { kind: "github" }>, authorized: () => boolean, until: number): Promise<void> {
  const { remote } = resolveRepoGit(root);
  if (!(await githubRemotes(root, `${target.owner}/${target.name}`)).includes(remote)) return;
  const name = base === undefined ? await offlineDefaultBranch(root, remote) : await branchNamed(root, remote, base);
  if (name && RemoteGithubBranchSchema.safeParse(name).success) await fetchBranch(target, root, { name, tracking: `${REMOTES}${remote}/${name}` }, authorized, until);
}

/** Where a workspace begins that names a branch: at what GitHub had of it last, unless the branch here is meant and has commits of its own. */
export async function baseStart(root: string, base: string): Promise<string> {
  const { remote } = resolveRepoGit(root), name = await branchNamed(root, remote, base);
  if (!name) return base;
  const here = HEADS + name, there = `${REMOTES}${remote}/${name}`;
  if (!await refExists(root, there)) return base;
  const own = [name, here].includes(base) && await refExists(root, here) &&
    await runGitRead(root, ["merge-base", "--is-ancestor", here, there]).then(() => false, () => true);
  return own ? here : there;
}
