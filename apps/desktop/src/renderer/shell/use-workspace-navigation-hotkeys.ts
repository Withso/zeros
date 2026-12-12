import { useEffect } from "react";
import type { Workspace } from "../platform/git";
import { hasShortcutPriorityClaim } from "../features/agent/shortcut-priority";
import { getActiveOrganizationIdSnapshot } from "../features/team/team-store";
import { adjacentNavigationIndex, navigationShortcutBlocked, resolveNavigationShortcut } from "../shared/lib/navigation-shortcuts";
import { selectActiveFolder, useWorkspaceStore } from "../state/store";
import { findWorkspaceForFolder } from "../state/workspace-resolution";
import { openNextChatNeedingYou } from "./next-chat-needs-you";
import { showShellTabNumber } from "./shell-tabs-actions";

/** ⌥⌘↑/↓ step through the sidebar's owner-filtered, sorted projection, even
 * while the sidebar itself is collapsed; ⌘1–9 pick workspace tabs; ⌘N opens
 * Create and ⇧⌘N opens it with its source picker; ⇧⌘U opens the next chat
 * that needs the user. Capture precedes editor keys. */
export function useWorkspaceNavigationHotkeys({ workspaces, onSelect, onCreate, onCreateFromSource }: {
  workspaces: readonly Workspace[];
  onSelect: (workspace: Workspace) => void;
  onCreate: () => void;
  onCreateFromSource?: () => void;
}): void {
  const organizationId = getActiveOrganizationIdSnapshot();
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // The owner can change before React installs the new list's listener.
      if (getActiveOrganizationIdSnapshot() !== organizationId) return;
      if (hasShortcutPriorityClaim() || navigationShortcutBlocked(event)) return;
      const shortcut = resolveNavigationShortcut(event);
      if (!shortcut) return;
      if (shortcut.kind === "create-workspace") {
        event.preventDefault();
        event.stopPropagation();
        onCreate();
        return;
      }
      if (shortcut.kind === "create-workspace-from-source") {
        if (!onCreateFromSource) return;
        event.preventDefault();
        event.stopPropagation();
        onCreateFromSource();
        return;
      }
      if (shortcut.kind === "next-chat-needs-you") {
        event.preventDefault();
        event.stopPropagation();
        openNextChatNeedingYou();
        return;
      }
      // ⌘1–⌘8 go to that tab and ⌘9 to the last one.
      if (shortcut.kind === "workspace-number") {
        if (showShellTabNumber(shortcut.index + 1)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (shortcut.kind !== "workspace") return;
      const state = useWorkspaceStore.getState();
      const current = state.activePage === "workspace"
        ? findWorkspaceForFolder(selectActiveFolder(state), workspaces)
        : null;
      const index = adjacentNavigationIndex(
        workspaces.length, current ? workspaces.indexOf(current) : -1, shortcut.direction,
      );
      const target = index === null ? null : workspaces[index];
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      if (target !== current) onSelect(target);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [organizationId, workspaces, onSelect, onCreate, onCreateFromSource]);
}
