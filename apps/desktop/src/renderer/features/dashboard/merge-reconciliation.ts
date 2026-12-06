import { ghPrSync, type PR, type Workspace } from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { notifyWorkspacesChanged } from "../../state/use-projects";

/** A workspace whose PR was merged on github.com, not through Zeros, is still
 * recorded "in-review"; gh.prSync detects the merge. Each workspace is checked
 * once per dashboard mount. A failed check is retried on the next list change,
 * except a missing GitHub sign-in, which those changes cannot repair. */
export function reconcileExternalMerges(
  workspaces: readonly Pick<Workspace, "id" | "path" | "status" | "prNumber" | "repoSlug">[],
  synced: Set<string>,
  sync: (workspaceId: string) => Promise<PR | null> = ghPrSync,
): void {
  const live = new Set(workspaces.map((workspace) => workspace.id));
  for (const id of synced) if (!live.has(id)) synced.delete(id);
  for (const workspace of workspaces) {
    if (isCloudWorkspace(workspace.path) || workspace.status !== "in-review" || workspace.prNumber == null || synced.has(workspace.id)) continue;
    synced.add(workspace.id);
    void sync(workspace.id).then(
      (pr) => { if (pr?.state === "merged") notifyWorkspacesChanged(workspace.repoSlug); },
      (error: unknown) => {
        if ((error as { code?: unknown } | null)?.code !== "NOT_AUTHENTICATED") synced.delete(workspace.id);
      },
    );
  }
}
