export type NavigationDirection = -1 | 1;
export type MessageNavigation = "previous" | "next" | "first" | "last";

/** The navigation keys that can't be changed. The others are shortcuts of their own (state/shortcuts.ts). */
export type NavigationShortcut =
  | { kind: "workspace-number"; index: number }
  | { kind: "chat-tab"; direction: NavigationDirection }
  | { kind: "agent-panel-page"; direction: NavigationDirection }
  | { kind: "message"; direction: MessageNavigation };

type NavigationKey = Pick<KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing">;

/** Control remains available to terminal applications; only the existing
 * message-navigation bindings retain their Control alias. */
export function resolveNavigationShortcut(event: NavigationKey): NavigationShortcut | null {
  if (event.isComposing || event.altKey || event.shiftKey) return null;
  if (!event.metaKey && !event.ctrlKey && (event.key === "PageUp" || event.key === "PageDown")) {
    return { kind: "agent-panel-page", direction: event.key === "PageUp" ? -1 : 1 };
  }
  if (event.metaKey === event.ctrlKey) return null;
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    return { kind: "message", direction: event.key === "ArrowUp" ? "previous" : "next" };
  }
  if (event.ctrlKey) return null;
  if (/^Digit[1-9]$/.test(event.code)) {
    return { kind: "workspace-number", index: Number(event.code.slice(-1)) - 1 };
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    return { kind: "chat-tab", direction: event.key === "ArrowLeft" ? -1 : 1 };
  }
  return null;
}

/** ⌃⌘1–9 pick a favorite model (the picker uses 1–7). */
export function favoriteModelIndex(event: NavigationKey): number | null {
  if (event.isComposing || !event.metaKey || !event.ctrlKey || event.altKey || event.shiftKey) return null;
  return /^Digit[1-9]$/.test(event.code) ? Number(event.code.slice(-1)) - 1 : null;
}

/** Tabs wrap like the existing roving tab strip. Workspace lists stop at
 * their ends. With no selected row, Down starts first and Up starts last. */
export function adjacentNavigationIndex(
  count: number,
  current: number,
  direction: NavigationDirection,
  wrap = false,
): number | null {
  if (count === 0) return null;
  if (current < 0) return direction === 1 ? 0 : count - 1;
  const next = current + direction;
  return wrap ? (next + count) % count : Math.max(0, Math.min(count - 1, next));
}

/** One paragraph with nothing in it. Spaces and blank lines are content: the
 * cursor can move in them. ProseMirror marks every pill as not editable. */
function isEmptyMessageBox(box: Element): boolean {
  return box.childElementCount < 2 && !box.textContent && !box.querySelector('[contenteditable="false"]');
}

/** Navigation leaves overlays, native caret movement in the composer and the
 * find bar alone. An empty message box has no use for ⌘↑/↓ and ⇧⌘↑/↓, and one
 * too short to scroll none for Page Up and Page Down, so it hands them to its
 * chat. */
export function navigationShortcutBlocked(
  event: Pick<KeyboardEvent, "defaultPrevented" | "target" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key">
    & Partial<Pick<KeyboardEvent, "keyCode">>,
): boolean {
  if (event.defaultPrevented) return true;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  if (target.closest('[inert], [aria-hidden="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-zeros-native-overlay]')) {
    return true;
  }
  const box = target.closest(".composer-pm");
  // A past prompt is edited in a box of its own, inside its turn. 229 is a key
  // an input method takes before it reports composing.
  const handsOver = !!box && !box.closest("[data-checkpoint-id]") && event.keyCode !== 229;
  if (!event.metaKey && !event.ctrlKey && !event.altKey && (event.key === "PageUp" || event.key === "PageDown")) {
    // The @, # and / menus leave the focus in the box.
    return !handsOver || box.scrollHeight > box.clientHeight + 1 || !!document.querySelector("[data-composer-suggestions]");
  }
  if (!event.metaKey || event.ctrlKey || event.altKey) return false;
  if (!box && !target.closest("[data-find-bar]")) return false;
  if (event.key === "ArrowUp" || event.key === "ArrowDown") return !handsOver || !isEmptyMessageBox(box);
  return !event.shiftKey && event.key.startsWith("Arrow");
}
