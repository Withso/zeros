// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { Vim, getCM } from "@replit/codemirror-vim";
import { CodeEditor, type CodeEditorProps } from "../code-editor";

vi.mock("@/renderer/shared/theme/use-code-theme", () => ({ useCodeTheme: () => "github-dark" }));
vi.mock("../use-code-theme-fg", () => ({ useCodeThemeFg: () => undefined }));
vi.mock("../shiki-highlight", () => ({ shikiColors: () => [] }));
vi.mock("../language", () => ({ resolveLanguage: async () => null }));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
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
async function renderCode(props: CodeEditorProps) {
  await act(async () => root.render(createElement(CodeEditor, props)));
  return EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
}
const vimOf = (view: EditorView) => getCM(view)?.state.vim ?? null;
const keys = (view: EditorView, ...sequence: string[]) =>
  act(() => { for (const key of sequence) Vim.handleKey(getCM(view)!, key, "user"); });

describe("CodeEditor Vim keybindings", () => {
  it("edits with Vim commands, saves on :w, and returns to the default keys", async () => {
    const onChange = vi.fn();
    const onSave = vi.fn();
    const props = { value: "one\ntwo\nthree", onChange, onSave };
    const view = await renderCode({ ...props, keybindings: "vim" });
    await vi.waitFor(() => expect(vimOf(view)).not.toBeNull());
    expect(vimOf(view)!.insertMode).toBe(false);

    keys(view, "d", "d");
    expect(view.state.doc.toString()).toBe("two\nthree");
    expect(onChange).toHaveBeenLastCalledWith("two\nthree");
    keys(view, "i");
    expect(vimOf(view)!.insertMode).toBe(true);
    // Also while it types, its Control keys are not for shortcuts.
    expect(view.dom.matches("[data-vim-keys]")).toBe(true);
    keys(view, "<Esc>", "u");
    expect(view.state.doc.toString()).toBe("one\ntwo\nthree");

    keys(view, "G", "d", "d");
    act(() => Vim.handleEx(getCM(view) as Parameters<typeof Vim.handleEx>[0], "w"));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("one\ntwo");

    await renderCode({ ...props, keybindings: "default" });
    expect(vimOf(view)).toBeNull();
    expect(view.dom.matches("[data-vim-keys]")).toBe(false);
    expect(view.state.doc.toString()).toBe("one\ntwo");
  });

  it("leaves an editor that names no keybindings on the default keys", async () => {
    const view = await renderCode({ value: "one", onChange: vi.fn() });
    await act(async () => { await Promise.resolve(); });
    expect(vimOf(view)).toBeNull();
  });
});
