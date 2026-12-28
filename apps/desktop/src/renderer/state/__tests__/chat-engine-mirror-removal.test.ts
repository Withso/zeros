import { describe, expect, it, vi } from "vitest";

import { ChatEngineMirror } from "../chat-engine-mirror";
import { threadToRow } from "../chat-row-wire";
import type { ChatThread } from "../store";

const chat = (id: string, folder: string, extra: Partial<ChatThread> = {}): ChatThread =>
  ({ id, folder, title: "Chat", archived: false, createdAt: 1, updatedAt: 1, agentId: "codex", ...extra }) as ChatThread;

function mirrorWith(engineRows: ChatThread[] = []) {
  const deleteChat = vi.fn(async () => {});
  const mirror = new ChatEngineMirror({
    persist: vi.fn(async () => {}), deleteChat, hasPendingEdit: () => false,
    canSyncCloud: () => true, metrics: { pushed: vi.fn() }, warn: vi.fn(),
  });
  mirror.reconcile(engineRows, { chats: engineRows.map(threadToRow), chatDeletions: [] });
  return { mirror, deleteChat };
}

describe("chat removal ownership", () => {
  it("never sends a Local delete for a removed chat a remote host owns", () => {
    const { mirror, deleteChat } = mirrorWith();
    mirror.removed(chat("chat-1", "remote://host-1/ws-1"));
    mirror.removed(chat("remote:host-1:ws-1:chat-2", "remote://host-1/ws-1"));
    mirror.removed(chat("chat-3", "/Users/me/app", { parentChatId: "remote:host-1:ws-1:chat-2" }));
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it("keeps remote ownership the engine last confirmed even if the removed row lost its folder", () => {
    const { mirror, deleteChat } = mirrorWith([chat("chat-1", "remote://host-1/ws-1")]);
    mirror.removed(chat("chat-1", ""));
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it("still deletes a removed Local chat, and never a Cloud chat that left the list", () => {
    const { mirror, deleteChat } = mirrorWith();
    const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    mirror.removed(chat("chat-1", "/Users/me/app"));
    mirror.removed(chat("chat-2", cloud));
    mirror.removed(chat("cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat-3", ""));
    expect(deleteChat.mock.calls).toEqual([["chat-1"]]);
  });
});
