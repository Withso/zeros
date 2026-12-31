import { ghPrSync, type PR, type Workspace } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { notifyWorkspacesChanged } from "../../state/use-projects";

type ReconciledWorkspace = Pick<Workspace, "id" | "path" | "status" | "prNumber" | "repoSlug"> & Partial<Pick<Workspace, "prState">>;
/** Checked workspaces, each with its row's `prState` when it was last seen. */
export type CheckedMerges = Map<string, Workspace["prState"] | undefined>;

/** A workspace whose PR was merged on github.com, not through Zeros, is still
 * recorded "in-review"; gh.prSync detects the merge. Each workspace is checked
 * once until its id leaves `synced`, and once more when its row in review turns
 * merged: the engine's own reader saw it first and leaves the rest to this. A
 * failed check is retried on the next list change, except a missing GitHub
 * sign-in, which those changes cannot repair. */
export function reconcileExternalMerges<W extends ReconciledWorkspace>(
  workspaces: readonly W[],
  synced: CheckedMerges,
  sync: (workspaceId: string) => Promise<PR | null> = ghPrSync,
  onMerged?: (workspace: W, pr: PR) => void,
): void {
  const live = new Set(workspaces.map((workspace) => workspace.id));
  for (const id of synced.keys()) if (!live.has(id)) synced.delete(id);
  for (const workspace of workspaces) {
    const checked = synced.has(workspace.id), turnedMerged = workspace.prState === "merged" && synced.get(workspace.id) !== "merged";
    if (checked || isExternalMergeCandidate(workspace)) synced.set(workspace.id, workspace.prState);
    if (!isExternalMergeCandidate(workspace) || (checked && !turnedMerged)) continue;
    void sync(workspace.id).then(
      (pr) => {
        if (pr?.state !== "merged") return;
        notifyWorkspacesChanged(workspace.repoSlug);
        onMerged?.(workspace, pr);
      },
      (error: unknown) => {
        if ((error as { code?: unknown } | null)?.code !== "NOT_AUTHENTICATED") synced.delete(workspace.id);
      },
    );
  }
}

/** Cloud rows are skipped: reading their PR is a control-plane request, and
 * cloud merge archive stays with the reads the open workspace already makes. */
export function isExternalMergeCandidate(workspace: ReconciledWorkspace): boolean {
  return !isCloudWorkspace(workspace.path) && workspace.status === "in-review" && workspace.prNumber != null;
}

/** The merged pull request to hand automatic archive, or null when the read is
 * not this workspace's merged PR. The engine re-checks the number, head and
 * clean checkout against its own row before archiving. */
export function mergedArchiveTarget(
  workspace: Pick<Workspace, "prNumber" | "branch">,
  pr: Pick<PR, "number" | "state" | "headBranch" | "headSha"> | null | undefined,
): { number: number; head: string } | null {
  if (pr?.state !== "merged" || pr.number !== workspace.prNumber || pr.headBranch !== workspace.branch || !pr.headSha) return null;
  return { number: pr.number, head: pr.headSha };
}
