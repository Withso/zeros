import type { BrowserWindow, Input } from "electron";
import { emitEvent } from "./ipc/events";
import { setMenuKeysPaused } from "./menu";
import { onWindowClosed } from "./window-closed";

/**
 * While a row of the shortcuts list waits for new keys, the window reads every press: the menu bar gives up its keys,
 * and the keys Zeros swallows (⌘R, F5) are handed over.
 */
let recording: BrowserWindow | null = null;

export function recordShortcuts(win: BrowserWindow | null): void {
  if (recording === win) return;
  if (recording && !recording.isDestroyed()) recording.webContents.setIgnoreMenuShortcuts(false);
  recording = win;
  win?.webContents.setIgnoreMenuShortcuts(true);
  setMenuKeysPaused(win !== null);
}

/** A press the window won't see by itself; true when a row waits for it. */
export function handToWaitingRow(win: BrowserWindow, { key, code, control, alt, shift, meta, isAutoRepeat }: Input): boolean {
  if (recording !== win) return false;
  if (!isAutoRepeat) emitEvent("shortcut-pressed", { key, code, control, alt, shift, meta });
  return true;
}

/** Nothing may keep the menu without its keys: a reload, a crash or another app in front ends the wait. */
export function watchShortcutRecording(win: BrowserWindow): void {
  const stop = () => { if (recording === win) recordShortcuts(null); };
  win.on("blur", stop);
  onWindowClosed(win, stop);
  win.webContents.on("render-process-gone", stop);
  win.webContents.on("did-start-navigation", (details) => { if (details.isMainFrame && !details.isSameDocument) stop(); });
}
