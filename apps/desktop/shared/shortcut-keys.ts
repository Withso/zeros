// Shortcuts are written as text ("⇧⌘O"). This says which presses such a text
// answers to, and writes it for the Mac menu and for assistive technology. The
// window's KeyboardEvent and the main process's Input both fit ShortcutPress.

export interface ShortcutPress {
  key: string;
  code: string;
  control: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

export interface ShortcutChord {
  control: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  key: string;
}

const MODIFIERS = { "⌃": "control", "⌥": "alt", "⇧": "shift", "⌘": "meta" } as const;

export function parseShortcut(keys: string): ShortcutChord {
  const chord: ShortcutChord = { control: false, alt: false, shift: false, meta: false, key: "" };
  let index = 0;
  for (; index < keys.length - 1 && keys[index] in MODIFIERS; index += 1) {
    chord[MODIFIERS[keys[index] as keyof typeof MODIFIERS]] = true;
  }
  chord.key = keys.slice(index);
  return chord;
}

const LATIN_LETTER = /^[a-z]$/i;
const ONE_LETTER = /^\p{L}$/u;

/** The letter the layout types, or its physical key where that types no Latin letter (Russian, Greek, …). */
export function matchesShortcutLetter(press: Pick<ShortcutPress, "key" | "code">, letter: string): boolean {
  return LATIN_LETTER.test(press.key)
    ? press.key.toLowerCase() === letter.toLowerCase()
    : ONE_LETTER.test(press.key) && press.code === `Key${letter.toUpperCase()}`;
}

/** The full stop of the layout, or its physical key where that types a letter (Russian ю). */
export function matchesShortcutPeriod(press: Pick<ShortcutPress, "key" | "code">): boolean {
  return press.key === "." || (press.code === "Period" && ONE_LETTER.test(press.key) && !LATIN_LETTER.test(press.key));
}

/** Option types a symbol in place of the letter ("∫" for B), so only the keyboard layout can tell which letter it was. */
export function optionHidesLetter(press: Pick<ShortcutPress, "key" | "alt">): boolean {
  return press.alt && !LATIN_LETTER.test(press.key) &&
    (press.key.length === 1 || press.key === "Dead" || press.key === "Unidentified");
}

const NAMED_KEYS: Record<string, string> = {
  "←": "ArrowLeft", "→": "ArrowRight", "↑": "ArrowUp", "↓": "ArrowDown", "↵": "Enter", "⌫": "Backspace", Tab: "Tab",
};

/** Signs are read by their place on the keyboard: Shift and Option change what they type. */
const SIGN_CODES: Record<string, string> = {
  ",": "Comma", "/": "Slash", "`": "Backquote", "[": "BracketLeft", "]": "BracketRight", "=": "Equal", "-": "Minus",
};

/** "layout" when only the keyboard layout can tell (see optionHidesLetter). */
export type ShortcutAnswer = "yes" | "no" | "layout";

export function shortcutAnswers(keys: string, press: ShortcutPress & {
  /** What the key types without Option, once the keyboard layout was read. */
  layoutKey?: string;
}): ShortcutAnswer {
  const chord = parseShortcut(keys);
  if (press.control !== chord.control || press.alt !== chord.alt || press.shift !== chord.shift || press.meta !== chord.meta) return "no";
  if (LATIN_LETTER.test(chord.key)) {
    if (press.layoutKey === undefined && optionHidesLetter(press)) return "layout";
    return matchesShortcutLetter({ key: press.layoutKey ?? press.key, code: press.code }, chord.key) ? "yes" : "no";
  }
  const here = chord.key in NAMED_KEYS ? press.key === NAMED_KEYS[chord.key]
    : chord.key === "." ? matchesShortcutPeriod(press)
      : press.code === SIGN_CODES[chord.key];
  return here ? "yes" : "no";
}

/** The Electron accelerator for keys the menu bar shows. */
export function shortcutAccelerator(keys: string): string {
  const { control, alt, shift, meta, key } = parseShortcut(keys);
  return [control && "Control", alt && "Alt", shift && "Shift", meta && "CmdOrCtrl", key].filter(Boolean).join("+");
}

/** The `aria-keyshortcuts` value. */
export function shortcutAria(keys: string): string {
  const { control, alt, shift, meta, key } = parseShortcut(keys);
  return [control && "Control", alt && "Alt", shift && "Shift", meta && "Meta", NAMED_KEYS[key] ?? key].filter(Boolean).join("+");
}
