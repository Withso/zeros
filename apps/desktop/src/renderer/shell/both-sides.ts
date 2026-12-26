// ⌘. hides the sidebar and the right panel together, and brings back what it hid.
import { useEffect, useRef } from "react";

import { isMacPlatform } from "../platform/external-links";
import { matchesShortcutPeriod } from "../shared/lib/shortcut-letter";
import { getShellTabs } from "./shell-tabs-store";
import { setSidebarCollapsed, sidebarCollapsed, useSidebarCollapsed } from "./sidebar-collapsed";
import { closeSidebarPeek, dockSidebarPeek } from "./sidebar-peek";

export interface ShellSides {
  sidebar: boolean;
  panel: boolean;
}

/** What was hidden, by workspace tab: every tab keeps its own layout. The tab
 * strip holds one organization's tabs, so its list can't tell which are gone. */
const hiddenByTab = new Map<string, ShellSides>();
const MAX_TABS = 50;
const activeTab = () => getShellTabs().activeId ?? "";

/** The sides to show next: neither while one is open, otherwise those hidden
 * here before, or everything the page has. */
export function nextShellSides(open: ShellSides, available: ShellSides): ShellSides {
  const tab = activeTab();
  const hidden = hiddenByTab.get(tab) ?? available;
  hiddenByTab.delete(tab);
  if (open.sidebar || open.panel) {
    hiddenByTab.set(tab, open);
    if (hiddenByTab.size > MAX_TABS) hiddenByTab.delete(hiddenByTab.keys().next().value!);
    return { sidebar: false, panel: false };
  }
  const back = { sidebar: hidden.sidebar && available.sidebar, panel: hidden.panel && available.panel };
  return back.sidebar || back.panel ? back : available;
}

export function matchesBothSidesHotkey(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat" | "isComposing">,
): boolean {
  return (
    // Terminal programs on a Mac may use Control with a full stop themselves.
    (event.metaKey || (event.ctrlKey && !isMacPlatform())) &&
    !event.altKey && !event.shiftKey && !event.repeat && !event.isComposing &&
    matchesShortcutPeriod(event)
  );
}

let toggleShown: (() => void) | null = null;

/** The command palette's row for ⌘. */
export function toggleBothSides(): void {
  toggleShown?.();
}

export function useBothSidesToggle(shell: {
  /** The page on screen has a sidebar column, and a right panel. */
  available: ShellSides;
  workbenchCollapsed: boolean;
  toggleWorkbench: () => void;
  revealWorkbench: () => void;
}): void {
  const latest = useRef(shell);
  useEffect(() => {
    latest.current = shell;
  });
  // A side opened by hand ends what was hidden here. One effect for each side:
  // a tab switch can change them in two renders.
  const { workbenchCollapsed } = shell;
  const sidebarHidden = useSidebarCollapsed();
  useEffect(() => {
    if (!workbenchCollapsed) hiddenByTab.delete(activeTab());
  }, [workbenchCollapsed]);
  useEffect(() => {
    if (!sidebarHidden) hiddenByTab.delete(activeTab());
  }, [sidebarHidden]);
  useEffect(() => {
    const toggle = () => {
      const { available, workbenchCollapsed, toggleWorkbench, revealWorkbench } = latest.current;
      if (!available.sidebar && !available.panel) return;
      const open = { sidebar: available.sidebar && !sidebarCollapsed(), panel: available.panel && !workbenchCollapsed };
      const next = nextShellSides(open, available);
      if (open.panel) toggleWorkbench();
      else if (next.panel) revealWorkbench();
      if (open.sidebar) setSidebarCollapsed(true);
      else if (!next.sidebar) closeSidebarPeek({ instant: true });
      else if (!dockSidebarPeek()) setSidebarCollapsed(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // A Design canvas with the keyboard claims the key for its own panels.
      if (event.defaultPrevented || !matchesBothSidesHotkey(event)) return;
      event.preventDefault();
      toggle();
    };
    toggleShown = toggle;
    window.addEventListener("keydown", onKeyDown);
    return () => {
      if (toggleShown === toggle) toggleShown = null;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
}

export function resetBothSidesForTests(): void {
  hiddenByTab.clear();
}
