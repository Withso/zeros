// @vitest-environment jsdom

import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeHistory } from "@tiptap/pm/history";
import { useComposerEditor, type ComposerEditorApi, type ComposerInitialContent } from "../composer-editor/use-composer-editor";
import { messageToEditorContent } from "../composer-editor/reconstruct";
import { toMessageSegments } from "../composer-editor/serialize";
import type { SuggestionStore } from "../composer-editor/suggestion";
import { useChatNotes, useShowsNotes } from "../next/around/chat-notes";
import { clearMentionFilesCache } from "../mention-files-cache";
import { listWorkspaceMentionPaths } from "../../../platform/git";
import { attachIssue } from "../../../shell/dispatcher/create-issue";

vi.mock("@/renderer/state/workspace-store", () => ({ useBrowserPickerSelection: () => null }));
vi.mock("../composer-editor/suggestion-popup", () => ({
  ComposerSuggestionPopup: ({ store }: { store: SuggestionStore }) => { suggestions = store; return null; },
}));
vi.mock("../../../platform/git", async importOriginal => ({
  ...await importOriginal<typeof import("../../../platform/git")>(),
  listWorkspaceMentionPaths: vi.fn(async (_cwd: string, query: string) =>
    "my folder/readme.md".includes(query) ? ["My Folder/readme.md"] : []),
}));

