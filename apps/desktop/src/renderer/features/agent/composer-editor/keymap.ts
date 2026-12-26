// ──────────────────────────────────────────────────────────
// keymap.ts — composer submit / newline keybindings
// ──────────────────────────────────────────────────────────
//
// priority:1000 so Enter beats the paragraph default. Enter (and ⌘/Ctrl+
// Enter) submit; Shift+Enter splits to a new line. With "Send messages with"
// set to ⌘Enter, Enter splits to a new line too. IME composition is
// respected by ProseMirror's keymap plumbing, so Enter while composing a
// CJK candidate commits the candidate instead of submitting.
//
// The optional hooks (onArrowUp / onArrowDown / onModEnter / onDeleteKey)
// drive the queued-messages card's virtual selection from inside the
// editor: each returns true to CONSUME the key (selection moved / row
// acted on) or false to fall through to the editor default (caret
// movement, character deletion). Suggestion pickers run at higher
// priority, so an open @/slash menu still owns the arrows first.
// ──────────────────────────────────────────────────────────

import { Extension } from "@tiptap/core";
import { getSendKey } from "../../settings/send-key";

export interface ComposerKeymapOptions {
  /** Plain Enter / ⌘Enter → submit the composer. */
  onSubmit: () => void;
  /** Enter while ⌘Enter sends, tried before a line is added (e.g. open the
   *  selected queued row). While Enter sends, onSubmit does this itself. */
  onOpenRow?: () => boolean;
  /** Escape → caller handler (e.g. cancel edit-in-place, drop the queue
   *  selection). Only fires when a suggestion picker did NOT already consume
   *  Escape (the Suggestion plugins run at higher priority, so an open menu
   *  eats Escape first). Return `false` to fall through to the editor
   *  default; void/true = consumed (back-compat with void handlers). */
  onEscape?: () => void | boolean;
  /** ⌘/Ctrl+Enter — tried BEFORE onSubmit (e.g. "send queued row now").
   *  Return false to fall through to onSubmit. */
  onModEnter?: () => boolean;
  /** ⌥/Alt+Enter — e.g. Create without sending. Return false to do nothing. */
  onAltEnter?: () => boolean;
  onArrowUp?: () => boolean;
  onArrowDown?: () => boolean;
  /** Backspace/Delete — e.g. delete the selected queued row. */
  onDeleteKey?: () => boolean;
  /** ⌥↑ / ⌥↓ — move the selected queued row. */
  onMoveUp?: () => boolean;
  onMoveDown?: () => boolean;
  /** ⌘/Ctrl+C — copy the selected queued row. False keeps the native copy. */
  onCopy?: () => boolean;
  /** Shift+Tab — cycle the permission mode. Return false to keep the
   *  browser's backward focus move. */
  onShiftTab?: () => boolean;
}

export const ComposerKeymap = Extension.create<ComposerKeymapOptions>({
  name: "composerKeymap",
  priority: 1000,

  addOptions() {
    return {
      onSubmit: () => {},
      onOpenRow: undefined,
      onEscape: undefined,
      onModEnter: undefined,
      onAltEnter: undefined,
      onArrowUp: undefined,
      onArrowDown: undefined,
      onDeleteKey: undefined,
      onMoveUp: undefined,
      onMoveDown: undefined,
      onCopy: undefined,
      onShiftTab: undefined,
    };
  },

  addKeyboardShortcuts() {
    return {
      Enter: () => {
        if (getSendKey() === "mod-enter") return this.options.onOpenRow?.() || this.editor.commands.splitBlock();
        this.options.onSubmit();
        return true;
      },
      "Mod-Enter": () => {
        if (this.options.onModEnter?.()) return true;
        this.options.onSubmit();
        return true;
      },
      "Alt-Enter": () => this.options.onAltEnter?.() ?? false,
      // Soft newline. No HardBreak node in the minimal set → split to a new
      // paragraph (CSS keeps paragraphs tight so it reads as one newline);
      // serializeComposer joins blocks with "\n".
      "Shift-Enter": () => this.editor.commands.splitBlock(),
      ArrowUp: () => this.options.onArrowUp?.() ?? false,
      ArrowDown: () => this.options.onArrowDown?.() ?? false,
      Backspace: () => this.options.onDeleteKey?.() ?? false,
      Delete: () => this.options.onDeleteKey?.() ?? false,
      "Alt-ArrowUp": () => this.options.onMoveUp?.() ?? false,
      "Alt-ArrowDown": () => this.options.onMoveDown?.() ?? false,
      "Mod-c": () => this.options.onCopy?.() ?? false,
      "Shift-Tab": () => this.options.onShiftTab?.() ?? false,
      Escape: () => {
        if (this.options.onEscape) {
          return this.options.onEscape() !== false;
        }
        return false;
      },
    };
  },
});
