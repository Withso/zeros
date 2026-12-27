// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { act, createElement, Fragment, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import { readWorkspaceFile } from "../../../../engine/files/read-file";
import { acceptChatSenders, chatKeyFor, clearChatSenders } from "../../../platform/chat-senders";
import { cloudScopedId } from "../../../platform/bridge/cloud-workspace-key";
import { messageToEditorContent, useComposerEditor, type ComposerEditorApi } from "../composer-editor";
import type { SuggestionStore } from "../composer-editor/suggestion";
import { buildReviewRequest } from "../../../shell/pr/repository-prompt-text";
import { missingFiles, ownPrompts, sentFromHere, usePromptRecall, type PromptRecall } from "../prompt-recall";
import { useQueuedEdit, useQueueRows } from "../use-queued-edit";

const h = vi.hoisted(() => ({ me: null as string | null, shared: false, asked: [] as string[], reads: null as null | ((cwd: string, path: string) => unknown) }));
vi.mock("@/renderer/state/workspace-store", () => ({ useBrowserPickerSelection: () => null }));
vi.mock("../composer-editor/suggestion-popup", () => ({
  ComposerSuggestionPopup: ({ store }: { store: SuggestionStore }) => { menu = store; return null; },
}));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async () => []) }));
vi.mock("../../../platform/team-sharing-state", async original => ({ ...await original<object>(), myUserId: () => h.me }));
vi.mock("../../../state/cloud-workspace-catalog", async original => ({ ...await original<object>(), cloudWorkspaceDocument: () => h.shared ? { sharing: {} } : {} }));
vi.mock("../../../platform/chat-senders-lookup", () => ({ lookupChatSender: (_target: unknown, _chat: string, id: string) => { h.asked.push(id); } }));
vi.mock("../../../shell/workspace-file-data-cache", async original => ({
  ...await original<object>(), loadWorkspaceFileRead: async ({ cwd, path }: { cwd: string; path: string }) => h.reads!(cwd, path),
}));

let menu: SuggestionStore, root: Root, host: HTMLDivElement, api: ComposerEditorApi, recall: PromptRecall, edit: ReturnType<typeof useQueuedEdit>;
let chat: { messages: AgentTextMessage[]; queued: AgentTextMessage[]; interactive: boolean };
const drafts: string[] = [], slashOpened = vi.fn();
const prompt = (id: string, text: string, more: Partial<AgentTextMessage> = {}): AgentTextMessage => ({ id, kind: "text", role: "user", text, createdAt: 1, ...more });
const said = (id: string, text = "Done."): AgentTextMessage => ({ id, kind: "text", role: "agent", text, createdAt: 1 });
const picture = (name: string) => ({ name: `${name}.png`, mimeType: "image/png", kind: "image" as const, delivery: "reference" as const, attachmentId: `att-${name}`, diskPath: `.context/attachments/att-${name}/${name}.png` });
const withPicture = (id: string, text: string, name: string) => prompt(id, text, {
  attachments: [picture(name)], segments: [{ type: "attachment", ...picture(name) }, ...(text ? [{ type: "text" as const, text }] : [])],
});

