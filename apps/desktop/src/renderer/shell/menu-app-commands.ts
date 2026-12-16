import { useEffect, useRef } from "react";
import { nativeListen } from "../platform/runtime";
import { isEditableHotkeyTarget } from "./editable-target";

// Main sends these from the app menu (electron/menu.ts): Zeros → Settings…
// and the View menu's panel toggles. `fromKey` marks a choice made with the
// item's key rather than a click.
const MENU_APP_COMMAND_EVENT = "menu-app-command";
const MENU_APP_COMMANDS = ["settings", "toggle-sidebar", "toggle-right-panel"] as const;
type MenuAppCommand = (typeof MENU_APP_COMMANDS)[number];

function parseMenuAppCommand(payload: unknown): { command: MenuAppCommand; fromKey: boolean } | null {
  if (!payload || typeof payload !== "object") return null;
  const { command, fromKey } = payload as Record<string, unknown>;
  if (!MENU_APP_COMMANDS.includes(command as MenuAppCommand)) return null;
  return { command: command as MenuAppCommand, fromKey: fromKey === true };
}

export interface MenuAppCommandHandlers {
  openSettings: () => void;
  toggleSidebar: () => void;
  toggleRightPanel: () => void;
}

/** Settings opens from anywhere, like any Mac app. The panel toggles keep the
 *  window's own rule for their keys: a key press from a text field is typing. */
export function runMenuAppCommand(
  payload: unknown,
  handlers: MenuAppCommandHandlers,
  focused: Element | null,
): void {
  const request = parseMenuAppCommand(payload);
  if (!request) return;
  if (request.command === "settings") return handlers.openSettings();
  if (request.fromKey && isEditableHotkeyTarget(focused)) return;
  if (request.command === "toggle-sidebar") return handlers.toggleSidebar();
  handlers.toggleRightPanel();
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
      runMenuAppCommand(payload, latest.current, document.activeElement);
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}
