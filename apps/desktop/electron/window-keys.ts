import type { BrowserWindow } from "electron";
import { emitEvent } from "./ipc/events";
import { handToWaitingRow, watchShortcutRecording } from "./shortcut-recording";
import { sideKey } from "./side-key";

/**
 * The presses the window must not get. Chromium reload shortcuts remain active even without menu items; the
 * unmodified primary R chord emits run-shortcut instead.
 */
export function guardWindowKeys(win: BrowserWindow): void {
  watchShortcutRecording(win);
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (sideKey(input)?.held) return event.preventDefault();
    const reloadKey = input.key.toLowerCase() === "r" && (input.meta || input.control);
    if (!reloadKey && input.key !== "F5") return;
    event.preventDefault();
    if (handToWaitingRow(win, input)) return;
    // Only the platform's PRIMARY chord runs (⌘R on macOS, Ctrl+R elsewhere) — on a Mac, Ctrl+R is a common
    // in-terminal keystroke (shell reverse-i-search) and must stay merely swallowed.
    const primary = process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    if (reloadKey && primary && !input.shift && !input.alt) emitEvent("run-shortcut", {});
  });
}
