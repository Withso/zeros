import { NOT_WAITING } from "../agent/next/around/chat-note-words";
import { sayInChat } from "../agent/next/around/chat-notes";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AGENT_PROVIDERS, type AgentProviderId } from "@zeros/protocol/agent-providers";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@/renderer/platform/bridge/agent-events";
import { parseCloudScopedId } from "@/renderer/platform/bridge/cloud-workspace-key";
import { activeRemoteHostBridge, watchRemotePrompts } from "@/renderer/platform/bridge/remote-host-bridge";
import { useWorkspaceStore } from "@/renderer/state/store";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { GO_ON, GO_ON_NOT, goOnQuestion, handoverQuestion } from "../../../../shared/agent-handover";
import type { HandoutCard, HandoutGoOn } from "../../../../shared/agent-handout";
import { catalogNameForModel } from "../agent/model-catalog";
import { PermissionCard } from "../agent/permission-card";

const ALLOW = "allow", ALWAYS = "always", DENY = "deny";

/** What the computer that runs it calls a model, else Zeros' own name for exactly this ID. A short word stays as it came: which
 * model it would be there, nobody here knows. */
function modelName({ to }: HandoutCard["draft"], provider: string, id: string): string | undefined {
  const there = to.kind === "new-chat" && to.at.at === "computer" ? activeRemoteHostBridge()?.agentLists?.view(to.at.computerId)?.agents.find(row => row.provider === provider)?.models : undefined;
  return there?.find(model => model.id === id)?.name ?? catalogNameForModel(provider, id);
}

/** The words that a chat on this Mac has for the same question. */
function handoutRequest(chatId: string, card: HandoutCard, chat: string | null): RequestPermissionRequest {
  const { title, text, details, always } = handoverQuestion({ ...card, mode: card.draft.from.mode, chat }, id => AGENT_PROVIDERS[id as AgentProviderId]?.name ?? id, (provider, id) => modelName(card.draft, provider, id));
  return {
    sessionId: chatId, nativeRequestId: card.askId, allowLocalPolicies: false, requiresExplicitApproval: true, approveOnce: true,
    title, text, contextItems: details, toolCall: { toolCallId: card.askId, title, kind: "other" },
    ...(always && { offersAlways: true }),
    options: [{ optionId: ALLOW, name: "Approve once", kind: "allow_once" }, ...(always ? [{ optionId: ALWAYS, name: always, kind: "allow_always" as const }] : []),
      { optionId: DENY, name: "No", kind: "reject_once" }],
  };
}

/** Whether agents may go on here without the person, as a chat on this Mac asks it. */
function goOnRequest(chatId: string, { askId, times }: HandoutGoOn): RequestPermissionRequest {
  const title = goOnQuestion(`${times} times`);
  return { sessionId: chatId, nativeRequestId: askId, allowLocalPolicies: false, requiresExplicitApproval: true, approveOnce: true, ownAnswers: true,
    title, toolCall: { toolCallId: askId, title, kind: "other" }, options: [{ optionId: ALLOW, name: GO_ON, kind: "allow_once" }, { optionId: DENY, name: GO_ON_NOT, kind: "reject_once" }] };
}

/** What this app itself knows the other chat as. One that began since it connected is only in that computer's list, which is asked once. */
function useChatName(card: HandoutCard | null): string | null {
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

/** Why the computer didn't take their answer, and what helps. */
const REFUSED: Record<NonNullable<HandoutCard["refused"]>, (computer: string) => string> = {
  document: computer => `The question on ${computer} was a different one. Read it again, then answer.`,
  time: computer => `The clock on ${computer} or on this device is wrong. Correct it, then answer again.`,
  signature: computer => `${computer} couldn't confirm it was you. Try again.`,
  app: computer => `This device can't allow work on ${computer}. Answer on another one.`,
};
/** Said once for each question, however often its chat is opened. */
const said = new Set<string>();

/** Whether one of these questions waits in this chat for an answer that can be given here. */
export function useHandoutAsks(chatId: string | null | undefined): boolean {
  const now = () => {
    const bridge = activeRemoteHostBridge(), card = chatId ? bridge?.handout(chatId) : null;
    return card ? card.refused !== "app" : !!chatId && !!bridge?.goOn(chatId);
  };
  return useSyncExternalStore(watchRemotePrompts, now, now);
}

/** Asks the person whether an agent in this chat may hand work to another of their computers, and whether agents may go on without
 * them, one question at a time. */
export function HandoutApproval({ chatId, active, disabledReason }: { chatId: string; active: boolean; disabledReason?: string }) {
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const now = () => activeRemoteHostBridge()?.handout(chatId) ?? activeRemoteHostBridge()?.goOn(chatId) ?? null, asked = useSyncExternalStore(watchRemotePrompts, now, now);
  // The next one waits until this one is settled.
  const waits = asked && !sending.has(asked.askId) ? asked : null, card = waits && "draft" in waits ? waits : null;
  const press = useCallback(async (asked: HandoutCard | HandoutGoOn, chosen: string | null) => {
    const { askId } = asked;
    setSending(current => new Set(current).add(askId));
    const pressed = await activeRemoteHostBridge()?.pressHandout(askId, chosen === ALLOW || chosen === ALWAYS, chosen === ALWAYS) ?? "again";
    if (pressed === "over") sayInChat(chatId, NOT_WAITING, () => toast.info("That request is no longer waiting.", { id: `remote-answer-${askId}` }));
    if (pressed === "paused") toast.error("Couldn't send your answer", { description: "Zeros has paused connections between computers. Try again later.", id: `remote-answer-${askId}` });
    if (pressed !== "again") return;
    setSending(current => new Set([...current].filter(id => id !== askId)));
    toast.error("Couldn't send your answer", { description: `${"hostId" in asked && asked.hostId !== null ? "The other computer" : "Zeros"} couldn't confirm your answer. Try again.`, id: `remote-answer-${askId}` });
  }, [chatId]);
  const refused = card?.refused && REFUSED[card.refused](card.computer), refusedId = refused && card.askId;
  useEffect(() => {
    if (!active || !refused || !refusedId || said.has(refusedId)) return;
    said.add(refusedId);
    toast.error("Your answer didn't count", { description: refused, id: `remote-answer-${refusedId}` });
  }, [active, refused, refusedId]);
  const named = useChatName(active ? card : null), request = useMemo(() => waits && ("draft" in waits ? handoutRequest(chatId, waits, named) : goOnRequest(chatId, waits)), [chatId, waits, named]);
  // A hidden chat's card would still hear the keyboard.
  if (!active || !waits || !request) return null;
  return <PermissionCard key={waits.askId} request={request} disabledReason={disabledReason ?? (card?.refused === "app" ? refused : undefined)}
    onRespond={({ outcome }: RequestPermissionResponse) => void press(waits, outcome.outcome === "selected" ? outcome.optionId : null)} />;
}
