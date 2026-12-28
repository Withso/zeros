import React, { useEffect, useState } from "react";
import { FolderX } from "lucide-react";
import { ArchiveIcon } from "../shared/ui/archive-icon";
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tooltip,
} from "../shared/ui/primitives";
import { toast } from "../shared/ui/primitives/elements";
import { ComposerReplacementBar } from "./composer-replacement-bar";
import {
  type Workspace,
  dialogPickFolder,
  workspaceGet,
  workspaceLocate,
  workspaceRecover,
  workspaceReconnectRepository,
  workspaceRestore,
} from "../platform/git";
import { useRecoveringRead } from "../state/use-recovering-read";
import { useBridgeStatus } from "../platform/bridge/use-bridge";
import {
  workspaceRecoveryCache,
  workspaceRecoveryKey,
  readWorkspaceRecovery,
  RECOVERY_MAX_AGE_MS,
} from "../state/workspace-recovery-cache";
import { workspaceLabel } from "./workspace-tabs";
import { type RepositoryRepairIssue, repairMessageParts, workspaceHistoryBanner } from "../state/workspace-history";
import {
  commitConfirmedRestore,
  commitConfirmedRestoreWithFeedback,
  deleteWorkspacePermanently,
  finishRepositoryRepair,
  undoArchiveInFlight,
} from "../state/archive-actions";
import { isWorkspaceArchiving, useWorkspaceArchiving } from "../state/pending-workspaces";
import { useWorkspaceStore } from "../state/store";
import { getActiveBridge } from "../platform/bridge/active-bridge";
import { getActiveTeamId } from "../features/team/active-team";
import { syncProjectsToEngine } from "../state/projects-store";
import { notifyProjectsChanged, notifyWorkspacesChanged } from "../state/use-projects";

