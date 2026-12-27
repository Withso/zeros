import { BrowserWindow } from "electron";
import { readShortcutChange, type ShortcutChange, type ShortcutPatch } from "../../../shared/shortcut-changes";
import { refreshAppMenu } from "../../menu";
import { recordShortcuts } from "../../shortcut-recording";
import { saveShortcutChanges, shortcutChanges } from "../../shortcuts-store";
import type { CommandHandler } from "../router";

/** `shortcuts_get`: what the person changed on this Mac. */
export const shortcutsGet: CommandHandler = async () => shortcutChanges();

/** `shortcuts_save`: change, turn off (or, with null, reset) some shortcuts; returns every change. */
export const shortcutsSave: CommandHandler = async (args) => {
  const patch = readPatch((args as { patch?: unknown } | undefined)?.patch);
  if (!patch) throw new Error("shortcuts_save: not a patch");
  const changes = saveShortcutChanges(patch);
  refreshAppMenu();
  return changes;
};

/** `shortcuts_record`: a row of the shortcuts list waits for keys, or no longer does. */
export const shortcutsRecord: CommandHandler = async (args, event) => {
  const on = (args as { on?: unknown } | undefined)?.on === true;
  recordShortcuts(on ? BrowserWindow.fromWebContents(event.sender) : null);
};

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
