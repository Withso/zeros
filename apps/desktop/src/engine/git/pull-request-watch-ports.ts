import type { FailedChecks } from "../../../shared/failed-checks";
import { UNTITLED_WORKSPACE_TITLE } from "../../../shared/workspace-title";
import { localWorkspaceOrigins } from "../db/local-orchestration";
import { listRemovedRepoRoots } from "../db/projects";
import { resolveRepoGit } from "../settings/repo-git";
import { branchDisplayName } from "./branch-naming";
import { engineGithubTokenStore, getSeededGithubCredential } from "./engine-token-store";
import { assertSafeGitRef, runGitRead } from "./git-exec";
import { readGithubRateLimits, readPullRequestBatch, readPullRequestHead, readRequiredCheckNames, recordWorkspacePr, syncWorkspacePr } from "./github";
import { countGithubRequests, githubNow, githubRateLimits } from "./github-rate-limit";
import { workspacePushTarget } from "./push-target";
import type { PullRequestWatchDependencies, WatchedWorkspace } from "./pull-request-watch";
import { getWorkspaceById, getWorkspaceMeta, listWorkspaceIdsWithMeta, listWorkspaces, setWorkspaceMeta } from "./state";
import { REPO_READD_HIDDEN_META } from "./worktree";

const TOLD_COMMIT = "pr_checks_told";

/** What the sidebar lists, without looking at the disk. */
export function watchedWorkspaces(): WatchedWorkspace[] {
  const removed = listRemovedRepoRoots(), hidden = listWorkspaceIdsWithMeta(REPO_READD_HIDDEN_META, "1");
  return listWorkspaces({ archived: false }).filter((workspace) =>
    workspace.placement !== "cloud" && !removed.has(workspace.repoRoot) && !hidden.has(workspace.id));
}

/** `PullRequestWatch` over this engine's database, Git and GitHub. */
export function pullRequestWatchPorts(host: {
  changed(workspaceIds: string[]): void;
  rowsChanged(): void;
  notify(notice: FailedChecks): void;
  /** Whether the signed-in person has this organization. False until the window has said so. */
  hasOrganization(organizationId: string): boolean;
  /** Kept at debug level by the desktop. */
  log(line: string): void;
}, autoFix?: PullRequestWatchDependencies["autoFix"]): PullRequestWatchDependencies {
  return {
    autoFix,
    workspaces: () => watchedWorkspaces().filter((workspace) => !workspace.organizationId || host.hasOrganization(workspace.organizationId)),
    connection: () => getSeededGithubCredential() ? engineGithubTokenStore.generation?.() ?? 0 : null,
    readLimits: readGithubRateLimits,
    read: readPullRequestBatch,
    readHead: readPullRequestHead,
    requiredNames: readRequiredCheckNames,
    discover: async (workspaceId, headSha) => {
      if (await syncWorkspacePr(workspaceId, { headSha })) host.rowsChanged();
    },
    pushedHead,
    record: (workspace, pr) => recordWorkspacePr(workspace, pr, { mergeWaits: true }),
    rowsChanged: host.rowsChanged,
    toldCommit: (workspaceId) => getWorkspaceMeta(workspaceId, TOLD_COMMIT),
    tellCommit: (workspaceId, commit) => setWorkspaceMeta(workspaceId, TOLD_COMMIT, commit),
    count: countGithubRequests,
    limits: githubRateLimits,
    githubNow,
    notify: ({ workspaceIds, ...notice }) => {
      const origins = localWorkspaceOrigins();
      const workspaces = workspaceIds.flatMap((id) => {
        const workspace = getWorkspaceById(id);
        if (!workspace) return [];
        const name = workspace.title?.trim() || (origins.get(id)?.parentWorkspaceId ? branchDisplayName(workspace.branch) : UNTITLED_WORKSPACE_TITLE);
        return [{ id, name }];
      });
      if (workspaces.length > 0) host.notify({ ...notice, workspaces });
    },
    changed: host.changed,
    log: (line) => host.log(`[pull requests] ${line}`),
  };
}

export async function pushedHead(workspace: WatchedWorkspace): Promise<string | null> {
  const target = await workspacePushTarget(workspace.repoRoot, workspace.branch);
  if (target?.fork) return null;
  const remote = assertSafeGitRef(target?.remote ?? resolveRepoGit(workspace.repoRoot, workspace).remote, "push.remote");
  const read = (...args: string[]) => runGitRead(workspace.path, args).then(({ stdout }) => stdout.trim(), () => null);
  const head = await read("rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${target?.branch ?? workspace.branch}`);
  if (!head) return null;
  // Without a pull request yet, only this workspace's own push counts: someone else's branch can have the same name.
  if (workspace.prNumber === null && await read("merge-base", "--is-ancestor", head, "HEAD") === null) return null;
  return head;
}
