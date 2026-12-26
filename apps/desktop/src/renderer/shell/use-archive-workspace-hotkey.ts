// ⇧⌘A → Archive the open workspace: the archive of its right-click menu, with
// the same questions and Undo.

import { useEffect } from "react";

import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import type { Workspace } from "../platform/git";
import { navigationShortcutBlocked } from "../shared/lib/navigation-shortcuts";
import { handleShortcutLetter } from "../shared/lib/shortcut-letter";
import { isConcealed, OPEN_OVERLAY_SELECTOR } from "../shared/ui/deferred-focus";
import { useArchiveWorkspace } from "../state/archive-actions";
import { workspaceCanManage } from "../state/cloud-workspace-creators";
import { isLocalMainWorkspace } from "../state/local-main-workspace";
import { pendingWorkspaceMode, usePendingWorkspacesStore } from "../state/pending-workspaces";
import { workspaceIsReadOnly } from "../state/workspace-history";

/** Whether its menu offers Archive now, read at the press. */
function canArchive(workspace: Workspace): boolean {
  const { archivingIds, archiveReverts } = usePendingWorkspacesStore.getState();
  if (isLocalMainWorkspace(workspace) || workspaceIsReadOnly(workspace) || pendingWorkspaceMode(workspace.id)) return false;
  if (workspace.id in archivingIds && !(workspace.id in archiveReverts)) return false;
  return workspace.placement === "remote"
    ? activeRemoteHostBridge()?.mayChange(workspace.path, "workspace.archive") === "yes"
    : workspaceCanManage(workspace);
}

/** A drawer left open on a page out of sight covers nothing. */
function overlayOpen(): boolean {
  return Array.from(document.querySelectorAll(`${OPEN_OVERLAY_SELECTOR}, [aria-modal="true"]`)).some((overlay) => !isConcealed(overlay));
}

/** Fires inside the composer, an editor and the terminal too: ⇧⌘A types and
 *  selects nothing there. Only ⌘: ⌃⇧A selects to the start of the line. */
export function useArchiveWorkspaceHotkey(workspace: Workspace | null, enabled: boolean): void {
  const archiveWorkspace = useArchiveWorkspace();
  useEffect(() => {
    if (!enabled || !workspace) return;
    const handler = (event: KeyboardEvent) => {
      if (!event.metaKey || !event.shiftKey || event.ctrlKey || event.altKey) return;
      if (navigationShortcutBlocked(event) || overlayOpen() || !canArchive(workspace)) return;
      handleShortcutLetter(event, "a", () => {
        // The next workspace is open by then: a held key takes only one.
        if (!event.repeat) void archiveWorkspace(workspace);
      });
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [archiveWorkspace, enabled, workspace]);
}
