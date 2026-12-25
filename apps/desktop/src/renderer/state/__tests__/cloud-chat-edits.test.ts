import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const control = vi.hoisted(() => ({
  generation: 1,
  documents: new Map<string, { capabilities: { chatEdits?: 1 } }>(),
  calls: [] as Array<{ workspaceId: string; chatId: string; change: unknown; signal?: AbortSignal }>,
  replies: [] as Array<{ resolve(value: unknown): void; reject(error: unknown): void }>,
  toasts: [] as Array<{ title: string; description?: string }>,
}));
vi.mock("../../features/team/team-store", async original => ({
  ...await original<typeof import("../../features/team/team-store")>(), getOrganizationStoreGeneration: () => control.generation,
}));
vi.mock("../cloud-workspace-catalog", async original => ({
  ...await original<typeof import("../cloud-workspace-catalog")>(),
  cloudWorkspaceDocument: (target: { organizationId: string; workspaceId: string }) => control.documents.get(`${target.organizationId}/${target.workspaceId}`),
}));
const remote = vi.hoisted(() => ({ rename: vi.fn(async (_chat: string, _title: string) => {}) }));
vi.mock("../../platform/bridge/remote-host-bridge", async original => ({
  ...await original<typeof import("../../platform/bridge/remote-host-bridge")>(), activeRemoteHostBridge: () => ({ renameChat: remote.rename }),
}));
vi.mock("../../platform/cloud-v2", async original => ({
  ...await original<typeof import("../../platform/cloud-v2")>(),
  editCloudV2Chat: (target: { workspaceId: string }, chatId: string, change: unknown, _key: string, signal?: AbortSignal) => {
    control.calls.push({ workspaceId: target.workspaceId, chatId, change, ...(signal ? { signal } : {}) });
    return new Promise((resolve, reject) => { control.replies.push({ resolve, reject }); });
  },
}));
vi.mock("../../shared/ui/primitives/elements", async original => ({
  ...await original<typeof import("../../shared/ui/primitives/elements")>(),
  toast: {
    error: (title: string, options?: { description?: string }) => { control.toasts.push({ title, description: options?.description }); },
    info: (title: string) => { control.toasts.push({ title }); },
  },
}));
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { useWorkspaceStore } from "../workspace-store";
import { editChat, hasPendingCloudChatEdit, hasPendingCloudChatReopen, onCloudChatEditFallback } from "../cloud-chat-edits";
import { ChatEngineMirror } from "../chat-engine-mirror";
import { threadToRow } from "../chat-row-wire";
import type { ChatThread } from "../store";

beforeAll(() => {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.window === "undefined") g.window = { setTimeout: () => 0, clearTimeout: () => {}, addEventListener: () => {} };
  if (typeof g.localStorage === "undefined") {
    const store = new Map<string, string>();
    g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() };
  }
});

const org = "11111111-1111-4111-8111-111111111111", ws = "22222222-2222-4222-8222-222222222222", other = "33333333-3333-4333-8333-333333333333";
const folder = (workspace: string) => `cloud://${org}/${workspace}`;
const id = (workspace: string, chat: string) => `cloud:${org}:${workspace}:${chat}`;
const chat = (chatId: string, chatFolder: string, extra: Partial<ChatThread> = {}): ChatThread =>
  ({ id: chatId, folder: chatFolder, title: "Original", archived: false, createdAt: 1, updatedAt: 1, agentId: "codex", ...extra }) as ChatThread;
const dispatch = (action: Parameters<ReturnType<typeof useWorkspaceStore.getState>["dispatch"]>[0]) => useWorkspaceStore.getState().dispatch(action);
const row = (chatId: string) => useWorkspaceStore.getState().chats.find(item => item.id === chatId)!;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const refused = (code: string, message: string) => Object.assign(new Error(message), { status: 409, code });

