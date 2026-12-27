import { useEffect } from "react";
import type { Workspace } from "../platform/git";
import { hasShortcutPriorityClaim } from "../features/agent/shortcut-priority";
import { getActiveOrganizationIdSnapshot } from "../features/team/team-store";
import { adjacentNavigationIndex, navigationShortcutBlocked, resolveNavigationShortcut, type NavigationDirection } from "../shared/lib/navigation-shortcuts";
import { useShortcut } from "../state/shortcuts";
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
  const keys = {
    capture: true,
    // The owner can change before React renders the new list.
    when: (event: KeyboardEvent) => getActiveOrganizationIdSnapshot() === organizationId &&
      !hasShortcutPriorityClaim() && !navigationShortcutBlocked(event),
  };
  const step = (direction: NavigationDirection) => () => {
    const state = useWorkspaceStore.getState();
    const current = state.activePage === "workspace"
      ? findWorkspaceForFolder(selectActiveFolder(state), workspaces)
      : null;
    const index = adjacentNavigationIndex(workspaces.length, current ? workspaces.indexOf(current) : -1, direction);
    const target = index === null ? null : workspaces[index];
    if (!target) return false;
    if (target !== current) onSelect(target);
  };
  useShortcut("previous-workspace", step(-1), keys);
  useShortcut("next-workspace", step(1), keys);
  useShortcut("create-workspace", () => onCreate(), keys);
  useShortcut("create-workspace-from-source", () => onCreateFromSource?.(), { ...keys, enabled: !!onCreateFromSource });
  useShortcut("next-chat-needs-you", () => void openNextChatNeedingYou(), keys);
  useEffect(() => {
    // ⌘1–⌘8 go to that tab and ⌘9 to the last one.
    const handler = (event: KeyboardEvent) => {
      if (getActiveOrganizationIdSnapshot() !== organizationId) return;
      if (hasShortcutPriorityClaim() || navigationShortcutBlocked(event)) return;
      const shortcut = resolveNavigationShortcut(event);
      if (shortcut?.kind !== "workspace-number" || !showShellTabNumber(shortcut.index + 1)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [organizationId]);
}
