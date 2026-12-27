import { useEffect } from "react";

import { handleShortcut } from "../state/shortcuts";

/** Toggles the shortcuts palette from anywhere. Unlike the app's other global
 *  chords this does NOT stand down inside editable surfaces: the palette must be
 *  reachable (and closable) even while the chat composer or the palette's own
 *  search box is focused. `toggle` should be stable (wrap in useCallback) to
 *  avoid re-subscribing each render. */
export function useShortcutsHotkey(toggle: () => void): void {
  useEffect(() => {
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => handleShortcut(event, "show-shortcuts", toggle, controller.signal);
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [toggle]);
}