beforeEach(() => {
  control.generation += 1; control.calls = []; control.replies = []; control.toasts = [];
  control.documents = new Map([[`${org}/${ws}`, { capabilities: { chatEdits: 1 } }], [`${org}/${other}`, { capabilities: {} }]]);
  for (const existing of [...useWorkspaceStore.getState().chats]) dispatch({ type: "DELETE_CHAT", id: existing.id });
  for (const added of [chat(id(ws, "a"), folder(ws)), chat(id(ws, "b"), folder(ws)), chat(id(other, "c"), folder(other)), chat("local-chat", "/local/repo")])
    dispatch({ type: "ADD_CHAT", chat: added });
});

describe("a chat on another computer", () => {
  const there = "remote://44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555";
  const chatId = remoteScopedId({ hostId: "44444444-4444-4444-8444-444444444444", workspaceId: "55555555-5555-4555-8555-555555555555" }, "66666666-6666-4666-8666-666666666666");
  it("shows its new name at once, and the old one again when that computer refuses it", async () => {
    dispatch({ type: "ADD_CHAT", chat: chat(chatId, there) });
    editChat(dispatch, chatId, { title: "Login" });
    expect(row(chatId).title).toBe("Login");
    expect(remote.rename).toHaveBeenCalledExactlyOnceWith(chatId, "Login");
    await settle();
    expect([row(chatId).title, control.toasts]).toEqual(["Login", []]);
    remote.rename.mockRejectedValue(new RemoteRefusedError("capability-not-granted"));
    editChat(dispatch, chatId, { title: "Sign-in" });
    await settle();
    expect(row(chatId).title).toBe("Login");
    expect(control.toasts).toEqual([{ title: "Couldn't rename the chat", description: "You may not change names there now." }]);
    // Somebody else's name arrived before the refusal: that one stays.
    editChat(dispatch, chatId, { title: "Mine" });
    dispatch({ type: "UPDATE_CHAT_TITLE", id: chatId, title: "Theirs" });
    await settle();
    expect(row(chatId).title).toBe("Theirs");
    expect(control.calls).toEqual([]);
  });
});

