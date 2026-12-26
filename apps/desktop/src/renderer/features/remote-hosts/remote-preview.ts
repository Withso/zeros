import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey, remoteScopedId } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge, type RemoteChatView, type RemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import type { AgentMessage } from "../agent/use-agent-session";

type PreviewChat = Pick<RemoteChatView, "key" | "title" | "updatedAt">;
export interface RemotePreview { chat: PreviewChat | null; messages: readonly AgentMessage[] }

const NOTHING: readonly AgentMessage[] = [];
const never = () => () => {};
const newest = <T extends PreviewChat>(chats: readonly T[]): T | null => chats.reduce<T | null>((last, chat) => !last || chat.updatedAt > last.updatedAt ? chat : last, null);
const kept = (bridge: RemoteHostBridge, key: string) => bridge.rows.view().find(row => row.key === key)?.saved ?? [];

/** The chats the window knows there without asking: those its connection began with, and those this device kept. */
export function knownRemoteChats(bridge: RemoteHostBridge | null, key: string): RemoteChatView[] {
  const target = parseRemoteWorkspaceKey(key), chats = new Map<string, RemoteChatView>();
  if (!bridge || !target) return [];
  const began = bridge.content(target.hostId)?.workspaces[target.workspaceId]?.chats ?? [];
  for (const chat of [...kept(bridge, key), ...began.map(chat => ({ key: remoteScopedId(target, chat.chatId), ...chat }))])
    if (chat.updatedAt >= (chats.get(chat.key)?.updatedAt ?? 0)) chats.set(chat.key, chat);
  return [...chats.values()];
}

/**
 * The newest chat of a workspace on another computer, for as long as its
 * details are shown: read there, or what this device kept while that computer
 * is away. What it shows goes with the details, and with the access.
 */
export function useRemotePreview(key: string | null): RemotePreview {
  const bridge = useSyncExternalStore(key ? onRemoteRouterChange : never, activeRemoteHostBridge, () => null);
  // The sidebar's list is the first to know that a workspace there is no longer this person's to see.
  const watch = useCallback((listener: () => void) => {
    if (!key || !bridge) return () => {};
    const stops = [onRemoteRouterChange(listener), bridge.rows.subscribe(listener)];
    return () => { for (const stop of stops) stop(); };
  }, [key, bridge]);
  const scope = useSyncExternalStore(watch, () => key && bridge ? bridge.accessKey(key) : "", () => "");
  const [read, setRead] = useState<RemotePreview & { of: string }>();
  const of = `${key} ${scope}`;
  useEffect(() => {
    if (!key || !bridge) return;
    let shown = true, reading = false, again = false;
    const show = (next: RemotePreview) => { if (shown) setRead({ ...next, of }); };
    const once = async () => {
      const connected = bridge.connected(key), chat = newest(connected ? await bridge.chats(key) : kept(bridge, key));
      if (!chat) return show({ chat, messages: NOTHING });
      const messages = connected ? (await bridge.panelHost(key).latest(chat.chatId)).messages : await bridge.savedMessages(chat.key);
      show({ chat, messages: messages ?? NOTHING });
    };
    const load = async () => {
      again = true;
      if (reading) return;
      reading = true;
      // What was shown stays when a read fails.
      while (shown && again) { again = false; await once().catch(() => {}); }
      reading = false;
    };
    void load();
    const stop = onRemoteRouterChange(frame => {
      const { type, workspaceId, workspaceIds } = (frame ?? {}) as { type?: string; workspaceId?: string; workspaceIds?: string[] };
      if (type === "DB_CHANGED" && (workspaceId === key || workspaceIds?.includes(key))) void load();
    });
    return () => { shown = false; stop(); };
  }, [key, bridge, scope, of]);
  if (!key) return { chat: null, messages: NOTHING };
  return read?.of === of ? read : { chat: newest(knownRemoteChats(bridge, key)), messages: NOTHING };
}
