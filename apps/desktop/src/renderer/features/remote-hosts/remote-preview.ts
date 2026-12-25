import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge, type RemoteChatView, type RemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import type { AgentMessage } from "../agent/use-agent-session";

type PreviewChat = Pick<RemoteChatView, "title" | "updatedAt">;
export interface RemotePreview { chat: PreviewChat | null; messages: readonly AgentMessage[] }

const NOTHING: readonly AgentMessage[] = [];
const never = () => () => {};
const newest = <T extends PreviewChat>(chats: readonly T[]): T | null => chats.reduce<T | null>((last, chat) => !last || chat.updatedAt > last.updatedAt ? chat : last, null);
const kept = (bridge: RemoteHostBridge, key: string) => bridge.rows.view().find(row => row.key === key)?.saved ?? [];

/** What the window has of it without asking: the chats its connection began with, and those this device kept. */
function known(bridge: RemoteHostBridge | null, key: string): PreviewChat | null {
  const target = parseRemoteWorkspaceKey(key);
  return bridge && target && newest<PreviewChat>([...bridge.content(target.hostId)?.workspaces[target.workspaceId]?.chats ?? [], ...kept(bridge, key)]);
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
  return read?.of === of ? read : { chat: known(bridge, key), messages: NOTHING };
}
