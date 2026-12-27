import { useEffect, useRef } from "react";
import { nativeInvoke, nativeListen } from "../platform/runtime";
import { useShortcut } from "../state/shortcuts";

// Main sends these from the app menu (electron/menu.ts): Zeros → Settings…,
// Edit → Search Text in Files… and the View menu's panel toggles. The window
// claims the keys of the last two itself; one that arrives here came from a
// Browser tab, whose page is a view of its own, so where this window's focus
// was says nothing.
const MENU_APP_COMMAND_EVENT = "menu-app-command";

export interface MenuAppCommandHandlers {
  openSettings: () => void;
  toggleSidebar: () => void;
  toggleRightPanel: () => void;
  toggleBothSides: () => void;
  searchText: () => void;
}

export function runMenuAppCommand(payload: unknown, handlers: MenuAppCommandHandlers): void {
  switch ((payload as { command?: unknown } | null)?.command) {
    case "settings": return handlers.openSettings();
    case "toggle-sidebar": return handlers.toggleSidebar();
    case "toggle-right-panel": return handlers.toggleRightPanel();
    case "toggle-both-sides": return handlers.toggleBothSides();
    case "search-text": return handlers.searchText();
  }
}

export function useMenuAppCommands(handlers: MenuAppCommandHandlers): void {
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void nativeListen(MENU_APP_COMMAND_EVENT, (payload) => {
      runMenuAppCommand(payload, latest.current);
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  useShortcut("open-settings", () => handlers.openSettings());
  useShortcut("close-window", () => void nativeInvoke("window_close"));
}
