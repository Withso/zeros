import type { BrowserWindow } from "electron";
import { emitEvent } from "./ipc/events";
import { waitsForShortcut, watchShortcutRecording } from "./shortcut-recording";
import { sideKey } from "./side-key";
import { runWindowCommand } from "./window-command";

/**
 * The presses the window must not get. Chromium reload shortcuts remain active even without menu items, so the window
 * hears of ⌘R (Run) in words, and of the others only while a row of the shortcuts list waits for keys.
 */
export function guardWindowKeys(win: BrowserWindow): void {
  watchShortcutRecording(win);
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const side = sideKey(input);
    if (side?.held) return event.preventDefault();
    // The page of a Browser tab is part of the window and keeps its presses. This one has no menu item that runs it.
    if (side && !side.inMenuBar && !waitsForShortcut(win) && inPage(win)) {
      event.preventDefault();
      return runWindowCommand(side.command);
    }
    const reloadKey = input.key.toLowerCase() === "r" && (input.meta || input.control);
    if (!reloadKey && input.key !== "F5") return;
    event.preventDefault();
    // Only the platform's PRIMARY chord runs (⌘R on macOS, Ctrl+R elsewhere) — on a Mac, Ctrl+R is a common
    // in-terminal keystroke (shell reverse-i-search) and must stay merely swallowed.
    const primary = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    const { key, code, control, alt, shift, meta, isAutoRepeat } = input;
    if (isAutoRepeat || !(waitsForShortcut(win) || (reloadKey && primary && !shift && !alt))) return;
    emitEvent("shortcut-pressed", { key, code, control, alt, shift, meta });
  });
}

const inPage = ({ webContents }: BrowserWindow) => !!webContents.focusedFrame && webContents.focusedFrame !== webContents.mainFrame;
