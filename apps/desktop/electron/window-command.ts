import { tellWindow } from "./ipc/events";
import type { SideCommand } from "./side-key";

/** What the menu bar and a Browser page have the window do (src/renderer/shell/menu-app-commands.ts). */
export type WindowCommand = "settings" | SideCommand;

export function runWindowCommand(command: WindowCommand): void {
  tellWindow("menu-app-command", { command }, {
    // Showing or hiding a side of a window that isn't there means nothing.
    open: command === "settings" || command === "search-text",
    // Its words are typed in the window. The keyboard follows once the window knows that a page had it.
    ...(command === "search-text" ? { sent: (win) => win.webContents.focus() } : {}),
  });
}