describe("chat rename and archive through the control plane", () => {
  it("leaves Local chats and cloud workspaces without chatEdits on today's path", async () => {
    editChat(dispatch, "local-chat", { title: "Local rename" });
    editChat(dispatch, id(other, "c"), { archived: true });
    expect(row("local-chat").title).toBe("Local rename");
    expect(row(id(other, "c")).archived).toBe(true);
    expect(control.calls).toEqual([]);
    expect(hasPendingCloudChatEdit("local-chat") || hasPendingCloudChatEdit(id(other, "c"))).toBe(false);
  });

  it("shows a rename at once, sends the worker's chat id, and holds the row from the worker mirror until the route answers", async () => {
    editChat(dispatch, id(ws, "a"), { title: "Renamed" });
    expect(row(id(ws, "a")).title).toBe("Renamed");
    expect(control.calls).toEqual([{ workspaceId: ws, chatId: "a", change: { title: "Renamed" } }]);
    expect(hasPendingCloudChatEdit(id(ws, "a"))).toBe(true);
    expect(hasPendingCloudChatEdit(id(ws, "b"))).toBe(false);
    control.replies[0]!.resolve({ id: "a", title: "Renamed", archived: false }); await settle();
    expect(hasPendingCloudChatEdit(id(ws, "a"))).toBe(false);
    expect(row(id(ws, "a")).title).toBe("Renamed");
    expect(control.toasts).toEqual([]);
  });

  it("reverts a refused archive or unarchive with a toast", async () => {
    editChat(dispatch, id(ws, "a"), { archived: true });
    expect(row(id(ws, "a")).archived).toBe(true);
    control.replies[0]!.reject(refused("worker_update_required", "Restart the workspace to update it.")); await settle();
    expect(row(id(ws, "a")).archived).toBe(false);
    expect(control.toasts).toEqual([{ title: "Couldn't close the chat", description: "Restart the workspace to update it." }]);
    dispatch({ type: "ARCHIVE_CHAT", id: id(ws, "b") });
    editChat(dispatch, id(ws, "b"), { archived: false });
    expect(row(id(ws, "b")).archived).toBe(false);
    control.replies[1]!.reject(refused("worker_update_required", "Restart the workspace to update it.")); await settle();
    expect(row(id(ws, "b")).archived).toBe(true);
  });

  it.each([429, 503])("keeps a reopened chat open and dedupes retries after a %i", async status => {
    vi.useFakeTimers();
    try {
      const chatId = id(ws, "a");
      dispatch({ type: "ARCHIVE_CHAT", id: chatId });
      editChat(dispatch, chatId, { archived: false });
      control.replies[0]!.reject(Object.assign(new Error("Try again later"), { status, retryAfterMs: 3_000 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(row(chatId).archived).toBe(false);
      expect(hasPendingCloudChatEdit(chatId)).toBe(true);
      expect(control.toasts).toEqual([]);
      const mirror = new ChatEngineMirror({ hasPendingEdit: hasPendingCloudChatEdit, hasPendingReopen: hasPendingCloudChatReopen,
        canSyncCloud: () => true, persist: vi.fn(), deleteChat: vi.fn(), metrics: { pushed: vi.fn() }, warn: vi.fn() });
      const remote = threadToRow({ ...row(chatId), title: "Remote title", archived: true, updatedAt: row(chatId).updatedAt + 1 });
      expect(mirror.reconcile([row(chatId)], {
        chats: [remote], chatDeletions: [], confirmedCloudWorkspaces: [folder(ws)],
      }).chats)
        .toMatchObject([{ id: chatId, archived: false, title: "Remote title" }]);
      editChat(dispatch, chatId, { archived: false });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(control.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(control.calls).toHaveLength(2);
      control.replies[1]!.resolve({ id: "a", title: "Original", archived: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(row(chatId).archived).toBe(false);
      expect(hasPendingCloudChatEdit(chatId)).toBe(false);
      expect(control.toasts).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each(["repeated failures", "long Retry-After", "pending request"] as const)(
    "expires a Cloud reopen after two minutes during %s", async outage => {
      vi.useFakeTimers();
      try {
        const chatId = id(ws, "a");
        dispatch({ type: "ARCHIVE_CHAT", id: chatId });
        editChat(dispatch, chatId, { archived: false });
        const error = Object.assign(new Error("Gateway detail"), {
          status: 503, retryAfterMs: outage === "long Retry-After" ? 180_000 : 0,
        });
        let elapsed = 0;
        if (outage === "repeated failures") {
          for (const [index, delay] of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000].entries()) {
            control.replies[index]!.reject(error);
            await vi.advanceTimersByTimeAsync(delay);
            elapsed += delay;
          }
          control.replies.at(-1)!.reject(error);
        } else if (outage === "long Retry-After") {
          control.replies[0]!.reject(error);
        }
        await vi.advanceTimersByTimeAsync(119_999 - elapsed);
        expect(row(chatId).archived).toBe(false);
        expect(hasPendingCloudChatEdit(chatId)).toBe(true);
        expect(control.toasts).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(row(chatId).archived).toBe(true);
        expect(hasPendingCloudChatEdit(chatId)).toBe(false);
        expect(control.toasts).toEqual([{ title: "Couldn't reopen the chat. Try again." }]);
        expect(control.calls.at(-1)?.signal?.aborted).toBe(true);
        if (outage === "pending request") control.replies[0]!.reject(error);
        await vi.advanceTimersByTimeAsync(180_000);
        expect(control.calls).toHaveLength(outage === "repeated failures" ? 8 : 1);
        expect(control.toasts).toHaveLength(1);
      } finally { vi.useRealTimers(); }
    },
  );

  it("fences a late refusal behind a newer edit of the same chat, and keeps other chats apart", async () => {
    editChat(dispatch, id(ws, "a"), { title: "First" });
    editChat(dispatch, id(ws, "b"), { title: "Other chat" });
    editChat(dispatch, id(ws, "a"), { title: "Second" });
    control.replies[2]!.resolve({ id: "a", title: "Second", archived: false }); await settle();
    control.replies[0]!.reject(refused("session_busy", "Late.")); await settle();
    expect(row(id(ws, "a")).title).toBe("Second");
    expect(row(id(ws, "b")).title).toBe("Other chat");
    expect(control.toasts).toEqual([]);
    control.replies[1]!.reject(refused("session_busy", "Refused.")); await settle();
    expect(row(id(ws, "b")).title).toBe("Original");
  });

  it("does not revert a value the user changed again, nor after the account changed", async () => {
    editChat(dispatch, id(ws, "a"), { title: "Mine" });
    dispatch({ type: "UPDATE_CHAT_TITLE", id: id(ws, "a"), title: "Typed again locally" });
    control.replies[0]!.reject(refused("session_busy", "No.")); await settle();
    expect(row(id(ws, "a")).title).toBe("Typed again locally");
    editChat(dispatch, id(ws, "b"), { archived: true });
    control.generation = 2;
    control.replies[1]!.reject(new Error("Your account changed")); await settle();
    expect(row(id(ws, "b")).archived).toBe(true);
    expect(hasPendingCloudChatEdit(id(ws, "b"))).toBe(false);
  });

  it("closes a busy chat exactly as before: the known-working close never asks the route", async () => {
    editChat(dispatch, id(ws, "a"), { archived: true }, { busy: true });
    expect(row(id(ws, "a")).archived).toBe(true);
    expect(control.calls).toEqual([]);
    expect(hasPendingCloudChatEdit(id(ws, "a"))).toBe(false);
  });

  it.each(["known busy", "route reports busy"] as const)("hands a %s close to the mirror while a prior rename is outstanding", async mode => {
    const chatId = id(ws, "a");
    const persist = vi.fn(async () => {});
    const mirror = new ChatEngineMirror({
      hasPendingEdit: hasPendingCloudChatEdit, canSyncCloud: () => true, persist,
      deleteChat: vi.fn(), metrics: { pushed: vi.fn() }, warn: vi.fn(),
    });
    mirror.reconcile([row(chatId)], {
      chats: [threadToRow(row(chatId))], chatDeletions: [], confirmedCloudWorkspaces: [folder(ws)],
    });
    const stop = onCloudChatEditFallback(id => mirror.push([row(id)]));
    try {
      editChat(dispatch, chatId, { title: "Renamed" });
      expect(control.replies).toHaveLength(1);
      expect(hasPendingCloudChatEdit(chatId)).toBe(true);
      editChat(dispatch, chatId, { archived: true }, { busy: mode === "known busy" });
      mirror.pushAhead([row(chatId)]);
      if (mode === "route reports busy") {
        expect(persist).not.toHaveBeenCalled();
        control.replies[1]!.reject(refused("session_busy", "Stop the agent first."));
        await settle();
      } else {
        expect(control.replies).toHaveLength(1);
      }
      expect(row(chatId).archived).toBe(true);
      expect(persist).toHaveBeenCalledExactlyOnceWith(
        [expect.objectContaining({ id: chatId, archived: true })], expect.any(Map),
      );
    } finally {
      control.replies[0]!.reject(refused("worker_update_required", "Late rename refusal."));
      await settle();
      stop();
    }
    expect(persist).toHaveBeenCalledOnce();
    expect(row(chatId)).toMatchObject({ title: "Renamed", archived: true });
    expect(control.toasts).toEqual([]);
  });

  it("keeps a close the route calls busy, without a toast, and hands the row back to the worker mirror", async () => {
    const fallbacks: string[] = [];
    const stop = onCloudChatEditFallback(chatId => fallbacks.push(chatId));
    try {
      editChat(dispatch, id(ws, "a"), { archived: true });
      expect(hasPendingCloudChatEdit(id(ws, "a"))).toBe(true);
      control.replies[0]!.reject(refused("session_busy", "Stop the agent first.")); await settle();
      expect(row(id(ws, "a")).archived).toBe(true);
      expect(control.toasts).toEqual([]);
      expect(hasPendingCloudChatEdit(id(ws, "a"))).toBe(false);
      expect(fallbacks).toEqual([id(ws, "a")]);
      // A rename the route refuses as busy is still reverted: only Close had a busy path before.
      editChat(dispatch, id(ws, "b"), { title: "Busy rename" });
      control.replies[1]!.reject(refused("session_busy", "Busy.")); await settle();
      expect(row(id(ws, "b")).title).toBe("Original");
      expect(fallbacks).toEqual([id(ws, "a")]);
    } finally { stop(); }
  });
});
