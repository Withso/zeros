import { useCallback, useMemo, useSyncExternalStore } from "react";
import { isUserTurnMessage, type AgentMessage } from "@zeros/protocol/agent-messages";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge, watchRemotePrompts } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { useIsNewRemoteChat } from "../../state/remote-new-chats";
import type { PendingPermission } from "../agent/use-agent-session";
import { askedPlan, waitsAt } from "./remote-plan";

/** Whether the last turn shown of a chat on another computer still runs there, and waits for this person. Its session in this window says neither.
 * `offline`: that computer can't be reached, so nothing may say that it works.
 * `leading` opened the turn the messages begin in the middle of. `plan`: the step of the plan that waits for this person. */
export function useRemoteTurn(chatId: string | undefined, messages: readonly AgentMessage[], active: boolean, leading?: AgentMessage | null,
  agentId?: string | null): { running: boolean; asking: boolean; offline: boolean; plan: PendingPermission | null } {
  const target = useMemo(() => chatId ? parseRemoteScopedId(chatId) : null, [chatId]), isNew = useIsNewRemoteChat(chatId ?? "");
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const queues = target && !isNew ? bridge?.queues : undefined;
  const turnId = useSyncExternalStore(
    useCallback(listener => active && queues ? queues.subscribe(chatId!, listener) : () => {}, [active, chatId, queues]),
    () => queues?.turn(chatId!) ?? null, () => null,
  );
  const asking = useSyncExternalStore(watchRemotePrompts, () => turnId !== null &&
    (!!bridge?.handout(chatId!) || Object.values(bridge?.content(target!.hostId)?.prompts ?? {}).some(prompt => prompt.turnId === turnId)), () => false);
  const planStep = useSyncExternalStore(watchRemotePrompts, () => turnId === null ? null :
    Object.values(bridge?.content(target!.hostId)?.prompts ?? {}).map(prompt => prompt.turnId === turnId ? askedPlan(agentId, prompt, messages)?.toolCallId : undefined).find(Boolean) ?? null, () => null);
  const plan = useMemo(() => planStep === null ? null : waitsAt(chatId!, planStep), [chatId, planStep]);
  const connected = useSyncExternalStore(onRemoteRouterChange, () => turnId !== null && !!bridge?.connected(chatId), () => false);
  if (turnId === null) return { running: false, asking: false, offline: false, plan: null };
  // A turn can begin before its prompt is here: the one above it is over.
  const prompt: AgentMessage | null | undefined = [...messages].reverse().find(isUserTurnMessage) ?? leading;
  return { running: prompt?.turnId === turnId, asking, offline: !connected, plan };
}
