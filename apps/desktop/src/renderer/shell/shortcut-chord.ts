// Pressing a ⌘ or ⌃ chord in the shortcuts palette's search box records it as
// glyph text (⇧⌘T) in the catalog's format instead of running the shortcut.

import { pressedShortcut, type ShortcutKeys } from "../../../shared/shortcut-keys";
import { readLayoutKey } from "../shared/lib/shortcut-letter";
import { isShortcut, pressOf, readKeysFirst } from "../state/shortcuts";

/** Marks the text field whose chords are recorded rather than run. */
const SHORTCUT_CHORD_INPUT_ATTRIBUTE = "data-shortcut-chord-input";

type ChordEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing"
> & { getModifierState?: KeyboardEvent["getModifierState"] };

const MODIFIER_GLYPHS = "⌃⌥⇧⌘";
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "AltGraph", "CapsLock", "Fn", "OS"]);
const FUNCTION_KEY = /^F\d{1,2}$/i;
// The search box keeps its own text editing; ⌘C only while text is selected.
const EDITING_CHORDS = new Set(["⌘A", "⌘V", "⌘X", "⌘Z", "⇧⌘Z"]);

/** The glyph text for a ⌘ or ⌃ chord or a function key, or null when the key should reach the
 *  search box or the palette unchanged: plain and ⌥-only typing (⌥ types
 *  characters on many layouts), Escape, editing keys and ⌥⌘/ itself. */
export function shortcutChordGlyph(event: ChordEvent): string | null {
  if (!event.metaKey && !event.ctrlKey && !FUNCTION_KEY.test(event.key)) return null;
  if (event.isComposing || event.getModifierState?.("AltGraph")) return null;
  if (MODIFIER_KEYS.has(event.key) || event.key === "Escape") return null;
  if (event.key === "Backspace" || event.key === "Delete") return null;
  if (isShortcut(event, "show-shortcuts")) return null;
  return pressedShortcut(pressOf(event))?.keys ?? null;
}

function parseChord(text: string): { modifiers: string; key: string } | null {
  let index = 0;
  while (index < text.length && MODIFIER_GLYPHS.includes(text[index])) index += 1;
  const key = text.slice(index);
  if ((index === 0 && !FUNCTION_KEY.test(key)) || !key || /\s/.test(key)) return null;
  const modifiers = [...MODIFIER_GLYPHS].filter((glyph) => text.slice(0, index).includes(glyph)).join("");
  return { modifiers, key: key.toUpperCase() };
}

/** True when the query is one chord (modifier glyphs then a key, or a function key), which is
 *  matched exactly rather than fuzzily. */
export function isShortcutChordQuery(query: string): boolean {
  return parseChord(query.trim()) !== null;
}

/** Exact chord match, ignoring modifier order, with digit ranges such as ⌘1–9
 *  matching each of their keys. */
export function matchesShortcutChord(keys: readonly string[], query: string): boolean {
  const wanted = parseChord(query.trim());
  if (!wanted) return false;
  return keys.some((text) => {
    const chord = parseChord(text);
    if (!chord || chord.modifiers !== wanted.modifiers) return false;
    if (chord.key === wanted.key) return true;
    const range = /^(\d)–(\d)$/.exec(chord.key);
    return !!range && /^\d$/.test(wanted.key) && wanted.key >= range[1] && wanted.key <= range[2];
  });
}

/** Records chords pressed in the shortcuts list's search box until the returned cleanup runs. */
export function registerShortcutChordRecorder(record: (pressed: ShortcutKeys) => void): () => void {
  return readKeysFirst((event) => {
    const input = event.target;
    if (event.type !== "keydown" || !(input instanceof HTMLInputElement) || !input.hasAttribute(SHORTCUT_CHORD_INPUT_ATTRIBUTE)) return false;
    const glyph = shortcutChordGlyph(event);
    if (!glyph || EDITING_CHORDS.has(glyph) || (glyph === "⌘C" && input.selectionStart !== input.selectionEnd)) return false;
    void readLayoutKey(event.code).then((layoutKey) => record(pressedShortcut(pressOf(event, layoutKey))!));
    return true;
  });
}
