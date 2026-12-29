import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import * as close from "../chat-close";
import { BLANK } from "../../../features/agent/sessions-store";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { isRemoteChatRow } from "../../../state/remote-destination";

// Execute the real pane gesture with a spy on the session boundary.
// No copy of archive or selection logic lives in the test.
const file = new URL("../pane-layout.tsx", import.meta.url);
const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let callback = "";
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "closeTabNow" &&
      node.initializer && ts.isCallExpression(node.initializer)) callback = node.initializer.arguments[0].getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);
expect(callback).not.toBe("");
const code = ts.transpileModule(`globalThis.closeTab = ${callback};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness(local = false, running = false, pristine = false) {
  const chat = { id: "chat-a", folder: local ? "/personal/project" :
    "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", title: pristine ? "Untitled" : "A saved chat", kind: "chat", agentName: "Codex" };
  const state = { chats: [chat], activeChatId: chat.id, chatComposerDrafts: {}, queuedEdits: {} as Record<string, object>, navigationVersion: 0, pendingAutoSend: {}, parkedTurns: {} };
  const actions: Array<{ type: string; id?: string }> = [];
  const dispatch = vi.fn((action: { type: string; id?: string }) => {
    actions.push(action);
    if (action.type === "ARCHIVE_CHAT" || action.type === "DELETE_CHAT") state.chats = state.chats.filter(row => row.id !== action.id);
    if (action.type === "UNARCHIVE_CHAT") state.chats = [chat];
  });
  let confirm!: (closed: boolean) => void;
  const wait = new Promise<boolean>(resolve => { confirm = resolve; });
  const closeSession = vi.fn(() => local ? undefined : wait);
  const spawn = vi.fn();
  const deleteUnused = vi.fn(async () => {});
  const deleteChat = vi.fn(async () => {});
  const toast = { error: vi.fn() };
  const edits: Array<{ id: string; change: unknown; options?: { busy?: boolean } }> = [];
  const context = vm.createContext({
    // The real editChat dispatches this same action synchronously, then (for a
    // chatEdits workspace) sends it to the control plane in the background.
    editChat: (send: (action: { type: string; id: string; title?: string }) => void, id: string, change: { title: string } | { archived: boolean }, options?: { busy?: boolean }) => {
      edits.push({ id, change, options });
      send("title" in change ? { type: "UPDATE_CHAT_TITLE", id, title: change.title } : { type: change.archived ? "ARCHIVE_CHAT" : "UNARCHIVE_CHAT", id });
    },
    ...close, isCloudWorkspace, isRemoteChatRow, dbDeleteChat: deleteChat, dbDeleteUnusedChat: deleteUnused, readOnly: false, EMPTY_CHATS: [],
    useWorkspaceStore: { getState: () => state },
    useSessionsStore: { getState: () => ({ sessions: { [chat.id]: { ...BLANK, status: "ready", executionId: "warm-execution",
      messages: pristine ? [] : [{ kind: "text", text: "retained" }] } } }) },
    chatsByPane: new Map([["pane", [chat]]]), getLiveChatDraft: () => null,
    ptyKill: vi.fn(), closeSession, dispatch, visibleChats: [chat],
    spawnDefaultChatForWorkspace: spawn, activeWorkspacePath: chat.folder, toast,
    sessions: { getCloseActivity: () => ({ running, queuedCount: 0 }), closeSession },
    setPaneActiveChat: vi.fn(), resolvePaneActiveChatId: () => chat.id, layout: {}, previousPaneChat: () => null,
  });
  vm.runInContext(code, context);
  return { state, chat, actions, spawn, confirm, closeSession, toast, edits, deleteUnused, deleteChat,
    close: () => (context.closeTab as (paneId: string, chat: unknown) => void)("pane", chat) };
}

describe("cloud tab close is instant", () => {
  it.each([true, false])("discards a warmed, unused chat and releases the session (Local: %s)", local => {
    const h = harness(local, false, true); h.close();
    expect(h.actions[0]).toEqual({ type: "DELETE_CHAT", id: h.chat.id });
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith(...(local ? [h.chat.id] : [h.chat.id, { reason: "idle-tab" }]));
    // Leaving the list deletes nothing, so the tab has to ask for it. Local: the engine checks again that it is unused.
    expect(h.deleteUnused.mock.calls).toEqual(local ? [[h.chat.id, false]] : []);
    expect(h.deleteChat.mock.calls).toEqual(local ? [] : [[h.chat.id]]);
  });

  it.each([[true, false], [false, false], [false, true]])("asks for no deletion when the chat was used (Local: %s, still working: %s)", (local, running) => {
    const h = harness(local, running); h.close();
    expect(h.actions[0]).toEqual({ type: "ARCHIVE_CHAT", id: h.chat.id });
    expect(h.deleteUnused).not.toHaveBeenCalled();
    expect(h.deleteChat).not.toHaveBeenCalled();
  });

  it.each([true, false])("keeps an untitled chat whose waiting message is being changed (Local: %s)", local => {
    const h = harness(local, false, true); h.state.queuedEdits = { [h.chat.id]: {} }; h.close();
    expect(h.actions[0]).toEqual({ type: "ARCHIVE_CHAT", id: h.chat.id });
  });

  it("archives an idle shared cloud chat and releases only the view at once", () => {
    const h = harness(); h.close();
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith(h.chat.id, { reason: "idle-tab" });
    expect(h.actions[0]).toEqual({ type: "ARCHIVE_CHAT", id: h.chat.id });
    expect(h.spawn).toHaveBeenCalledOnce();
  });

  it("archives rather than discards a pristine-looking chat that was working", () => {
    const h = harness(false, true, true); h.close();
    expect(h.actions[0]).toEqual({ type: "ARCHIVE_CHAT", id: h.chat.id });
  });

  it("uses the busy archive path for a working cloud chat without retiring its route", () => {
    const h = harness(false, true); h.close();
    expect(h.actions[0]).toEqual({ type: "ARCHIVE_CHAT", id: h.chat.id });
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.edits).toEqual([{ id: h.chat.id, change: { archived: true }, options: { busy: true } }]);
    const idle = harness(); idle.close();
    expect(idle.edits).toEqual([{ id: idle.chat.id, change: { archived: true }, options: { busy: false } }]);
  });

  it("keeps Local close and archive synchronous", () => {
    const h = harness(true); h.close();
    expect(h.closeSession).toHaveBeenCalledExactlyOnceWith(h.chat.id);
    expect(h.actions[0]).toEqual({ type: "ARCHIVE_CHAT", id: h.chat.id });
    expect(h.spawn).toHaveBeenCalledOnce();
  });
});
