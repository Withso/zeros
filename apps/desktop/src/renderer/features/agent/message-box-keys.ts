import { isConcealed, selectedTextOwner } from "../../shared/ui/deferred-focus";
import { onShortcut } from "../../state/shortcuts";
import { isFocusHeldElsewhere, OPEN_OVERLAY_SELECTOR } from "./composer-focus";
import { hasShortcutPriorityClaim } from "./shortcut-priority";

// The selection toolbar is a popover too. Only its Reply field owns the keyboard.
const OVERLAY = `:is(${OPEN_OVERLAY_SELECTOR}):not([data-chat-selection-popup="actions"]), [aria-modal="true"]`;
const RESERVED = [
  ".xterm", "[data-terminal-session]", "[data-find-bar]", "[data-design-workspace-surface]",
  "[data-design-popover]", "[data-annotate-note]", "[data-zeros-element-chip]",
].join(", ");

export function listenForMessageBoxKeys(editor: HTMLElement, owns: () => boolean, focus: () => boolean): () => void {
  const pane = editor.closest("[data-pane-root]") ?? editor.closest(".zeros-agent-surface");
  if (!pane) return () => {};
  // A drag over text or a press on blank space can both leave focus on body.
  let pressedInside = false;
  const onPointerDown = (event: PointerEvent) => {
    pressedInside = event.target instanceof Element && pane.contains(event.target) && !event.target.closest(RESERVED);
  };
  const available = (target: Element) =>
    !editor.contains(target) && !target.closest(RESERVED) && owns() && editor.isConnected &&
    !isConcealed(editor) && !hasShortcutPriorityClaim() && !document.querySelector(OVERLAY);

  // Selection actions run in capture. Leave the standard keys in bubble so an
  // editor or a note can take them first.
  const off = onShortcut("focus-message-box", (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !available(target) || selectedTextOwner(document)) return false;
    if (target.closest("input, textarea, select, [role=dialog], [role=menu], .composer-pm")) return false;
    if (target === document.body && !pressedInside &&
      Array.from(document.querySelectorAll("[data-design-workspace-surface]")).some(surface => !isConcealed(surface))) return false;
    return focus();
  });

  const onType = (event: KeyboardEvent) => {
    const { target, key } = event;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || !(target instanceof Element) || editor.contains(target)) return;
    const startsComposition = key === "Dead" || key === "Process" || (event.keyCode === 229 && key === "Unidentified");
    if (!startsComposition && !/^\S$/u.test(key)) return;
    const activeElement = document.activeElement;
    if (isFocusHeldElsewhere({ activeElement, paneRoot: pane }) || !available(target)) return;
    // An answer can stay selected after a press in Files or Design leaves focus on body.
    const owner = activeElement === document.body ? (pressedInside ? pane : null) : activeElement;
    if (!owner || !pane.contains(owner) || owner.closest(RESERVED)) return;
    // Focus synchronously before Chromium dispatches text input. It must do
    // the insertion itself, including Option characters, dead keys and IME.
    if (selectedTextOwner(document)) document.getSelection()?.removeAllRanges();
    focus();
  };
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", onType);
  return () => {
    off();
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onType);
  };
}
