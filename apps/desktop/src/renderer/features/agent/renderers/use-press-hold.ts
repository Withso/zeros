import { useEffect, useRef, useState, type PointerEvent } from "react";

/** A press this long is not a click any more: the answer goes on. */
export const PRESS_HOLD_MS = 1_000;

/** The text an answer shows: all of it, or, while a button is down on it, what
 * it showed when the press began. A click only counts when press and release
 * land on the same element, and new text would replace or move that element.
 * Only text that carries on from there waits: a correction shows at once. */
export function usePressHold(text: string, enabled: boolean) {
  const [held, setHeld] = useState<string | null>(null);
  const stop = useRef<() => void>(() => {});
  const holding = held !== null && enabled && text.startsWith(held);
  const shown = holding ? held : text;

  useEffect(() => {
    if (held === null || holding) return;
    stop.current();
    setHeld(null);
  }, [held, holding]);
  useEffect(() => () => stop.current(), []);

  const onPointerDownCapture = (event: PointerEvent) => {
    // The other button opens a menu, which keeps its release to itself.
    if (!enabled || event.button === 2) return;
    stop.current();
    const press = new AbortController();
    let frame = 0;
    let timer = 0;
    stop.current = () => {
      press.abort();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      clearTimeout(limit);
    };
    const end = () => {
      stop.current();
      setHeld(null);
    };
    const options = { capture: true, signal: press.signal };
    const limit = window.setTimeout(end, PRESS_HOLD_MS);
    // The click follows its release within the same task, and the chat follows
    // its end again from the next frame (use-sticky-bottom.ts): end after both.
    window.addEventListener("pointerup", () => {
      frame = requestAnimationFrame(() => { timer = window.setTimeout(end); });
    }, options);
    window.addEventListener("pointercancel", end, options);
    window.addEventListener("blur", end, { signal: press.signal });
    document.addEventListener("visibilitychange", end, { signal: press.signal });
    setHeld(shown);
  };
  return { shown, holding, onPointerDownCapture };
}
