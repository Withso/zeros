import type { RemoteAgentRow, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { changedChoice, type RemoteChatChoice, type RemoteChatPicks } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { confirmNewRemoteChat, NEW_CHAT_TITLE, newRemotePicks } from "../../state/remote-new-chats";
import type { ChatThread } from "../../state/store";
import type { Action } from "../../state/workspace-store";
import { fallbackChatTitle } from "../agent/chat-title";
import { agentFamily } from "../agent/model-catalog";
import { getDefaultAgentId } from "../settings/default-agent";
import { agentComes, agentReason, ownModel } from "./offered-agents";

/** The agents this person may give a chat there: those that can start now, and those whose program comes with the first message. */
export const readyAgents = (list: RemoteAgentsList | undefined): RemoteAgentRow[] => (list?.agents ?? []).filter(row => !agentReason(row));

/** The one chosen for this chat, else the person's default, else the first. One whose program is still to come only when no other can start. */
export function agentForNewChat(ready: readonly RemoteAgentRow[], chosen: string | null, preferred = getDefaultAgentId()): RemoteAgentRow | null {
  const family = preferred && agentFamily(preferred);
  const own = (rows: readonly RemoteAgentRow[]) => rows.find(row => row.provider === preferred || (family && agentFamily(row.provider) === family)) ?? rows[0];
  return ready.find(row => row.provider === chosen) ?? own(ready.filter(row => !agentComes(row))) ?? own(ready) ?? null;
}

/** What a new chat starts with: what was picked for it, and else the mode and the model that this person's new chats with that agent have. */
export function startChoice(agent: RemoteAgentRow, { modeId = agent.startModeId ?? null, modelId, effort, speed }: RemoteChatPicks): RemoteChatChoice {
  return changedChoice({ modeId, modelId: null }, modelId === undefined ? ownModel(agent) : { modelId, effort, speed });
}

/** Makes the chat on its computer, named by `title`. With one id it can be asked for again when no answer came. */
export async function createRemoteChat(id: string, agent: RemoteAgentRow, title: string | null, picks: RemoteChatPicks): Promise<void> {
  const bridge = activeRemoteHostBridge(), chat = parseRemoteScopedId(id);
  if (!bridge || !chat) throw new RemoteRefusedError("feature-off");
  const target = { kind: "workspace" as const, hostId: chat.hostId, workspaceId: chat.workspaceId };
  const change = async (operation: string, params: Record<string, unknown>) => {
    const answer = await bridge.operate(target, operation, params);
    if (!answer.ok) throw new RemoteRefusedError(answer.reason ?? "refused");
  };
  /** One that nobody picked is no reason to hold the message back: where a mode isn't allowed, as beside somebody untrusted, the chat asks. */
  const start = (picked: boolean, operation: string, params: object) => change(operation, { chatId: chat.id, ...params }).catch(error => { if (picked) throw error; });
  await change("chats.upsert", { chat: { chatId: chat.id, agentId: agent.provider, ...(title && { title }) } });
  // A message's own choice is only for that message.
  const { modeId, ...model } = startChoice(agent, picks);
  if (modeId !== null) await start(picks.modeId !== undefined, "AGENT_SET_MODE", { modeId });
  if (model.modelId !== null) await start(picks.modelId !== undefined, "AGENT_SET_MODEL", model);
  confirmNewRemoteChat(id);
}

/** A new chat's first message: its computer gets the chat, named by that message, before the message itself. */
export async function startRemoteChat({ id, title: before }: Pick<ChatThread, "id" | "title">, agent: RemoteAgentRow, text: string, dispatch: (action: Action) => void): Promise<void> {
  dispatch({ type: "UPDATE_CHAT_SETTINGS", id, updates: { agentId: agent.provider } });
  // A name the person gave it before its first message stays.
  const title = before && before !== NEW_CHAT_TITLE ? before : fallbackChatTitle(text);
  await createRemoteChat(id, agent, title, newRemotePicks(id));
  if (title) dispatch({ type: "UPDATE_CHAT_TITLE_IF", id, title, expectedTitle: before });
}