let root: Root;
let host: HTMLDivElement;
let api: ComposerEditorApi;
let suggestions: SuggestionStore;
const submit = vi.fn(), userInsert = vi.fn();
const seed = (text: string): ComposerInitialContent => ({
  json: { type: "doc", content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }] },
  attachments: [],
});
function Composer({ cwd, chatId }: { cwd: string; chatId?: string }) {
  api = useComposerEditor({
    chatId,
    agentId: null, agentName: null, agentSupportsImage: true, modelId: null, cwd,
    originUrl: null, availableCommands: [], placeholder: "Message", onSubmit: submit, onUserInsert: userInsert,
    discoverSkills: false, stageIntoContextGraph: false,
    initialContent: seed("draft"),
  });
  return createElement(Fragment, null, api.editorContent, api.suggestionPopup);
}
async function render(cwd: string) { await act(async () => root.render(createElement(Composer, { cwd }))); }
beforeEach(() => {
  clearMentionFilesCache();
  submit.mockClear(); userInsert.mockClear();
  vi.mocked(listWorkspaceMentionPaths).mockClear();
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

describe.each(["/personal/a", "/organization/a", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])("real composer history in %s", cwd => {
  it("reports a picked file but never a restored draft, an app edit or a deletion", async () => {
    await render(cwd);
    act(() => api.setContent(seed("saved")));
    act(() => { api.editor!.commands.insertContent("generated"); });
    act(() => { api.editor!.commands.selectAll(); api.editor!.commands.deleteSelection(); });
    expect(userInsert).not.toHaveBeenCalled();
    await act(async () => { await api.insertFiles([new File(["my file"], "notes.md", { type: "text/markdown" })]); });
    expect(userInsert).toHaveBeenCalledOnce();
    act(() => api.clear());
    expect(userInsert).toHaveBeenCalledOnce();
  });

  it("keeps web clipboard line breaks in the composer", async () => {
    await render(cwd);
    act(() => api.editor!.commands.selectAll());
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      files: [],
      getData: (type: string) => ({
        "text/plain": "Steps to reproduce:\n1. Open Settings\n2. Turn on sync",
        "text/html": "<span>Steps to reproduce:<br>1. Open Settings<br>2. Turn on sync</span>",
      }[type] ?? ""),
    } });
    act(() => { api.editor!.view.dom.dispatchEvent(event); });
    expect(api.serialize()?.displayText).toBe("Steps to reproduce:\n1. Open Settings\n2. Turn on sync");
  });

  it("does not submit any shared editor when the IME reports key code 229", async () => {
    await render(cwd);
    const event = new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true });
    act(() => { api.editor!.view.dom.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    act(() => { api.editor!.view.dom.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true })); });
    await new Promise(requestAnimationFrame);
    act(() => { api.editor!.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("leaves Shift+Command+Up and Down to text selection while the mention picker is open", async () => {
    await render(cwd);
    const editor = api.editor!;
    await act(async () => {
      editor.commands.selectAll();
      editor.commands.insertContent("@");
    });
    expect(suggestions.getSnapshot().open).toBe(true);
    for (const key of ["ArrowUp", "ArrowDown"]) {
      const select = new KeyboardEvent("keydown", {
        key, metaKey: true, shiftKey: true, bubbles: true, cancelable: true,
      });
      act(() => { editor.view.dom.dispatchEvent(select); });
      expect(select.defaultPrevented).toBe(false);
    }
  });

  it.each(["cc @alice please fix this", "meet @ 5pm"])("submits prose containing @ with Enter: %s", async text => {
    await render(cwd);
    const editor = api.editor!;
    await act(async () => {
      editor.commands.selectAll();
      editor.commands.insertContent(text.slice(0, text.indexOf("@") + 1));
    });
    expect(suggestions.getSnapshot().open).toBe(true);
    await act(async () => { editor.commands.insertContent(text.slice(text.indexOf("@") + 1)); });
    expect(suggestions.getSnapshot().open).toBe(false);
    const reads = vi.mocked(listWorkspaceMentionPaths).mock.calls.length;
    await act(async () => {
      editor.commands.insertContent(".");
      editor.commands.deleteRange({ from: editor.state.selection.from - 1, to: editor.state.selection.from });
    });
    expect(vi.mocked(listWorkspaceMentionPaths)).toHaveBeenCalledTimes(reads);
    act(() => { editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(submit).toHaveBeenCalledOnce();
    expect(api.serialize()?.displayText).toBe(text);
  });

  it.each(["(", "[", "{", '"', "'"])("keeps the @ picker query with spaces after %s", async prefix => {
    await render(cwd);
    const editor = api.editor!;
    act(() => { editor.commands.setContent(`${prefix}@My Folder`); editor.commands.focus("end"); });
    expect(editor.state.plugins.map(plugin => plugin.getState(editor.state)))
      .toContainEqual(expect.objectContaining({ active: true, query: "My Folder" }));
  });

  it("keeps the picker open after a space when a filename still matches", async () => {
    await render(cwd);
    const editor = api.editor!;
    await act(async () => {
      editor.commands.selectAll();
      editor.commands.insertContent("(@My");
    });
    await act(async () => { editor.commands.insertContent(" "); });
    expect(suggestions.getSnapshot()).toMatchObject({
      open: true, query: "My ", items: expect.arrayContaining([expect.objectContaining({ label: "My Folder/" })]),
    });
    await act(async () => { editor.commands.insertContent("Folder"); });
    expect(suggestions.getSnapshot()).toMatchObject({ open: true, query: "My Folder" });
  });
  it("cannot restore cleared attachment nodes after their bytes have been retired on send", async () => {
    await render(cwd);
    act(() => api.insertTextAttachment({ sourceKey: "attachment:a", name: "note.txt", text: "attachment body" }, { focus: false }));
    expect(api.serialize()!.attachments).toHaveLength(1);
    act(() => api.editor!.view.dispatch(closeHistory(api.editor!.state.tr)));
    act(() => api.clear());
    let undone = false;
    act(() => { undone = api.editor!.commands.undo(); });
    expect(undone).toBe(false);
    expect(api.serialize()!.attachments).toEqual([]);
    expect(api.editor!.isEmpty).toBe(true);
  });

  it("restores each draft as a fresh history baseline across A → B → A", async () => {
    await render(cwd);
    act(() => api.editor!.commands.insertContentAt(6, " A edit"));
    const savedA = { json: api.editor!.getJSON(), attachments: api.serialize()!.attachments };
    await render("cloud://other/b");
    act(() => api.setContent(seed("B draft")));
    let undone = false;
    act(() => { undone = api.editor!.commands.undo(); });
    expect(undone).toBe(false);
    expect(api.editor!.getText()).toBe("B draft");
    act(() => api.editor!.commands.insertContentAt(8, " edit"));
    act(() => { expect(api.editor!.commands.undo()).toBe(true); });
    expect(api.editor!.getText()).toBe("B draft");
    await render(cwd);
    act(() => api.setContent(savedA));
    act(() => { expect(api.editor!.commands.undo()).toBe(false); });
    act(() => { expect(api.editor!.commands.redo()).toBe(false); });
    expect(api.editor!.getText()).toBe("draft A edit");
  });

  it("does not undo a recalled prompt into the previously edited prompt", async () => {
    await render(cwd);
    act(() => api.editor!.commands.insertContentAt(6, " edit"));
    act(() => api.setText("recalled prompt"));
    act(() => { expect(api.editor!.commands.undo()).toBe(false); });
    expect(api.editor!.getText()).toBe("recalled prompt");
  });

  it("keeps user removal and restoration of attachment bytes undoable", async () => {
    await render(cwd);
    act(() => api.insertTextAttachment({ sourceKey: "attachment:a", name: "note.txt", text: "attachment body" }, { focus: false }));
    const staged = api.serialize()!.attachments;
    expect(staged).toHaveLength(1);
    act(() => api.editor!.view.dispatch(closeHistory(api.editor!.state.tr)));
    act(() => api.removeAttachmentBySourceKey("attachment:a"));
    expect(api.serialize()!.attachments).toEqual([]);
    act(() => { expect(api.editor!.commands.undo()).toBe(true); });
    expect(api.serialize()!.attachments).toEqual(staged);
    act(() => { expect(api.editor!.commands.redo()).toBe(true); });
    expect(api.serialize()!.attachments).toEqual([]);
  });

  it("stages a pull request comment as one pill that keeps its reference in the draft", async () => {
    await render(cwd);
    const reference = {
      kind: "pr-comment", key: "github:T1", prNumber: 42, title: "Unbounded wait", body: "Unbounded wait",
      author: { name: "devin-ai-integration", avatarUrl: null, bot: true }, createdAt: 1, url: null,
      path: "scripts/smoke.mjs", side: "new", startLine: 14, line: 18,
    };
    const input = { sourceKey: "pr-comment:a", name: "pr42-smoke.mjs-L18.md", text: "# comment", reference };
    act(() => { api.insertTextAttachment(input, { focus: false }); });
    act(() => { api.insertTextAttachment(input, { focus: false }); });
    const draft = api.serialize()!;
    expect(draft.attachments.map((attachment) => attachment.name)).toEqual(["pr42-smoke.mjs-L18.md"]);
    expect(JSON.stringify(draft.json)).toContain('"reference":{"kind":"pr-comment"');
    // The comment itself rides in the file; the prompt text stays clean.
    expect(draft.displayText.trim()).toBe("draft");
    await act(async () => {});
    const pill = host.querySelector("[data-review-comment-pill]");
    expect(pill?.textContent).toContain("smoke.mjs");
    expect(pill?.textContent).toContain("Unbounded wait");
  });

  it("adds a comment pill after the draft without replacing selected text", async () => {
    await render(cwd);
    act(() => api.editor!.commands.selectAll());
    act(() => { api.insertTextAttachment({ sourceKey: "pr-comment:b", name: "pr1-comment.md", text: "x", reference: { kind: "pr-comment" } }, { focus: false, atEnd: true }); });
    const draft = api.serialize()!;
    expect(draft.displayText.trim()).toBe("draft");
    expect(draft.segments.at(-2)).toMatchObject({ type: "attachment", name: "pr1-comment.md" });
  });

  it("keeps the caret where the person is typing when a pill arrives in the background", async () => {
    await render(cwd);
    act(() => api.editor!.commands.setTextSelection(3));
    act(() => { api.insertTextAttachment({ sourceKey: "pr-comment:c", name: "pr1-c.md", text: "x", reference: { kind: "pr-comment" } }, { focus: false, atEnd: true }); });
    expect(api.editor!.state.selection.from).toBe(3);
  });

  it("puts a file and its words in place of the words, and takes both back in one step", async () => {
    await render(cwd);
    act(() => { api.insertTextAttachment({ sourceKey: "issue:1", name: "issue-1.md", text: "x", after: "Work on issue #1" }, { insteadOf: () => false }); });
    const { doc, selection } = api.editor!.state;
    expect([doc.childCount, api.serialize()!.displayText.trim(), api.serialize()!.attachments.map(({ name }) => name), selection.empty, selection.to]).toEqual([1, "Work on issue #1", ["issue-1.md"], true, doc.content.size - 1]);
    act(() => { api.editor!.commands.undo(); });
    expect([api.serialize()!.displayText.trim(), api.serialize()!.attachments]).toEqual(["draft", []]);
  });

  it("keeps the files that aren't replaced", async () => {
    await render(cwd);
    act(() => { api.clear(); });
    for (const name of ["notes.md", "issue-1.md", "log.txt"]) act(() => { api.insertTextAttachment({ sourceKey: name, name, text: "x", ...(name === "issue-1.md" && { after: "Work on issue #1" }) }, { atEnd: true }); });
    act(() => { api.insertTextAttachment({ sourceKey: "issue-2.md", name: "issue-2.md", text: "y", after: "Work on issue #2" }, { insteadOf: key => key === "issue-1.md" }); });
    expect([api.serialize()!.displayText.trim(), api.serialize()!.attachments.map(({ name }) => name)]).toEqual(["Work on issue #2", ["notes.md", "log.txt", "issue-2.md"]]);
  });

  it("takes away only the file of the issue picked before, not the person's own of the same name", async () => {
    await render(cwd);
    act(() => { api.clear(); });
    await act(async () => { await api.insertFiles([new File(["own"], "issue-1.md", { type: "text/markdown" })]); });
    const pick = (number: number) => act(() => attachIssue(api, { number, title: "Slow", url: `https://github.com/acme/atlas/issues/${number}`, state: "open", author: "mira",
      createdAt: "2026-12-20T10:00:00Z", labels: [], body: "It is slow.", comments: [], omittedComments: 0 }));
    const now = () => { const { displayText, attachments } = api.serialize()!; return [displayText.trim(), attachments.map(({ name }) => name), attachments[0]!.sourceKey]; };
    pick(1);
    pick(1);
    expect(now()).toEqual(["Work on issue #1", ["issue-1.md", "issue-1.md"], undefined]);
    pick(2);
    expect(now()).toEqual(["Work on issue #2", ["issue-1.md", "issue-2.md"], undefined]);
    pick(1);
    act(() => { api.removeAttachmentBySourceKey("github-issue:acme/atlas#1"); });
    pick(2);
    expect(now()).toEqual(["Work on issue #2", ["issue-1.md", "issue-2.md"], undefined]);
  });

  it("swaps the file under its key without a moment in which neither is there", async () => {
    await render(cwd);
    act(() => { api.insertTextAttachment({ sourceKey: "issue:1", name: "a.md", text: "x" }); });
    const seen: string[][] = [], look = () => { seen.push(api.serialize()!.attachments.map(({ name }) => name)); };
    api.editor!.on("update", look);
    act(() => { api.insertTextAttachment({ sourceKey: "issue:1", name: "b.md", text: "x" }, { atEnd: true }); });
    api.editor!.off("update", look);
    expect(seen).toEqual([["b.md"]]);
  });

  it("appends text literally, never as HTML", async () => {
    await render(cwd);
    act(() => api.appendText("\n\nsrc/<p>a.ts:L2", { focus: false }));
    expect(api.editor!.getText()).toContain("src/<p>a.ts:L2");
  });

  it("appends without taking focus when the caller keeps it", async () => {
    await render(cwd);
    const editor = document.createElement("textarea");
    document.body.append(editor);
    editor.focus();
    act(() => api.appendText("\n\nsrc/a.ts:L2-4", { focus: false }));
    expect(api.editor!.getText()).toContain("src/a.ts:L2-4");
    expect(document.activeElement).toBe(editor);
    act(() => api.appendText(" more"));
    expect(api.editor!.view.hasFocus()).toBe(true);
    editor.remove();
  });
});

it("round-trips a Local queued skill, mention and their adjacent prose", async () => {
  await render("/personal/repo");
  const attrs = {
    name: "review", label: "Review", path: "",
    source: { agentId: "claude", path: "/catalog/review/SKILL.md", name: "review" }, provider: "claude",
  };
  const mention = { token: "`src/a.ts`", label: "a.ts", path: "src/a.ts", kind: "file" };
  act(() => api.setContent({ json: { type: "doc", content: [{ type: "paragraph", content: [
    { type: "skill", attrs }, { type: "text", text: " on " }, { type: "mention", attrs: mention },
  ] }] }, attachments: [] }));
  const snapshot = api.serialize()!;
  const stored = toMessageSegments(snapshot.segments, [], undefined, true);
  expect(messageToEditorContent({ text: snapshot.displayText, segments: stored }).json).toMatchObject({
    content: [{ content: [{ type: "skill", attrs }, { type: "text", text: " on " }, { type: "mention", attrs: mention }] }],
  });
});

describe.each(["/personal/a", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])("paste undo in %s", cwd => {
  const paste = (text: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [], getData: (type: string) => (type === "text/plain" ? text : "") } });
    act(() => { api.editor!.view.dom.dispatchEvent(event); });
  };
  const type = (text: string) => act(() => { for (const ch of text) api.editor!.view.dispatch(api.editor!.state.tr.insertText(ch)); });

  it("undoes a paste separately from the text typed around it", async () => {
    await render(cwd);
    const ed = api.editor!;
    act(() => { ed.commands.clearContent(); ed.commands.focus("end"); ed.view.dispatch(closeHistory(ed.state.tr)); });
    type("typed");
    paste(" pasted");
    await act(async () => { await Promise.resolve(); });
    type(" more");
    expect(api.serialize()?.displayText).toBe("typed pasted more");
    act(() => { ed.commands.undo(); });
    expect(api.serialize()?.displayText).toBe("typed pasted");
    act(() => { ed.commands.undo(); });
    expect(api.serialize()?.displayText).toBe("typed");
  });
});

