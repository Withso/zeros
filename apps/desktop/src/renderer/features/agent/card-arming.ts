/** Long enough for a key already under way when a card lands above the composer, too short to notice while reading it. */
const LANDING_MS = 250;
/** Somebody who was writing then goes on until they look up. */
const TYPING_MS = 1_000;

/** Keeps what somebody was writing from answering the card that took the keyboard from them. */
export function createCardArming() {
  let from = 0;
  return {
    arm() { from = performance.now() + LANDING_MS; },
    /** Whether a key comes too early to be an answer. A letter that does puts off what follows it. */
    tooEarly({ key }: Pick<KeyboardEvent, "key">): boolean {
      const now = performance.now();
      if (now >= from) return false;
      if (key.length === 1) from = now + TYPING_MS;
      return true;
    },
  };
}
