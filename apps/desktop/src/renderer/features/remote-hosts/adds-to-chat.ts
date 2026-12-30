import { useCallback, useSyncExternalStore } from "react";
import { parseRemoteScopedId, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { ATTACHMENT_LIMITS } from "../../../../shared/remote-attachment-contract";
import { activeRemoteHostBridge, type RemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { NOT_CONNECTED } from "./remote-chat-words";
import { useTakesFiles } from "./use-takes-files";

const chatOf = (chatId: string | null) => { try { return parseRemoteScopedId(chatId); } catch { return null; } };

/** By their rights in this repository now, from where Create reads them. */
function mayRunAgents(bridge: RemoteHostBridge | null, { hostId, workspaceId }: RemoteWorkspaceTarget): boolean {
  const grant = bridge?.host(hostId)?.grant.repositories;
  const repositoryId = bridge?.rows.view().find(row => row.hostId === hostId && row.workspaceId === workspaceId)?.repository.repositoryId;
  const rights = repositoryId === undefined ? undefined : grant?.[repositoryId];
  return !rights || rights.includes("run-agent");
}
export function useMayRunAgents(bridge: RemoteHostBridge | null, target: RemoteWorkspaceTarget | null): boolean {
  return useSyncExternalStore(useCallback(listener => {
    const stops = [onRemoteRouterChange(listener), bridge?.rows.subscribe(listener)];
    return () => { for (const stop of stops) stop?.(); };
  }, [bridge]), () => !target || mayRunAgents(bridge, target), () => true);
}

/**
 * Whether what a button adds to this chat can arrive there. Chats on this Mac
 * and in Cloud take everything. On another computer nobody writes to a chat
 * without the right to, and an older one takes no files.
 */
export function useAddsToChat(chatId: string | null, as: "words" | "file", active: boolean): boolean {
  const chat = chatOf(chatId), bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const connected = useSyncExternalStore(onRemoteRouterChange, () => !!chatId && !!chat && !!bridge?.connected(chatId), () => false);
  const mayRun = useMayRunAgents(bridge, chat), takesFiles = useTakesFiles(bridge, chat?.hostId ?? "", active && connected && as === "file");
  return !chat || (!!bridge && mayRun && (as === "words" || takesFiles));
}

/** How many files one message of this chat can have. */
export const filesPerMessage = (chatId: string): number => chatOf(chatId) ? ATTACHMENT_LIMITS.perMessage : Infinity;

/** Says so where a file can't go to this chat now, because its computer isn't there. */
export function isAwayFromChat(chatId: string): boolean {
  if (!chatOf(chatId) || activeRemoteHostBridge()?.connected(chatId)) return false;
  toast.info(NOT_CONNECTED);
  return true;
}
