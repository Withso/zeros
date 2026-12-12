// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { CodeEditor, type CodeEditorProps } from "../code-editor";
import { LINE_REVEAL_FLASH_MS } from "../line-reveal";

vi.mock("@/renderer/shared/theme/use-code-theme", () => ({ useCodeTheme: () => "github-dark" }));
vi.mock("../use-code-theme-fg", () => ({ useCodeThemeFg: () => undefined }));
vi.mock("../shiki-highlight", () => ({ shikiColors: () => [] }));
vi.mock("../language", () => ({ resolveLanguage: async () => null }));

let root: Root;
let host: HTMLDivElement;
let nonce = 0;
beforeEach(() => {
  vi.useFakeTimers();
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
  vi.useRealTimers();
});

const source = Array.from({ length: 60 }, (_, index) => `const line${index + 1} = ${index + 1};`).join("\n");
const render = async (props: Partial<CodeEditorProps>) => {
  await act(async () => root.render(createElement(CodeEditor, { value: source, onChange: vi.fn(), ...props })));
  return EditorView.findFromDOM(host.querySelector(".cm-content")!)!;
};
const cursorLine = (view: EditorView) => view.state.doc.lineAt(view.state.selection.main.head);
const flashed = () => [...host.querySelectorAll(".cm-revealLine")].map(line => line.textContent);

describe("CodeEditor line reveal", () => {
  it("puts the cursor on the cited line and column and tints it briefly", async () => {
    const view = await render({ reveal: { line: 42, column: 7, nonce: ++nonce } });
    expect(cursorLine(view).number).toBe(42);
    expect(view.state.selection.main.head - cursorLine(view).from).toBe(6);
    expect(flashed()).toEqual(["const line42 = 42;"]);
    await act(async () => { vi.advanceTimersByTime(LINE_REVEAL_FLASH_MS); });
    expect(flashed()).toEqual([]);
  });

  it("lands on the last line when the cited line is past the end", async () => {
    const view = await render({ reveal: { line: 999, column: 500, nonce: ++nonce } });
    expect(cursorLine(view).number).toBe(60);
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it("waits until the editor is on screen and applies each request once", async () => {
    const reveal = { line: 10, nonce: ++nonce };
    let view = await render({ reveal, offscreen: true });
    expect(cursorLine(view).number).toBe(1);
    view = await render({ reveal, offscreen: false });
    expect(cursorLine(view).number).toBe(10);
    view.dispatch({ selection: { anchor: 0 } });
    await act(async () => root.render(createElement("div")));
    view = await render({ reveal });
    expect(cursorLine(view).number).toBe(1);
    view = await render({ reveal: { line: 20, nonce: ++nonce } });
    expect(cursorLine(view).number).toBe(20);
  });
});
