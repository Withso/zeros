import { useLayoutEffect, useState, type MouseEvent as ReactMouseEvent } from "react";

/** Long enough for a key or a click already under way when a card lands above the composer, too short to notice while reading it. */
const LANDING_MS = 250;
/** Somebody who writes goes on until they look up. */
const TYPING_MS = 1_000;
/** Clicks closer together than this are one go, like the system's own double click. */
const ROW_MS = 500;
/** A focused button is clicked by the key's own event. */
const KEY_CLICK_MS = 50;

const inField = (target: EventTarget | null) => target instanceof HTMLElement && target.matches("input, textarea, [contenteditable]");

/** When the press that leads to the next click began. Clicks in a row are one press, and so is a key held down. */
const press = { mouse: -Infinity, lastMouse: -Infinity, key: -Infinity, lastKey: -Infinity };
const watched = new WeakSet<Window>();
function watchPresses() {
  if (watched.has(window)) return;
  watched.add(window);
  window.addEventListener("mousedown", ({ detail }) => {
    const now = performance.now();
    if (detail <= 1 && now - press.lastMouse >= ROW_MS) press.mouse = now;
    press.lastMouse = now;
  }, true);
  window.addEventListener("keydown", ({ repeat }) => {
    press.lastKey = performance.now();
    if (!repeat) press.key = press.lastKey;
  }, true);
  window.addEventListener("keyup", () => { press.lastKey = performance.now(); }, true);
}

/** Keeps what somebody was writing, and a click meant for the card before, from answering the card that came in between. */
export function createCardArming() {
  let from = 0, landed = 0;
  /** Whether a click was under way when the card came. A mouse press counts from its start; a click without one comes from a key or a screen reader. */
  const clickTooEarly = ({ detail }: Pick<MouseEvent, "detail">) => {
    if (detail > 0) return press.mouse < landed;
    const now = performance.now();
    return now < from || (now - press.lastKey < KEY_CLICK_MS && press.key < landed);
  };
  return {
    arm() { watchPresses(); from = landed = performance.now() + LANDING_MS; },
    /** Whether a key comes too early to be an answer. No card takes a letter for one, so a letter outside a field belongs to
     * a message, also after a pause between two words, and puts off what follows it. */
    tooEarly({ key, target, metaKey, ctrlKey }: Pick<KeyboardEvent, "key" | "target" | "metaKey" | "ctrlKey">): boolean {
      const now = performance.now(), letter = /^\p{L}$/u.test(key) && !metaKey && !ctrlKey && !inField(target);
      if (letter || (key.length === 1 && now < from)) from = now + TYPING_MS;
      return now < from;
    },
    /** The `onClick` of a button that answers: a click that comes too early does nothing. */
    click: (answer: () => void) => (event: ReactMouseEvent) => { if (!clickTooEarly(event)) answer(); },
  };
}

/** The same wait for every card that answers a request. `asked` is the request's ID: a new one starts the wait again, on the same card too. */
export function useCardArming(asked: unknown) {
  const [arming] = useState(createCardArming);
  // Before the card is painted, so that no click gets in between.
  useLayoutEffect(() => arming.arm(), [arming, asked]);
  return arming;
}
