import { parseRemoteScopedId, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { z } from "zod";
import { chatsInView } from "../agent/chat-unread";

const chatId = z.uuid();
export type VisibleRemoteChat = RemoteWorkspaceTarget & { chatId: string };

export function visibleRemoteChats(): VisibleRemoteChat[] | undefined {
  const chats: VisibleRemoteChat[] = [];
  for (const key of chatsInView()) {
    let chat;
    try { chat = parseRemoteScopedId(key); } catch { continue; }
    if (!chat || !chatId.safeParse(chat.id).success) continue;
    chats.push({ hostId: chat.hostId, workspaceId: chat.workspaceId, chatId: chat.id });
    // Fall back to full delivery if the whole selection cannot be sent.
    if (chats.length > 64) return undefined;
  }
  return chats;
}
