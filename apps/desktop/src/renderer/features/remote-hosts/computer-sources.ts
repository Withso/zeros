import { useMemo } from "react";
import { GithubIssueListSchema, GithubIssueSchema } from "@zeros/protocol/github-issues";
import type { RemoteContinuedBranch } from "@zeros/protocol/remote-host-github";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { BranchesSchema, PrsSchema, RATE_LIMITED, sourceError, sourceErrorCode } from "../../platform/cloud-source-direct";
import { issueError, ISSUES_TOO_EARLY, OWN_UNREADABLE, type IssueReads } from "../../platform/github-issues";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import type { DispatcherBase } from "../../shell/dispatcher/dispatcher-source";
import { computerBranchesCache, GITHUB_READ_MAX_AGE_MS } from "../../state/read-caches";
import { useCachedRead } from "../../state/use-cached-read";
import { controlPlane } from "../team/control-plane";

/**
 * Where a new workspace on another computer can begin. On a person's own
 * computer it goes on with what GitHub has, from the same lists as Cloud's.
 * Where it can't, because the computer is an older one or an organization's,
 * or GitHub isn't connected or doesn't show them this repository, it begins
 * with a branch that the computer itself has.
 */
const RECONNECT = "Your GitHub connection expired. Reconnect it in Settings → GitHub.";
const COPY = {
  github_authorization_expired: RECONNECT,
  github_authorization_changed: RECONNECT,
  github_sso_required: "Authorize your GitHub connection for this organization's single sign-on in GitHub, then try again.",
  github_rate_limited: RATE_LIMITED,
  rate_limited: RATE_LIMITED,
};
/** With these answers the computer's own list says more. `not_found`: Zeros doesn't have these lists yet. */
const NOT_THROUGH_GITHUB: ReadonlySet<unknown> = new Set(["github_connection_required", "github_repository_unavailable", "not_found"]);

async function onGithub(key: string, kind: "branches" | "pulls"): Promise<unknown> {
  const [, , hostId, project] = JSON.parse(key) as string[];
  try { return await controlPlane.remoteGithubSources({ hostId: hostId!, project: project!, kind }); }
  catch (error) { throw Object.assign(sourceError(error, COPY), { code: sourceErrorCode(error) }); }
}
const ISSUE_COPY = {
  ...COPY,
  github_connection_required: "Connect GitHub in Settings → GitHub to list issues.",
  github_repository_unavailable: "Your GitHub connection can't read this repository. Check repository access in Settings → GitHub.",
  github_issues_unavailable: OWN_UNREADABLE,
  not_found: ISSUES_TOO_EARLY,
  invalid_request: ISSUES_TOO_EARLY,
};
async function issuesOnGithub(key: string, look: { kind: "issues"; search?: string } | { kind: "issue"; number: number }): Promise<unknown> {
  const [, , hostId, project] = JSON.parse(key) as string[];
  try { return await controlPlane.remoteGithubSources({ hostId: hostId!, project: project!, ...look }); }
  catch (error) { throw issueError(error, ISSUE_COPY); }
}
const ISSUES: IssueReads = {
  list: async (key, search) => GithubIssueListSchema.parse(await issuesOnGithub(key, { kind: "issues", ...(search && { search }) })),
  read: async (key, number) => GithubIssueSchema.parse(await issuesOnGithub(key, { kind: "issue", number })),
};
const GITHUB = {
  issues: ISSUES,
  branches: async (key: string) => BranchesSchema.parse(await onGithub(key, "branches")).branches,
  pulls: async (key: string) => PrsSchema.parse(await onGithub(key, "pulls")).pullRequests,
};
/** A computer answers for a workspace, not for a repository. */
const OWN = {
  branches: async (key: string) => {
    const [, , workspace, enrolled] = JSON.parse(key) as [string, string, string, boolean];
    const { local, remote } = await activeRemoteHostBridge()!.checkout(workspace, "git.listAllBranches", {}).catch(() => { throw new Error("Couldn’t load its branches."); });
    // An enrolled computer starts from a published branch by its plain name.
    const published = enrolled ? remote.names.filter(name => name.startsWith("origin/") && name !== "origin/HEAD").map(name => name.slice(7)) : [];
    return [...new Set([...local.names, ...published])].sort().map(name => ({ name, isDefault: false }));
  },
};

