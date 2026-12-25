import { RemoteGithubBranchSchema } from "@zeros/protocol/remote-github";
import type { RemoteContinuedBranch } from "@zeros/protocol/remote-host-github";
import { refExists } from "../git/default-branch";
import { runGitRead } from "../git/git-exec";
import { offlineDefaultBranch } from "../git/worktree";
import { resolveRepoGit } from "../settings/repo-git";
import { ownSignIn } from "./own-git";
import { fetchBranch, TransferStopped, type PublishBinding } from "./publish-branch";
import { githubRemotes } from "./published-branch";

const HEADS = "refs/heads/", REMOTES = "refs/remotes/";

/** The branch that a base names, `main` also for `origin/main`. Null: a ref that is no branch. */
async function branchNamed(root: string, remote: string, base: string): Promise<string | null> {
  if (base.startsWith(HEADS)) return base.slice(HEADS.length);
  for (const prefix of [`${REMOTES}${remote}/`, `${remote}/`])
    if (base.startsWith(prefix) && !await refExists(root, HEADS + base)) return base.slice(prefix.length);
  return base.startsWith("refs/") ? null : base;
}

/** With what a new workspace's branch is fetched: an access that Zeros was given for GitHub, or the computer's own Git sign-in, for any server. */
export type BaseAccess = Extract<PublishBinding["target"], { kind: "github" }> | "own";

/** How the remote here that its workspaces use is reached with this access. Null: it isn't what the access is for. */
async function reached(root: string, access: BaseAccess) {
  const { remote } = resolveRepoGit(root);
  let target;
  if (access === "own") {
    const [url] = await runGitRead(root, ["config", "--get-all", `remote.${remote}.url`]).then(({ stdout }) => stdout.split("\n"), () => []);
    if (url) target = await ownSignIn(root, url);
  } else if ((await githubRemotes(root, `${access.owner}/${access.name}`)).includes(remote)) target = access;
  return target ? { remote, target } : null;
}

const kept = (remote: string, name: string) => ({ name, tracking: `${REMOTES}${remote}/${name}` });

/** Fetches the branch that a new workspace would begin from. Only the ref that keeps what GitHub has of it moves. */
export async function fetchBase(root: string, base: string | undefined, access: BaseAccess, authorized: () => boolean, until: number): Promise<void> {
  const by = await reached(root, access);
  if (!by) return;
  const { remote, target } = by, name = base === undefined ? await offlineDefaultBranch(root, remote) : await branchNamed(root, remote, base);
  if (name && RemoteGithubBranchSchema.safeParse(name).success) await fetchBranch(target, root, kept(remote, name), authorized, until);
}

/** Fetches a branch of this GitHub project that a new workspace goes on with, and what it merges into. The remote here that has them
 * then, or null where GitHub has no such branch. */
export async function fetchContinued(root: string, { branch, target }: RemoteContinuedBranch, project: string, access: BaseAccess, authorized: () => boolean, until: number): Promise<string | null> {
  const by = await reached(root, access);
  if (!by || !(await githubRemotes(root, project)).includes(by.remote)) throw new TransferStopped("git-stopped", "check", "another remote");
  const fetched = await fetchBranch(by.target, root, kept(by.remote, branch), authorized, until);
  if (fetched?.state === "missing") return null;
  if (fetched?.state !== "fetched") throw new TransferStopped("git-stopped", "track");
  // It is only compared with, so what is here of it will do.
  await fetchBranch(by.target, root, kept(by.remote, target), authorized, until).catch(() => undefined);
  return by.remote;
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
