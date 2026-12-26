import { useEffect } from "react";

import { handleShortcutLetter } from "../../shared/lib/shortcut-letter";
import { isEditableHotkeyTarget } from "../editable-target";

/** ⌥⌘B toggles the right panel from anywhere. It types nothing, so text fields
 * are no exception. Control+Alt is AltGr outside macOS and types "{" on some
 * layouts, so there a field keeps the key. */
export function useToggleWorkbenchHotkey(toggle: () => void): void {
  useEffect(() => {
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.altKey || event.shiftKey) return;
      if (!event.metaKey && isEditableHotkeyTarget(event.target)) return;
      handleShortcutLetter(event, "b", toggle, controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [toggle]);
}
