// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerKeymap } from "../composer-editor/keymap";

let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

function mount(options: Parameters<typeof ComposerKeymap.configure>[0]) {
  const element = document.createElement("div");
  document.body.append(element);
  editor = new Editor({ element, extensions: [Document, Paragraph, Text, ComposerKeymap.configure(options)], content: "<p>draft</p>" });
  return editor;
}
const press = (target: HTMLElement, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

it("routes ⌥↵ to its own handler instead of submitting", () => {
  const onSubmit = vi.fn();
  const onAltEnter = vi.fn(() => true);
  const view = mount({ onSubmit, onAltEnter }).view.dom;
  expect(press(view, { altKey: true }).defaultPrevented).toBe(true);
  expect(onAltEnter).toHaveBeenCalledOnce();
  expect(onSubmit).not.toHaveBeenCalled();
  press(view, {});
  expect(onSubmit).toHaveBeenCalledOnce();
});

it("leaves ⌥↵ alone where no one handles it", () => {
  const onSubmit = vi.fn();
  const view = mount({ onSubmit }).view.dom;
  expect(press(view, { altKey: true }).defaultPrevented).toBe(false);
  expect(onSubmit).not.toHaveBeenCalled();
});
