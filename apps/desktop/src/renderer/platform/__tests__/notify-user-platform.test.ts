import { beforeEach, describe, expect, it, vi } from "vitest";

const ws = "11111111-1111-4111-8111-111111111111", org = "22222222-2222-4222-8222-222222222222";
const state = vi.hoisted(() => ({ invokes: [] as Array<{ cmd: string; args?: unknown }>, listeners: new Map<string, (value: unknown) => void>(),
  docs: [] as Array<{ id: string; organizationId: string; number?: number }>, refreshed: 0, toasts: [] as string[], pendingOpen: null as unknown, open: vi.fn() }));
vi.mock("../runtime", async original => ({ ...await original<typeof import("../runtime")>(), isElectron: () => true,
  nativeInvoke: async (cmd: string, args?: unknown) => { state.invokes.push({ cmd, args }); return cmd === "notify_user_take_open" ? state.pendingOpen : true; },
  nativeListen: async (name: string, listener: (value: unknown) => void) => { state.listeners.set(name, listener); return () => { state.listeners.delete(name); }; } }));
vi.mock("../../state/cloud-workspace-catalog", () => ({
  cloudWorkspaceDocumentById: (id: string) => state.docs.find(doc => doc.id === id),
  refreshCloudWorkspaceCatalog: async () => { state.refreshed++; },
}));
vi.mock("../../shared/ui/primitives/elements", () => ({ toast: { error: (text: string) => { state.toasts.push(text); } } }));
vi.mock("../local-links", () => ({ openLocalLink: state.open, resolveLocalLinkScheme: async () => "zeros" }));
import { chatUnread, resetChatUnreadForTests, setChatsInView } from "../../features/agent/chat-unread";
import { useSessionsStore } from "../../features/agent/sessions-store";
import { cloudScopedId } from "../bridge/cloud-workspace-key";
import { noteAttention, openNotifiedChat, startNotifyUser } from "../notify-user";

const update = { sessionUpdate: "attention", notificationId: "0f0e0d0c-0b0a-4908-8706-050403020100", kind: "review", title: "Ready for review", message: "Done." };
const scoped = (chatId: string) => cloudScopedId({ organizationId: org, workspaceId: ws }, chatId);
beforeEach(() => { state.invokes = []; state.listeners.clear(); state.docs = []; state.refreshed = 0; state.toasts = []; state.pendingOpen = null; state.open.mockClear(); resetChatUnreadForTests(); });

