import { useCallback, useEffect, type RefObject } from "react";
import { hasShortcutPriorityClaim } from "../../features/agent/shortcut-priority";
import { navigationShortcutBlocked, resolveNavigationShortcut, type NavigationDirection } from "../../shared/lib/navigation-shortcuts";
import { useShortcut } from "../../state/shortcuts";
import { useWorkspaceStore } from "../../state/store";

/** Steps the pane's chat tabs and the sessions above them. A step returns false
 * when there is nothing to step from, which leaves the press to others. */
export function usePaneNavigationHotkeys(
  rootRef: RefObject<HTMLElement | null>,
  stepChatTab: (direction: NavigationDirection) => boolean,
  stepParentSession: (direction: NavigationDirection) => boolean,
): void {
  // Capture also reaches the portaled composer/terminal body. Only the pane
  // containing keyboard focus owns these keys.
  const ownsKey = useCallback((event: KeyboardEvent) =>
    event.target instanceof Node && !!rootRef.current?.contains(event.target) &&
    !hasShortcutPriorityClaim() && !navigationShortcutBlocked(event) &&
    useWorkspaceStore.getState().activePage === "workspace", [rootRef]);
  const chatTabKeys = {
    capture: true,
    // A focused terminal keeps ⇧⌘[ and ⇧⌘].
    when: (event: KeyboardEvent, chosen: boolean) => ownsKey(event) && (chosen || !(event.target as Element).closest(".xterm")),
  };
  useShortcut("cycle-chat-tabs", () => stepChatTab(-1), chatTabKeys);
  useShortcut("cycle-chat-tabs.2", () => stepChatTab(1), chatTabKeys);
  useShortcut("parent-session", () => stepParentSession(-1), { capture: true, when: ownsKey });
  useShortcut("parent-session.2", () => stepParentSession(1), { capture: true, when: ownsKey });
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    // On the pane: a question card listens on the window, and pages with the arrows first.
    const handler = (event: KeyboardEvent) => {
      const shortcut = resolveNavigationShortcut(event);
      if (shortcut?.kind !== "chat-tab" || !ownsKey(event) || !stepChatTab(shortcut.direction)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    root.addEventListener("keydown", handler, true);
    return () => root.removeEventListener("keydown", handler, true);
  }, [ownsKey, rootRef, stepChatTab]);
}