/** A chat's message box, wired as the chat wires it. */
function Box({ messages, queued, interactive }: typeof chat) {
  const rows = useQueueRows(), recallRef = useRef<PromptRecall | null>(null);
  api = useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd: "/repo", originUrl: null, placeholder: "Message",
    availableCommands: [{ name: "review", description: "Review" }], discoverSkills: false, stageIntoContextGraph: false, onSubmit: () => {}, onSlashOpen: slashOpened,
    onArrowUp: () => rows.keysRef.current.arrowUp() || !!recallRef.current?.older(),
    onArrowDown: () => rows.keysRef.current.arrowDown() || !!recallRef.current?.newer(),
    onChange: () => { if (!rows.editingRef.current && !recallRef.current?.shown()) drafts.push(api.serialize()!.displayText); },
  });
  edit = useQueuedEdit({
    state: rows, queue: { rows: queued, messages: queued, content: id => messageToEditorContent(queued.find(row => row.id === id)!), save: () => async () => true, remove: () => true, sendNow: () => null },
    editor: api, interactive, onDraft: () => {}, onLeave: () => {}, onOtherSend: () => {},
  });
  recall = recallRef.current = usePromptRecall({
    editor: api, interactive, prompts: () => rows.editingRef.current ? [] : ownPrompts(messages, () => true), missing: files => missingFiles("/repo", files),
  });
  return createElement(Fragment, null, api.editorContent, api.suggestionPopup, createElement("output", null, rows.selectedId));
}
const render = async (next: Partial<typeof chat> = {}) => { Object.assign(chat, next); await act(async () => root.render(createElement(Box, { ...chat }))); };
const press = async (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => { api.editor!.view.dom.dispatchEvent(event); });
  return event.defaultPrevented;
};
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve)); });
const up = async () => { const taken = await press("ArrowUp"); await settle(); return taken; };
const down = () => press("ArrowDown");
const text = () => api.serialize()!.displayText;
const type = async (words: string) => { await act(async () => { api.editor!.commands.insertContent({ type: "text", text: words }); }); };
const caret = async (at: number) => { await act(async () => { api.editor!.commands.setTextSelection(at); }); };

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] }, getBoundingClientRect: { configurable: true, value: () => new DOMRect() },
  });
  Object.assign(h, { me: null, shared: false, asked: [], reads: () => ({ kind: "image", path: "", bytes: 1 }) });
  drafts.length = 0;
  slashOpened.mockClear();
  clearChatSenders();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  chat = { messages: [prompt("1", "First"), said("a"), prompt("2", "Second"), said("b")], queued: [], interactive: true };
  await render();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("↑ in an empty box", () => {
  it("brings the last prompt back, then the one before, and ↓ comes forward until the box is empty", async () => {
    await up();
    expect(text()).toBe("Second");
    expect(api.editor!.state.selection.from).toBe("Second".length + 1);
    await up();
    expect(text()).toBe("First");
    expect(await up()).toBe(true);
    expect(text()).toBe("First");
    await down();
    expect(text()).toBe("Second");
    await down();
    expect([text(), api.isEmpty, await down()]).toEqual(["", true, false]);
    await up();
    expect(text()).toBe("Second");
  });

  it("keeps what somebody typed, also one space, and moves the caret in it", async () => {
    await type("word");
    expect(await up()).toBe(false);
    await caret(1);
    expect([await up(), await down(), text()]).toEqual([false, false, "word"]);
    await act(async () => { api.setText(" "); });
    expect([await up(), text()]).toEqual([false, " "]);
  });

  it("does nothing in a chat without a prompt", async () => {
    await render({ messages: [said("a")] });
    expect([await up(), text()]).toEqual([false, ""]);
  });

  it("chooses the waiting message first", async () => {
    await render({ queued: [prompt("q", "Waits", { queued: true })] });
    await up();
    expect([host.querySelector("output")!.textContent, text()]).toEqual(["q", ""]);
    await down();
    await render({ queued: [] });
    await up();
    expect(text()).toBe("Second");
  });

  it("leaves a waiting message alone that is being changed", async () => {
    await render({ queued: [prompt("q", "Waits", { queued: true })] });
    await act(async () => { edit.startQueuedEdit("q"); });
    await act(async () => { api.setText(""); });
    expect([await up(), text()]).toEqual([false, ""]);
  });

  it("walks through a prompt of several lines without stopping in it, until the caret is moved into it", async () => {
    await render({ messages: [prompt("1", "First"), prompt("2", "One\nTwo\nThree")] });
    await up();
    await up();
    expect(text()).toBe("First");
    await down();
    expect(text()).toBe("One\nTwo\nThree");
    await caret(6);
    expect([await up(), await down(), text()]).toEqual([false, false, "One\nTwo\nThree"]);
    await caret(1);
    await up();
    expect(text()).toBe("First");
  });

  it("makes a prompt an ordinary draft with the first letter, and only then saves one", async () => {
    await up();
    await up();
    await down();
    await down();
    await up();
    expect([drafts, recall.shown()]).toEqual([[], true]);
    await type("!");
    expect([drafts, recall.shown()]).toEqual([["Second!"], false]);
    expect([await up(), await down(), text()]).toEqual([false, false, "Second!"]);
    await act(async () => { api.clear(); });
    await up();
    expect(text()).toBe("Second");
  });

  it("empties the box when the person leaves the chat, and starts at the newest again", async () => {
    await up();
    await up();
    await render({ interactive: false });
    expect([text(), drafts]).toEqual(["", []]);
    await render({ interactive: true });
    await up();
    expect(text()).toBe("Second");
    await type("!");
    await render({ interactive: false });
    expect(text()).toBe("Second!");
  });

  it("leaves the keys to an input method and to an open menu", async () => {
    expect([await press("ArrowUp", { isComposing: true }), text()]).toEqual([false, ""]);
    await type("/");
    expect(menu.isOpen).toBe(true);
    expect([await up(), text()]).toEqual([true, "/"]);
  });

  it.each(["/review", "Look at @src", "Fix #12"])("opens no menu for %s, until somebody types on", async words => {
    await render({ messages: [prompt("1", "First"), prompt("2", words)] });
    await up();
    expect([text(), menu.isOpen]).toEqual([words, false]);
    await caret(words.length);
    await caret(words.length + 1);
    expect([menu.isOpen, slashOpened.mock.calls]).toEqual([false, []]);
    await up();
    expect(text()).toBe("First");
    await down();
    if (words !== "/review") return;
    await act(async () => { api.editor!.commands.deleteRange({ from: words.length, to: words.length + 1 }); });
    expect(menu.isOpen).toBe(true);
  });
});

