import { useEffect, useRef } from "react";

import { ghPrSync, type PR, type Workspace } from "../../platform/git";
import { branchDisplayName } from "../../shared/lib/branch-name";
import { pollWhileForeground } from "../../shared/lib/element-activity";
import { toast } from "../../shared/ui/primitives/elements";
import { unarchiveAndOpenWorkspace, useArchiveWorkspace } from "../../state/archive-actions";
import { useLiveWorkspaces } from "../../state/use-projects";
import { loadResolvedSettings } from "../../features/settings/use-settings";
import {
  type CheckedMerges,
  isExternalMergeCandidate,
  mergedArchiveTarget,
  reconcileExternalMerges,
} from "../../features/dashboard/merge-reconciliation";

type MergedArchiveOptions = {
  mergedPullRequest: { number: number; head: string };
  onDeferred: () => void;
  onArchived: (archived: Workspace) => void;
};

/** The one confirmation for an automatic archive, wherever the merge was seen. */
export function announceMergedArchive(archived: Workspace): void {
  toast.info(`Archived ${archived.title || branchDisplayName(archived.branch)} after its PR merged.`, {
    id: `archived-${archived.id}`,
    action: { label: "Unarchive", onClick: () => unarchiveAndOpenWorkspace(archived) },
  });
}

/** An opted-in workspace still in review is read again on return to Zeros, at most once a minute. */
const RECHECK_MIN_AGE_MS = 60_000;
const RECHECK_POLL_MS = 300_000;
/** Matches the PR bar: an agent or process still working retries after this. */
const DEFERRED_RETRY_MS = 30_000;

export interface MergedArchiveDeps {
  sync: (workspaceId: string) => Promise<PR | null>;
  archiveOnMerge: (workspace: Workspace) => Promise<boolean>;
  archive: (workspace: Workspace, opts: MergedArchiveOptions) => Promise<void>;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => () => void;
}

/** Home's merge reconciliation, run for every Local workspace: when a read
 * finds a PR merged and the repository has Archive on merge on, archive it
 * with that merged head. The engine refuses a changed setting, PR or head, a
 * dirty checkout, and a workspace whose agents or processes are still working
 * (then this retries, as the PR bar does). Cloud rows are never read here. */
export function createMergedArchiveCoordinator(deps: MergedArchiveDeps) {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((run, ms) => { const id = setTimeout(run, ms); return () => clearTimeout(id); });
  const synced: CheckedMerges = new Map();
  const checkedAt = new Map<string, number>();
  const attempted = new Set<string>();
  const timers = new Set<() => void>();
  let latest: readonly Workspace[] = [];
  let disposed = false;

  const sync = (workspaceId: string) => {
    checkedAt.set(workspaceId, now());
    return deps.sync(workspaceId);
  };
  const enabled = (workspace: Workspace) => deps.archiveOnMerge(workspace).catch(() => false);

  const attempt = (workspace: Workspace, target: { number: number; head: string }) => {
    const key = JSON.stringify([workspace.id, target.number, target.head]);
    // The open workspace's own PR bar can have archived it since.
    if (disposed || attempted.has(key) || !latest.some((row) => row.id === workspace.id)) return;
    attempted.add(key);
    void deps.archive(workspace, {
      mergedPullRequest: target,
      onDeferred: () => {
        const cancel = setTimer(() => {
          timers.delete(cancel);
          attempted.delete(key);
          const current = latest.find((row) => row.id === workspace.id);
          if (current?.prNumber === target.number && current.branch === workspace.branch) attempt(current, target);
        }, DEFERRED_RETRY_MS);
        timers.add(cancel);
      },
      onArchived: announceMergedArchive,
    }).catch(() => undefined);
  };

  const onMerged = (workspace: Workspace, pr: PR) => {
    const target = mergedArchiveTarget(workspace, pr);
    if (!target) return;
    void enabled(workspace).then((on) => { if (on) attempt(workspace, target); });
  };

  const reconcile = (workspaces: readonly Workspace[]) => {
    if (disposed) return;
    latest = workspaces;
    const live = new Set(workspaces.map((workspace) => workspace.id));
    for (const id of checkedAt.keys()) if (!live.has(id)) checkedAt.delete(id);
    reconcileExternalMerges(workspaces, synced, sync, onMerged);
  };

  return {
    reconcile,
    /** On return to Zeros and every few minutes: look again at opted-in workspaces still in review. */
    async recheck(): Promise<void> {
      const due = latest.filter((workspace) =>
        isExternalMergeCandidate(workspace) && synced.has(workspace.id) &&
        now() - (checkedAt.get(workspace.id) ?? 0) >= RECHECK_MIN_AGE_MS);
      const opted = await Promise.all(due.map(enabled));
      if (disposed) return;
      due.forEach((workspace, index) => { if (opted[index]) synced.delete(workspace.id); });
      reconcile(latest);
    },
    dispose(): void {
      disposed = true;
      for (const cancel of timers) cancel();
      timers.clear();
    },
  };
}

async function archiveOnMergeEnabled(workspace: Workspace): Promise<boolean> {
  const resolved = await loadResolvedSettings(workspace.path, workspace.repoRoot, workspace.organizationId ?? undefined);
  return (resolved?.effective.git as { archive_on_merge?: boolean } | undefined)?.archive_on_merge === true;
}

/** Mounted once by the shell so a merge is noticed on any page. */
export function useMergedArchiveCoordinator(): void {
  const { workspaces } = useLiveWorkspaces();
  const archiveWorkspace = useArchiveWorkspace();
  const coordinatorRef = useRef<ReturnType<typeof createMergedArchiveCoordinator> | null>(null);
  useEffect(() => {
    const coordinator = createMergedArchiveCoordinator({ sync: ghPrSync, archiveOnMerge: archiveOnMergeEnabled, archive: archiveWorkspace });
    coordinatorRef.current = coordinator;
    const stop = pollWhileForeground(() => void coordinator.recheck(), RECHECK_POLL_MS);
    return () => {
      stop();
      coordinator.dispose();
      if (coordinatorRef.current === coordinator) coordinatorRef.current = null;
    };
  }, [archiveWorkspace]);
  // Declared after the owner effect, so a new coordinator reads the list too.
  useEffect(() => { coordinatorRef.current?.reconcile(workspaces); }, [workspaces, archiveWorkspace]);
}
