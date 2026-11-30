import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { BLANK } from "../sessions-store";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { canSwitchPristineChat } from "../pristine-chat";
import { publishReplacementChat } from "../side-chat";
import {
  buildHarnessSwitchMessage, handoffAppliesTo, handoffContextPrefix,
  harnessSwitchTranscriptMode, isHarnessChange, pickLabel, stagedPickOnSend,
} from "../harness-switch";

// Exercise the renderer callbacks and hold their runtime boundary.
const file = new URL("../agent-chat.tsx", import.meta.url);
const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer) {
    const name = node.name.getText(ast);
    if (["switchAgentModel", "switchHarness", "runInlineSlashCommand"].includes(name) && ts.isCallExpression(node.initializer)) {
      callbacks.set(name, node.initializer.arguments[0].getText(ast));
    } else if (name === "submitComposer") {
      callbacks.set(name, node.initializer.getText(ast));
    }
  }
  ts.forEachChild(node, visit);
}
visit(ast);
expect(callbacks.size).toBe(4);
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
  const state = { chats: [chat], activeChatId: chat.id, navigationVersion: 0, chatComposerDrafts: {}, pendingAutoSend: {} };
  const slot = { ...BLANK };
  const getCloseActivity = vi.fn(() => ({ running: false, queuedCount: 0 }));
  let confirm!: (closed: boolean) => void;
  const pending = new Promise<boolean>(resolve => { confirm = resolve; });
  const closeSession = vi.fn((_id: string, options?: { reason: string }) => local || options?.reason === "agent-switch" ? undefined : pending);
  const dispatch = vi.fn(), update = vi.fn((updates: object) => {
    const current = state.chats.find(row => row.id === chat.id)!;
    state.chats = state.chats.map(row => row.id === chat.id ? { ...row, ...updates, updatedAt: row.updatedAt + 1 } : row);
    context.chatThread = { ...current, ...updates, updatedAt: current.updatedAt + 1 };
  });
  const hydrateChat = vi.fn(async () => { slot.transcriptState = "resident"; });
  const cancel = vi.fn(), clearComposer = vi.fn();
  const editor = { displayText: "New agent prompt", attachments: [], json: { type: "doc" } };
  const snapshot = { count: 1, text: "Previous conversation", complete: true };
  const loadTranscriptSnapshot = vi.fn(async () => snapshot);
  const recordSwitchRow = vi.fn(async () => {});
  const context = vm.createContext({
    // The real editChat dispatches this same action synchronously, then (for a
    // chatEdits workspace) sends it to the control plane in the background.
    editChat: (send: (action: { type: string; id: string; title?: string }) => void, id: string, change: { title: string } | { archived: boolean }) =>
      send("title" in change ? { type: "UPDATE_CHAT_TITLE", id, title: change.title } : { type: change.archived ? "ARCHIVE_CHAT" : "UNARCHIVE_CHAT", id }),
    chatId: chat.id, chatThread: chat, session: {}, agentSessions: { closeSession, hydrateChat, getCloseActivity, cancel }, agentSwitchRef: { current: 0 },
    useSessionsStore: { getState: () => ({ sessions: { [chat.id]: slot } }) },
    useWorkspaceStore: { getState: () => state }, dispatch, updateChatSettings: update,
    newChatBornDefaults: () => ({ permissionMode: "auto" }),
    resolveModelConfiguration: () => ({ effort: "high", fast: false }),
    slashCommandKind: () => "inline", newChatId: () => "chat-new",
    isCloudWorkspace, canSwitchPristineChat, isHarnessChange, getLiveChatDraft: () => null, publishReplacementChat,
    handoffAppliesTo, switchedSendRef: { current: null }, readOnly: false, sendInFlightRef: { current: false },
    stagedPick: { agentId: "claude", agentName: "Claude", model: "model" },
    serializeComposerState: () => editor, designFrameContext: { hasContext: false }, composerStreaming: false,
    cloudChat: !local, composerLiveRef: { current: { designFrame: null } }, setStagedPickState: vi.fn(),
    clearComposer, getFollowUpBehavior: () => "steer", queuedMessages: [],
    crypto: globalThis.crypto, buildHarnessSwitchMessage, transcriptPillLabel: () => title,
    loadTranscriptSnapshot, harnessSwitchTranscriptMode, recordSwitchRow,
    handoffContextPrefix, pickLabel, stagedPickOnSend, setSwitchSendTick: vi.fn(),
    console: { error: vi.fn() }, toast: { error: vi.fn() },
  });
  vm.runInContext(code, context);
  return { state, chat, slot, confirm, closeSession, dispatch, update, hydrateChat, getCloseActivity,
    cancel, clearComposer, loadTranscriptSnapshot, recordSwitchRow, snapshot,
    switchedSendRef: context.switchedSendRef as { current: { handoff: string } | null },
    submit: () => (context.submitComposer as () => Promise<boolean>)(),
    clear: () => (context.runInlineSlashCommand as (name: string) => boolean)("clear"),
    switch: (agentId = "claude", draft?: object) =>
      (context.switchAgentModel as (selection: unknown, draft?: object) => void)({ agentId, model: "model" }, draft) };
}

