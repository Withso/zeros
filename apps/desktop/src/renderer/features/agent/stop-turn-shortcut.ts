// ⇧⌘⌫ stops the focused chat's running turn through the same cancel as the
// composer's Stop button. The listener runs in the window capture phase so it
// claims the key before ProseMirror (Command+Backspace deletes to line start)
// and the composer keymap's Backspace hook, and it claims the key only while a
// turn runs; otherwise the editor keeps its own handling.

import { navigationShortcutBlocked } from "../../shared/lib/navigation-shortcuts";
import { isInFocusedPane } from "./pane-focus";
import { hasShortcutPriorityClaim } from "./shortcut-priority";

export const STOP_TURN_SHORTCUT = "⇧⌘⌫";
export const STOP_TURN_ARIA_KEYSHORTCUTS = "Shift+Meta+Backspace Shift+Control+Backspace";

type StopTurnKey = Pick<
  KeyboardEvent,
  "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing"
>;

/** Mod is Command or Control, as for ⌘K. */
export function isStopTurnShortcut(event: StopTurnKey): boolean {
  return (
    event.key === "Backspace" &&
    event.shiftKey &&
    !event.altKey &&
    event.metaKey !== event.ctrlKey &&
    !event.isComposing
  );
}

export interface StopTurnShortcutTarget {
  /** The chat's pane (or surface). Keys aimed inside it, or at the body,
   *  belong to it. */
  owner: () => Element | null;
  /** Somewhere else the chat's composer is shown (Ask agent's slot on the
   *  Design canvas); keys aimed inside it belong to the chat too. */
  also?: () => Element | null;
  /** Read at keydown: this chat is the active chat and its turn is running. */
  canStop: () => boolean;
  stop: () => void;
}

/** Attach only for the active, visible chat; returns the detach function. */
export function listenForStopTurnShortcut(target: StopTurnShortcutTarget): () => void {
  const handler = (event: KeyboardEvent) => {
    if (!isStopTurnShortcut(event)) return;
    if (hasShortcutPriorityClaim() || navigationShortcutBlocked(event)) return;
    const owner = target.owner();
    if (!owner || !isInFocusedPane(owner)) return;
    const aimed = event.target;
    const atBody = aimed === document.body || aimed === document.documentElement;
    if (!atBody && !(aimed instanceof Node && (owner.contains(aimed) || target.also?.()?.contains(aimed)))) return;
    if (!target.canStop()) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    target.stop();
  };
  window.addEventListener("keydown", handler, true);
  return () => window.removeEventListener("keydown", handler, true);
}
