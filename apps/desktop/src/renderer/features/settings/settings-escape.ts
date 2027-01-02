import { useEffect } from "react";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";

/** Layers that own Escape themselves: Escape pressed inside one (its target)
 * or while one is open is theirs. Some close from an earlier listener without
 * preventDefault, so the target is checked as well as the live DOM. */
const ESCAPE_OWNERS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-radix-popper-content-wrapper]",
].join(", ");
const OPEN_ESCAPE_OWNERS = [
  // A drawer leaves the page beside it usable, and its Back is the page's.
  '[role="dialog"][data-state="open"]:not([data-side-drawer])',
  '[role="alertdialog"][data-state="open"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  "[data-radix-popper-content-wrapper]",
].join(", ");

const NON_TEXT_INPUTS = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);

function textEntry(element: EventTarget | null): element is HTMLElement {
  if (!(element instanceof HTMLElement)) return false;
  if (element instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(element.type);
  return element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement || element.isContentEditable;
}

/** Escape leaves Settings the way its Back control does, while the page is
 * shown. Pressed in a text field it only leaves the field (the field's own
 * Escape may already have blurred it). Escape pressed inside, or while there
 * is, an open dialog or menu belongs to that layer, as do IME composition,
 * modified keys and handled events. Decisions use the event's target, which
 * stays fixed while earlier listeners change focus or unmount a menu. */
export function useSettingsEscape(active: boolean, onBack: () => void): void {
  const back = useLatestCallback(onBack);
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target;
      if (target instanceof Element && target !== document.body && (!target.isConnected || target.closest(ESCAPE_OWNERS))) return;
      if (document.querySelector(OPEN_ESCAPE_OWNERS)) return;
      event.preventDefault();
      if (textEntry(target)) {
        if (document.activeElement === target) target.blur();
        return;
      }
      back();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, back]);
}
