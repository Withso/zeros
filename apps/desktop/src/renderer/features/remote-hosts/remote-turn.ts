import { useCallback, useMemo, useSyncExternalStore } from "react";
import { isUserTurnMessage, type AgentMessage } from "@zeros/protocol/agent-messages";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge, watchRemotePrompts } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { useIsNewRemoteChat } from "../../state/remote-new-chats";

/** Whether the last turn shown of a chat on another computer still runs there. Its session in this window doesn't say.
 * `paused`: it waits for this person, or its computer is offline, so nothing may say that it works.
 * `leading` opened the turn the messages begin in the middle of. */
export function useRemoteTurn(chatId: string | undefined, messages: readonly AgentMessage[], active: boolean, leading?: AgentMessage | null): { running: boolean; paused: boolean } {
  const target = useMemo(() => chatId ? parseRemoteScopedId(chatId) : null, [chatId]), isNew = useIsNewRemoteChat(chatId ?? "");
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const queues = target && !isNew ? bridge?.queues : undefined;
  const turnId = useSyncExternalStore(
    useCallback(listener => active && queues ? queues.subscribe(chatId!, listener) : () => {}, [active, chatId, queues]),
    () => queues?.turn(chatId!) ?? null, () => null,
  );
  const asking = useSyncExternalStore(watchRemotePrompts, () => turnId !== null &&
    Object.values(bridge?.content(target!.hostId)?.prompts ?? {}).some(prompt => prompt.turnId === turnId), () => false);
  const connected = useSyncExternalStore(onRemoteRouterChange, () => turnId !== null && !!bridge?.connected(chatId), () => false);
  if (turnId === null) return { running: false, paused: false };
  // A turn can begin before its prompt is here: the one above it is over.
  const prompt: AgentMessage | null | undefined = [...messages].reverse().find(isUserTurnMessage) ?? leading;
  return { running: prompt?.turnId === turnId, paused: asking || !connected };
}
