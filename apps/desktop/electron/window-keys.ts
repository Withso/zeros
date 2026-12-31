import type { BrowserWindow, Input, WebContents } from "electron";
import { emitEvent } from "./ipc/events";
import { waitsForShortcut, watchShortcutRecording } from "./shortcut-recording";
import { sideKey } from "./side-key";
import { runWindowCommand } from "./window-command";

/** The platform's own ⌘R: ⌘R on macOS, Ctrl+R elsewhere. The window doesn't get it, and is told of it in words instead. */
export function isToldPress({ key, control, alt, shift, meta }: Pick<Input, "key" | "control" | "alt" | "shift" | "meta">): boolean {
  return key.toLowerCase() === "r" && !shift && !alt && (process.platform === "darwin" ? meta && !control : control && !meta);
}

/**
 * The presses the window must not get. Chromium reload shortcuts remain active even without menu items, so the window
 * hears of ⌘R (Run) in words, and of the others only while a row of the shortcuts list waits for keys.
 */
export function guardWindowKeys(win: BrowserWindow): void {
  watchShortcutRecording(win);
  guardKeys(win, win.webContents);
}

/** Also those of a page that lies over the window and has contents of its own. */
export function guardKeys(win: BrowserWindow, contents: WebContents): void {
  const inPage = () => contents !== win.webContents || (!!contents.focusedFrame && contents.focusedFrame !== contents.mainFrame);
  contents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const side = sideKey(input);
    if (side?.held) return event.preventDefault();
    // The page of a Browser tab is part of the window and keeps its presses. This one has no menu item that runs it.
    if (side && !side.inMenuBar && !waitsForShortcut(win) && inPage()) {
      event.preventDefault();
      return runWindowCommand(side.command);
    }
    const reloadKey = input.key.toLowerCase() === "r" && (input.meta || input.control);
    if (!reloadKey && input.key !== "F5") return;
    const mac = process.platform === "darwin";
    // On a Mac, Ctrl+R belongs to the program in a terminal (it searches a shell's history). The window cancels it where
    // nothing used it (state/shortcuts.ts); the page of a Browser tab has no such listener.
    const forTerminal = mac && reloadKey && !input.meta && !input.shift && !input.alt;
    if (forTerminal && !waitsForShortcut(win) && !inPage()) return;
    event.preventDefault();
    const { key, code, control, alt, shift, meta, isAutoRepeat } = input;
    if (isAutoRepeat || !(waitsForShortcut(win) || isToldPress(input))) return;
    emitEvent("shortcut-pressed", { key, code, control, alt, shift, meta });
  });
}
