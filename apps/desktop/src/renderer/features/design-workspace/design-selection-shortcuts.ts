import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { designStackShortcut } from "./design-front-and-back";

export type DesignSelectionShortcut = "copy" | "cut" | "duplicate" | "delete";

export interface DesignSelectionShortcutEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
}

/** Resolve commands owned by the current Design selection. Native editing and
 * clipboard behavior always wins while a text or numeric field has focus. */
export function resolveDesignSelectionShortcut(
  event: DesignSelectionShortcutEvent,
  editableTarget: boolean,
  hasFocusedSelection: boolean,
): DesignSelectionShortcut | null {
  if (
    !hasFocusedSelection ||
    editableTarget ||
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.altKey ||
    event.shiftKey
  ) {
    return null;
  }

  const key = event.key.toLocaleLowerCase();
  // ⌃⌘C is the workspace's Copy link.
  if (event.metaKey !== event.ctrlKey && key === "c") return "copy";
  if ((event.metaKey || event.ctrlKey) && key === "x") return "cut";
  if ((event.metaKey || event.ctrlKey) && key === "d") return "duplicate";
  if (
    !event.metaKey &&
    !event.ctrlKey &&
    (event.key === "Backspace" || event.key === "Delete")
  ) {
    return "delete";
  }
  return null;
}

/** A key that does nothing without a layer: Duplicate, Delete, Group and its
 * kin, Auto layout, to the front and to the back. */
export function designLayersShortcut(event: KeyboardEvent): boolean {
  const command = event.metaKey || event.ctrlKey, shortcut = resolveDesignSelectionShortcut(event, false, true);
  if (event.repeat || event.isComposing || event.defaultPrevented) return false;
  return shortcut === "duplicate" || shortcut === "delete" || (command && (matchesShortcutLetter(event, "g") || (event.altKey && event.code === "KeyG"))) ||
    (!command && event.shiftKey && !event.altKey && matchesShortcutLetter(event, "a")) || designStackShortcut(event) !== null;
}
