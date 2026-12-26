import { RemoteGithubBranchSchema } from "@zeros/protocol/remote-github";
import { runGitRead } from "../git/git-exec";
import { workspacePushTarget } from "../git/push-target";
import { originSource } from "./repository-source";

/** Where a workspace's branch lies on GitHub: its name there, and the ref that keeps here what was there last. */
export interface PublishedBranch {
  name: string; tracking: string;
  /** The branch here that follows it from its first push on, as after `git push -u`. */
  follows?: { branch: string; remote: string };
}

const REMOTES = "refs/remotes/";
/** The name on an organization's computer, and of every branch that was published before branches kept their own. */
export function workspaceBranch(workspaceId: string): PublishedBranch {
  const name = "zeros/" + workspaceId;
  return { name, tracking: REMOTES + name };
}

/** The remotes here that are this GitHub repository. */
export async function githubRemotes(checkout: string, project: string): Promise<string[]> {
  const urls = await runGitRead(checkout, ["config", "-z", "--get-regexp", "^remote\\..*\\.url$"]).then(({ stdout }) => stdout, () => "");
  return urls.split("\0").flatMap(row => {
    const [key = "", url = ""] = row.split("\n"), source = originSource(url);
    return source?.kind === "web" && source.host === "github.com" && source.segments.join("/").replace(/\.git$/, "") === project.toLowerCase()
      ? [key.slice("remote.".length, -".url".length)] : [];
  });
}

/** The branch here as Git names it. Not `--short`: where a tag has the same name, that says `heads/<name>`. */
const checkedOut = (checkout: string) => runGitRead(checkout, ["symbolic-ref", "--quiet", "HEAD"]).then(({ stdout }) => stdout.trim().replace(/^refs\/heads\//, ""), () => "");

/** The branch of GitHub's that this checkout's goes on with, as after a pull request was picked for it. */
export async function continuedBranch(checkout: string): Promise<string | null> {
  const branch = await checkedOut(checkout), target = branch ? await workspacePushTarget(checkout, branch) : null;
  return target && !target.fork ? target.branch : null;
}

/** On a person's own computer a branch keeps its own name on GitHub, as in Local. One that is there under the other name stays there. */
export async function publishedBranch(checkout: string, workspaceId: string, project: string | null): Promise<PublishedBranch> {
  const other = workspaceBranch(workspaceId);
  if (!project) return other;
  const read = (...args: string[]) => runGitRead(checkout, args).then(({ stdout }) => stdout.trim(), () => "");
  const branch = await checkedOut(checkout);
  if (!branch || await read("for-each-ref", "--format=%(refname)", other.tracking)) return other;
  const target = await workspacePushTarget(checkout, branch), name = target?.branch ?? branch;
  // The base repository's branch of that name is another one.
  if (target?.fork) return other;
  const wanted = [target?.remote, await read("config", "--get", `branch.${branch}.remote`), "origin"];
  const remotes = await githubRemotes(checkout, project);
  const remote = wanted.find(each => each && remotes.includes(each)) ?? remotes[0];
  return remote && RemoteGithubBranchSchema.safeParse(name).success ? { name, tracking: `${REMOTES}${remote}/${name}`, follows: { branch, remote } } : other;
}

/** Null where that branch was neither pushed nor fetched from here. An agent's own `git push` counts as well. */
export async function publishedTracking(checkout: string, { tracking }: PublishedBranch): Promise<{ ahead: number; behind: number } | null> {
  const counted = await runGitRead(checkout, ["rev-list", "--left-right", "--count", `HEAD...${tracking}`, "--"]).catch(() => null);
  const [, ahead, behind] = /^(\d+)\t(\d+)\s*$/.exec(counted?.stdout ?? "") ?? [];
  return ahead && behind ? { ahead: Number(ahead), behind: Number(behind) } : null;
}
