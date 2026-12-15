import { useEffect, useRef, useState } from "react";
import { toast } from "../../shared/ui/primitives/elements";
import { gitCommit, gitDiff, gitErrorDescription, gitLog, gitPush, gitRebase, gitStage, gitStatus, type StatusResult, type Workspace } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useCachedRead } from "../../state/use-cached-read";
import { triggerGitRefresh, useGitRefreshKey } from "../use-git-refresh-key";
import { changeCountsForGeneration } from "../git-status-reads";
import { AGENT_WORKING_REASON, useWorkspaceAgentWorking } from "./use-agent-working";
import { useGitRemote } from "../../features/settings/use-git-remote";
import { buildAutoCommitMessage, summarizePendingWork } from "./pr-auto-commit";
import { githubSettingsToastAction } from "./pr-github-access";
import { useOpenGithubSettings } from "../../features/settings/use-open-github-settings";
import { claimWorkspaceGitAction, releaseWorkspaceGitAction, useWorkspaceGitActionClaim } from "./workspace-git-action-claims";

const statuses = new KeyedAsyncCache<NonNullable<StatusResult["firstPush"]> | null>(32);
const read = async (id: string) => (await gitStatus(id, { includeTracking: false, includeFirstPush: true })).firstPush ?? null;

export function useFirstPush(workspace: Workspace | null, active: boolean) {
  const id = workspace?.id ?? null;
  const refreshKey = useGitRefreshKey(workspace?.path, id, active);
  const snapshot = useCachedRead(statuses, id, read, { enabled: active, maxAgeMs: 30_000 });
  const branch = snapshot.data?.branch;
  const refreshDestination = snapshot.refresh;
  const committed = snapshot.data?.committed;
  const observedHead = useRef<{ id: string; sha: string | null } | null>(null);
  const [count, setCount] = useState<{ id: string; generation: number; value: number }>();
  useEffect(() => {
    if (!id || !active || !branch) return;
    let current = true;
    void changeCountsForGeneration(id, refreshKey).then(async ({ uncommitted }) => {
      if (!current) return;
      setCount({ id, generation: refreshKey, value: uncommitted });
      if (uncommitted) return;
      // A manual commit can keep the change totals at zero if a refresh
      // skipped the staging step. Watch HEAD without probing the remote.
      const [tip] = await gitLog({ workspaceId: id, ref: "HEAD", limit: 1 });
      if (!current) return;
      const sha = tip?.sha ?? null;
      const previous = observedHead.current?.id === id ? observedHead.current.sha : undefined;
      observedHead.current = { id, sha };
      if (previous !== sha && (previous !== undefined || Boolean(sha) !== Boolean(committed))) {
        refreshDestination();
      }
    }).catch(() => {});
    return () => { current = false; };
  }, [id, active, branch, refreshKey, committed, refreshDestination]);
  const action = useWorkspaceGitActionClaim(id ?? "");
  const agentWorking = useWorkspaceAgentWorking(workspace);
  const localRemote = useGitRemote(workspace?.repoRoot);
  const openGithubSettings = useOpenGithubSettings();
  const current = useRef({ id, active, agentWorking });
  current.current = { id, active, agentWorking };
  const canAct = () => current.current.id === id && current.current.active && !current.current.agentWorking;
  const fileCount = count && count.id === id && count.generation === refreshKey ? count.value : null;

  async function push(confirmedCount = 0) {
    if (!workspace || !id || !branch || !canAct()) return;
    const claim = claimWorkspaceGitAction(id, { kind: "first-push", behavior: "push" });
    if (!claim) return;
    try {
      const status = await gitStatus(id, { includeTracking: false, includeFirstPush: true });
      if (status.firstPush?.branch === branch) {
        let work = summarizePendingWork(status);
        if (work.blocker) throw new Error("Finish the current Git operation and resolve any conflicts before pushing.");
        if (work.paths.length) {
          const comparison = await gitDiff({ workspaceId: id, mode: "worktree-vs-head", rawPatch: false, summaryLimit: 0 });
          if (!comparison.files && comparison.hunks?.length)
            throw new Error("Git didn't return a complete file list. Refresh the workspace and try again.");
          work = summarizePendingWork(status, comparison.files ?? []);
        }
        if (work.fileCount !== confirmedCount)
          throw new Error("The pending files changed. Review the current changes and confirm again.");
        if (!canAct()) return;
        if (work.paths.length) {
          const { subject, body } = buildAutoCommitMessage(work.paths);
          // Local scoped commits use a temporary index and leave the real index as staged.
          if (!isCloudWorkspace(workspace.id) && !isCloudWorkspace(workspace.path)) {
            const stagedRemovals = new Set(status.staged.flatMap(change =>
              change.oldPath ? [change.oldPath] : change.status === "deleted" ? [change.path] : []));
            const untracked = new Set(status.untracked);
            const paths = work.paths.filter(path => !stagedRemovals.has(path) || untracked.has(path));
            if (paths.length) await gitStage({ workspaceId: id, paths });
          }
          if (!canAct()) return;
          await gitCommit({ workspaceId: id, message: [subject, body].filter(Boolean).join("\n\n"), files: work.paths });
        }
      }
      if (!canAct()) return;
      await gitPush({ workspaceId: id, firstCommitTo: branch });
      statuses.setData(id, null);
      toast.success(`Pushed first commit to ${branch}`);
    } catch (error) {
      const description = gitErrorDescription(error);
      if ((error as { code?: string } | null)?.code === "FIRST_PUSH_RACE") {
        statuses.setData(id, null);
        const remote = isCloudWorkspace(workspace.id) || isCloudWorkspace(workspace.path) ? "origin" : localRemote;
        const ontoBranch = `${remote}/${branch}`;
        const hasCommit = await gitLog({ workspaceId: id, ref: "HEAD", limit: 1 })
          .then(commits => commits.length > 0, () => null);
        if (hasCommit !== true) {
          toast.error("Someone else pushed first", { description: hasCommit === false
            ? `Commit your files, then rebase onto ${ontoBranch} to open a pull request.`
            : description });
          return;
        }
        toast.error("Someone else pushed first", { description, action: {
          label: `Rebase onto ${ontoBranch}`,
          onClick: async () => {
            if (!canAct()) return;
            const owner = claimWorkspaceGitAction(id, { kind: "first-push", behavior: "push" });
            if (!owner) return;
            try {
              const result = await gitRebase({ workspaceId: id, ontoBranch, autoStash: true });
              if (result.conflicts.length) toast.error("Resolve the rebase conflicts to continue");
            } catch (failure) {
              toast.error("Couldn't rebase", { description: failure instanceof Error ? failure.message : undefined });
            } finally {
              triggerGitRefresh(workspace.path);
              releaseWorkspaceGitAction(owner);
            }
          },
        } });
      } else {
        toast.error("Couldn't push the first commit", { description, ...githubSettingsToastAction(error, openGithubSettings) });
      }
    } finally {
      triggerGitRefresh(workspace.path);
      releaseWorkspaceGitAction(claim);
    }
  }
  const disabledReason = agentWorking ? AGENT_WORKING_REASON
    : action ? "Another Git action is running"
    : fileCount === null ? "Reading Git changes"
    : !fileCount && !committed ? "Add a file to make the first commit" : undefined;
  return { data: snapshot.data, fileCount, disabledReason, publishing: action?.kind === "first-push", push };
}
