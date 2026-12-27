// Which keys a person can choose, and what the list says about the others.

import { controlKeyLimit, parseShortcut, type ShortcutKeys, type ShortcutPress } from "./shortcut-keys";
import type { ShortcutDef } from "./shortcut-table";

/** What macOS or Zeros always does with these keys. */
const RESERVED: Record<string, string> = {
  "⌘Q": "quits Zeros",
  "⌘H": "hides Zeros",
  "⌥⌘H": "hides the other apps",
  "⌘M": "minimizes the window",
  "⌘C": "copies",
  "⌘V": "pastes",
  "⌘X": "cuts",
  "⌘A": "selects everything",
  "⌘Z": "undoes",
  "⇧⌘Z": "redoes",
  "⌘S": "saves",
  "⌘↵": "sends or confirms",
  "⇧⌘↵": "allows for the whole project",
  "⌃⌘F": "toggles full screen",
  "⇧⌘=": "zooms in",
  "⌥⌘I": "opens the developer tools",
};

/** Why nothing, or nothing in this place, can have these keys, or null. */
export function shortcutProblem({ keys }: ShortcutKeys, press: ShortcutPress, place?: ShortcutDef["place"]): string | null {
  const { control, alt, shift, meta, key } = parseShortcut(keys);
  // The window never gets these: they would reload it.
  if (key === "F5" || (key === "R" && (control || (meta && shift)) && !alt)) return `Zeros can't use ${keys}. Press other keys.`;
  if (/^F\d+$/.test(key)) return null;
  if (!control && !meta) {
    if (press.key === "Dead") return `${keys} starts an accent. Add ⌘ or ⌃.`;
    if (alt && press.key.length === 1 && press.key.trim()) return `${keys} types ${press.key}. Add ⌘ or ⌃.`;
    const types = /^\p{L}$/u.test(key) ? "types a letter" : /^\d$/.test(key) ? "types a number" : key.length === 1 && !/[←→↑↓↵⌫⌦↖↘⇞⇟]/.test(key) ? "types a sign" : "is used in text";
    return `${keys} ${types}. Add ⌘ or ⌃.`;
  }
  if (Object.hasOwn(RESERVED, keys)) return `${keys} always ${RESERVED[keys]}. Press other keys.`;
  if (/^⇧?⌘[←→↑↓]$/.test(keys)) return `${keys} ${shift ? "selects text" : "moves the text cursor"}. Press other keys.`;
  const limit = controlKeyLimit(press);
  if (place === "terminal" && limit) return `A terminal uses ${keys} itself. Press other keys.`;
  if (place === "composer" && limit === "text") return `${keys} edits text. Press other keys.`;
  return null;
}