describe("a file no agent takes", () => {
  const zip = () => new File(["x"], "app.zip", { type: "application/zip" }), note = () => new File(["my file"], "notes.md", { type: "text/markdown" });
  const chips = () => JSON.stringify(api.editor!.getJSON());
  it("stays in the box with its reason in today's chat", async () => {
    await render("/personal/a");
    await act(async () => { await api.insertFiles([zip()]); });
    expect(chips()).toContain("app.zip");
  });
  it("is said above the box of the new chat, and only the others come into it", async () => {
    function Shown() { useShowsNotes("c1", true, true); said = useChatNotes("c1", "above"); return createElement(Composer, { cwd: "/personal/a", chatId: "c1" }); }
    let said: readonly { title: string; more?: string }[] = [];
    await act(async () => root.render(createElement(Shown)));
    await act(async () => { await api.insertFiles([zip(), note()]); });
    expect(said).toMatchObject([{ title: "app.zip not attached", more: "Archives and programs aren’t supported" }]);
    expect([chips().includes("app.zip"), chips().includes("notes.md"), chips().includes("draft")]).toEqual([false, true, true]);
    await act(async () => { await api.insertFiles([zip()]); });
    expect([chips().includes("app.zip"), chips().includes("notes.md")]).toEqual([false, true]);
  });
});