describe("NotifyUser in the renderer", () => {
  it("marks an attention chat unread unless on screen, and hands main the worker's ids and the agent's title only", () => {
    expect(noteAttention(scoped("chat-1"), { sessionUpdate: "turn_state" })).toBe(false);
    expect(noteAttention(scoped("chat-1"), update)).toBe(true);
    expect(chatUnread(scoped("chat-1"))).toBe(true);
    expect(state.invokes).toEqual([{ cmd: "notify_user_attention", args: { notificationId: update.notificationId, organizationId: org, workspaceId: ws, chatId: "chat-1", chatTitle: "", title: "Ready for review" } }]);
    setChatsInView([scoped("chat-2")]);
    noteAttention(scoped("chat-2"), { ...update, notificationId: "1f0e0d0c-0b0a-4908-8706-050403020100" });
    expect(chatUnread(scoped("chat-2"))).toBe(false);
  });

  it("opens the exact cloud chat by organization and workspace ID regardless of its number", async () => {
    const open = vi.fn();
    state.docs = [{ id: ws, organizationId: org, number: 7 }];
    await openNotifiedChat({ workspaceId: ws, chatId: "chat-1" }, open);
    const otherOrg = "33333333-3333-4333-8333-333333333333";
    state.docs = [{ id: ws, organizationId: otherOrg }];
    await openNotifiedChat({ workspaceId: ws, chatId: "chat-2" }, open);
    expect(open.mock.calls).toEqual([
      [{ scheme: "zeros", kind: "cloud-workspace", organizationId: org, workspaceId: ws, chatId: "chat-1" }],
      [{ scheme: "zeros", kind: "cloud-workspace", organizationId: otherOrg, workspaceId: ws, chatId: "chat-2" }],
    ]);
    state.docs = [];
    await openNotifiedChat({ workspaceId: ws, chatId: "chat-1" }, open);
    expect(state.refreshed).toBe(1);
    expect(state.toasts).toEqual(["You don't have access to that chat."]);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("sends one approval or question when a chat first needs input and sends again when it finishes", () => {
    const store = useSessionsStore.getState();
    const local = "local-notification-chat";
    store.patchSession(local, { cwd: "/repo", status: "streaming", agentId: "claude" });
    const stop = startNotifyUser();
    const permission = { permissionId: "p", request: { toolCall: {}, options: [] }, agentId: "claude" } as never;
    const question = { questionId: "q", request: { blocking: true, questions: [] }, agentId: "claude" };
    try {
      store.patchSession(local, { pendingPermission: permission });
      store.patchSession(local, { pendingQuestions: [question as never] });
      store.patchSession(local, { pendingQuestions: [{ ...question, questionId: "q2" } as never] });
      store.patchSession(local, { pendingPermission: null, pendingQuestions: [] });
      store.patchSession(local, { pendingQuestions: [{ ...question, request: { ...question.request, blocking: false } } as never] });
      store.patchSession(local, { status: "ready", lastStopReason: "end_turn" });
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
        { chatId: local, chatTitle: "", kind: "approval" },
        { chatId: local, chatTitle: "", kind: "answer" },
        { chatId: local, chatTitle: "", kind: "answer" },
        { chatId: local, chatTitle: "", kind: "finished" },
      ]);
    } finally {
      stop();
    }
  });

  it("tells main which cloud chats are on screen, marks device arrivals unread, and takes a click made while the window was closed", async () => {
    state.docs = [{ id: ws, organizationId: org, number: 7 }];
    state.pendingOpen = { workspaceId: ws, chatId: "chat-9" };
    setChatsInView([scoped("chat-1"), "/local/chat"]);
    const stop = startNotifyUser();
    expect(state.invokes[0]).toEqual({ cmd: "notify_user_view", args: { chats: [`${ws}/chat-1`, "local:/local/chat"] } });
    await vi.waitFor(() => expect(state.open).toHaveBeenCalledWith({
      scheme: "zeros", kind: "cloud-workspace", organizationId: org, workspaceId: ws, chatId: "chat-9",
    }));
    state.listeners.get("notify-user:attention")!({ workspaceId: ws, chatId: "chat-3" });
    await vi.waitFor(() => expect(chatUnread(scoped("chat-3"))).toBe(true));
    setChatsInView([]);
    expect(state.invokes.at(-1)).toEqual({ cmd: "notify_user_view", args: { chats: [] } });
    stop();
    expect(state.listeners.size).toBe(0);
  });

  it.each([["ready", "finished"], ["failed", "failed"]] as const)("notifies an attached Cloud chat's approval and %s transition with its complete address", (status, kind) => {
    const id = scoped(`chat-${status}`);
    const store = useSessionsStore.getState();
    store.patchSession(id, { cwd: "cloud://workspace", status: "streaming", agentId: "claude" });
    const stop = startNotifyUser();
    try {
      const pendingPermission = { permissionId: "p", request: {}, agentId: "claude" } as never;
      store.patchSession(id, { pendingPermission });
      store.patchSession(id, { pendingPermission: null, status, lastStopReason: "end_turn" });
      const target = { organizationId: org, workspaceId: ws, chatId: `chat-${status}`, chatTitle: "" };
      expect(state.invokes.filter(call => call.cmd === "notify_user_agent").map(call => call.args)).toEqual([
        { ...target, kind: "approval" },
        { ...target, kind },
      ]);
    } finally {
      stop();
    }
  });
});
