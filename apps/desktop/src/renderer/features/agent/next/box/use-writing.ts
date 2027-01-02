import { useCallback, useRef, type FormEvent, type RefObject } from "react";

/** So long after the last letter somebody still writes. */
const PAUSE_MS = 2_000;

/**
 * Whether somebody writes in the box right now: a letter came a moment ago, and
 * the keyboard is still in it. `onInput` goes on anything around the box; what
 * is typed elsewhere in there, such as an own answer, doesn't count.
 */
export function useWriting(card: RefObject<HTMLElement>) {
  const last = useRef(-PAUSE_MS);
  const onInput = useCallback((event: FormEvent) => {
    if (card.current?.contains(event.target as Node)) last.current = performance.now();
  }, [card]);
  const isWriting = useCallback(() => performance.now() - last.current < PAUSE_MS && !!card.current?.contains(document.activeElement), [card]);
  return { onInput, isWriting };
}