describe("the files of a prompt", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "prompt-recall-"));
    mkdirSync(path.join(folder, ".context/attachments/att-kept"), { recursive: true });
    writeFileSync(path.join(folder, picture("kept").diskPath), "png");
    h.reads = (_cwd, relPath) => readWorkspaceFile(folder, relPath);
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));
  const files = () => api.serialize()!.attachments.map(file => file.name);

  it("come back while they are there, and the text comes without one that is gone", async () => {
    await render({ messages: [withPicture("1", "Kept", "kept"), withPicture("2", "Gone", "gone")] });
    await up();
    expect([files(), text().trim(), recall.shown()]).toEqual([[], "Gone", true]);
    await up();
    expect([files(), text().trim()]).toEqual([["kept.png"], "Kept"]);
    await down();
    await down();
    expect([files(), text()]).toEqual([[], ""]);
    expect(drafts).toEqual([]);
  });

  it("are all there was: a prompt without anything left is passed over", async () => {
    await render({ messages: [prompt("1", "First"), withPicture("2", "", "gone"), prompt("3", "Third")] });
    await up();
    await up();
    expect(text()).toBe("First");
    await down();
    expect(text()).toBe("Third");
    await render({ messages: [withPicture("2", "", "gone")] });
    await down();
    await up();
    expect([text(), files(), recall.shown()]).toEqual(["", [], false]);
  });

  it("stay in the box when nobody can say, and once somebody has typed", async () => {
    h.reads = () => Promise.reject(new Error("The workspace sleeps"));
    await render({ messages: [withPicture("1", "Asleep", "gone")] });
    await up();
    expect(files()).toEqual(["gone.png"]);
    let answer = (_: unknown) => {};
    await down();
    h.reads = () => new Promise(resolve => { answer = resolve; });
    await up();
    await type("!");
    await act(async () => answer({ kind: "error", path: "", bytes: 0, error: "file no longer exists on disk" }));
    await settle();
    expect([files(), text().trim()]).toEqual([["gone.png"], "Asleep!"]);
  });
});