export function WorkspaceHistoryBar({
  workspace,
  surfaceActive = true,
}: {
  workspace: Workspace;
  surfaceActive?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const deleting = useWorkspaceArchiving(workspace.id);
  const recoveryKey = workspaceRecoveryKey(workspace);
  const connected = useBridgeStatus(workspace.path) === "connected";
  const recovery = useRecoveringRead(
    workspaceRecoveryCache,
    recoveryKey,
    readWorkspaceRecovery,
    { maxAgeMs: RECOVERY_MAX_AGE_MS, enabled: surfaceActive, connected, folder: workspace.path },
  );
  const [issue, setIssue] = useState<{ key: string | null; reason: RepositoryRepairIssue }>();
  const reason = issue?.key === recoveryKey ? issue.reason : undefined;
  const banner = workspaceHistoryBanner(workspace, recovery.data, reason);
  const parts = banner.action === "Choose the new folder" && reason && "name" in reason
    ? repairMessageParts(reason) : null;
  const canDelete = surfaceActive && banner.action === "Delete workspace…";
  useEffect(() => {
    if (!canDelete) setConfirming(false);
  }, [canDelete, workspace.id]);
  useEffect(() => {
    if (!surfaceActive) return;
    let inFlight = false;
    let cancelled = false;
    let lastSourceCheck = Date.now();
    const check = async () => {
      // An archive still running reads live from the engine; it is not a restore.
      if (document.visibilityState === "hidden" || busy || inFlight || isWorkspaceArchiving(workspace.id)) return;
      inFlight = true;
      try {
        const current = await workspaceGet(workspace.id);
        if (
          !cancelled &&
          current.present !== false &&
          current.archivedAt == null
        ) {
          if (current.repoRoot !== workspace.repoRoot) {
            if (await syncProjectsToEngine()) notifyProjectsChanged();
            if (cancelled) return;
            notifyWorkspacesChanged();
          }
          commitConfirmedRestore(workspace, {
            workspace: current,
            path: current.path,
            branch: current.branch,
            restoredAt: current.lastActiveAt ?? Date.now(),
            conflicts: [],
            adaptations: [],
          });
        }
        if (!cancelled && Date.now() - lastSourceCheck >= 30_000) {
          lastSourceCheck = Date.now();
          if (recoveryKey) workspaceRecoveryCache.invalidate(recoveryKey);
        }
      } catch {
        /* Keep the confirmed state while the engine is unavailable. */
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void check(), 2500);
    window.addEventListener("focus", check);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [workspace, busy, recoveryKey, surfaceActive]);
  const act = async () => {
    if (!surfaceActive || busy || !banner.action) return;
    if (banner.action === "Delete workspace…") {
      if (!isWorkspaceArchiving(workspace.id)) setConfirming(true);
      return;
    }
    if (banner.action === "Unarchive" && undoArchiveInFlight(workspace)) return;
    setBusy(true);
    setError(null);
    try {
      if (recovery.data?.action === "repository" && workspace.archivedAt == null) {
        const bridge = getActiveBridge(), team = getActiveTeamId();
        const current = () => getActiveBridge() === bridge && getActiveTeamId() === team;
        try {
          const folder = await dialogPickFolder({ title: banner.action });
          if (!folder || !current()) return;
          setIssue(undefined);
          const result = await workspaceReconnectRepository(workspace.id, folder);
          if (!current()) return;
          if (result.status === "repaired") finishRepositoryRepair(workspace, result);
          else setIssue({ key: recoveryKey, reason: result.status === "different" ? result
            : { status: "working", name: workspaceLabel(result.workspace) } });
        } catch {
          if (current()) setIssue({ key: recoveryKey, reason: { status: "failed", name: workspaceLabel(workspace) } });
        }
        return;
      }
      let result;
      if (banner.action === "Locate") {
        const folder = await dialogPickFolder({
          title: "Locate the original workspace folder",
          defaultPath: workspace.path,
        });
        if (!folder) return;
        result = await workspaceLocate({
          workspaceId: workspace.id,
          path: folder,
        });
      } else {
        result = await (
          banner.action === "Unarchive" ? workspaceRestore : workspaceRecover
        )({ workspaceId: workspace.id });
      }
      const restored = result.workspace ?? (await workspaceGet(workspace.id));
      if (restored.present === false || restored.archivedAt != null)
        throw new Error("The workspace is still unavailable.");
      commitConfirmedRestoreWithFeedback(workspace, {
        ...result,
        workspace: restored,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      if (recoveryKey) workspaceRecoveryCache.invalidate(recoveryKey);
      notifyWorkspacesChanged(workspace.repoSlug);
    } finally {
      setBusy(false);
    }
  };
  const confirmDelete = async () => {
    if (!canDelete || isWorkspaceArchiving(workspace.id)) return;
    setError(null);
    const result = await deleteWorkspacePermanently(
      workspace,
      useWorkspaceStore.getState().dispatch,
      { missingOnly: true },
    );
    setConfirming(false);
    if (result === "deleted") toast.success("Workspace deleted");
    if (typeof result === "object") {
      if (recoveryKey) workspaceRecoveryCache.invalidate(recoveryKey);
      setError(result.error);
    }
  };
  const Icon = workspace.archivedAt == null ? FolderX : ArchiveIcon;
  return (
    <>
    <ComposerReplacementBar
      icon={<Icon className="text-fg2 size-4 shrink-0" />}
      message={parts ? (
        <span className="flex whitespace-pre">
          {parts[0]}<span className="truncate" title={parts[1]}>{parts[1]}</span>{parts[2]}
        </span>
      ) : banner.message}
      stacked
      details={<>
        {recovery.data?.action === "restore" &&
          recovery.data.snapshotAt != null && (
            <p className="text-fg3 mt-1 text-xs">
              Saved {new Date(recovery.data.snapshotAt).toLocaleString()}.
              Later changes may be unavailable.
            </p>
          )}
        {(error || recovery.error) && (
          <p role="alert" className="text-red-on-bg mt-1 text-xs">
            {error ?? "Couldn't check workspace recovery."}
          </p>
        )}
      </>}
      actions={banner.action && (
        <Button
          variant={banner.action === "Delete workspace…" ? "destructive-secondary" : "secondary"}
          loading={busy || (canDelete && deleting)}
          onClick={() => void act()}
        >
          {banner.action}
        </Button>
      )}
    />
      <Dialog open={canDelete && confirming} onOpenChange={open => !open && !deleting && setConfirming(false)}>
        <DialogContent size="sm" onSubmitShortcut={() => void confirmDelete()} submitDisabled={deleting}>
          <DialogHeader>
            <DialogTitle>Delete workspace?</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              This permanently deletes the workspace. The Git branch is kept.
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button autoFocus variant="ghost" disabled={deleting} onClick={() => setConfirming(false)}>Cancel</Button>
            <Tooltip label="Delete workspace" shortcut="⌘↩">
              <Button variant="destructive" loading={deleting} onClick={() => void confirmDelete()} aria-keyshortcuts="Meta+Enter Control+Enter">Delete workspace</Button>
            </Tooltip>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
