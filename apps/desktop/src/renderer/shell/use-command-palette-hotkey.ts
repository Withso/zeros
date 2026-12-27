import { useEffect } from "react";

import { handleShortcut } from "../state/shortcuts";
import { clearsFocusedTerminal } from "./terminal/terminal-hotkeys";

/** Capture before editors/terminals consume their own binding of the same keys. */
export function useCommandPaletteHotkey(
  toggle: () => void,
  toggleFiles?: () => void,
): void {
  useEffect(() => {
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      if (event.repeat || clearsFocusedTerminal(event)) return;
      if (
        (toggleFiles && handleShortcut(event, "search-files", toggleFiles, controller.signal)) ||
        handleShortcut(event, "command-palette", toggle, controller.signal)
      ) {
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler, true);
    };
  }, [toggle, toggleFiles]);
}
