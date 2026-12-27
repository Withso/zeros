// ──────────────────────────────────────────────────────────
// Workspace tab keys: ⌃Tab / ⌃⇧Tab cycle tabs, ⌘W closes one
// ──────────────────────────────────────────────────────────
//
// A window capture handler, so a key reaches it before the focused surface.
// A focused terminal keeps ⌃Tab and ⌃⇧Tab for its shell or TUI (xterm sends
// them on as Tab and back-tab), in every place a terminal renders, Local or
// cloud. ⌘W only stands down in a workbench terminal, which closes itself.

import { useEffect } from "react";

import { isEditableHotkeyTarget } from "./editable-target";
import { closeActiveShellTab, showAdjacentShellTab } from "./shell-tabs-store";
import { workbenchTerminalTarget } from "./terminal/terminal-hotkeys";

export function useShellTabHotkeys(): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      // ⌃Tab / ⌃⇧Tab cycle tabs, as in a browser.
      if (event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Tab") {
        if (target?.closest(".xterm")) return;
        if (showAdjacentShellTab(event.shiftKey ? -1 : 1)) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      // ⌘W closes the tab; ⇧⌘W (the menu bar) closes the window. In a workbench
      // terminal, the terminal panel closes that terminal instead.
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.code === "KeyW") {
        if (target && isEditableHotkeyTarget(target) && target.closest("[data-zeros-native-overlay]")) return;
        if (workbenchTerminalTarget(target)) return;
        // The find bar closes itself first.
        if (target?.closest("[data-find-bar]")) return;
        event.preventDefault();
        event.stopPropagation();
        closeActiveShellTab();
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, []);
}
