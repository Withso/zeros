// ──────────────────────────────────────────────────────────
// Workspace tab keys: ⌃Tab / ⌃⇧Tab cycle tabs, ⌘W closes one
// ──────────────────────────────────────────────────────────
//
// They reach the window before the focused surface.
// A focused terminal keeps ⌃Tab and ⌃⇧Tab for its shell or TUI (xterm sends
// them on as Tab and back-tab), in every place a terminal renders, Local or
// cloud. ⌘W only stands down in a workbench terminal, which closes itself.

import { isShortcut, useShortcut } from "../state/shortcuts";
import { isEditableHotkeyTarget } from "./editable-target";
import { closeActiveShellTab, showAdjacentShellTab } from "./shell-tabs-store";
import { terminalKeysAllowed, workbenchTerminalTarget } from "./terminal/terminal-hotkeys";

const inside = (event: KeyboardEvent, selector: string) => event.target instanceof Element && event.target.closest(selector) !== null;

export function useShellTabHotkeys(): void {
  const cycle = {
    capture: true,
    when: (event: KeyboardEvent, chosen: boolean) => terminalKeysAllowed(event) && (chosen || !inside(event, ".xterm")),
  };
  useShortcut("next-tab", () => showAdjacentShellTab(1), cycle);
  useShortcut("next-tab.2", () => showAdjacentShellTab(-1), cycle);
  // Close window is a shortcut of the menu bar. In a workbench terminal, the
  // terminal panel closes that terminal instead.
  useShortcut("close-tab", closeActiveShellTab, {
    capture: true,
    // The find bar closes itself first.
    when: (event) => terminalKeysAllowed(event) && !inside(event, "[data-find-bar]") &&
      !(inside(event, "[data-zeros-native-overlay]") && isEditableHotkeyTarget(event.target)) &&
      !(workbenchTerminalTarget(event.target) && isShortcut(event, "close-terminal")),
  });
}
