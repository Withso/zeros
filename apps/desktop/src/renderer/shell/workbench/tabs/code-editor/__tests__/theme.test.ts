// @vitest-environment jsdom

import { EditorView } from "@codemirror/view";
import { expect, it } from "vitest";
import { zerosEditorTheme } from "../theme";

it("adds no more theme rules when reopening the same file", () => {
  function openAndClose() {
    const view = new EditorView({
      parent: document.body,
      doc: "const value = 1;",
      extensions: [zerosEditorTheme(true, "var(--fg1)")],
    });
    view.destroy();
    return Array.from(document.styleSheets).reduce((sum, sheet) => sum + sheet.cssRules.length, 0);
  }

  const first = openAndClose();
  expect(first).toBeGreaterThan(0);
  expect(openAndClose()).toBe(first);
  expect(openAndClose()).toBe(first);
});
