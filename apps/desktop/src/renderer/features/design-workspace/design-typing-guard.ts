import { flushSync } from "react-dom";

import { designTextKeysHeld } from "./design-text-keys";

/** Keys this close after each other are a word, not commands. */
const RHYTHM_MS = 300;
/** A word goes on until the keyboard rests. */
const REST_MS = 1_000;
/** For so long after a text was left with a press, or after a double-click,
 * the next capital may begin a word that was meant for a text. */
const MEANT_MS = 5_000;

const FIELD = "[data-design-inline-text-editor]";
const LETTER = /^\p{L}$/u;
/** In a word they belong to it. After one or two letters they are commands as
 * ever, the space too: it takes the hand. */
const TYPED = new Set([" ", "Backspace", "Delete", "Enter"]);
/** So many commands can follow each other quickly. What a command saves can't
 * be taken back, so there it is a word sooner. */
const QUICK_COMMANDS = 4, QUICK_SAVES = 2;

/** `back` goes to Select, which ends what the command before began. */
export type DesignLetterCommand = "changes" | "saves" | "back";

export interface DesignTypingHost {
  /** Whether a key without a text field would be a command of the canvas. */
  owns(event: KeyboardEvent): boolean;
  /** What this key does as a command. */
  command(event: KeyboardEvent): DesignLetterCommand | null;
  /** Reads what single letters change, and gives back what puts it right. */
  remember(): () => void;
}

/** Someone who clicked beside a text and types has no text open: every letter
 * would be a command, and Backspace would delete the layer. A single letter
 * still acts at once. When a word follows it, the letter is taken back and the
 * rest of the word does nothing. */
export function guardDesignTyping({ owns, command, remember }: DesignTypingHost): () => void {
  let last = -Infinity, meant = -Infinity, before = "", letters = 0, other = false, word = false;
  let restore: (() => void) | null = null;
  let held: { event: KeyboardEvent; timer: number } | null = null;
  let again: KeyboardEvent | null = null;

  const rest = () => { letters = 0; other = false; before = ""; word = false; restore = null; last = -Infinity; };
  const drop = () => { if (held) window.clearTimeout(held.timer); held = null; };
  /** A capital that stayed alone was a command after all. */
  const act = () => {
    const event = held?.event;
    drop();
    if (!event) return;
    again = new KeyboardEvent("keydown", event);
    const target = event.target instanceof Node && event.target.isConnected ? event.target : document.body;
    target.dispatchEvent(again);
    again = null;
  };
  const claim = (event: KeyboardEvent) => { event.preventDefault(); event.stopImmediatePropagation(); };

  const key = (event: KeyboardEvent) => {
    if (event === again || event.key === "Shift") return;
    if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey || designTextKeysHeld() || !owns(event) ||
      (event.key.length > 1 && !TYPED.has(event.key))) {
      if (event.key === "Escape") { drop(); meant = -Infinity; } else act();
      rest();
      return;
    }
    const now = event.timeStamp, letter = LETTER.test(event.key);
    if (now - last > (word ? REST_MS : RHYTHM_MS)) rest();
    if (word) { last = now; claim(event); return; }
    // So are the keys that zoom or bring to the front.
    if ((TYPED.has(event.key) || (!letter && !other && command(event))) && letters <= QUICK_SAVES) { act(); rest(); return; }
    if (event.repeat) return;
    if (!letter && !letters) return;
    // One letter pressed again and again is no word.
    if (letter && event.key === before) { last = now; return; }
    const first = letters === 0, does = letter ? command(event) : null;
    last = now;
    before = event.key;
    letters++;
    if (first) {
      // No command begins with it, so the next letter makes a word.
      if (!does) { other = true; return; }
      restore = remember();
      // It waits a moment where a word is likely.
      if (does === "saves" && now - meant < MEANT_MS) {
        claim(event);
        held = { event, timer: window.setTimeout(act, RHYTHM_MS) };
      }
    } else if (does === "back" && !held) letters = 1;
    else if (!does || other || held || letters > (does === "saves" ? QUICK_SAVES : QUICK_COMMANDS)) {
      word = true;
      drop();
      restore?.();
      claim(event);
    }
  };
  const press = (event: PointerEvent) => {
    if (held) flushSync(act);
    rest();
    const field = document.activeElement?.closest(FIELD);
    if (field && !field.contains(event.target as Node)) meant = event.timeStamp;
  };
  const twice = (event: MouseEvent) => { meant = event.timeStamp; };

  window.addEventListener("keydown", key, true);
  window.addEventListener("pointerdown", press, true);
  window.addEventListener("dblclick", twice, true);
  return () => {
    drop();
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("pointerdown", press, true);
    window.removeEventListener("dblclick", twice, true);
  };
}
