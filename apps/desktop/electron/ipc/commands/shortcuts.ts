import { BrowserWindow, shell } from "electron";
import { readShortcutChange, type ShortcutChange, type ShortcutPatch } from "../../../shared/shortcut-changes";
import { refreshAppMenu } from "../../menu";
import { recordShortcuts } from "../../shortcut-recording";
import { forgetShortcuts, savedShortcuts, saveShortcutChanges } from "../../shortcuts-store";
import type { CommandHandler } from "../router";

/** Keyboard > Keyboard Shortcuts, which has the keys that macOS takes itself. */
const SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.keyboard?Shortcuts";

/** `shortcuts_get`: what the person changed on this Mac. `again` reads the file once more. */
export const shortcutsGet: CommandHandler = async (args) => {
  if ((args as { again?: unknown } | undefined)?.again === true) {
    forgetShortcuts();
    refreshAppMenu();
  }
  return savedShortcuts();
};

/** `shortcuts_save`: change, turn off (or, with null, reset) some shortcuts; returns what is saved now. */
export const shortcutsSave: CommandHandler = async (args) => {
  const patch = readPatch((args as { patch?: unknown } | undefined)?.patch);
  if (!patch) throw new Error("shortcuts_save: not a patch");
  saveShortcutChanges(patch);
  refreshAppMenu();
  return savedShortcuts();
};

/** `shortcuts_record`: a row of the shortcuts list waits for keys, or no longer does. */
export const shortcutsRecord: CommandHandler = async (args, event) => {
  const on = (args as { on?: unknown } | undefined)?.on === true;
  recordShortcuts(on ? BrowserWindow.fromWebContents(event.sender) : null);
};

export const shortcutsOpenSettings: CommandHandler = () => shell.openExternal(SETTINGS_URL);

function readPatch(value: unknown): ShortcutPatch | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const patch: Record<string, ShortcutChange | null> = {};
  for (const [id, change] of Object.entries(value)) {
    const read = readShortcutChange(change);
    if (change !== null && !read) return null;
    patch[id] = read;
  }
  return patch;
}
