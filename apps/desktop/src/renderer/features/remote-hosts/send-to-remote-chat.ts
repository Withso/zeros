import { workspaceWork } from "../../state/create-draft-notes";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { isNewRemoteChat, newRemotePicks } from "../../state/remote-new-chats";
import { useWorkspaceStore } from "../../state/workspace-store";
import { administersHost } from "../settings/machine-people-store";
import { agentForNewChat, readyAgents, startChoice, startRemoteChat } from "./new-remote-chat";
import { noAgentReady, sentChoice } from "./offered-agents";
import { refusalText } from "./remote-chat-words";

/** What a button of the window asks the agent, as that chat's next message on its computer. */
export async function sendToRemoteChat(chatId: string | null, folder: string, text: string, loaded: (chatId: string) => void): Promise<void> {
  const bridge = activeRemoteHostBridge(), target = chatId ? parseRemoteScopedId(chatId) : null;
  if (!chatId || !target || remoteWorkspaceKey(target) !== folder) throw new Error("Open or start a chat in this workspace first.");
  if (!bridge?.connected(folder)) throw new Error("Connect to the other computer first.");
  try {
    const { chats, dispatch } = useWorkspaceStore.getState(), chat = chats.find(({ id }) => id === chatId), { hostId } = target;
    let choice = bridge.queues.view(chatId)?.choice, its = bridge.agentLists.view(hostId)?.agents.find(({ provider }) => provider === chat?.agentId) ?? null;
    if (isNewRemoteChat(chatId)) {
      if (!chat) throw new Error("Open or start a chat in this workspace first.");
      if (!bridge.agentLists.answered(hostId)) await bridge.agentLists.refresh(hostId);
      // It gets its agent as its message box would choose it.
      const list = bridge.agentLists.view(hostId), agent = agentForNewChat(readyAgents(list), chat.agentId), host = bridge.host(hostId);
      if (!agent) throw new Error(noAgentReady(list?.agents ?? [], host?.name ?? "that computer", !host?.organizationId || administersHost(hostId)));
      [its, choice] = [agent, startChoice(agent, newRemotePicks(chatId))];
      await startRemoteChat(chat, agent, text, dispatch);
      loaded(chatId);
    }
    await bridge.queues.act(chatId, { do: "save", operationId: crypto.randomUUID(), text, ...(choice && sentChoice(its, choice)) });
    workspaceWork(folder);
  } catch (error) {
    throw error instanceof RemoteRefusedError ? new Error(refusalText(error.reason)) : error;
  }
}
