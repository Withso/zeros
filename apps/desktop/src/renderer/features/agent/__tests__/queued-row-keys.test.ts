// @vitest-environment jsdom

import { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComposerKeymap } from "../composer-editor/keymap";

describe("queued-row keys in the composer", () => {
  let editor: Editor | undefined;
  afterEach(() => { editor?.destroy(); document.body.innerHTML = ""; });
  const mount = (handlers: { onMoveUp?: () => boolean; onMoveDown?: () => boolean; onCopy?: () => boolean; onArrowUp?: () => boolean }) => {
    document.body.innerHTML = '<div id="composer"></div>';
    editor = new Editor({
      element: document.getElementById("composer")!,
      extensions: [Document, Paragraph, Text, ComposerKeymap.configure({ onSubmit: () => {}, ...handlers })],
      content: "<p>draft</p>",
    });
    return (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      editor!.view.dom.dispatchEvent(event);
      return event;
    };
  };
  const mod = navigator.platform.includes("Mac") ? { metaKey: true } : { ctrlKey: true };

  it("routes ⌥↑ and ⌥↓ to the move handlers, not plain arrow navigation", () => {
    const onMoveUp = vi.fn(() => true), onMoveDown = vi.fn(() => true), onArrowUp = vi.fn(() => false);
    const press = mount({ onMoveUp, onMoveDown, onArrowUp });
    expect(press({ key: "ArrowUp", altKey: true }).defaultPrevented).toBe(true);
    expect(press({ key: "ArrowDown", altKey: true }).defaultPrevented).toBe(true);
    expect(onMoveUp).toHaveBeenCalledOnce();
    expect(onMoveDown).toHaveBeenCalledOnce();
    expect(onArrowUp).not.toHaveBeenCalled();
  });

  it("copies a selected row on ⌘C and otherwise keeps the native copy", () => {
    let rowSelected = true;
    const onCopy = vi.fn(() => rowSelected);
    const press = mount({ onCopy });
    expect(press({ key: "c", ...mod }).defaultPrevented).toBe(true);
    rowSelected = false;
    expect(press({ key: "c", ...mod }).defaultPrevented).toBe(false);
    expect(onCopy).toHaveBeenCalledTimes(2);
  });
});
