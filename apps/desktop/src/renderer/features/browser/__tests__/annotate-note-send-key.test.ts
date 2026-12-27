// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { setSendKey } from "../../settings/send-key";
import { AnnotateNoteEditor, type AnnotateNoteEditorProps } from "../annotate-note-editor";

let root: Root, host: HTMLDivElement;
const onSubmit = vi.fn(), onChange = vi.fn<AnnotateNoteEditorProps["onChange"]>();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] }, getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  onSubmit.mockClear();
  onChange.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(createElement(TooltipProvider, null, createElement(AnnotateNoteEditor, {
    initialSegments: [{ type: "text", text: "Bigger" }], items: [], placeholder: "Describe the change", label: "Note", litItemId: null, autoFocus: true,
    onChange, onSubmit, onEscape: vi.fn(), onArrow: vi.fn(), onItemsRemoved: vi.fn(), onLightItem: vi.fn(),
  }))));
});
afterEach(() => { act(() => root.unmount()); host.remove(); setSendKey("enter"); vi.unstubAllGlobals(); });
const press = (init: KeyboardEventInit = {}) =>
  act(() => { host.querySelector("[role=textbox]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init })); });

it("sends a note with Enter", () => {
  press();
  expect(onSubmit).toHaveBeenCalledOnce();
});

it("adds a line in a note with Enter while ⌘Enter is the send key, and sends with ⌘Enter", () => {
  setSendKey("mod-enter");
  press();
  expect(onSubmit).not.toHaveBeenCalled();
  expect(onChange.mock.lastCall?.[0]).toEqual([{ type: "text", text: expect.stringMatching(/^Bigger\n|^\nBigger/) }]);
  press({ metaKey: true });
  expect(onSubmit).toHaveBeenCalledOnce();
});
