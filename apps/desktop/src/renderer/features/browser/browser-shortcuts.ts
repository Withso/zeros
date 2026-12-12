import { isEditableHotkeyTarget } from "../../shell/editable-target";

type ShortcutEvent = Pick<KeyboardEvent, "target" | "defaultPrevented"> & {
  isComposing?: boolean;
};

/** ⇧⌘D and ⌘\ belong to the page, not to text: a chord typed in the address
 * bar, the composer or any other field stays with that field, and one a menu
 * or dialog already handled does nothing more. */
export function browserShortcutAllowed(event: ShortcutEvent): boolean {
  return (
    !event.defaultPrevented &&
    !event.isComposing &&
    !isEditableHotkeyTarget(event.target)
  );
}

/** Esc leaves Design mode only from the Browser tab itself: focus on the tab
 * (its toolbar, its page area) or on nothing. Esc in a text field, in another
 * pane, or one that closed a menu first leaves Design mode on. `tab` is the
 * tab's own frame element. */
export function browserEscapeExitsDesignMode(
  event: ShortcutEvent & Pick<KeyboardEvent, "key">,
  tab: Element | null,
): boolean {
  if (event.key !== "Escape" || !browserShortcutAllowed(event)) return false;
  const target = event.target;
  if (!tab || !(target instanceof Node)) return false;
  const doc = tab.ownerDocument;
  if (target === doc || target === doc.body || target === doc.documentElement) {
    return true;
  }
  return tab.contains(target);
}
