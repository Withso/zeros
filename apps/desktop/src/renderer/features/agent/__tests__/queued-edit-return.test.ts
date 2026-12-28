// @vitest-environment jsdom
import { act, createElement, Fragment, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import { composerDraftContent } from "../../../state/composer-draft-payload";
import { loadPersistedDrafts, persistDraftsNow } from "../../../state/persist-composer-drafts";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { setSendKey } from "../../settings/send-key";
import { messageToEditorContent, useComposerEditor, type ComposerEditorApi, type ComposerSerialized } from "../composer-editor";
import { returnQueuedEdit, useKeptQueuedEdit } from "../queued-edits";
import { useQueuedEdit, useQueueRows } from "../use-queued-edit";

vi.mock("../composer-editor/suggestion-popup", () => ({ ComposerSuggestionPopup: () => null }));
vi.mock("../../../platform/git", async original => ({ ...await original<object>(), listWorkspaceMentionPaths: vi.fn(async () => []) }));

const message = (id: string, extra: Partial<AgentTextMessage> = {}): AgentTextMessage => ({ id, kind: "text", role: "user", text: id, createdAt: 1, queued: true, ...extra });
let queued: AgentTextMessage[] = [], did: string[] = [], held = false, saving: Promise<void> | null = null;
let host: HTMLDivElement, root: Root | null = null, api: ComposerEditorApi, edit: ReturnType<typeof useQueuedEdit>, editing: string | null;
const saved = () => useWorkspaceStore.getState().chatComposerDrafts.chat?.text;
const record = () => useWorkspaceStore.getState().queuedEdits.chat;

/** A chat's composer, kept by its deck while `shown` is false. `keeps` is what Local and Cloud do and another computer doesn't. */
function Box({ shown, readOnly = false, keeps = true }: { shown: boolean; readOnly?: boolean; keeps?: boolean }) {
  const interactive = shown && !readOnly;
  const rows = useQueueRows(), { keysRef, editingRef } = rows;
  const kept = useKeptQueuedEdit("chat", !readOnly);
  // The draft from before is mirrored on every change and stored when the chat leaves, as the chat does it.
  const live = useRef<ComposerSerialized | null>(null);
  const store = (draft: ComposerSerialized | null) => useWorkspaceStore.getState().dispatch(draft && !draft.isEmpty
    ? { type: "SET_CHAT_DRAFT", chatId: "chat", draft: { text: draft.displayText, attachments: draft.attachments, json: draft.json } } : { type: "CLEAR_CHAT_DRAFT", chatId: "chat" });
  const seed = useWorkspaceStore.getState().chatComposerDrafts.chat;
  api = useComposerEditor({
    agentId: "claude", agentName: "Claude", agentSupportsImage: true, modelId: null, cwd: "/repo", originUrl: null, placeholder: "Message",
    availableCommands: [], discoverSkills: false, stageIntoContextGraph: false, onSubmit: () => { edit.enter(); }, onEscape: () => keysRef.current.escape(),
    onChange: () => { if (editingRef.current) keysRef.current.typed(); else live.current = api.serialize(); }, initialContent: seed ? composerDraftContent(seed) : null,
  });
  editing = rows.editingId;
  edit = useQueuedEdit({
    state: rows, editor: api, interactive, onDraft: () => { live.current = api.serialize(); }, onLeave: () => { if (!readOnly) store(live.current); }, onOtherSend: () => {},
    queue: {
      rows: queued, messages: queued, content: id => messageToEditorContent(queued.find(row => row.id === id)!), kept: keeps ? kept : undefined, remove: () => true,
      sendNow: id => async saved => { did.push(`send ${id}, saved: ${saved}, still waiting for its edit: ${record()?.messageId === id}`); },
      hold: () => { held = true; }, release: () => { held = false; },
      save: id => async (draft, same) => {
        await saving;
        if (!same()) return false;
        did.push(`save ${id} ${draft.displayText} ${draft.attachments.map(file => file.name).join()}`.trim());
        return true;
      },
    },
  });
  useEffect(() => { live.current ??= api.serialize(); });
  useEffect(() => () => store(live.current), []);
  return createElement(Fragment, null, api.editorContent);
}
const show = (props: Partial<Parameters<typeof Box>[0]> = {}) => act(async () => { root ??= createRoot(host); root.render(createElement(Box, { shown: true, ...props })); });
const close = () => act(async () => { root!.unmount(); root = null; });
const type = (text: string) => act(async () => { api.editor!.commands.insertContentAt(api.editor!.state.doc.content.size - 1, text); });
const press = (key: string) => act(async () => { api.editor!.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const open = (id: string) => act(async () => edit.startQueuedEdit(id));
const text = () => api.serialize()!.displayText;
/** Save is pressed and takes until the returned function is called. */
const slowSave = async (by: () => Promise<unknown> = () => press("Enter")) => {
  let done!: () => void;
  saving = new Promise(resolve => { done = resolve; });
  await by();
  return () => act(async () => { done(); await saving; });
};

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperties(Range.prototype, { getClientRects: { configurable: true, value: () => [] }, getBoundingClientRect: { configurable: true, value: () => new DOMRect() } });
  setSendKey("enter");
  host = document.body.appendChild(document.createElement("div"));
  queued = [message("one"), message("two")]; did = []; held = false; saving = null;
  await show();
});
afterEach(async () => { if (root) await close(); host.remove(); useWorkspaceStore.setState({ chatComposerDrafts: {}, queuedEdits: {} }); });

describe("changing a queued message, and looking at another chat meanwhile", () => {
  it.each(["hidden", "unmounted"])("shows the edit again, and saves it (chat %s)", async how => {
    await type("My draft");
    await open("two");
    await type(", but better");
    expect(held).toBe(true);
    await (how === "hidden" ? show({ shown: false }) : close());
    expect([held, record()?.messageId, record()?.draft.text, saved()]).toEqual([false, "two", "two, but better", "My draft"]);
    await show();
    expect([held, editing, text()]).toEqual([true, "two", "two, but better"]);
    await press("Enter");
    expect([did, held, editing, record()]).toEqual([["save two two, but better"], false, null, undefined]);
  });

  it("brings the draft from before back once the edit ends", async () => {
    await type("My draft");
    await show({ shown: false });
    await show();
    await open("two");
    await type(", but better");
    await close();
    await show();
    expect(text()).toBe("two, but better");
    await press("Escape");
    expect([did, held, text(), record()]).toEqual([[], false, "My draft", undefined]);
  });

  it("keeps chips and files of the edit", async () => {
    queued = [message("two", { text: "two ", attachments: [{ name: "plan.txt", kind: "text", mimeType: "text/plain", delivery: "reference", diskPath: ".context/plan.txt" }],
      segments: [{ type: "text", text: "two " }, { type: "attachment", name: "plan.txt", kind: "text", mimeType: "text/plain", diskPath: ".context/plan.txt" }] } as Partial<AgentTextMessage>)];
    await show();
    await open("two");
    await type("!");
    await close();
    await show();
    await press("Enter");
    expect(did).toEqual([expect.stringMatching(/^save two two .*plan\.txt$/)]);
  });

  it("comes back after a restart, and waits for the queue before it saves", async () => {
    await open("two");
    await type(", but better");
    persistDraftsNow(useWorkspaceStore.getState());
    const { queuedEdits } = loadPersistedDrafts();
    await close();
    queued = [];
    useWorkspaceStore.setState({ queuedEdits });
    await show();
    expect([editing, text()]).toEqual(["two", "two, but better"]);
    await press("Enter");
    expect([did, record()?.messageId]).toEqual([[], "two"]);
    queued = [message("one"), message("two")];
    await show();
    await press("Enter");
    expect([did, record()]).toEqual([["save two two, but better"], undefined]);
  });

  it("finishes a save that was under way, without taking the focus", async () => {
    await open("two");
    await type("!");
    const done = await slowSave();
    await show({ shown: false });
    const focus = vi.spyOn(api.editor!.view, "focus");
    await done();
    expect([did, editing, record(), focus.mock.calls.length]).toEqual([["save two two!"], null, undefined, 0]);
  });

  it("keeps the edit when its chat unmounts during a save", async () => {
    await open("two");
    await type("!");
    const done = await slowSave();
    await close();
    await done();
    expect([did, record()?.draft.text]).toEqual([[], "two!"]);
  });
});

describe("Escape and Send now", () => {
  const SENT = "send two, saved: true, still waiting for its edit: true";
  const sendNow = () => act(async () => { void edit.sendNowQueued("two"); });

  it("leaves the message as it was on Escape while a save runs", async () => {
    await type("My draft");
    await open("two");
    await type("!");
    const done = await slowSave();
    await press("Escape");
    expect([held, editing, record(), text()]).toEqual([false, null, undefined, "My draft"]);
    await done();
    expect([did, record(), text()]).toEqual([[], undefined, "My draft"]);
  });

  it("saves first on Send now, and lets go of the message once it is chosen", async () => {
    await type("My draft");
    await open("two");
    await type("!");
    await sendNow();
    expect([did, held, editing, record(), text()]).toEqual([["save two two!", SENT], false, null, undefined, "My draft"]);
  });

  it("never sends the old words on Send now while a save runs", async () => {
    await open("two");
    await type("!");
    const done = await slowSave();
    await sendNow();
    expect([did, record()?.messageId]).toEqual([[], "two"]);
    await done();
    expect([did, record()]).toEqual([["save two two!"], undefined]);
    await sendNow();
    expect(did[1]).toBe("send two, saved: false, still waiting for its edit: false");
  });

  it.each([["hidden", ["save two two!", SENT], undefined], ["unmounted", [], "two!"]])("goes on when the chat is %s while Send now saves", async (how, does, keeps) => {
    await open("two");
    await type("!");
    const done = await slowSave(sendNow);
    await (how === "hidden" ? show({ shown: false }) : close());
    await done();
    expect([did, record()?.draft.text]).toEqual([does, keeps]);
  });
});

describe("the message is gone while it is being changed", () => {
  it.each([true, false])("puts what was written above the draft (on screen: %s)", async shown => {
    await type("My draft");
    await open("two");
    await type(", but better");
    if (!shown) await show({ shown: false });
    await act(async () => { returnQueuedEdit("chat"); });
    expect([editing, record(), held, text()]).toEqual([null, undefined, false, "two, but better\n\nMy draft"]);
    if (!shown) expect(saved()).toBe("two, but better\n\nMy draft");
  });

  it("keeps it for a tab that closes, also while a save runs", async () => {
    await type("My draft");
    await open("two");
    await type("!");
    const done = await slowSave();
    await act(async () => { returnQueuedEdit("chat", true); });
    await close();
    await done();
    expect([did, record(), saved()]).toEqual([[], undefined, "two!\n\nMy draft"]);
    await show();
    expect([editing, text()]).toEqual([null, "two!\n\nMy draft"]);
  });

  it("leaves the draft alone when nothing was changed", async () => {
    await type("My draft");
    await open("two");
    await act(async () => { returnQueuedEdit("chat"); });
    expect([editing, record(), text()]).toEqual([null, undefined, "My draft"]);
  });

  it("also in a chat that only shows its history now", async () => {
    await open("two");
    await type(", but better");
    await show({ readOnly: true });
    await act(async () => { returnQueuedEdit("chat"); });
    expect([saved(), text(), editing]).toEqual(["two, but better", "two, but better", null]);
  });

  it("leaves the edit when its record goes with the chat", async () => {
    await type("My draft");
    await open("two");
    await act(async () => { useWorkspaceStore.getState().dispatch({ type: "CLEAR_QUEUED_EDIT", chatId: "chat" }); });
    expect([editing, held, text()]).toEqual([null, false, "My draft"]);
  });
});

it("ends the edit when a chat of another computer leaves the screen, as before", async () => {
  await show({ keeps: false });
  await open("two");
  await type(", but better");
  await show({ keeps: false, shown: false });
  expect([editing, held, text(), record()]).toEqual([null, false, "", undefined]);
});
