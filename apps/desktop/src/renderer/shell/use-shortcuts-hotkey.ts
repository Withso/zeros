import { useShortcut } from "../state/shortcuts";

/** Toggles the shortcuts palette from anywhere. Unlike the app's other global
 *  chords this does NOT stand down inside editable surfaces: the palette must be
 *  reachable (and closable) even while the chat composer or the palette's own
 *  search box is focused. */
export function useShortcutsHotkey(toggle: () => void): void {
  useShortcut("show-shortcuts", toggle);
}
