import { useLayoutEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";

/** Long enough for a key or a click already under way when a card lands above the composer, too short to notice while reading it. */
const LANDING_MS = 250;
/** Somebody who writes goes on until they look up. */
const TYPING_MS = 1_000;
/** Clicks closer together than this, at about the same place, are one go, like the system's own double click. */
const ROW_MS = 500, ROW_PX = 16;
/** A focused button is clicked by the key's own event. */
const KEY_CLICK_MS = 50;

const inField = (target: EventTarget | null) => target instanceof HTMLElement && target.matches("input, textarea, [contenteditable]");

/** Clicks in a row, from the first touch. */
interface Go { from: number; answered: boolean }
const nothing = { go: { from: -Infinity, answered: false } as Go, last: -Infinity, x: 0, y: 0 };
let press = nothing, before = nothing;
const key = { from: -Infinity, last: -Infinity, repeat: false };
const watched = new WeakSet<Window>();
function watchPresses() {
  if (watched.has(window)) return;
  watched.add(window);
  window.addEventListener("pointerdown", ({ isPrimary, button, clientX: x, clientY: y }) => {
    if (isPrimary === false || button !== 0) return;
    const now = performance.now(), inRow = now - press.last < ROW_MS && Math.hypot(x - press.x, y - press.y) <= ROW_PX;
    before = press;
    press = { go: inRow ? press.go : { from: now, answered: false }, last: now, x, y };
  }, true);
  // The system can count slower clicks as a row, too.
  window.addEventListener("mousedown", ({ detail }) => { if (detail > 1) press = { ...press, go: before.go }; }, true);
  // It became a scroll.
  window.addEventListener("pointercancel", ({ isPrimary }) => { if (isPrimary !== false) press = before; }, true);
  window.addEventListener("keydown", ({ repeat }) => {
    key.last = performance.now();
    key.repeat = repeat;
    if (!repeat) key.from = key.last;
  }, true);
  window.addEventListener("keyup", () => { key.last = performance.now(); key.repeat = false; }, true);
}

/** Keeps what somebody was writing, and a click meant for the card before, from answering the card that came in between. */
export function createCardArming() {
  let from = 0, landed = 0;
  /** Whether a click belongs to this card. One without `detail` comes from a key or a screen reader. */
  const clickCounts = ({ detail }: Pick<MouseEvent, "detail">) => {
    if (detail > 0) return !press.go.answered && press.go.from >= landed;
    const now = performance.now();
    return now >= from && !(now - key.last < KEY_CLICK_MS && (key.repeat || key.from < landed));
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
    /** The `onClick` of a button that answers. */
    click: (answer: () => void) => (event: ReactMouseEvent) => {
      if (!clickCounts(event)) return;
      if (event.detail > 0) press.go.answered = true;
      answer();
    },
  };
}

/** The same wait for every card that answers a request. Another request starts it again on the same card, and so do other words of
 * the same one, which can grow while it's open. The same words that only come a second time don't. */
export function useCardArming(id: string | undefined, words: unknown) {
  const [arming] = useState(createCardArming);
  // Until when an answer counts can be told anew and changes nothing that is asked.
  const asked = useMemo(() => JSON.stringify([id, words], function (this: unknown, key, value: unknown) { return this === words && /^(expiresAt|localAlertAt)$/.test(key) ? undefined : value; }), [id, words]);
  // Before the card is painted, so that no click gets in between.
  useLayoutEffect(() => arming.arm(), [arming, asked]);
  return arming;
}
