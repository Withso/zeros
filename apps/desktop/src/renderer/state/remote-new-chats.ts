import { useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey, remoteScopedId } from "@zeros/protocol/remote-host";
import { type RemoteChatPicks, type RemoteChoiceChange, withPick } from "../platform/bridge/remote-chat-queues";
import type { ChatThread } from "./store";

export const NEW_CHAT_TITLE = "Untitled";
/** Chats started in this window that their computer doesn't have: it gets one with its first message, so opening a workspace writes nothing there. */
const started = new Set<string>();
const listeners = new Set<() => void>();
const NONE: RemoteChatPicks = {};
/** What was picked for its first message, whoever sends it: the message box or Commit. */
const picks = new Map<string, RemoteChatPicks>();
const changed = () => { for (const listener of [...listeners]) listener(); };

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function newRemoteChat(folder: string): ChatThread {
  const target = parseRemoteWorkspaceKey(folder);
  if (!target) throw new Error("Not a workspace on another computer");
  const id = remoteScopedId(target, crypto.randomUUID()), now = Date.now();
  started.add(id);
  return { id, folder, agentId: null, agentName: null, model: null, effort: "medium", permissionMode: "auto", title: NEW_CHAT_TITLE, createdAt: now, updatedAt: now };
}

/** One that a start of the app brought back. */
export function restoreNewRemoteChat(id: string, picked: RemoteChatPicks): void {
  started.add(id);
  picks.set(id, picked);
}

export const onNewRemoteChatsChange = subscribe;
export const isNewRemoteChat = (id: string) => started.has(id);
export const useIsNewRemoteChat = (id: string) => useSyncExternalStore(subscribe, () => started.has(id), () => false);

export const newRemotePicks = (id: string) => picks.get(id) ?? NONE;
export const useNewRemotePicks = (id: string) => useSyncExternalStore(subscribe, () => newRemotePicks(id), () => NONE);
/** Another agent starts from its own defaults. */
export function chooseForNewRemoteChat(id: string, change: RemoteChoiceChange | null): void {
  picks.set(id, change ? withPick(newRemotePicks(id), change) : NONE);
  changed();
}

/** Its computer has it now. */
export function confirmNewRemoteChat(id: string): void {
  picks.delete(id);
  if (started.delete(id)) changed();
}
