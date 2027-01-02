import { useEffect, useState, useSyncExternalStore } from "react";
import { AGENT_PROVIDERS, type AgentProviderId } from "@zeros/protocol/agent-providers";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { parseCloudScopedId } from "@/renderer/platform/bridge/cloud-workspace-key";
import { activeRemoteHostBridge, watchRemotePrompts } from "@/renderer/platform/bridge/remote-host-bridge";
import { useWorkspaceStore } from "@/renderer/state/store";
import type { HandoverAsk } from "../../../../shared/agent-handover";
import type { HandoutCard, HandoutGoOn, HandoutPressed } from "../../../../shared/agent-handout";
import { catalogNameForModel } from "../agent/model-catalog";

/** What waits in this chat for the person: work to hand on, then whether agents may go on without them. */
export function useHandout(chatId: string): HandoutCard | HandoutGoOn | null {
  const now = () => activeRemoteHostBridge()?.handout(chatId) ?? activeRemoteHostBridge()?.goOn(chatId) ?? null;
  return useSyncExternalStore(watchRemotePrompts, now, now);
}
/** The same right now, such as after an answer that was turned down. */
export const workAsked = (chatId: string): HandoutCard | null => activeRemoteHostBridge()?.handout(chatId) ?? null;
export const pressHandout = async (askId: string, yes: boolean, always: boolean): Promise<HandoutPressed> => await activeRemoteHostBridge()?.pressHandout(askId, yes, always) ?? "again";
export const isCard = (asked: HandoutCard | HandoutGoOn): asked is HandoutCard => "draft" in asked;

/** What the computer that runs it calls a model, else Zeros' own name for exactly this ID. A short word stays as it came: which
 * model it would be there, nobody here knows. */
function modelName({ to }: HandoutCard["draft"], provider: string, id: string): string | undefined {
  const there = to.kind === "new-chat" && to.at.at === "computer" ? activeRemoteHostBridge()?.agentLists?.view(to.at.computerId)?.agents.find(row => row.provider === provider)?.models : undefined;
  return there?.find(model => model.id === id)?.name ?? catalogNameForModel(provider, id);
}

/** The same as for a chat on this Mac, with the names that this app has. */
export const handoverOf = (card: HandoutCard, chat: string | null): [HandoverAsk, (id: string) => string, (provider: string, id: string) => string | undefined] =>
  [{ ...card, mode: card.draft.from.mode, chat }, id => AGENT_PROVIDERS[id as AgentProviderId]?.name ?? id, (provider, id) => modelName(card.draft, provider, id)];

/** What this app itself knows the other chat as. One that began since it connected is only in that computer's list, which is asked once. */
export function useChatName(card: HandoutCard | null): string | null {
  const chat = card?.draft.to.kind === "chat" ? card.draft.to.chat : null, [read, setRead] = useState<{ chatId: string; title: string | null }>();
  const inCloud = useWorkspaceStore(state => chat?.at !== "cloud" ? null : state.chats.find(row => {
    const at = parseCloudScopedId(row.id);
    return at?.workspaceId === chat.workspaceId && at.id === chat.chatId;
  })?.title || null);
  const there = chat?.at === "computer" ? remoteWorkspaceKey({ hostId: chat.computerId, workspaceId: chat.workspaceId }) : null, chatId = chat?.chatId ?? "";
  const known = there && activeRemoteHostBridge()?.content(chat!.at === "computer" ? chat!.computerId : "")?.workspaces[chat!.workspaceId]?.chats.find(row => row.chatId === chatId)?.title || null;
  useEffect(() => {
    if (!there || known) return;
    let shown = true;
    void activeRemoteHostBridge()?.chats(there).then(chats => { if (shown) setRead({ chatId, title: chats.find(row => row.chatId === chatId)?.title || null }); }, () => {});
    return () => { shown = false; };
  }, [there, chatId, known]);
  return inCloud ?? known ?? (read?.chatId === chatId ? read.title : null);
}

/** Whether one of these questions waits in this chat for an answer that can be given here. */
export function useHandoutAsks(chatId: string | null | undefined): boolean {
  const now = () => {
    const bridge = activeRemoteHostBridge(), card = chatId ? bridge?.handout(chatId) : null;
    return card ? card.refused !== "app" : !!chatId && !!bridge?.goOn(chatId);
  };
  return useSyncExternalStore(watchRemotePrompts, now, now);
}
