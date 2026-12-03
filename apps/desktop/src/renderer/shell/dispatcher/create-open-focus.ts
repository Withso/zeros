import { useCallback, useEffect, useRef, useState } from "react";

/** How long after Create opens its prompt may still be getting ready. Keys
 * typed in this window are kept for the prompt instead of being lost. */
export const CREATE_OPEN_TYPING_WINDOW_MS = 1500;

const NON_TEXT_INPUTS = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);

/** Somewhere the user can type: a text field or an editable region. */
export function textEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(target.type);
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable;
}

/** Keys typed here have nowhere better to go than Create's prompt: nothing
 * focused, a page that was just hidden (it keeps its focused element), or
 * the plain button that opened Create (the sidebar's +, which keeps focus
 * after a click). Text fields and open menus, dialogs and lists keep theirs. */
function noFocusOwner(target: EventTarget | null): boolean {
  if (!(target instanceof Element) || target === document.body || target === document.documentElement) return true;
  if (target.closest("[inert], [aria-hidden='true']")) return true;
  if (textEntryTarget(target)) return false;
  return !target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="combobox"]');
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
      // Moving on, or typing into another field, ends the request.
      if (event.key === "Tab" || (textEntryTarget(event.target) && !(event.target as Element).closest("[inert], [aria-hidden='true']"))) {
        return cancel();
      }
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
