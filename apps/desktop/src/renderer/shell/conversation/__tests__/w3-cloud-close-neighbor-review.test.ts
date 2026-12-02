import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as closeHelpers from "../chat-close";
import { BLANK } from "../../../features/agent/sessions-store";
import { useWorkspaceStore, type Action } from "../../../state/workspace-store";
import { openSession } from "../../../state/open-session";
import { buildSessionTree } from "../../../state/session-tree";
import type { ChatThread } from "../../../state/store";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { previousPaneChat, recordPaneChat, resetPaneChatHistoryForTests } from "../pane-chat-history";

// Pair the real tab-close callback with the real reducer/navigation epoch.
// Hold only the session-close acknowledgement so sibling edits can interleave.
const file = new URL("../pane-layout.tsx", import.meta.url);
const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && ["closeTabNow", "handleCloseTab"].includes(node.name.getText(ast)) &&
      node.initializer && ts.isCallExpression(node.initializer)) callbacks.set(node.name.getText(ast), node.initializer.arguments[0].getText(ast));
  ts.forEachChild(node, visit);
}
visit(ast);
expect(callbacks.size).toBe(2);
const code = ts.transpileModule([...callbacks].map(([name, body]) => `globalThis.${name} = ${body};`).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
beforeEach(() => {
  vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => {}, addEventListener: () => {} });
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  });
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  resetPaneChatHistoryForTests();
});
afterEach(() => {
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function harness(folder = cloud, activity = { running: false, queuedCount: 0 }, child = false) {
  const makeChat = (id: string, updatedAt: number): ChatThread => ({
    id, folder, title: id, createdAt: 10, updatedAt, agentId: "codex", agentName: "Codex",
    model: null, effort: "high", permissionMode: "auto",
  });
  const a = makeChat("closing-a", 100), b = makeChat("neighbor-b", 80), c = makeChat("survivor-c", 60);
  if (child) Object.assign(a, { parentChatId: b.id, rootChatId: b.id });
  const chats = [a, b, c];
  useWorkspaceStore.setState({ chats, activeChatId: a.id, activePage: "workspace", lastWorkspaceFolder: folder,
    newAgentFolder: null, navigationVersion: 0 });
  const dispatchActual = useWorkspaceStore.getState().dispatch;
  const dispatch = vi.fn((action: Action) => dispatchActual(action));
  let confirm!: (ok: boolean) => void;
  const waiting = new Promise<boolean>(resolve => { confirm = resolve; });
  const closeSession = vi.fn(() => folder.startsWith("cloud://") ? waiting : undefined);
  const spawn = vi.fn();
  const setPendingChatClose = vi.fn();
  const context = vm.createContext({
    // The real editChat dispatches this same action synchronously, then (for a
    // chatEdits workspace) sends it to the control plane in the background.
    editChat: (send: (action: { type: string; id: string; title?: string }) => void, id: string, change: { title: string } | { archived: boolean }) =>
      send("title" in change ? { type: "UPDATE_CHAT_TITLE", id, title: change.title } : { type: change.archived ? "ARCHIVE_CHAT" : "UNARCHIVE_CHAT", id }),
    ...closeHelpers, isCloudWorkspace, readOnly: false, EMPTY_CHATS: [], useWorkspaceStore,
    useSessionsStore: { getState: () => ({ sessions: { [a.id]: { ...BLANK,
      messages: [{ kind: "text", role: "user", text: "saved history", id: "message-a", createdAt: 1 }] } } }) },
    chatsByPane: new Map([["pane", chats]]), visibleChats: chats, getLiveChatDraft: () => null,
    ptyKill: vi.fn(), closeSession, dispatch, spawnDefaultChatForWorkspace: spawn,
    sessions: { getCloseActivity: () => activity, closeSession }, setPendingChatClose, toast: { error: vi.fn() }, activeWorkspacePath: folder, setPaneActiveChat: vi.fn(),
    resolvePaneActiveChatId: () => a.id, layout: {}, previousPaneChat,
  });
  vm.runInContext(code, context);
  return { a, b, c, dispatch, spawn, confirm, closeSession, setPendingChatClose,
    close: () => (context.handleCloseTab as (pane: string, chat: ChatThread) => void)("pane", a),
    state: useWorkspaceStore.getState };
}

describe("cloud close selects the pane neighbor at once, like Local", () => {
  it.each([cloud, "/personal/project", "/organization/project"])("archives and selects the live neighbor synchronously at %s", folder => {
    const h = harness(folder); h.close();
    expect(h.state().chats.find(row => row.id === h.a.id)?.archived).toBe(true);
    expect(h.state().activeChatId).toBe(h.b.id);
  });

  it.each([cloud, "/personal/project", "/organization/project"])("returns to the chat viewed before the closing one at %s", folder => {
    for (const id of ["survivor-c", "closing-a"]) recordPaneChat(folder, "pane", id);
    const h = harness(folder); h.close();
    expect(h.state().activeChatId).toBe(h.c.id);
  });

  it("keeps a newer explicit selection made after an instant cloud close", () => {
    const h = harness(); h.close(); h.state().dispatch({ type: "SET_ACTIVE_CHAT", id: h.c.id });
    h.confirm(true);
    expect(h.state().activeChatId).toBe(h.c.id);
  });

  it("preserves a first-send intent across close and reopen until explicit deletion", () => {
    const h = harness("/personal/project");
    h.dispatch({ type: "REQUEST_AUTO_SEND", chatId: h.a.id });
    const armedAt = h.state().pendingAutoSend[h.a.id];
    expect(armedAt).toBeDefined();
    h.close();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.state().pendingAutoSend[h.a.id]).toBe(armedAt);
    openSession(h.dispatch, h.a.id);
    expect(h.state().pendingAutoSend[h.a.id]).toBe(armedAt);
    h.dispatch({ type: "DELETE_CHAT", id: h.a.id });
    expect(h.state().pendingAutoSend[h.a.id]).toBeUndefined();
  });

  it.each([
    ["Local Personal parent", "/personal/project", true, 1, false],
    ["organization Local child", "/organization/project", false, 2, true],
    ["organization Cloud parent", cloud, true, 1, false],
    ["organization Cloud child", cloud, true, 0, true],
  ] as const)("hides and reopens a working or queued %s from Sessions", (_case, folder, running, queuedCount, child) => {
    const h = harness(folder, { running, queuedCount }, child);
    h.close();
    expect(h.setPendingChatClose).not.toHaveBeenCalled();
    expect(h.closeSession).not.toHaveBeenCalled();
    expect(h.state().activeChatId).toBe(h.b.id);
    const hidden = buildSessionTree(h.state().chats, folder, { includeArchived: true }).byId.get(h.a.id)?.chat;
    expect(hidden).toMatchObject({ id: h.a.id, archived: true });
    openSession(h.dispatch, hidden!.id);
    expect(h.state().activeChatId).toBe(h.a.id);
    expect(h.state().chats.find(row => row.id === h.a.id)?.archived).toBe(false);
  });
});
