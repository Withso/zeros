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
  /** What the key types without Option, once the keyboard layout was read. */
  layoutKey?: string;
}

/** Keys as text. `code` is where the key sits, for keys a person chose: a sign
 * can sit anywhere, and some keys type nothing that the text could name. */
export interface ShortcutKeys {
  keys: string;
  code?: string;
}

interface ShortcutChord {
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

/** The keys as macOS writes them: ⌃⌥⇧⌘, then the key. */
export function writeShortcut({ control, alt, shift, meta, key }: ShortcutChord): string {
  return `${control ? "⌃" : ""}${alt ? "⌥" : ""}${shift ? "⇧" : ""}${meta ? "⌘" : ""}${key}`;
}

const LATIN_LETTER = /^[a-z]$/i;
const ONE_LETTER = /^\p{L}$/u;
const DIGIT = /^\d$/;
const DIGITS = /^(\d)–(\d)$/;
const FUNCTION_KEY = /^F\d{1,2}$/;

export const isLatinLetter = (key: string): boolean => LATIN_LETTER.test(key);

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

/** Keys that type nothing: how they are written here, by the browser, in an Electron accelerator and in words. */
const NAMED_KEYS: Record<string, { key: string; accelerator: string; words: string }> = {
  "←": { key: "ArrowLeft", accelerator: "Left", words: "Left Arrow" },
  "→": { key: "ArrowRight", accelerator: "Right", words: "Right Arrow" },
  "↑": { key: "ArrowUp", accelerator: "Up", words: "Up Arrow" },
  "↓": { key: "ArrowDown", accelerator: "Down", words: "Down Arrow" },
  "↵": { key: "Enter", accelerator: "Return", words: "Return" },
  "⌫": { key: "Backspace", accelerator: "Backspace", words: "Delete" },
  "⌦": { key: "Delete", accelerator: "Delete", words: "Forward Delete" },
  "↖": { key: "Home", accelerator: "Home", words: "Home" },
  "↘": { key: "End", accelerator: "End", words: "End" },
  "⇞": { key: "PageUp", accelerator: "PageUp", words: "Page Up" },
  "⇟": { key: "PageDown", accelerator: "PageDown", words: "Page Down" },
  Tab: { key: "Tab", accelerator: "Tab", words: "Tab" },
  Space: { key: " ", accelerator: "Space", words: "Space" },
};

/** Where a US keyboard has its signs. Read by place, because Shift and Option change what they type. */
const SIGN_CODES: Record<string, string> = {
  ",": "Comma", "/": "Slash", "`": "Backquote", "[": "BracketLeft", "]": "BracketRight", "=": "Equal", "-": "Minus",
  ".": "Period", ";": "Semicolon", "'": "Quote", "\\": "Backslash",
};

/** What the key types by itself: its letter or sign, without what Shift and Option make of it. */
function plainKey({ key, code, shift, alt, layoutKey }: ShortcutPress): string | undefined {
  const sign = Object.keys(SIGN_CODES).find((candidate) => SIGN_CODES[candidate] === code);
  // Alone with Command a key can type something else than without it ("Dvorak - QWERTY ⌘").
  const typed = shift || alt ? layoutKey ?? sign : key;
  // Where a layout has no Latin letters, a letter is its place on the keyboard.
  const place = /^Key([A-Z])$/.exec(code)?.[1];
  return place && (!typed || !/^[\x21-\x7e]$/.test(typed)) ? place : typed;
}

/** The press as keys to choose, or null for one that can't be told apart. */
export function pressedShortcut(press: ShortcutPress): ShortcutKeys | null {
  const { key, code } = press;
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(code)?.[1];
  const name =
    Object.keys(NAMED_KEYS).find((candidate) => NAMED_KEYS[candidate].key === key) ??
    (code === "Space" ? "Space" : FUNCTION_KEY.test(key) || LATIN_LETTER.test(key) ? key : digit ?? plainKey(press));
  // Volume, brightness and other keys that only have a name are not for shortcuts.
  if (!code || !name || !(name in NAMED_KEYS || FUNCTION_KEY.test(name) || name.length === 1)) return null;
  const upper = name.toUpperCase();
  return { keys: writeShortcut({ ...press, key: upper.length === 1 ? upper : name }), code: digit ? `Digit${digit}` : code };
}

/** Where Control keys without Command stand down: a terminal takes these for its programs, and macOS edits text with some. */
export function controlKeyLimit(press: ShortcutPress): "terminal" | "text" | null {
  if (!press.control || press.meta) return null;
  const letter = LATIN_LETTER.test(press.key) ? press.key : /^Key([A-Z])$/.exec(press.code)?.[1];
  if (!letter) return /^(Bracket(Left|Right)|Backslash|Space)$/.test(press.code) ? "terminal" : null;
  return !press.alt && /[abdefhklnoptvy]/i.test(letter) ? "text" : "terminal";
}

/** "layout" when only the keyboard layout can tell (see optionHidesLetter). */
export type ShortcutAnswer = "yes" | "no" | "layout";

export function shortcutAnswers({ keys, code }: ShortcutKeys, press: ShortcutPress): ShortcutAnswer {
  const chord = parseShortcut(keys);
  if (press.control !== chord.control || press.alt !== chord.alt || press.shift !== chord.shift || press.meta !== chord.meta) return "no";
  if (LATIN_LETTER.test(chord.key)) {
    if (code !== undefined && optionHidesLetter(press)) return press.code === code ? "yes" : "no";
    if (press.layoutKey === undefined && optionHidesLetter(press)) return "layout";
    return matchesShortcutLetter({ key: press.layoutKey ?? press.key, code: press.code }, chord.key) ? "yes" : "no";
  }
  return typesKey(chord.key, code, press) ? "yes" : "no";
}

function typesKey(key: string, code: string | undefined, press: ShortcutPress): boolean {
  if (key in NAMED_KEYS) return press.key === NAMED_KEYS[key].key || (key === "Space" && press.code === "Space");
  if (FUNCTION_KEY.test(key)) return press.key === key;
  const range = DIGITS.exec(key);
  const digit = /^Digit(\d)$/.exec(press.code)?.[1];
  if (range) return digit !== undefined && digit >= range[1] && digit <= range[2];
  if (DIGIT.test(key)) return press.code === `Digit${key}` || (code !== undefined && press.code === `Numpad${key}`);
  // After a change of layout the chosen place can type a letter, which belongs to other shortcuts.
  if (code !== undefined) return press.code === code && !LATIN_LETTER.test(press.layoutKey ?? press.key);
  return key === "." ? matchesShortcutPeriod(press) : press.code === SIGN_CODES[key];
}

/** The press that types these keys. */
export function shortcutPress({ keys, code }: ShortcutKeys): ShortcutPress {
  const { key, ...modifiers } = parseShortcut(keys);
  const letter = LATIN_LETTER.test(key);
  return {
    ...modifiers,
    key: NAMED_KEYS[key]?.key ?? key,
    code: code ?? (letter ? `Key${key.toUpperCase()}` : DIGIT.test(key) ? `Digit${key}` : SIGN_CODES[key] ?? NAMED_KEYS[key]?.key ?? key),
    layoutKey: letter ? key : undefined,
  };
}

/** The Electron accelerator for keys the menu bar shows, or undefined for keys it can't show. */
export function shortcutAccelerator(keys: string): string | undefined {
  const { control, alt, shift, meta, key } = parseShortcut(keys);
  const name = NAMED_KEYS[key]?.accelerator ?? (key === "+" ? "Plus" : /^[\x21-\x7e]$/.test(key) || FUNCTION_KEY.test(key) ? key : undefined);
  return name && [control && "Control", alt && "Alt", shift && "Shift", meta && "CmdOrCtrl", name].filter(Boolean).join("+");
}

/** The `aria-keyshortcuts` value. */
export function shortcutAria(keys: string): string {
  const { control, alt, shift, meta, key } = parseShortcut(keys);
  return [control && "Control", alt && "Alt", shift && "Shift", meta && "Meta", key === "Space" ? key : NAMED_KEYS[key]?.key ?? key].filter(Boolean).join("+");
}

/** The keys as they are read out: "Shift Command O". */
export function shortcutWords(keys: string): string {
  const { control, alt, shift, meta, key } = parseShortcut(keys);
  return [control && "Control", alt && "Option", shift && "Shift", meta && "Command", NAMED_KEYS[key]?.words ?? key].filter(Boolean).join(" ");
}
