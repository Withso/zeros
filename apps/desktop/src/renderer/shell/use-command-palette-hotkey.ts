import { useEffect } from "react";
import { matchesShortcutLetter } from "../shared/lib/shortcut-letter";

export function matchesCommandPaletteHotkey(
  event: Pick<
    KeyboardEvent,
    | "code"
    | "key"
    | "metaKey"
    | "ctrlKey"
    | "altKey"
    | "shiftKey"
    | "repeat"
    | "isComposing"
  >,
): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    !event.repeat &&
    !event.isComposing &&
    matchesShortcutLetter(event, "k")
  );
}

/** Capture before editors/terminals consume their own Cmd+K binding. */
export function useCommandPaletteHotkey(toggle: () => void): void {
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (!matchesCommandPaletteHotkey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [toggle]);
}
