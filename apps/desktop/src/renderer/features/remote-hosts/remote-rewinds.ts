import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { remoteUnavailableError } from "../../platform/bridge/remote-unavailable";
import type { RewindRights } from "../../platform/bridge/remote-rewinds";
import type { RemotePrompt } from "../../platform/bridge/remote-transcripts";
import { useIsNewRemoteChat } from "../../state/remote-new-chats";

/** The messages from which this person may go on anew: every message from there on is theirs, or the workspace is. */
export function rewindableMessages(messages: readonly AgentMessage[], { accountId, deviceId, owner }: RewindRights): string[] {
  const ids: string[] = [];
  for (let at = messages.length - 1; at >= 0; at -= 1) {
    const message = messages[at]!;
    if (message.kind !== "text" || message.role !== "user") continue;
    const { sender, steeredTurnId } = message as RemotePrompt;
    if (!owner && !(sender && (sender.accountId === null ? sender.controllerId === deviceId : sender.accountId === accountId))) break;
    // One that joined a running turn is part of it.
    if (!steeredTurnId) ids.push(message.id);
  }
  return ids;
}

/** Null where a chat isn't on another computer, or that one can't take anything back for this person now. */
export function useRemoteRewinds(chatId: string | undefined, messages: readonly AgentMessage[], active: boolean): ReadonlySet<string> | null {
  const remote = useMemo(() => chatId ? !!parseRemoteScopedId(chatId) : false, [chatId]), isNew = useIsNewRemoteChat(chatId ?? "");
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const connected = useSyncExternalStore(onRemoteRouterChange, () => remote && !isNew && !!bridge?.connected(chatId), () => false);
  const [asked, setAsked] = useState<{ chatId: string; rights: RewindRights | null } | null>(null);
  useEffect(() => {
    if (!connected || !active || !bridge || !chatId) return;
    let current = true;
    bridge.rewindRights(chatId).then(rights => { if (current) setAsked({ chatId, rights }); }, () => {});
    return () => { current = false; };
  }, [active, bridge, chatId, connected]);
  const rights = connected && asked?.chatId === chatId ? asked?.rights : null, last = useRef<ReadonlySet<string> | null>(null);
  return useMemo(() => {
    if (!rights) return last.current = null;
    const ids = rewindableMessages(messages, rights), before = last.current;
    // The same one while an answer grows, so no settled turn is drawn again.
    return before && before.size === ids.length && ids.every(id => before.has(id)) ? before : last.current = new Set(ids);
  }, [messages, rights]);
}

/** Sends these words in the place of a sent message, and everything after it. */
export async function resendRemoteMessage(chatId: string, messageId: string, text: string): Promise<void> {
  const bridge = activeRemoteHostBridge();
  if (!bridge) throw remoteUnavailableError();
  await bridge.rewind(chatId, messageId, text);
}