/** The project on GitHub that a repository's workspaces go on with. Null: they begin with the computer's own branches. */
const projects = new KeyedAsyncCache<string | null>({ maxEntries: 32 });
const githubKey = (account: string, hostId: string, project: string) => JSON.stringify(["computer", account, hostId, project]);
async function projectOf(key: string): Promise<string | null> {
  const [account, hostId, , repositoryId] = JSON.parse(key) as string[], project = (await activeRemoteHostBridge()?.githubProjects(hostId!))?.[repositoryId!];
  if (!project) return null;
  const branches = githubKey(account!, hostId!, project);
  return computerBranchesCache.load(branches, () => GITHUB.branches(branches), { maxAgeMs: GITHUB_READ_MAX_AGE_MS })
    .then(() => project, (error: unknown) => NOT_THROUGH_GITHUB.has(sourceErrorCode(error)) ? null : project);
}

export const resetComputerSourcesForTests = () => { projects.clear(); computerBranchesCache.clear(); };

export interface ComputerSources {
  /** What the menus read with. Null: nothing to read yet, or nothing at all. */
  readKey: string | null;
  reads: typeof GITHUB | typeof OWN;
  /** Whose branches they are. */
  source: "github" | "remote";
  /** Who has them, as the menu names it. */
  repository: { owner: string; name: string } | null;
  /** The computer hasn't said yet which of the two it is. */
  waiting: boolean;
  defaultBranch: string | null;
  /** Beside GitHub's: the branches the computer itself has, such as one that was never pushed. */
  own?: { readKey: string; read: (typeof OWN)["branches"]; label: string };
  off?: string;
}
export function useComputerSources({ account, hostId, name: computer, pairing, repository, active }: {
  account: string; hostId: string; name: string; pairing: string; active: boolean;
  repository: { repositoryId: string; name: string; /** A workspace that can answer for its branches. */ key?: string; enrolled: boolean } | undefined;
}): ComputerSources {
  const asked = useCachedRead(projects, repository ? JSON.stringify([account, hostId, pairing, repository.repositoryId]) : null, projectOf, { enabled: active, maxAgeMs: GITHUB_READ_MAX_AGE_MS });
  const project = asked.data ?? (asked.data === null || asked.error ? null : undefined), github = project ? githubKey(account, hostId, project) : null;
  const branches = useCachedRead(computerBranchesCache, github, GITHUB.branches, { enabled: active, maxAgeMs: GITHUB_READ_MAX_AGE_MS });
  const defaultBranch = branches.data?.find(row => row.isDefault)?.name ?? null, { key, name, enrolled } = repository ?? {};
  return useMemo(() => {
    const own = key ? JSON.stringify(["computer", account, key, !!enrolled]) : null;
    if (project) {
      const [owner, name] = project.split("/");
      return { readKey: github, reads: GITHUB, source: "github", repository: { owner: owner!, name: name! }, waiting: false, defaultBranch, ...(own && { own: { readKey: own, read: OWN.branches, label: `Branches on ${computer}` } }) };
    }
    return {
      readKey: project === null ? own : null, reads: OWN, source: "remote", repository: name === undefined ? null : { owner: "", name },
      waiting: project === undefined, defaultBranch: null, ...(project === null && !key && name !== undefined && { off: "Its branches show once it has a workspace there" }),
    };
  }, [account, computer, defaultBranch, enrolled, github, key, name, project]);
}

/** Where a workspace begins: a new branch from `baseBranch`, or it goes on with GitHub's. Neither: a new branch from the repository's default. */
export type Beginning = { baseBranch?: string; continues?: RemoteContinuedBranch };
/** Null: it goes on with a branch, and nobody knows yet what that merges into. */
export function beginningOf(base: DispatcherBase | null, target: string | null, defaultBranch: string | null): Beginning | null {
  if (!base) return target ? { baseBranch: target } : {};
  const branch = base.branch.replace(/^refs\/heads\//, "");
  if (base.source !== "github") return { baseBranch: branch };
  const into = target ?? base.targetBranch ?? defaultBranch;
  // As in Cloud: a branch that would merge into itself is only where the new one starts.
  return !into ? null : into === branch ? { baseBranch: branch } : { continues: { branch, target: into, ...(base.prNumber !== undefined && { pullRequest: base.prNumber }) } };
}
