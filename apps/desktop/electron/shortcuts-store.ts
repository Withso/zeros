import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  patchShortcutChanges,
  readShortcutChange,
  resolveShortcuts,
  type ShortcutChange,
  type ShortcutChanges,
  type ShortcutPatch,
  type ShortcutStates,
} from "../shared/shortcut-changes";
import { zerosDataDir } from "../src/engine/db/paths";
import { readBoundedUtf8FileSync } from "../src/engine/files/bounded-read-sync";

/**
 * The shortcuts the person changed on this Mac, for every account. The main process owns the file: the menu needs it
 * before the window opens.
 */

export const SHORTCUTS_FILE = "shortcuts.json";
const MAX_FILE_BYTES = 64 * 1024;

const shortcutsPath = () => path.join(zerosDataDir(), SHORTCUTS_FILE);

let changes: ShortcutChanges | null = null;
let states: ShortcutStates | null = null;
/** The file can't be read. It stays as it is until the first change, which keeps it beside the new one. */
let damaged = false;

export function resetShortcutsStoreForTesting(): void {
  changes = null;
  states = null;
  damaged = false;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readFile(): ShortcutChanges {
  let text: string;
  try {
    text = readBoundedUtf8FileSync(shortcutsPath(), MAX_FILE_BYTES, { noFollow: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return {};
    throw error;
  }
  const stored = JSON.parse(text) as unknown;
  if (!isRecord(stored) || stored.version !== 1 || !isRecord(stored.changes)) throw new Error("unrecognized format");
  // One wrong entry costs only itself.
  const entries = Object.entries(stored.changes).map(([id, value]) => [id, readShortcutChange(value)] as const);
  return Object.fromEntries(entries.filter((entry): entry is [string, ShortcutChange] => entry[1] !== null));
}

export function shortcutChanges(): ShortcutChanges {
  if (changes) return changes;
  try {
    changes = readFile();
  } catch {
    damaged = true;
    changes = {};
    console.warn(`[shortcuts] ${SHORTCUTS_FILE} could not be read; the standard shortcuts are on and the file is left alone`);
  }
  return changes;
}

/** The keys every command has now. */
export function shortcutStates(): ShortcutStates {
  return (states ??= resolveShortcuts(shortcutChanges()));
}

/** Saves the patch and returns every change. Throws when it could not be saved; then nothing changed. */
export function saveShortcutChanges(patch: ShortcutPatch): ShortcutChanges {
  const next = patchShortcutChanges(shortcutChanges(), patch);
  const text = `${JSON.stringify({ version: 1, changes: next })}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw new Error("too many shortcut changes");
  const file = shortcutsPath();
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    if (damaged && existsSync(file)) renameSync(file, `${file}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    damaged = false;
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  changes = next;
  states = null;
  return next;
}
