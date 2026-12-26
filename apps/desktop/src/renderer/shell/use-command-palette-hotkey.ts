import { useEffect } from "react";
import { isMacPlatform } from "../platform/external-links";
import { matchesShortcutLetter } from "../shared/lib/shortcut-letter";
import { clearsFocusedTerminal } from "./terminal/terminal-hotkeys";

type PaletteHotkeyEvent = Pick<
  KeyboardEvent,
  | "code"
  | "key"
  | "metaKey"
  | "ctrlKey"
  | "altKey"
  | "shiftKey"
  | "repeat"
  | "isComposing"
>;

function plainChord(event: PaletteHotkeyEvent): boolean {
  return (
    !event.altKey && !event.shiftKey && !event.repeat && !event.isComposing
  );
}

/** On a Mac, Control+K alone deletes to the end of the line in terminals and text fields. */
export function matchesCommandPaletteHotkey(
  event: PaletteHotkeyEvent,
): boolean {
  return (
    (event.metaKey || (event.ctrlKey && !isMacPlatform())) &&
    plainChord(event) &&
    matchesShortcutLetter(event, "k")
  );
}

/** Command only: Control+P is "previous line" in terminals and macOS text fields. */
export function matchesFileSearchHotkey(event: PaletteHotkeyEvent): boolean {
  return (
    event.metaKey &&
    !event.ctrlKey &&
    plainChord(event) &&
    matchesShortcutLetter(event, "p")
  );
}

/** Capture before editors/terminals consume their own Cmd+K or Cmd+P binding. */
export function useCommandPaletteHotkey(
  toggle: () => void,
  toggleFiles?: () => void,
): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (clearsFocusedTerminal(event)) return;
      const action =
        toggleFiles && matchesFileSearchHotkey(event)
          ? toggleFiles
          : matchesCommandPaletteHotkey(event)
            ? toggle
            : null;
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      action();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [toggle, toggleFiles]);
}
