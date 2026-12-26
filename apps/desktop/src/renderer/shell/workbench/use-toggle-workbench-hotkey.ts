import { useEffect } from "react";

import { handleShortcut } from "../../state/shortcuts";
import { isEditableHotkeyTarget } from "../editable-target";

/** Toggles the right panel from anywhere. It types nothing, so text fields
 * are no exception. Control+Alt is AltGr outside macOS and types "{" on some
 * layouts, so there a field keeps the key. */
export function useToggleWorkbenchHotkey(toggle: () => void): void {
  useEffect(() => {
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      if (!event.metaKey && isEditableHotkeyTarget(event.target)) return;
      handleShortcut(event, "toggle-right-panel", toggle, controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [toggle]);
}
