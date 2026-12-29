import { isMacPlatform } from "../platform/mac";

// ──────────────────────────────────────────────────────────
// Editable-target predicate for global keyboard shortcuts
// ──────────────────────────────────────────────────────────
//
// The app's global window-level chord handlers (⌥⌘B toggle Workbench,
// ⇧⌥⌘T cycle theme, ⌘N new chat, …) stand down when focus is inside a
// text-entry surface so they don't clobber typing in the chat
// composer or a rename input.
//
// The naive `tagName === "TEXTAREA"` check has one false positive:
// xterm.js receives keystrokes through a hidden
// `<textarea class="xterm-helper-textarea">` nested under a `.xterm`
// root. Treating that textarea as "editable" suppressed EVERY global
// shortcut whenever a terminal was focused — the conversation pane terminal
// agents and the workbench terminal row both became shortcut dead
// zones. On macOS a terminal never receives Cmd-key combos anyway
// (Cmd is reserved for app/menu shortcuts), so the app chords should
// win there.
//
// This predicate is the single source of truth for "should a global
// shortcut stand down for this target?". The entire xterm subtree is
// explicitly NOT editable for shortcut purposes; real inputs /
// textareas / contenteditable regions still are.
// ──────────────────────────────────────────────────────────

export function isEditableHotkeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  // xterm's input proxy is a <textarea>, but global app chords must
  // pass through it — exclude the whole xterm subtree before the
  // generic text-entry check below.
  if (target.closest(".xterm")) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
}

/** A `when` for standard keys that also listen to Control. On a Mac, Control with a
 * letter moves the cursor, selects or deletes in every text field, so there the key
 * stays with the text. Keys a person chose have their own rule (state/shortcuts.ts). */
export function leavesMacCursorKeys(event: KeyboardEvent, chosen: boolean): boolean {
  // The window sees only the host of an editor in a shadow root.
  return chosen || !event.ctrlKey || event.metaKey || !isMacPlatform() || !isEditableHotkeyTarget(event.composedPath()[0] ?? event.target);
}
