import { useEffect, useRef } from "react";

/** Open layers that own Escape themselves. Radix closes a dialog or menu from
 * its own capture listener, and the layer is still in the DOM when the event
 * bubbles here, so its Escape never also leaves the page. */
const ESCAPE_OWNERS = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  "[data-radix-popper-content-wrapper]",
].join(", ");

const NON_TEXT_INPUTS = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);

function textEntry(element: Element | null): element is HTMLElement {
  if (!(element instanceof HTMLElement)) return false;
  if (element instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(element.type);
  return element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement || element.isContentEditable;
}

/** Escape leaves Settings the way its Back button does, while the page is
 * shown. A focused text field gives up focus first; open dialogs and menus,
 * IME composition, modified keys and handled events keep their Escape. */
export function useSettingsEscape(active: boolean, onBack: () => void): void {
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (document.querySelector(ESCAPE_OWNERS)) return;
      event.preventDefault();
      const focused = document.activeElement;
      if (textEntry(focused)) {
        focused.blur();
        return;
      }
      back.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active]);
}