describe("cloud session close callers", () => {
  it("opens a different Cloud chat even while the original history is unresolved", () => {
    const h = harness(); h.slot.transcriptState = "loading";
    expect(() => h.switch()).not.toThrow();
    expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "ADD_CHAT" }));
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.hydrateChat).not.toHaveBeenCalled();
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
  it.each(["Untitled", ""])("uses a fresh Cloud chat even when the old title looks untouched (%j)", title => {
    const h = harness(false, title);
    expect(() => h.switch()).not.toThrow();
    expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "ADD_CHAT" }));
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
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

  it("still opens a different chat when the failure followed a sent message", () => {
    const h = harness();
    Object.assign(h.slot, { status: "failed", error: "Turn failed", hasTranscript: true,
      messages: [{ id: "sent", kind: "text", role: "user", text: "hello", createdAt: 1 }] });
    h.switch();
    expect(h.closeSession).not.toHaveBeenCalled(); expect(h.update).not.toHaveBeenCalled();
    expect(h.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "ADD_CHAT",
      chat: expect.objectContaining({ id: "chat-new", agentId: "claude" }) }));
    expect(h.state.chats[0].agentId).toBe("codex");
  });
  it.each([{ running: true, queuedCount: 0 }, { running: false, queuedCount: 1 }])(
    "switches away without retiring Local work before the first transcript row (%j)", activity => {
      const h = harness(true);
      h.getCloseActivity.mockReturnValue(activity);
      h.switch();
      expect(h.closeSession).not.toHaveBeenCalled();
      expect(h.update).not.toHaveBeenCalled();
      expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "ADD_CHAT",
        chat: expect.objectContaining({ id: "chat-new", agentId: "claude" }) }));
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

  it.each([true, false])("moves the explicit child send and leaves the original execution alone (Local: %s)", local => {
    const h = harness(local, "Working child");
    Object.assign(h.chat, { parentChatId: "parent", rootChatId: "root" });
    Object.assign(h.slot, { status: "streaming", executionId: "child-execution" });
    h.getCloseActivity.mockReturnValue({ running: true, queuedCount: 1 });
    const draft = { text: "New agent prompt", attachments: [], json: null };
    h.switch("claude", draft);
    expect(h.dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "SET_CHAT_DRAFT", chatId: "chat-new", draft },
      expect.objectContaining({ type: "ADD_CHAT", chat: expect.objectContaining({
        id: "chat-new", parentChatId: "parent", rootChatId: "root",
      }) }),
      { type: "REQUEST_AUTO_SEND", chatId: "chat-new" },
    ]);
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.slot.executionId).toBe("child-execution");
  });

  it.each([
    { local: true, running: true, queuedCount: 0 },
    { local: true, running: false, queuedCount: 2 },
    { local: false, running: false, queuedCount: 0 },
  ])("puts the staged switch send on a fresh chat (%j)", async ({ local, running, queuedCount }) => {
    const h = harness(local, "Started conversation");
    h.getCloseActivity.mockReturnValue({ running, queuedCount });
    await expect(h.submit()).resolves.toBe(true);
    expect(h.loadTranscriptSnapshot).not.toHaveBeenCalled();
    expect(h.recordSwitchRow).not.toHaveBeenCalled();
    expect(h.switchedSendRef.current).toBeNull();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "SET_CHAT_DRAFT", chatId: "chat-new", draft: {
        text: "New agent prompt", attachments: [], json: { type: "doc" }, designFrame: null,
      } },
      expect.objectContaining({ type: "ADD_CHAT", chat: expect.objectContaining({ id: "chat-new", agentId: "claude" }) }),
      { type: "REQUEST_AUTO_SEND", chatId: "chat-new" },
      { type: "CLEAR_CHAT_DRAFT", chatId: h.chat.id },
    ]);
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
