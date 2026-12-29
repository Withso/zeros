// @vitest-environment jsdom

import { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { expect, it, vi } from "vitest";
import type { MentionItem } from "../mentions";
import { ComposerSuggestions, SuggestionStore } from "../composer-editor/suggestion";

it("opens a file match again after deleting the unmatched suffix of the same mention", async () => {
  const store = new SuggestionStore();
  const file: MentionItem = {
    id: "src/test file.ts", label: "test file.ts", kind: "file",
    query: "test file.ts", token: "@src/test file.ts", expansion: "src/test file.ts",
  };
  const editor = new Editor({ extensions: [Document, Paragraph, Text, ComposerSuggestions.configure({
    store, getMentionItems: query => file.label.startsWith(query) ? [file] : [],
  })] });
  try {
    editor.view.dispatch(editor.state.tr.insertText("@test file"));
    await vi.waitFor(() => expect(store.getSnapshot()).toMatchObject({ open: true, items: [file] }));
    editor.view.dispatch(editor.state.tr.insertText(" extra"));
    await vi.waitFor(() => expect(store.isOpen).toBe(false));
    const end = editor.state.selection.from;
    editor.view.dispatch(editor.state.tr.delete(end - " extra".length, end));
    await vi.waitFor(() => expect(store.getSnapshot()).toMatchObject({ open: true, items: [file] }));
    store.dismiss();
    const next = editor.state.selection.from;
    editor.view.dispatch(editor.state.tr.delete(next - 1, next));
    expect(store.isOpen).toBe(false);
  } finally {
    editor.destroy();
  }
});

it.each([
  { first: "ask @one", last: " @two", name: "someone @two.md", prefix: "ask @one ", escape: true },
  { first: "Check @one", last: " @two", name: "one @two.md", prefix: "Check " },
  { first: "@./one", last: " @two", name: "one @two.md", prefix: "" },
  { first: "@one", last: " @to", name: "one @two.md", prefix: "" },
  { first: "@one", last: " @two", name: "two.md", prefix: "@one " },
  { first: "", last: "@one @two", name: "one @two.md", prefix: "@one " },
])("keeps $prefix when picking $name after $first and $last", async ({ first, last, name, prefix, escape }) => {
  const store = new SuggestionStore();
  const pick = vi.fn();
  const file: MentionItem = { id: name, label: name, kind: "file", query: name, token: name, expansion: name };
  const editor = new Editor({ extensions: [Document, Paragraph, Text, ComposerSuggestions.configure({
    store, getMentionItems: () => [file], onPickMention: pick,
  })] });
  try {
    if (first) {
      editor.view.dispatch(editor.state.tr.insertText(first));
      await vi.waitFor(() => expect(store.getSnapshot().items).toEqual([file]));
      if (escape) store.dismiss();
    }
    editor.view.dispatch(editor.state.tr.insertText(last));
    await vi.waitFor(() => expect(store.getSnapshot()).toMatchObject({ open: true, items: [file], query: last.split("@").at(-1) }));
    store.choose();
    expect(pick.mock.calls[0]?.[1]).toEqual({ from: prefix.length + 1, to: first.length + last.length + 1 });
  } finally {
    editor.destroy();
  }
});
