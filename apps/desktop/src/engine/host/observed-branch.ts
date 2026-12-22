import { createHash } from "node:crypto";
import { runGitRead } from "../git/git-exec";
import { getWorkspaceMeta, setWorkspaceMeta } from "../git/state";

const BRANCHES = "host.program-branches.v1";
const digest = (names: string[]) => createHash("sha256").update(names.join("\0")).digest("hex");

// Switching to an existing name must not give this workspace ownership. A rename must also account for the old name disappearing.
export async function observeBranches(root: string, registration: string, branch: string) {
  const { stdout } = await runGitRead(root, ["for-each-ref", "--sort=refname", "--format=%(refname:strip=2)", "refs/heads/"]);
  const names = stdout.split("\n").filter(Boolean);
  return { registration, branch, all: digest(names), others: digest(names.filter(name => name !== branch)) };
}
type Observation = Awaited<ReturnType<typeof observeBranches>>;

export function rememberBranches(id: string, observation: Observation | null) {
  const value = observation ? JSON.stringify(observation) : "";
  if (getWorkspaceMeta(id, BRANCHES) !== value) setWorkspaceMeta(id, BRANCHES, value);
}

export async function branchChange(id: string, root: string, from: string, after: Observation) {
  const raw = getWorkspaceMeta(id, BRANCHES);
  if (!raw) return null;
  const seen = JSON.parse(raw);
  if (seen.registration !== after.registration || seen.branch !== from || after.all === after.others) return null;
  const renamed = after.others === seen.others;
  if (!renamed && after.others !== seen.all) return null;
  const history = async (ref: string) => (await runGitRead(root,
    ["reflog", "show", "--max-count=64", "--format=%H%x00%gs", ref, "--"])).stdout.split("\n").filter(Boolean);
  const to = after.branch;
  const [head, branch] = await Promise.all([history("HEAD"), history("refs/heads/" + to)]);
  if (renamed) {
    const rename = "\0Branch: renamed refs/heads/" + from + " to refs/heads/" + to;
    return head.some(line => line.endsWith(rename) && branch.includes(line)) ? "rename" : null;
  }
  const created = branch.at(-1);
  if (!created?.endsWith("\0branch: Created from HEAD")) return null;
  const sha = created.split("\0")[0];
  return head.includes(sha + "\0checkout: moving from " + from + " to " + to) ? "create" : null;
}
