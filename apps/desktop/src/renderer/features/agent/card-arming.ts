/** Long enough for a key already under way when a card lands above the composer, too short to notice while reading it. */
const LANDING_MS = 250;
/** Somebody who writes goes on until they look up. */
const TYPING_MS = 1_000;

const inField = (target: EventTarget | null) => target instanceof HTMLElement && target.matches("input, textarea, [contenteditable]");

/** Keeps what somebody was writing from answering the card that took the keyboard from them. */
export function createCardArming() {
  let from = 0;
  return {
    arm() { from = performance.now() + LANDING_MS; },
    /** Whether a key comes too early to be an answer. No card takes a letter for one, so a letter outside a field belongs to
     * a message, also after a pause between two words, and puts off what follows it. */
    tooEarly({ key, target, metaKey, ctrlKey }: Pick<KeyboardEvent, "key" | "target" | "metaKey" | "ctrlKey">): boolean {
      const now = performance.now(), letter = /^\p{L}$/u.test(key) && !metaKey && !ctrlKey && !inField(target);
      if (letter || (key.length === 1 && now < from)) from = now + TYPING_MS;
      return now < from;
    },
  };
}