describe("which prompts come back", () => {
  const texts = (messages: AgentTextMessage[], mine: (message: AgentTextMessage) => boolean = () => true) => ownPrompts(messages, mine).map(message => message.text);

  it("offers each once, newest first, and a different file makes another prompt", () => {
    expect(texts([prompt("1", "Again"), prompt("2", "Other"), prompt("3", "Again"), prompt("4", "Again ")])).toEqual(["Again ", "Other"]);
    expect(ownPrompts([withPicture("1", "See", "a"), withPicture("2", "See", "b"), withPicture("3", "See", "a")], () => true).map(message => message.id)).toEqual(["3", "2"]);
  });

  it("leaves out what somebody else wrote in the person's name", () => {
    expect(texts([
      prompt("1", "Mine", { steeredTurnId: "0" }),
      prompt("2", "Create PR", { autoAction: "create-pr" }),
      prompt("3", "From another chat", { localFrom: { chatId: "c", title: "Other", agentId: null, link: "" } }),
      prompt("4", "It finished", { localNote: { chatId: "c", title: "Other", agentId: null, link: "", event: "done" } }),
      prompt("5", "To a subagent", { parentToolId: "tool" }),
      prompt("6", "", { retracted: true }),
      prompt("7", "Implement the attached approved plan."), prompt("8", "Implement the approved plan."), prompt("9", "Approved the plan"), prompt("10", "Rejected the plan"),
      said("11"),
    ])).toEqual(["Mine"]);
  });

  it("leaves out what the Review button asked, and keeps the same words from the person", () => {
    const { text, displayText } = buildReviewRequest({ agentId: "cursor", baseBranch: "main", instructions: "Focus on tests." });
    expect(texts([
      prompt("1", displayText!, { retryText: text }),
      prompt("2", `${displayText} in api`, { retryText: `This is about the repository in \`api/\` only.\n\n${text}` }),
    ])).toEqual([]);
    expect(texts([prompt("1", displayText!), prompt("2", `${displayText} in @api`, { retryText: "Review changes in /repo/api" }), prompt("3", text, { retryText: text })])).toHaveLength(3);
  });

  it("brings no frame of the canvas back that went along by itself", () => {
    const frame = { ...picture("frame"), attachmentId: "att-design-context-1" };
    const [message] = ownPrompts([prompt("1", "Make it wider", { attachments: [frame, picture("a")], segments: [{ type: "attachment", ...frame }, { type: "attachment", ...picture("a") }, { type: "text", text: "Make it wider" }] })], () => true);
    expect([message!.attachments!.map(file => file.name), message!.segments!.length]).toEqual([["a.png"], 2]);
  });

  it("offers a teammate's in no shared Cloud workspace, and asks once who sent an unknown one", () => {
    const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
    const me = "33333333-3333-4333-8333-333333333333", teammate = "44444444-4444-4444-8444-444444444444";
    const chatId = cloudScopedId(target, "native"), outbox = { states: { here: "completed" as const } };
    const messages = ["mine", "theirs", "nobody", "unknown", "here"].map(id => prompt(id, id));
    h.me = me;
    acceptChatSenders(chatKeyFor(target, "native"), { mine: { userId: me }, theirs: { userId: teammate }, nobody: null });
    const offered = () => texts(messages, message => sentFromHere(chatId, message.id, outbox));
    expect(offered()).toEqual(["here", "unknown", "nobody", "theirs", "mine"]);
    h.shared = true;
    expect([offered(), h.asked]).toEqual([["here", "mine"], ["unknown"]]);
    expect(texts(messages, message => sentFromHere("local-chat", message.id, undefined))).toHaveLength(5);
  });
});
