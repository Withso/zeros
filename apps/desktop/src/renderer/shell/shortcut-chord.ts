// Pressing a ⌘ or ⌃ chord in the shortcuts palette's search box records it as
// glyph text (⇧⌘T) in the catalog's format instead of running the shortcut.

import { matchesShortcutsHotkey } from "./use-shortcuts-hotkey";

/** Marks the text field whose chords are recorded rather than run. */
export const SHORTCUT_CHORD_INPUT_ATTRIBUTE = "data-shortcut-chord-input";

type ChordEvent = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing"
> & { getModifierState?: KeyboardEvent["getModifierState"] };

const MODIFIER_GLYPHS = "⌃⌥⇧⌘";
const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "AltGraph", "CapsLock", "Fn", "OS"]);
const NAMED_KEYS: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Enter: "↵",
  Tab: "Tab",
  Space: "Space",
};
const PUNCTUATION_CODES: Record<string, string> = {
  Slash: "/",
  Backslash: "\\",
  Equal: "=",
  Minus: "-",
  Comma: ",",
  Period: ".",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  BracketLeft: "[",
  BracketRight: "]",
};
// The search box keeps its own text editing; ⌘C only while text is selected.
const EDITING_CHORDS = new Set(["⌘A", "⌘V", "⌘X", "⌘Z", "⇧⌘Z"]);

function chordKey(event: Pick<KeyboardEvent, "key" | "code">): string | null {
  const named = NAMED_KEYS[event.key] ?? NAMED_KEYS[event.code];
  if (named) return named;
  // Option and Shift change the produced character, so read the physical key.
  const letter = /^Key([A-Z])$/.exec(event.code)?.[1];
  if (letter) return /^[a-z]$/i.test(event.key) ? event.key.toUpperCase() : letter;
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(event.code)?.[1];
  if (digit) return digit;
  const punctuation = PUNCTUATION_CODES[event.code];
  if (punctuation) return punctuation;
  return event.key.length === 1 ? event.key.toUpperCase() : null;
}

/** The glyph text for a ⌘ or ⌃ chord, or null when the key should reach the
 *  search box or the palette unchanged: plain and ⌥-only typing (⌥ types
 *  characters on many layouts), Escape, editing keys and ⌥⌘/ itself. */
export function shortcutChordGlyph(event: ChordEvent): string | null {
  if (!event.metaKey && !event.ctrlKey) return null;
  if (event.isComposing || event.getModifierState?.("AltGraph")) return null;
  if (MODIFIER_KEYS.has(event.key) || event.key === "Escape") return null;
  if (event.key === "Backspace" || event.key === "Delete") return null;
  if (matchesShortcutsHotkey(event)) return null;
  const key = chordKey(event);
  if (!key) return null;
  return (
    (event.ctrlKey ? "⌃" : "") +
    (event.altKey ? "⌥" : "") +
    (event.shiftKey ? "⇧" : "") +
    (event.metaKey ? "⌘" : "") +
    key
  );
}

function parseChord(text: string): { modifiers: string; key: string } | null {
  let index = 0;
  while (index < text.length && MODIFIER_GLYPHS.includes(text[index])) index += 1;
  const key = text.slice(index);
  if (index === 0 || !key || /\s/.test(key)) return null;
  const modifiers = [...MODIFIER_GLYPHS].filter((glyph) => text.slice(0, index).includes(glyph)).join("");
  return { modifiers, key: key.toUpperCase() };
}

/** True when the query is one chord (modifier glyphs then a key), which is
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

type ChordRecorder = (glyph: string) => void;
const recorders: ChordRecorder[] = [];
const installed = new WeakSet<Window>();

function recordableTarget(target: EventTarget | null): HTMLInputElement | null {
  return target instanceof HTMLInputElement && target.hasAttribute(SHORTCUT_CHORD_INPUT_ATTRIBUTE)
    ? target
    : null;
}

/** Installs the window capture listener; later calls are no-ops. */
export function installShortcutChordCapture(win: Window = window): void {
  if (installed.has(win)) return;
  installed.add(win);
  win.addEventListener(
    "keydown",
    (event) => {
      const input = recordableTarget(event.target);
      const record = recorders.at(-1);
      if (!input || !record) return;
      const glyph = shortcutChordGlyph(event);
      if (!glyph || EDITING_CHORDS.has(glyph)) return;
      if (glyph === "⌘C" && input.selectionStart !== input.selectionEnd) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      record(glyph);
    },
    true,
  );
}

/** Routes recorded chords to `record` until the returned cleanup runs. */
export function registerShortcutChordRecorder(record: ChordRecorder, win: Window = window): () => void {
  installShortcutChordCapture(win);
  recorders.push(record);
  return () => {
    const index = recorders.lastIndexOf(record);
    if (index >= 0) recorders.splice(index, 1);
  };
}

// Capture listeners on one target run in registration order. Installing on
// import, before any hotkey hook mounts, lets the search box record a chord
// before a global handler such as ⌘K runs it.
if (typeof window !== "undefined") installShortcutChordCapture();
