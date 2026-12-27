import { emitEvent, getMainWindow } from "./ipc/events";
import type { SideCommand } from "./side-key";

/** What the menu bar and a Browser page have the window do (src/renderer/shell/menu-app-commands.ts). */
export type WindowCommand = "settings" | SideCommand;

export function runWindowCommand(command: WindowCommand): void {
  emitEvent("menu-app-command", { command });
  // Its words are typed in the window. The keyboard follows once the window knows that a page had it.
  if (command === "search-text") getMainWindow()?.webContents.focus();
}
