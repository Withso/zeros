import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { BLANK } from "../sessions-store";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { canSwitchPristineChat } from "../pristine-chat";
import { publishReplacementChat } from "../side-chat";
import {
  appendComposerContent, buildHarnessSwitchMessage, commitHarnessSwitch, handoffAppliesTo, handoffContextPrefix,
  harnessSwitchTranscriptMode, isHarnessChange, notSentComposerContents, pickLabel, stagedPickOnSend,
} from "../harness-switch";
import { messageToEditorContent } from "../composer-editor/reconstruct";
import { textToDoc } from "../composer-editor/serialize";
import { withoutAutomaticDesignFrames } from "../design-frame-attachment";
import { CHAT_NOTES } from "./helpers/chat-notes";

// Exercise the renderer callbacks and hold their runtime boundary.
const file = new URL("../agent-chat.tsx", import.meta.url);
const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer) {
    const name = node.name.getText(ast);
    if (["switchAgentModel", "switchHarness", "runInlineSlashCommand"].includes(name) && ts.isCallExpression(node.initializer)) {
      callbacks.set(name, node.initializer.arguments[0].getText(ast));
    } else if (name === "submitComposer" || name === "returnNotSentToComposer") {
      callbacks.set(name, node.initializer.getText(ast));
    }
  }
  ts.forEachChild(node, visit);
}
visit(ast);
expect(callbacks.size).toBe(5);
const code = ts.transpileModule([...callbacks].map(([name, body]) => `globalThis.${name} = ${body};`).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function harness(local = false, title = "Untitled", kind = "chat") {
  const chat = { id: "chat-a", folder: local ? "/personal/project" :
    "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
  title, agentId: "codex", kind, sourceChatId: kind === "side" ? "source" : undefined, updatedAt: 1 };
  const state = { chats: [chat], activeChatId: chat.id, navigationVersion: 0, chatComposerDrafts: {}, pendingAutoSend: {} as Record<string, number> };
  const slot = { ...BLANK };
  const queuedMessages: { id: string; kind: "text"; role: "user"; text: string; createdAt: number; queued: true }[] = [];
  const getCloseActivity = vi.fn(() => ({ running: false, queuedCount: queuedMessages.length }));
  const session = {
    queuePaused: false, queuePauseReason: undefined as string | undefined, cloudSendWait: undefined as { state: string } | undefined,
    getQueuedDraft: vi.fn(() => undefined),
    removeQueued: vi.fn((id: string) => { queuedMessages.splice(queuedMessages.findIndex(message => message.id === id), 1); }),
  };
  const setComposerContent = vi.fn(), updateLiveDraft = vi.fn();
  let confirm!: (closed: boolean) => void;
  const pending = new Promise<boolean>(resolve => { confirm = resolve; });
  const closeSession = vi.fn((_id: string, options?: { reason: string }) => local || (options?.reason === "agent-switch" || options?.reason === "idle-tab") ? undefined : pending);
  const dispatch = vi.fn((action: { type: string; chatId?: string }) => {
    if (action.type === "CONSUME_AUTO_SEND" && action.chatId) delete state.pendingAutoSend[action.chatId];
  });
  const update = vi.fn((updates: object) => {
    const current = state.chats.find(row => row.id === chat.id)!;
    state.chats = state.chats.map(row => row.id === chat.id ? { ...row, ...updates, updatedAt: row.updatedAt + 1 } : row);
    context.chatThread = { ...current, ...updates, updatedAt: current.updatedAt + 1 };
  });
  const hydrateChat = vi.fn(async () => { slot.transcriptState = "resident"; });
  const cancel = vi.fn(), clearComposer = vi.fn();
  const editor: { displayText: string; attachments: never[]; json: object; isEmpty?: boolean } =
    { displayText: "New agent prompt", attachments: [], json: { type: "doc" } };
  const snapshot = { count: 1, text: "Previous conversation", complete: true };
  const loadTranscriptSnapshot = vi.fn(async () => snapshot);
  const recordSwitchRow = vi.fn(async () => {});
  const switchCloudChatAgent = vi.fn(async (): Promise<"switched" | "unsupported"> => "switched");
  const heldSwitchSendRef = { current: null };
  const setStagedPickState = vi.fn();
  const toast = { error: vi.fn(), warning: vi.fn(), info: vi.fn() };
  const context = vm.createContext({
    // The real editChat dispatches this same action synchronously, then (for a
    // chatEdits workspace) sends it to the control plane in the background.
    editChat: (send: (action: { type: string; id: string; title?: string }) => void, id: string, change: { title: string } | { archived: boolean }) =>
      send("title" in change ? { type: "UPDATE_CHAT_TITLE", id, title: change.title } : { type: change.archived ? "ARCHIVE_CHAT" : "UNARCHIVE_CHAT", id }),
    chatId: chat.id, chatThread: chat, session, agentSessions: { closeSession, hydrateChat, getCloseActivity, cancel, getSendGeneration: () => 1 },
    useSessionsStore: { getState: () => ({ sessions: { [chat.id]: slot } }) },
    useWorkspaceStore: { getState: () => state }, dispatch, updateChatSettings: update,
    newChatBornDefaults: () => ({ permissionMode: "auto", lastModeId: "acceptEdits" }),
    resolveModelConfiguration: () => ({ effort: "high", fast: false }),
    slashCommandKind: () => "inline", newChatId: () => "chat-new",
    isCloudWorkspace, canSwitchPristineChat, isHarnessChange, getLiveChatDraft: () => null, publishReplacementChat,
    handoffAppliesTo, switchedSendRef: { current: null }, readOnly: false, sendInFlightRef: { current: false },
    stagedPick: { agentId: "claude", agentName: "Claude", model: "model" },
    serializeComposerState: () => editor, designFrameContext: { hint: "Welcome · Start here" }, composerStreaming: false,
    handleSend: () => false,
    cloudChat: !local, setStagedPickState, heldSwitchSendRef, setSendPreparing: vi.fn(),
    stagePick: setStagedPickState, capabilitiesBridge: {}, switchCloudChatAgent, commitHarnessSwitch,
    clearComposer, getFollowUpBehavior: () => "steer", queuedMessages,
    returnNotSentRef: { current: () => (context.returnNotSentToComposer as () => boolean)() },
    editingQueuedRef: { current: null }, updateLiveDraftRef: { current: updateLiveDraft }, setComposerContent, cloudComputerV2: true,
    messageToEditorContent, withoutAutomaticDesignFrames, notSentComposerContents, appendComposerContent,
    crypto: globalThis.crypto, buildHarnessSwitchMessage, transcriptPillLabel: () => title,
    loadTranscriptSnapshot, harnessSwitchTranscriptMode, recordSwitchRow,
    handoffContextPrefix, pickLabel, stagedPickOnSend, setSwitchSendTick: vi.fn(),
    console: { error: vi.fn() }, toast, ...CHAT_NOTES,
  });
  vm.runInContext(code, context);
  return { state, chat, slot, editor, confirm, closeSession, dispatch, update, hydrateChat, getCloseActivity,
    cancel, clearComposer, queuedMessages, session, setComposerContent, updateLiveDraft, loadTranscriptSnapshot, recordSwitchRow, snapshot, switchCloudChatAgent, heldSwitchSendRef, setStagedPickState, toast,
    switchedSendRef: context.switchedSendRef as { current: { handoff: string } | null },
    submit: () => (context.submitComposer as () => Promise<boolean>)(),
    clear: () => (context.runInlineSlashCommand as (name: string) => boolean)("clear"),
    switch: (agentId = "claude") =>
      (context.switchAgentModel as (selection: unknown) => boolean | Promise<boolean>)({ agentId, model: "model" }) };
}

describe("cloud session close callers", () => {
  it("does not switch harness or hold a draft when only a canvas selection exists", async () => {
    const h = harness(true);
    h.editor.displayText = " ";
    expect(await h.submit()).toBe(false);
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.heldSwitchSendRef.current).toBeNull();
    expect(h.toast.info).not.toHaveBeenCalled();
  });
  it.each([true, false])("applies a pick to the same held first send (Local: %s)", local => {
    const h = harness(local);
    Object.assign(h.state.pendingAutoSend, { [h.chat.id]: 123 });
    h.switch();
    expect(h.state.chats).toMatchObject([{ id: h.chat.id, agentId: "claude" }]);
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({
      lastModeId: "acceptEdits", prePlanModeId: undefined,
    }));
    expect(h.state.pendingAutoSend).toEqual({ [h.chat.id]: 123 });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps one held first send when applying a staged pick (Local: %s)", async local => {
    const h = harness(local);
    Object.assign(h.state.pendingAutoSend, { [h.chat.id]: 123 });
    await expect(h.submit()).resolves.toBe(true);
    expect(h.switchedSendRef.current).toBeNull();
    expect(h.state.pendingAutoSend).toEqual({ [h.chat.id]: 123 });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.state.chats).toMatchObject([{ id: h.chat.id, agentId: "claude" }]);
  });

  it.each([true, false])("holds a steering switch while the current turn is running (Local: %s)", async local => {
    const h = harness(local, "Started conversation");
    h.getCloseActivity.mockReturnValue({ running: true, queuedCount: 0 });
    Object.assign(h.slot, { status: "streaming" });
    await expect(h.submit()).resolves.toBe(false);
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.heldSwitchSendRef.current).toEqual({ chatId: h.chat.id, generation: 1 });
  });

  it("checks Cloud history before switching a held first send in place", async () => {
    const h = harness(); h.slot.transcriptState = "loading";
    Object.assign(h.state.pendingAutoSend, { [h.chat.id]: 123 });
    const ready = deferred<void>();
    h.hydrateChat.mockImplementation(async () => {
      await ready.promise;
      h.slot.transcriptState = "resident";
    });
    const selecting = h.switch();
    expect(h.hydrateChat).toHaveBeenCalledWith(h.chat.id);
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.state.chats[0].agentId).toBe("codex");
    ready.resolve();
    await expect(selecting).resolves.toBe(true);
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith(h.chat.id, { reason: "agent-switch" });
    expect(h.state.chats[0].agentId).toBe("claude");
    expect(h.state.pendingAutoSend).toEqual({ [h.chat.id]: 123 });
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("keeps every idle Local agent hop on the same empty tab", () => {
    const h = harness(true);
    for (const agent of ["claude", "cursor", "claude", "codex"]) {
      h.switch(agent);
      expect(h.state.chats).toHaveLength(1); expect(h.state.chats[0].agentId).toBe(agent);
      expect(h.state.activeChatId).toBe(h.chat.id);
    }
    expect(h.dispatch).not.toHaveBeenCalled();
  });
  it.each(["Untitled", ""])("switches an unused Cloud chat in place (%j)", title => {
    const h = harness(false, title);
    expect(h.switch()).toBe(true);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith(h.chat.id, { reason: "agent-switch" });
    expect(h.state.chats).toMatchObject([{ id: h.chat.id, agentId: "claude" }]);
  });

  it("changes models in an active Cloud chat without retiring it", () => {
    const h = harness();
    h.getCloseActivity.mockReturnValue({ running: true, queuedCount: 1 });
    h.switch("codex");
    expect(h.update).toHaveBeenCalledWith({ model: "model", effort: "high", fast: false });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
  });

  it.each(["/personal/project", "/organization/project"])("keeps the failed, unused Local chat at %s in place", folder => {
    const h = harness(true); h.chat.folder = folder;
    Object.assign(h.slot, { status: "failed", error: "Agent did not start" });
    h.switch();
    expect(h.state.chats).toHaveLength(1); expect(h.state.activeChatId).toBe(h.chat.id);
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith(h.chat.id);
    expect(h.update).toHaveBeenCalledOnce(); expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("stages the pick when the failure followed a sent message", () => {
    const h = harness();
    Object.assign(h.slot, { status: "failed", error: "Turn failed", hasTranscript: true,
      messages: [{ id: "sent", kind: "text", role: "user", text: "hello", createdAt: 1 }] });
    h.switch();
    expect(h.closeSession).not.toHaveBeenCalled(); expect(h.update).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.setStagedPickState).toHaveBeenCalledWith(expect.objectContaining({ agentId: "claude" }));
    expect(h.state.chats[0].agentId).toBe("codex");
  });
  it.each([{ running: true, queuedCount: 0 }, { running: false, queuedCount: 1 }])(
    "stages a pick without retiring Local work before the first transcript row (%j)", activity => {
      const h = harness(true);
      h.getCloseActivity.mockReturnValue(activity);
      h.switch();
      expect(h.closeSession).not.toHaveBeenCalled();
      expect(h.update).not.toHaveBeenCalled();
      expect(h.dispatch).not.toHaveBeenCalled();
      expect(h.setStagedPickState).toHaveBeenCalledOnce();
    },
  );
  it("does not publish a fresh chat or archive until clear confirms", async () => {
    const h = harness(); expect(h.clear()).toBe(true);
    expect(h.closeSession).toHaveBeenCalledOnce(); expect(h.dispatch).not.toHaveBeenCalled();
    h.confirm(true); await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(2));
    expect(h.dispatch.mock.calls.map(([action]) => action.type)).toEqual(["ADD_CHAT", "ARCHIVE_CHAT"]);
  });

  it("keeps clear inert after an unconfirmed close", async () => {
    const clear = harness(); clear.clear();
    clear.confirm(false); await Promise.resolve();
    expect(clear.dispatch).not.toHaveBeenCalled();
  });

  it.each([false, true])("does not navigate for a late clear after leaving (return to A: %s)", async returnToA => {
    const h = harness(); h.clear(); h.state.activeChatId = "chat-b"; h.state.navigationVersion++;
    if (returnToA) { h.state.activeChatId = h.chat.id; h.state.navigationVersion++; }
    h.confirm(true); await vi.waitFor(() => expect(h.dispatch).toHaveBeenCalledWith({ type: "ARCHIVE_CHAT", id: h.chat.id }));
    expect(h.dispatch).toHaveBeenCalledOnce();
  });

  it.each([true, false])("keeps queued child work and the composer intact (Local: %s)", async local => {
    const h = harness(local, "Working child");
    Object.assign(h.chat, { parentChatId: "parent", rootChatId: "root" });
    Object.assign(h.slot, { status: "streaming", executionId: "child-execution" });
    h.getCloseActivity.mockReturnValue({ running: true, queuedCount: 1 });
    await expect(h.submit()).resolves.toBe(false);
    expect(h.toast.warning).toHaveBeenCalledOnce();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.slot.executionId).toBe("child-execution");
    expect(h.clearComposer).not.toHaveBeenCalled();
  });

  // A failed send is not a live queue: switching returns its text to the composer and sends nothing.
  const notSent = (h: ReturnType<typeof harness>, local: boolean) => {
    h.queuedMessages.push({ id: "queued-1", kind: "text", role: "user", text: "Fix the login bug", createdAt: 1, queued: true });
    Object.assign(h.session, { queuePaused: true, queuePauseReason: "send-failed" }, local ? {} : { cloudSendWait: { state: "failed" } });
  };
  const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });

  it.each([true, false])("switches an unused chat and returns its not-sent message to the composer (Local: %s)", local => {
    const h = harness(local);
    notSent(h, local);
    h.editor.isEmpty = true;
    h.switch();
    expect(h.session.removeQueued).toHaveBeenCalledExactlyOnceWith("queued-1");
    expect(h.setComposerContent).toHaveBeenCalledExactlyOnceWith({ json: { type: "doc", content: [paragraph("Fix the login bug")] }, attachments: [] });
    expect(h.updateLiveDraft).toHaveBeenCalledOnce();
    expect(h.state.chats).toMatchObject([{ id: h.chat.id, agentId: "claude" }]);
    expect(h.setStagedPickState).not.toHaveBeenCalled();
  });

  it.each([true, false])("appends a not-sent message after the draft and sends nothing (Local: %s)", async local => {
    const h = harness(local, "Started conversation");
    notSent(h, local);
    h.editor.json = textToDoc("New agent prompt");
    await expect(h.submit()).resolves.toBe(false);
    expect(h.setComposerContent).toHaveBeenCalledExactlyOnceWith({ json: { type: "doc", content: [
      paragraph("New agent prompt"), { type: "paragraph" }, paragraph("Fix the login bug")] }, attachments: [] });
    expect(h.queuedMessages).toEqual([]);
    expect(h.toast.warning).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.switchCloudChatAgent).not.toHaveBeenCalled();
    // The next send switches with the combined draft.
    await expect(h.submit()).resolves.toBe(true);
    expect(h.state.chats[0].agentId).toBe("claude");
  });

  it.each([true, false])("keeps blocking a switch while messages are queued for a live turn (Local: %s)", async local => {
    const h = harness(local, "Started conversation");
    notSent(h, local);
    Object.assign(h.session, { queuePaused: false, queuePauseReason: undefined, cloudSendWait: undefined });
    await expect(h.submit()).resolves.toBe(false);
    expect(h.toast.warning).toHaveBeenCalledExactlyOnceWith("Send or remove queued messages before switching agent.");
    expect(h.session.removeQueued).not.toHaveBeenCalled();
    expect(h.setComposerContent).not.toHaveBeenCalled();
  });

  it("applies an idle Cloud handoff on the same chat and consumes any old auto-send", async () => {
    const h = harness(false, "Started conversation");
    h.state.pendingAutoSend[h.chat.id] = 123;
    await expect(h.submit()).resolves.toBe(true);
    expect(h.switchCloudChatAgent).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({
      chatId: h.chat.id, fromAgentId: "codex", agentId: "claude",
    }));
    expect(h.switchedSendRef.current).toMatchObject({
      chatId: h.chat.id, agentId: "claude", handoff: expect.stringContaining(h.snapshot.text), auto: true,
    });
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith(h.chat.id, { reason: "idle-tab" });
    expect(h.update).toHaveBeenCalledWith(expect.objectContaining({
      lastModeId: "acceptEdits", prePlanModeId: undefined,
    }));
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.state.pendingAutoSend).toEqual({});
    expect(h.dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "CONSUME_AUTO_SEND", chatId: h.chat.id }]);
  });

  it("keeps the draft when a pinned Cloud worker cannot switch an existing chat", async () => {
    const h = harness(false, "Started conversation");
    h.switchCloudChatAgent.mockResolvedValue("unsupported");
    await expect(h.submit()).resolves.toBe(false);
    expect(h.toast.error).toHaveBeenCalledOnce();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.clearComposer).not.toHaveBeenCalled();
    expect(h.state.chats[0].agentId).toBe("codex");
  });

  it("keeps the Local execution and draft if work arrives during the handoff read", async () => {
    const h = harness(true, "Started conversation");
    const read = deferred<typeof h.snapshot>();
    h.loadTranscriptSnapshot.mockReturnValue(read.promise);
    const send = h.submit();
    expect(h.loadTranscriptSnapshot).toHaveBeenCalledOnce();
    h.getCloseActivity.mockReturnValue({ running: true, queuedCount: 1 });
    read.resolve(h.snapshot);
    await expect(send).resolves.toBe(false);
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.recordSwitchRow).not.toHaveBeenCalled();
    expect(h.clearComposer).not.toHaveBeenCalled();
    expect(h.state.chats[0].agentId).toBe("codex");
  });

  it("commits an idle Local switch before persisting its row, then sends with the handoff", async () => {
    const h = harness(true, "Started conversation");
    const write = deferred<void>();
    h.recordSwitchRow.mockReturnValue(write.promise);
    const send = h.submit();
    await vi.waitFor(() => expect(h.recordSwitchRow).toHaveBeenCalledOnce());
    expect(h.state.chats[0].agentId).toBe("claude");
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith(h.chat.id);
    expect(h.clearComposer).not.toHaveBeenCalled();
    h.getCloseActivity.mockReturnValue({ running: true, queuedCount: 1 });
    write.resolve();
    await expect(send).resolves.toBe(true);
    expect(h.closeSession).toHaveBeenCalledOnce();
    expect(h.switchedSendRef.current?.handoff).toContain(h.snapshot.text);
  });

  it("keeps Local clear and pristine agent changes synchronous", () => {
    const clear = harness(true), model = harness(true); clear.clear(); model.switch();
    expect(clear.dispatch.mock.calls.map(([action]) => action.type)).toEqual(["ADD_CHAT", "ARCHIVE_CHAT"]);
    expect(model.update).toHaveBeenCalledOnce();
  });

  it("keeps a cleared side chat a side chat, in its own Workbench tab", () => {
    const clear = harness(true, "Side chat", "side"); clear.clear();
    expect(clear.dispatch.mock.calls.map(([action]) => action.type)).toEqual(["OPEN_SIDE_CHAT", "ARCHIVE_CHAT"]);
    expect(clear.dispatch.mock.calls[0][0]).toMatchObject({
      replaceChatId: "chat-a", chat: { id: "chat-new", kind: "side", sourceChatId: "source" },
    });
  });
});
