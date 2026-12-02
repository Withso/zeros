import { useCallback, useEffect, useRef, useState } from "react";

/** How long after Create opens its prompt may still be getting ready. Keys
 * typed in this window are kept for the prompt instead of being lost. */
export const CREATE_OPEN_TYPING_WINDOW_MS = 1500;

function noFocusOwner(target: EventTarget | null): boolean {
  if (!(target instanceof Element) || target === document.body || target === document.documentElement) return true;
  // A page that was just hidden keeps its focused element; that is not a place to type.
  return !!target.closest("[inert], [aria-hidden='true']");
}

/** Create asks its prompt for focus once per opening. For a short window,
 * printable keys typed with nothing else focused are kept and handed over
 * with the focus. A click or Tab cancels the request, so a prompt that becomes
 * ready late never takes focus from somewhere the user has moved to. */
export function useCreateOpenFocus(): { requested: boolean; take: () => string } {
  const [requested, setRequested] = useState(true);
  const buffer = useRef<string | null>("");
  const cancel = useCallback(() => {
    buffer.current = null;
    setRequested(false);
  }, []);
  useEffect(() => {
    if (!requested) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") return cancel();
      if (buffer.current === null) return;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1) return;
      if (!noFocusOwner(event.target)) return;
      event.preventDefault();
      buffer.current += event.key;
    };
    const timer = window.setTimeout(() => { buffer.current = null; }, CREATE_OPEN_TYPING_WINDOW_MS);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", cancel, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", cancel, true);
    };
  }, [requested, cancel]);
  const take = useCallback(() => {
    const text = buffer.current ?? "";
    cancel();
    return text;
  }, [cancel]);
  return { requested, take };
}
