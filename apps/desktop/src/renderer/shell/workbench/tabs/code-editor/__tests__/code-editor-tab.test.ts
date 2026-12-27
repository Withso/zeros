// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { openSearchPanel } from "@codemirror/search";
import { CodeEditor, type CodeEditorProps } from "../code-editor";
import { CodeTextarea } from "../../../../../shared/ui/primitives/code-textarea";

vi.mock("@/renderer/shared/theme/use-code-theme", () => ({ useCodeTheme: () => "github-dark" }));
vi.mock("../use-code-theme-fg", () => ({ useCodeThemeFg: () => undefined }));
vi.mock("../shiki-highlight", () => ({ shikiColors: () => [] }));
vi.mock("../language", () => ({ resolveLanguage: async () => null }));

let root: Root;
let host: HTMLDivElement;
const onChange = vi.fn();
beforeEach(() => {
  onChange.mockClear();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const view = () => EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
const field = async (value: string) => {
  await act(async () => root.render(createElement(CodeTextarea, { value, onChange, "aria-label": "Setup script" })));
  return view();
};
const file = async (props: CodeEditorProps) => {
  await act(async () => root.render(createElement(CodeEditor, { onChange, ...props })));
  return view();
};
/** Whether the editor kept the key. Otherwise the browser moves the focus. */
function kept(target: Element, shiftKey = false) {
  const event = new KeyboardEvent("keydown", { key: "Tab", code: "Tab", keyCode: 9, shiftKey, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event.defaultPrevented;
}
const selectAll = (editor: EditorView) => act(() => editor.dispatch({ selection: { anchor: 0, head: editor.state.doc.length } }));

describe("Tab in a script field", () => {
  it.each([["a blank field", "", false], ["a script", "pnpm install\n  pnpm build", false], ["selected text", "pnpm install\n  pnpm build", true]])(
    "leaves %s in both directions without a change", async (_name, value, selected) => {
      const editor = await field(value);
      if (selected) selectAll(editor);
      expect(kept(editor.contentDOM)).toBe(false);
      expect(kept(editor.contentDOM, true)).toBe(false);
      expect(editor.state.doc.toString()).toBe(value);
      expect(onChange).not.toHaveBeenCalled();
    });

  it("leaves the field's own search box alone", async () => {
    const editor = await field("pnpm install");
    act(() => { openSearchPanel(editor); });
    expect(kept(host.querySelector(".cm-search input")!)).toBe(false);
    expect(editor.state.doc.toString()).toBe("pnpm install");
  });

  it("still indents in a file, one line or a selection", async () => {
    const editor = await file({ value: "one\ntwo" });
    expect(kept(editor.contentDOM)).toBe(true);
    expect(editor.state.doc.toString()).toBe("  one\ntwo");
    selectAll(editor);
    expect(kept(editor.contentDOM)).toBe(true);
    expect(editor.state.doc.toString()).toBe("    one\n  two");
    expect(kept(editor.contentDOM, true)).toBe(true);
    expect(editor.state.doc.toString()).toBe("  one\ntwo");
    expect(onChange).toHaveBeenLastCalledWith("  one\ntwo");
  });
});
