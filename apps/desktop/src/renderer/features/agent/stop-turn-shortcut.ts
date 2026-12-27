// ⇧⌘⌫ stops the focused chat's running turn through the same cancel as the
// composer's Stop button. It runs in the window capture phase so it
// claims the key before ProseMirror (Command+Backspace deletes to line start)
// and the composer keymap's Backspace hook, and it claims the key only while a
// turn runs; otherwise the editor keeps its own handling.

import { navigationShortcutBlocked } from "../../shared/lib/navigation-shortcuts";
import { onShortcut } from "../../state/shortcuts";
import { isInFocusedPane } from "./pane-focus";
import { hasShortcutPriorityClaim } from "./shortcut-priority";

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
  return onShortcut("stop-agent", (event) => {
    // A held key stops once and never reaches the editor.
    if (!event.repeat) target.stop();
  }, {
    capture: true,
    when: (event) => {
      if (hasShortcutPriorityClaim() || navigationShortcutBlocked(event)) return false;
      const owner = target.owner();
      if (!owner || !isInFocusedPane(owner)) return false;
      const aimed = event.target;
      const atBody = aimed === document.body || aimed === document.documentElement;
      if (!atBody && !(aimed instanceof Node && (owner.contains(aimed) || target.also?.()?.contains(aimed)))) return false;
      return target.canStop();
    },
  });
}
