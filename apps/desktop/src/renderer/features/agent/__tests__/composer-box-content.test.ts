// @vitest-environment jsdom
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { act, createElement, Fragment, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useComposerEditor, type ComposerEditorApi } from "../composer-editor";
import type { QueuedEdit } from "../../../state/store";
import type { SuggestionStore } from "../composer-editor/suggestion";
import { appendComposerContent } from "../harness-switch";
import { usePromptRecall, type PromptRecall } from "../prompt-recall";
import { useQueuedEdit, useQueueRows, type KeptQueuedEdit } from "../use-queued-edit";

vi.mock("../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async (_cwd: string, query: string) => ["one @two.md", "one.md"].filter(path => path.includes(query))),
  ghPrList: vi.fn(async () => [{ number: 7, title: "Fix the login" }, { number: 8, title: "Fix the menu" }]) }));

let host: HTMLDivElement, root: Root | null, box: ComposerEditorApi, edit: ReturnType<typeof useQueuedEdit>, recall: PromptRecall, removed: string[], changes: number, sent: number;
/** The waiting message leaves the queue: with what was written for it, or by itself as on another computer. */
let handsBack: Parameters<KeptQueuedEdit["onReturn"]>[0], goes: () => void;

const said = (text: string) => ({ json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }, attachments: [] });
/** What the "/" menu offers. */
const COMMANDS = ["compact", "plan", "review"].map(name => ({ name, description: name }));

