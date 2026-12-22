import { useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey, remoteScopedId } from "@zeros/protocol/remote-host";
import type { ChatThread } from "./store";

/** Chats started in this window that their computer doesn't have: it gets one with its first message, so opening a workspace writes nothing there. */
const started = new Set<string>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function newRemoteChat(folder: string): ChatThread {
  const target = parseRemoteWorkspaceKey(folder);
  if (!target) throw new Error("Not a workspace on another computer");
  const id = remoteScopedId(target, crypto.randomUUID()), now = Date.now();
  started.add(id);
  return { id, folder, agentId: null, agentName: null, model: null, effort: "medium", permissionMode: "auto", title: "Untitled", createdAt: now, updatedAt: now };
}

export const isNewRemoteChat = (id: string) => started.has(id);
export const useIsNewRemoteChat = (id: string) => useSyncExternalStore(subscribe, () => started.has(id), () => false);

/** Its computer has it now. */
export function confirmNewRemoteChat(id: string): void {
  if (started.delete(id)) for (const listener of [...listeners]) listener();
}
