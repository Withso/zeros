import { useCallback, useSyncExternalStore } from "react";
import { parseRemoteScopedId, remoteTargetForValue, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { ComputerLink } from "@zeros/protocol/computer-link";
import { activeRemoteHostBridge } from "../../../platform/bridge/remote-host-bridge";
import { followRemoteRows } from "../../../state/use-remote-change";
import { useWorkspaceStore, type ChatThread } from "../../../state/store";
import type { LocalLinkLabel } from "./model";

export interface ComputerLinkLabel extends LocalLinkLabel {
  kind: "chat" | "workspace";
  computerName: string | null;
}

/** A chat there or its workspace, as the link names it. */
const kindOf = (link: ComputerLink) => (parseRemoteScopedId(link.destination) ? "chat" as const : "workspace" as const);
const unsubscribed = () => () => {};
const noChats: readonly Pick<ChatThread, "id" | "title" | "agentId">[] = [];

/** Only a computer's chip subscribes; every other pill passes null. Like the link itself it names what this app already lists and nothing
 * else: no computer is asked on its account, and one that no longer lets this person in shows no more than its workspaces' names. */
export function useComputerLinkLabel(link: ComputerLink | null): ComputerLinkLabel | null {
  const target = link && remoteTargetForValue(link.destination), key = target && remoteWorkspaceKey(target), hostId = target?.hostId ?? "";
  const listed = useCallback(() => activeRemoteHostBridge()?.rows.view().find(row => row.key === key) ?? null, [key]);
  const row = useSyncExternalStore(link ? followRemoteRows : unsubscribed, listed, listed);
  const chats = useWorkspaceStore(state => (link && row ? state.chats : noChats));
  if (!link) return null;
  const kind = kindOf(link), host = activeRemoteHostBridge()?.host(hostId);
  if (!row || !host) return { kind, available: false, label: "Unavailable", agentId: null, computerName: null };
  const there = { kind, available: true, computerName: host.name };
  if (kind === "workspace") return { ...there, label: row.title || row.branch || "Workspace", agentId: null };
  const chat = host.expired ? undefined : chats.find(({ id }) => id === link.destination) ?? row.saved.find(({ key }) => key === link.destination);
  return { ...there, label: chat?.title || "Chat", agentId: chat?.agentId ?? null };
}
