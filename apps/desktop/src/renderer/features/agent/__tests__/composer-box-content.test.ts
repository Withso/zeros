// @vitest-environment jsdom
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerEditor, type ComposerEditorApi } from "../composer-editor";
import { useQueuedEdit, useQueueRows } from "../use-queued-edit";

vi.mock("../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async () => []) }));

let host: HTMLDivElement, root: Root | null, box: ComposerEditorApi, edit: ReturnType<typeof useQueuedEdit>, removed: string[], changes: number;

/** A chat's composer with one waiting message, "Waiting". */
function Box() {
  const rows = useQueueRows(), messages = [{ id: "one", kind: "text", role: "user", text: "Waiting", createdAt: 1, queued: true }] as const;
  box = useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd: "/repo", originUrl: null, placeholder: "Message",
    availableCommands: [], discoverSkills: false, stageIntoContextGraph: false, onSubmit: () => {},
    onAttachmentsRemoved: files => removed.push(...files.map(file => file.name)), onChange: () => { changes++; },
  });
  edit = useQueuedEdit({
    state: rows, editor: box, interactive: true, onDraft: () => {}, onLeave: () => {}, onOtherSend: () => {},
    queue: { rows: messages, messages, content: () => ({ json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Waiting" }] }] }, attachments: [] }),
      remove: () => true, sendNow: () => null, save: () => async () => true },
  });
  return createElement(Fragment, null, box.editorContent);
}
const type = (text: string) => act(async () => { box.editor!.commands.insertContentAt(box.editor!.state.doc.content.size - 1, text); });
const file = (name: string) => act(async () => { box.insertTextAttachment({ sourceKey: name, name, text: `what ${name} holds` }, { atEnd: true, focus: false }); });
const shows = () => { const { displayText, attachments } = box.serialize()!; return [displayText.trim(), ...attachments.map(({ name, size }) => `${name} ${size ? "read" : "gone"}`)]; };
/** The message was taken a moment ago, and is out now. */
const out = async () => { let left: ReturnType<ComposerEditorApi["takeOutSent"]>; await act(async () => { left = box.takeOutSent(); }); return left; };

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, { getClientRects: { configurable: true, value: () => [] }, getBoundingClientRect: { configurable: true, value: () => new DOMRect() } });
  removed = []; changes = 0;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(Box)));
  await type("Look at this ");
  await file("plan.txt");
  box.followSent();
});
afterEach(async () => { await act(async () => root?.unmount()); host.remove(); });

describe("the box once its message is out", () => {
  it("is empty where nothing came since", async () => {
    expect(await out()).toEqual({ left: null, shown: true });
    expect([shows(), box.isEmpty, removed]).toEqual([[""], true, []]);
  });

  it("keeps words and files that came since, with what the files hold", async () => {
    await type("and why?");
    await file("log.txt");
    changes = 0;
    const said = await out();
    expect([said?.left?.displayText.trim(), said?.left?.attachments.map(({ name }) => name)]).toEqual(["and why?", ["log.txt"]]);
    expect(shows()).toEqual(["and why?", "log.txt read"]);
    // The chat saves what the box shows now. The file that went isn't taken away where it went to.
    expect([changes, removed]).toEqual([1, []]);
    await act(async () => { box.editor!.commands.undo(); });
    expect(shows()).toEqual(["and why?", "log.txt read"]);
    expect(await out()).toBeUndefined();
    box.followSent();
    await act(async () => { box.clear(); });
    expect(await out()).toBeUndefined();
  });

  it("is empty where what came since was taken back", async () => {
    box.editor!.view.dispatch(closeHistory(box.editor!.state.tr));
    await act(async () => { box.editor!.chain().selectAll().insertContent("Never mind").run(); });
    await act(async () => { box.editor!.commands.undo(); });
    expect(shows()).toEqual(["Look at this", "plan.txt read"]);
    await out();
    expect(shows()).toEqual([""]);
  });

  it("waits for letters that are being composed", async () => {
    vi.useFakeTimers();
    await type("に");
    const { view } = box.editor!;
    await act(async () => { view.dom.dispatchEvent(new CompositionEvent("compositionstart")); });
    expect(view.composing).toBe(true);
    await out();
    expect(shows()).toEqual(["Look at this  に", "plan.txt read"]);
    await act(async () => { view.dom.dispatchEvent(new CompositionEvent("compositionend")); vi.advanceTimersByTime(60); });
    vi.useRealTimers();
    expect(shows()).toEqual(["に"]);
  });

  it.each([["while the waiting message is still there", true], ["before the waiting message came into the box", false]])("takes it from the draft behind a waiting message that is changed (%s)", async (_when, during) => {
    await type("and why?");
    await file("log.txt");
    await act(async () => { edit.startQueuedEdit("one"); });
    await type("!");
    if (during) {
      const said = await out();
      expect([said?.shown, said?.left?.displayText.trim(), said?.left?.attachments.map(({ size }) => size > 0)]).toEqual([false, "and why?", [true]]);
      expect(shows()).toEqual(["Waiting!"]);
    }
    await act(async () => { edit.exitQueuedEdit(); });
    if (!during) {
      expect(shows()).toEqual(["Look at this  and why?", "plan.txt read", "log.txt read"]);
      await file("later.txt");
      expect((await out())?.left?.attachments.map(({ size }) => size > 0)).toEqual([true, true]);
    }
    expect([shows(), removed]).toEqual([["and why?", "log.txt read", ...during ? [] : ["later.txt read"]], []]);
  });

  it("leaves a waiting message alone that reads as the sent one did", async () => {
    await act(async () => { box.clear(); });
    await type("Waiting");
    box.followSent();
    await act(async () => { edit.startQueuedEdit("one"); });
    expect(await out()).toEqual({ left: null, shown: false });
    expect(shows()).toEqual(["Waiting"]);
    await act(async () => { edit.exitQueuedEdit(); });
    expect(shows()).toEqual([""]);
  });

  it("says what stays when the chat was closed meanwhile", async () => {
    await type("and why?");
    await act(async () => { root!.unmount(); root = null; });
    expect((await out())?.left?.displayText.trim()).toBe("and why?");
  });
});

