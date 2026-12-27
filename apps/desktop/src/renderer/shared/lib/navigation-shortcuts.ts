import { matchesShortcutLetter } from "./shortcut-letter";

export type NavigationDirection = -1 | 1;
export type MessageNavigation = "previous" | "next" | "first" | "last";

export type NavigationShortcut =
  | { kind: "workspace-number"; index: number }
  | { kind: "workspace" | "chat-tab" | "side-tab" | "parent-session"; direction: NavigationDirection }
  | { kind: "create-workspace" | "create-workspace-from-source" }
  | { kind: "next-chat-needs-you" }
  | { kind: "agent-panel-scroll"; direction: "top" | "bottom" }
  | { kind: "agent-panel-page"; direction: NavigationDirection }
  | { kind: "message"; direction: MessageNavigation };

type NavigationKey = Pick<KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing">;

/** Control remains available to terminal applications; only the existing
 * message-navigation bindings retain their Control alias. ⌃Tab belongs to the
 * workspace tab strip, so ⇧⌘[/] is the chat-tab binding that also works in
 * the composer. */
export function resolveNavigationShortcut(event: NavigationKey): NavigationShortcut | null {
  if (event.isComposing || (event.metaKey && event.ctrlKey)) return null;
  if (event.shiftKey) {
    if (!event.metaKey || event.altKey) return null;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      return { kind: "agent-panel-scroll", direction: event.key === "ArrowUp" ? "top" : "bottom" };
    }
    if (event.code === "BracketLeft" || event.code === "BracketRight") {
      return { kind: "chat-tab", direction: event.code === "BracketLeft" ? -1 : 1 };
    }
    if (matchesShortcutLetter(event, "n")) {
      return { kind: "create-workspace-from-source" };
    }
    if (matchesShortcutLetter(event, "u")) return { kind: "next-chat-needs-you" };
    return null;
  }
  if (!event.altKey && (event.metaKey || event.ctrlKey)) {
    const messages: Record<string, MessageNavigation> = {
      ArrowUp: "previous", ArrowDown: "next",
    };
    const direction = messages[event.key];
    if (direction) return { kind: "message", direction };
  }
  if ((event.key === "PageUp" || event.key === "PageDown") && !event.metaKey && !event.ctrlKey && !event.altKey) {
    return { kind: "agent-panel-page", direction: event.key === "PageUp" ? -1 : 1 };
  }
  if (!event.metaKey || event.ctrlKey) return null;
  if (event.altKey) {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      return { kind: "workspace", direction: event.key === "ArrowUp" ? -1 : 1 };
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      return { kind: "side-tab", direction: event.key === "ArrowLeft" ? -1 : 1 };
    }
    return null;
  }
  if (/^Digit[1-9]$/.test(event.code)) {
    return { kind: "workspace-number", index: Number(event.code.slice(-1)) - 1 };
  }
  if (matchesShortcutLetter(event, "n")) return { kind: "create-workspace" };
  if (event.code === "BracketLeft" || event.code === "BracketRight") {
    return { kind: "parent-session", direction: event.code === "BracketLeft" ? -1 : 1 };
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    return { kind: "chat-tab", direction: event.key === "ArrowLeft" ? -1 : 1 };
  }
  return null;
}

export type ModelPickerShortcut =
  | { kind: "model-picker" }
  | { kind: "model-effort" }
  | { kind: "model-fast" }
  | { kind: "model-favorite"; index: number };

/** The composer's model picker keys, kept here beside the navigation keys so
 * the two never collide: ⌘/ opens the picker, ⇧⌘/ cycles effort, ⇧⌘E toggles
 * Fast, ⌃⌘1–9 pick a favorite (the picker uses 1–7). ⌥⌘/ stays the shortcuts
 * palette. */
export function resolveModelPickerShortcut(event: NavigationKey): ModelPickerShortcut | null {
  if (event.isComposing || !event.metaKey || event.altKey) return null;
  if (event.ctrlKey) {
    if (event.shiftKey || !/^Digit[1-9]$/.test(event.code)) return null;
    return { kind: "model-favorite", index: Number(event.code.slice(-1)) - 1 };
  }
  if (event.code === "Slash") return { kind: event.shiftKey ? "model-effort" : "model-picker" };
  if (event.code === "KeyE" && event.shiftKey) return { kind: "model-fast" };
  return null;
}

/** ⌘U opens the composer's file picker. ⇧⌘U stays "next chat needs you". */
export function isAttachFilesShortcut(event: NavigationKey): boolean {
  return !event.isComposing && event.metaKey && !event.ctrlKey && !event.altKey &&
    !event.shiftKey && matchesShortcutLetter(event, "u");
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
 * find bar, and a focused terminal's ⇧⌘[/] alone. An empty message box has no
 * use for ⌘↑/↓ and ⇧⌘↑/↓, and one too short to scroll none for Page Up and Page
 * Down, so it hands them to its chat. */
export function navigationShortcutBlocked(
  event: Pick<KeyboardEvent, "defaultPrevented" | "target" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "key" | "code">
    & Partial<Pick<KeyboardEvent, "keyCode">>,
): boolean {
  if (event.defaultPrevented) return true;
  const target = event.target;
  if (!(target instanceof Element)) return false;
  if (target.closest('[inert], [aria-hidden="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-zeros-native-overlay]')) {
    return true;
  }
  if (event.shiftKey && (event.code === "BracketLeft" || event.code === "BracketRight") && target.closest(".xterm")) {
    return true;
  }
  const box = target.closest(".composer-pm");
  // A past prompt is edited in a box of its own, inside its turn. 229 is a key
  // an input method takes before it reports composing.
  const handsOver = !!box && !box.closest("[data-checkpoint-id]") && event.keyCode !== 229;
  if (event.key === "PageUp" || event.key === "PageDown") {
    // The @, # and / menus leave the focus in the box.
    return !handsOver || box.scrollHeight > box.clientHeight + 1 || !!document.querySelector("[data-composer-suggestions]");
  }
  if (!event.metaKey || event.ctrlKey || event.altKey) return false;
  if (!box && !target.closest("[data-find-bar]")) return false;
  if (event.key === "ArrowUp" || event.key === "ArrowDown") return !handsOver || !isEmptyMessageBox(box);
  return !event.shiftKey && event.key.startsWith("Arrow");
}
