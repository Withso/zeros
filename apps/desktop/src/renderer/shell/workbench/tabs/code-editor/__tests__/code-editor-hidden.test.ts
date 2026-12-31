// @vitest-environment jsdom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { EditorView } from "@codemirror/view";
import { afterEach, expect, it } from "vitest";
import { CodeEditor } from "../code-editor";

let root: Root | undefined;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  document.body.replaceChildren();
});

// jsdom gives nothing a size, so to the editor it is as hidden as behind a preview or in a tab in the background.
it.each([[false, "data/log.csv"], [true, "README.md"]])("a hidden editor draws a few lines when its file changes, not all of them (live updates: %s, %s)", async (liveUpdates, filePath) => {
  let view!: EditorView;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (value: string) => flushSync(() => root!.render(createElement(CodeEditor, {
    value, filePath, liveUpdates, offscreen: true, onCreateView: (created) => { view = created; },
  })));
  const measured = () => new Promise((resolve) => setTimeout(resolve, 50));
  const drawn = () => view.contentDOM.querySelectorAll(".cm-line").length;
  show("a\n1\n");
  await measured();
  expect(view.inView).toBe(false);
  for (const rows of [5_000, 5_001]) {
    const text = "a\n" + "1\n".repeat(rows);
    show(text);
    expect(drawn()).toBeLessThan(500);
    await measured();
    expect(drawn()).toBeLessThan(500);
    expect(view.state.doc.toString()).toBe(text);
  }
});
