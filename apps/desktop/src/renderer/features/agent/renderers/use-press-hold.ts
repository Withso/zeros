import { useEffect, useRef, useState, type PointerEvent } from "react";

/** A press this long is not a click any more: the answer goes on. */
export const PRESS_HOLD_MS = 1_000;

/** The text an answer shows: all of it, or, while a button is down on it, what
 * it showed when the press began. A click only counts when press and release
 * land on the same element, and new text would replace or move that element.
 * Only text that carries on from there waits: a correction shows at once.
 * One second counts from the first press until everything is released: another
 * finger or button joins that press and starts no new one. */
export function usePressHold(text: string, enabled: boolean) {
  const [held, setHeld] = useState<string | null>(null);
  const press = useRef<{ join: (pointer: number) => void; stop: () => void } | null>(null);
  const holding = held !== null && enabled && text.startsWith(held);
  const shown = holding ? held : text;

  useEffect(() => {
    if (!holding) setHeld(null);
    if (!enabled) press.current?.stop();
  }, [holding, enabled]);
  useEffect(() => () => press.current?.stop(), []);

  const onPointerDownCapture = (event: PointerEvent) => {
    // The other button opens a menu, which keeps its release to itself.
    if (!enabled || event.button === 2) return;
    if (press.current) {
      press.current.join(event.pointerId);
      return;
    }
    const down = new Set([event.pointerId]);
    const listeners = new AbortController();
    let frame = 0;
    let timer = 0;
    const limit = window.setTimeout(() => setHeld(null), PRESS_HOLD_MS);
    const wait = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
    const stop = () => {
      listeners.abort();
      wait();
      clearTimeout(limit);
      press.current = null;
    };
    const end = () => {
      stop();
      setHeld(null);
    };
    press.current = { stop, join: (pointer) => {
      wait();
      down.add(pointer);
    } };
    const options = { capture: true, signal: listeners.signal };
    // The click follows its release within the same task, and the chat follows
    // its end again from the next frame (use-sticky-bottom.ts): end after both.
    const up = ({ pointerId }: { pointerId: number }) => {
      if (down.delete(pointerId) && !down.size) frame = requestAnimationFrame(() => { timer = window.setTimeout(end); });
    };
    window.addEventListener("pointerup", up, options);
    // A system menu can keep a release to itself.
    window.addEventListener("pointermove", (move) => { if (!move.buttons) up(move); }, options);
    window.addEventListener("pointercancel", ({ pointerId }) => {
      if (down.delete(pointerId) && !down.size) end();
    }, options);
    window.addEventListener("blur", end, { signal: listeners.signal });
    document.addEventListener("visibilitychange", end, { signal: listeners.signal });
    setHeld(shown);
  };
  return { shown, holding, onPointerDownCapture };
}