/** A chat's composer with one waiting message, "Waiting", and one that went before, "Earlier". */
function Box({ keeps = false }: { keeps?: boolean }) {
  const rows = useQueueRows(), [kept, setKept] = useState<QueuedEdit>(), [gone, setGone] = useState(false), messages = gone ? [] : [{ id: "one", kind: "text", role: "user", text: "Waiting", createdAt: 1, queued: true } as const];
  goes = () => setGone(true);
  box = useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd: "/repo", originUrl: "https://github.com/example/project.git", placeholder: "Message",
    availableCommands: COMMANDS, discoverSkills: false, stageIntoContextGraph: false, onSubmit: () => { sent++; },
    onAttachmentsRemoved: files => removed.push(...files.map(file => file.name)), onChange: () => { changes++; },
  });
  edit = useQueuedEdit({
    state: rows, editor: box, interactive: true, onDraft: () => {}, onLeave: () => {}, onOtherSend: () => {},
    queue: { rows: messages, messages, content: () => said("Waiting"), remove: () => true, sendNow: () => null, save: () => async () => true, 
      ...(keeps ? { kept: { edit: kept, editable: true, begin: setKept, type: () => {}, park: () => {}, end: () => setKept(undefined), onReturn: back => { handsBack = back; return () => {}; } } } : { lost: () => {} }) },
  });
  recall = usePromptRecall({ editor: box, interactive: true, prompts: () => [{ id: "before", kind: "text", role: "user", text: "Earlier", createdAt: 0 }], missing: async () => new Set() });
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
  removed = []; changes = 0; sent = 0;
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
    expect(await out()).toEqual({ left: null });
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

  it("keeps new words whole that begin as the sent ones did", async () => {
    const { view } = box.editor!;
    await act(async () => { while (view.state.doc.content.size > 2) { const end = view.state.doc.content.size - 1; view.dispatch(view.state.tr.delete(end - 1, end)); } });
    for (const letter of "Look here instead") await type(letter);
    expect((await out())?.left?.displayText).toBe("Look here instead");
    expect(shows()).toEqual(["Look here instead"]);
  });

  it("is left alone where the message stayed", async () => {
    await type("and why?");
    box.unfollowSent();
    expect(await out()).toBeUndefined();
    expect(shows()).toEqual(["Look at this  and why?", "plan.txt read"]);
  });

  it("waits for letters that are being composed", async () => {
    vi.useFakeTimers();
    await type("に");
    const { view } = box.editor!;
    await act(async () => { view.dom.dispatchEvent(new CompositionEvent("compositionstart")); });
    expect(view.composing).toBe(true);
    await out();
    // The send has ended, and its words still have to go.
    box.unfollowSent();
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
      expect([said?.left?.displayText.trim(), said?.left?.attachments.map(({ size }) => size > 0)]).toEqual(["and why?", [true]]);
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
    expect(await out()).toEqual({ left: null });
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

describe("other text that comes into the box while its message is on its way", () => {
  const wipe = async () => { await act(async () => { box.editor!.chain().selectAll().deleteSelection().run(); }); removed = []; };
  /** Once the message is out: what stays is what the box shows, and so what the chat saves. */
  const stays = async (...expected: string[]) => {
    const left = (await out())?.left;
    expect(shows()).toEqual(expected);
    expect(left && [left.displayText, ...left.attachments.map(({ name }) => name)]).toEqual([box.serialize()!.displayText, ...box.serialize()!.attachments.map(({ name }) => name)]);
    expect(removed).toEqual([]);
  };

  it.each<[string, (written: ReturnType<typeof said>) => Parameters<typeof appendComposerContent>]>([
    ["above", written => [written, [box.serialize()!]]],
    ["below", written => [box.serialize()!, [written]]],
  ])("keeps a message that comes back %s it", async (_where, parts) => {
    await act(async () => { box.setContent(appendComposerContent(...parts(said("Not sent")))); });
    await stays("Not sent");
    expect(box.serialize()!.displayText).toBe("Not sent");
  });

  it("keeps it beside what was written since, a blank line apart", async () => {
    await type("and why?");
    await file("log.txt");
    await act(async () => { box.setContent(appendComposerContent(said("Not sent"), [box.serialize()!])); });
    await type("Now");
    await stays("Not sent\n\nand why? Now", "log.txt read");
  });

  it("keeps an earlier message, changed or not", async () => {
    await wipe();
    await act(async () => { recall.older(); });
    const { doc } = box.editor!.state;
    await stays("Earlier");
    // Nobody has changed it, so it is no draft yet, and the arrows go on from it.
    expect([box.editor!.state.doc === doc, recall.shown()]).toEqual([true, true]);
    box.followSent();
    await wipe();
    await act(async () => { recall.older(); });
    await type(" again");
    await stays("Earlier again");
  });

  it.each([["with what was written for it", true], ["by itself", false]])("keeps what was written for a waiting message that leaves the queue (%s)", async (_how, keeps) => {
    await act(async () => root!.render(createElement(Box, { keeps })));
    await act(async () => { edit.startQueuedEdit("one"); });
    await type(" longer");
    await act(async () => { if (keeps) handsBack({ text: "Waiting longer", ...said("Waiting longer") }); else goes(); });
    expect(shows()).toEqual([`Waiting longer\n${keeps ? "\n" : ""}Look at this`, "plan.txt read"]);
    await stays("Waiting longer");
  });

  it("keeps words that say what the sent ones did", async () => {
    await wipe();
    await act(async () => { box.setContent(said("Look at this")); });
    await stays("Look at this");
  });
});

describe("a menu that is open as the message leaves the box", () => {
  const menu = () => (box.suggestionPopup as ReactElement<{ store: SuggestionStore }>).props.store.getSnapshot();
  const key = (name: string) => act(async () => { box.editor!.view.someProp("handleKeyDown", handle => handle(box.editor!.view, new KeyboardEvent("keydown", { key: name }))); });
  const chosen = () => { const { items, selectedIndex, trigger, open, query } = menu(); return { items, trigger, open, query, chosen: items[selectedIndex] }; };

  it.each([
    ["/", "/agents"], ["/com", "/pr-comments"], ["@", "`one @two.md`"], ["@one", "`one @two.md`"], ["#", "#8"],
  ])("stays open with its choice, and Enter picks that (%s)", async (written, picked) => {
    await type(written);
    await vi.waitFor(() => expect(menu().items.length).toBeGreaterThan(0));
    if (menu().items.length > 1) await key("ArrowDown");
    const before = chosen();
    expect([before.open, before.items.indexOf(before.chosen!)]).toEqual([true, before.items.length > 1 ? 1 : 0]);
    await out();
    expect([shows(), chosen()]).toEqual([[written], before]);
    await key("Enter");
    expect([sent, menu().open, shows()]).toEqual([0, false, [picked]]);
  });

  it("puts a file whose name has an @ in it in the place of all that was written for it", async () => {
    await type("@one");
    await type(" @two");
    await vi.waitFor(() => expect(menu().items).toHaveLength(1));
    await out();
    await key("Enter");
    expect(shows()).toEqual(["`one @two.md`"]);
  });

  it("goes on from a tab of it", async () => {
    await type("/");
    await key("ArrowRight");
    await key("ArrowRight");
    const { slashTab } = menu();
    await out();
    expect([slashTab, menu().slashTab]).toEqual(["skills", "skills"]);
    await type("r");
    expect([menu().open, menu().query]).toEqual([true, "r"]);
  });

  it("stays closed where the person closed it", async () => {
    await type("/com");
    await key("Escape");
    await out();
    expect([shows(), menu().open]).toEqual([["/com"], false]);
    await type("p");
    expect(menu().open).toBe(false);
  });

  it("doesn't open because of that, where words were in front of its letter", async () => {
    await act(async () => { box.clear(); });
    await type("src");
    box.followSent();
    await type("/com");
    expect(menu().open).toBe(false);
    await out();
    expect([shows(), menu().open]).toEqual([["/com"], false]);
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
