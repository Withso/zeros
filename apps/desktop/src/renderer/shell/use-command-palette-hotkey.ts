import { useShortcut } from "../state/shortcuts";
import { clearsFocusedTerminal } from "./terminal/terminal-hotkeys";

/** Capture before editors/terminals consume their own binding of the same keys. */
export function useCommandPaletteHotkey(
  toggle: () => void,
  toggleFiles?: () => void,
): void {
  useShortcut("search-files", () => toggleFiles?.(), { enabled: !!toggleFiles, capture: true, once: true });
  useShortcut("command-palette", toggle, { capture: true, once: true, when: (event) => !clearsFocusedTerminal(event) });
}
