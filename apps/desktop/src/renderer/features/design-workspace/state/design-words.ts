import { create } from "zustand";

import { matchesShortcutLetter } from "../../../shared/lib/shortcut-letter";
import type { DesignMarkedTextField } from "../design-marked-text-field";
import { isNativeHistoryTarget } from "./design-history-commands";

/** The text being typed in, for the card that styles its marked words. */
export interface DesignWordsEdit {
  field: DesignMarkedTextField;
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
  /** Ends typing and saves, as leaving the text does. */
  leave(): void;
  /** Set while the card is shown. */
  card: DesignWordsCardKeys | null;
}

export interface DesignWordsCardKeys {
  /** Whether the keyboard is in the card or in a list it opened. */
  focused(): boolean;
  /** Whether the keyboard, on its way out of the text, goes to the card. */
  takes(to: EventTarget | null): boolean;
  /** Puts the keyboard on its first value. */
  enter(): void;
}

/** One at a time in the window: it has the keyboard. */
export const useDesignWordsStore = create<{ edit: DesignWordsEdit | null }>(() => ({ edit: null }));

/** The keys of a text whose words have styles, in it and in the card of its
 * words. The window folds the sidebar with one of them, so they are heard first. */
export function listenDesignWordsKeys(edit: DesignWordsEdit): () => void {
  const { field } = edit;
  const keyDown = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing) return;
    const { activeElement } = document;
    if (activeElement !== field.element && !edit.card?.focused()) return;
    if (matchesShortcutLetter(event, "z")) {
      // What was typed in a value and not taken yet has its own undo.
      if (activeElement !== field.element && isNativeHistoryTarget(activeElement)) return;
      event.preventDefault();
      if (event.shiftKey) field.redo();
      else field.undo();
      return;
    }
    if (event.shiftKey) return;
    const property = matchesShortcutLetter(event, "b") ? "font-weight" : matchesShortcutLetter(event, "i") ? "font-style"
      : matchesShortcutLetter(event, "u") ? "text-decoration" : null;
    if (!property) return;
    event.preventDefault();
    if (!event.repeat) field.toggle(property);
  };
  window.addEventListener("keydown", keyDown, true);
  return () => window.removeEventListener("keydown", keyDown, true);
}