describe("text from outside the box, while words are selected in it", () => {
  const terminal = { sourceKey: "terminal:one", name: "terminal-output.txt", text: "1 failed" };
  const add = (options?: Parameters<ComposerEditorApi["insertTextAttachment"]>[1]) => act(async () => { box.insertTextAttachment(terminal, options); });
  /** `|` where a selection begins and ends. */
  const drawn = () => {
    const { doc, selection: { from, to } } = box.editor!.state;
    const upTo = (a: number, b: number) => doc.textBetween(a, b, "\n", node => node.type.name === "attachment" ? "[pill]" : "");
    return `${upTo(0, from)}|${upTo(from, to)}|${upTo(to, doc.content.size)}`;
  };
  beforeEach(async () => { await act(async () => { box.clear(); }); await type("Fix the login and the menu"); });

  it.each<[string, () => void, string, string]>([
    ["some words", () => box.editor!.commands.setTextSelection({ from: 9, to: 14 }), "Fix the |login|[pill]  and the menu", "Fix the login[pill] || and the menu"],
    ["words selected backwards", () => box.editor!.view.dispatch(box.editor!.state.tr.setSelection(TextSelection.create(box.editor!.state.doc, 14, 9))), "Fix the |login|[pill]  and the menu", "Fix the login[pill] || and the menu"],
    ["the last words", () => box.editor!.commands.setTextSelection({ from: 19, to: 27 }), "Fix the login and |the menu|[pill] ", "Fix the login and the menu[pill] ||"],
    ["everything", () => box.editor!.commands.selectAll(), "|Fix the login and the menu|[pill] ", "Fix the login and the menu[pill] ||"],
    ["nothing, with the caret in the middle", () => box.editor!.commands.setTextSelection(9), "Fix the [pill] ||login and the menu", "Fix the [pill] ||login and the menu"],
  ])("goes behind them (%s)", async (_name, select, kept, focused) => {
    // As from a terminal: the person stays where they are, and what they selected stays selected.
    act(select);
    await add({ focus: false });
    expect(drawn()).toBe(kept);
    // As from the @ menu: the person writes on behind it.
    await act(async () => { box.clear(); });
    await type("Fix the login and the menu");
    act(select);
    await add();
    expect(drawn()).toBe(focused);
  });

  it("doesn't take what comes to the end into a selection that ends there", async () => {
    act(() => { box.editor!.commands.selectAll(); });
    await add({ focus: false, atEnd: true });
    expect(drawn()).toBe("|Fix the login and the menu|[pill] ");
    await act(async () => { await box.insertFiles([new File(["a"], "frame.txt", { type: "text/plain" })], { focus: false, atEnd: true }); });
    expect(drawn()).toBe("|Fix the login and the menu|[pill] [pill] ");
  });
});
