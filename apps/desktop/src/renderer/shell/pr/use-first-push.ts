import { useEffect, useRef } from "react";
import { toast } from "../../shared/ui/primitives/elements";
import { gitCommit, gitDiff, gitPush, gitStage, gitStatus, type StatusResult, type Workspace } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useCachedRead } from "../../state/use-cached-read";
import { triggerGitRefresh, useGitRefreshKey } from "../use-git-refresh-key";
import { buildAutoCommitMessage, summarizePendingWork } from "./pr-auto-commit";
import { claimWorkspaceGitAction, releaseWorkspaceGitAction, useWorkspaceGitActionClaim } from "./workspace-git-action-claims";

const statuses = new KeyedAsyncCache<NonNullable<StatusResult["firstPush"]> | null>(32);
const read = async (id: string) => (await gitStatus(id, { includeTracking: false, includeFirstPush: true })).firstPush ?? null;

export function useFirstPush(workspace: Workspace | null, active: boolean) {
  const id = workspace?.id ?? null;
  const refreshKey = useGitRefreshKey(workspace?.path, id, active);
  const snapshot = useCachedRead(statuses, id, read, { enabled: active, maxAgeMs: 30_000 });
  const previousRefresh = useRef(refreshKey);
  useEffect(() => {
    const changed = previousRefresh.current !== refreshKey;
    previousRefresh.current = refreshKey;
    if (id && active && changed) statuses.invalidate(id);
  }, [id, active, refreshKey]);
  const action = useWorkspaceGitActionClaim(id ?? "");

  async function push() {
    const branch = snapshot.data?.branch;
    if (!active || !workspace || !id || !branch) return;
    const claim = claimWorkspaceGitAction(id, { kind: "first-push", behavior: "push" });
    if (!claim) return;
    try {
      const status = await gitStatus(id, { includeTracking: false, includeFirstPush: true });
      if (!status.firstPush || status.firstPush.branch !== branch)
        throw new Error("The remote is no longer empty or its default branch changed. Refresh Git and try again.");
      let work = summarizePendingWork(status);
      if (work.blocker) throw new Error("Finish the current Git operation and resolve any conflicts before pushing.");
      if (work.paths.length) {
        const comparison = await gitDiff({ workspaceId: id, mode: "worktree-vs-head", rawPatch: false, summaryLimit: 0 });
        if (!comparison.files && comparison.hunks?.length)
          throw new Error("Git didn't return a complete file list. Refresh the workspace and try again.");
        work = summarizePendingWork(status, comparison.files ?? []);
      }
      if (work.paths.length) {
        const { subject, body } = buildAutoCommitMessage(work.paths);
        // Local scoped commits use a temporary index and leave the real index as staged.
        if (!isCloudWorkspace(workspace.id) && !isCloudWorkspace(workspace.path))
          await gitStage({ workspaceId: id, paths: work.paths });
        await gitCommit({ workspaceId: id, message: [subject, body].filter(Boolean).join("\n\n"), files: work.paths });
      }
      await gitPush({ workspaceId: id, firstCommitTo: branch });
      statuses.setData(id, null);
      toast.success(`Pushed first commit to ${branch}`);
    } catch (error) {
      toast.error("Couldn't push the first commit", { description: error instanceof Error ? error.message : undefined });
    } finally {
      triggerGitRefresh(workspace.path);
      releaseWorkspaceGitAction(claim);
    }
  }
  return { data: snapshot.data, busy: !!action, publishing: action?.kind === "first-push", push };
}
