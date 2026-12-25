import type { RemoteAgentRow, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import type { RemoteChatChoice } from "../../platform/bridge/remote-chat-queues";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { confirmNewRemoteChat, NEW_CHAT_TITLE, newRemoteChoice } from "../../state/remote-new-chats";
import type { ChatThread } from "../../state/store";
import type { Action } from "../../state/workspace-store";
import { fallbackChatTitle } from "../agent/chat-title";
import { agentFamily } from "../agent/model-catalog";
import { getDefaultAgentId } from "../settings/default-agent";

/** The agents that can work there now: signed in, and this person may run them. */
export const readyAgents = (list: RemoteAgentsList | undefined): RemoteAgentRow[] => (list?.agents ?? []).filter(row =>
  row.allowed && row.runtime?.supported && !row.unavailable.length && (row.signIn === "signed-in" || row.signIn === "configured"));

/** The one chosen for this chat, else the person's default, else the first. */
export function agentForNewChat(ready: readonly RemoteAgentRow[], chosen: string | null, preferred = getDefaultAgentId()): RemoteAgentRow | null {
  const family = preferred && agentFamily(preferred);
  return ready.find(row => row.provider === chosen) ?? ready.find(row => row.provider === preferred || (family && agentFamily(row.provider) === family)) ?? ready[0] ?? null;
}

/** Makes the chat on its computer, named by `title`. With one id it can be asked for again when no answer came. */
export async function createRemoteChat(id: string, agentId: string, title: string | null, { modeId, modelId }: RemoteChatChoice): Promise<void> {
  const bridge = activeRemoteHostBridge(), chat = parseRemoteScopedId(id);
  if (!bridge || !chat) throw new RemoteRefusedError("feature-off");
  const target = { kind: "workspace" as const, hostId: chat.hostId, workspaceId: chat.workspaceId };
  const change = async (operation: string, params: Record<string, unknown>) => {
    const answer = await bridge.operate(target, operation, params);
    if (!answer.ok) throw new RemoteRefusedError(answer.reason ?? "refused");
  };
  await change("chats.upsert", { chat: { chatId: chat.id, agentId, ...(title && { title }) } });
  // A message's own choice is only for that message.
  if (modeId !== null) await change("AGENT_SET_MODE", { chatId: chat.id, modeId });
  if (modelId !== null) await change("AGENT_SET_MODEL", { chatId: chat.id, modelId });
  confirmNewRemoteChat(id);
}

/** A new chat's first message: its computer gets the chat, named by that message, before the message itself. */
export async function startRemoteChat({ id, title: before }: Pick<ChatThread, "id" | "title">, provider: string, text: string, dispatch: (action: Action) => void): Promise<void> {
  dispatch({ type: "UPDATE_CHAT_SETTINGS", id, updates: { agentId: provider } });
  // A name the person gave it before its first message stays.
  const title = before && before !== NEW_CHAT_TITLE ? before : fallbackChatTitle(text);
  await createRemoteChat(id, provider, title, newRemoteChoice(id));
  if (title) dispatch({ type: "UPDATE_CHAT_TITLE_IF", id, title, expectedTitle: before });
}
