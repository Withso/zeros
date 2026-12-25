import { useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey, remoteScopedId } from "@zeros/protocol/remote-host";
import { changedChoice, type RemoteChatChoice, type RemoteChoiceChange } from "../platform/bridge/remote-chat-queues";
import type { ChatThread } from "./store";

export const NEW_CHAT_TITLE = "Untitled";
/** Chats started in this window that their computer doesn't have: it gets one with its first message, so opening a workspace writes nothing there. */
const started = new Set<string>();
const listeners = new Set<() => void>();
const DEFAULTS: RemoteChatChoice = { modeId: null, modelId: null };
/** What was chosen for its first message, whoever sends it: the message box or Commit. */
const choices = new Map<string, RemoteChatChoice>();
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

export const isNewRemoteChat = (id: string) => started.has(id);
export const useIsNewRemoteChat = (id: string) => useSyncExternalStore(subscribe, () => started.has(id), () => false);

export const newRemoteChoice = (id: string) => choices.get(id) ?? DEFAULTS;
export const useNewRemoteChoice = (id: string) => useSyncExternalStore(subscribe, () => newRemoteChoice(id), () => DEFAULTS);
/** Another agent starts from its own defaults. */
export function chooseForNewRemoteChat(id: string, change: RemoteChoiceChange | null): void {
  choices.set(id, change ? changedChoice(newRemoteChoice(id), change) : DEFAULTS);
  changed();
}

/** Its computer has it now. */
export function confirmNewRemoteChat(id: string): void {
  choices.delete(id);
  if (started.delete(id)) changed();
}
