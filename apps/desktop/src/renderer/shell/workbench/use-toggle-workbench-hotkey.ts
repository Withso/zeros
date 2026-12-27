import { useShortcut } from "../../state/shortcuts";
import { isEditableHotkeyTarget } from "../editable-target";

/** Toggles the right panel from anywhere. It types nothing, so text fields
 * are no exception. Control+Alt is AltGr outside macOS and types "{" on some
 * layouts, so there a field keeps the key. */
export function useToggleWorkbenchHotkey(toggle: () => void): void {
  useShortcut("toggle-right-panel", toggle, {
    once: true,
    when: (event, chosen) => chosen || event.metaKey || !isEditableHotkeyTarget(event.target),
  });
}
