import { useCallback, useEffect, useMemo, useState } from "react";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@/renderer/platform/bridge/agent-events";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { GO_ON, GO_ON_NOT, goOnQuestion, handoverQuestion } from "../../../../shared/agent-handover";
import type { HandoutCard, HandoutGoOn } from "../../../../shared/agent-handout";
import { HandoutAsk } from "../agent/next/asks/handout-ask";
import { PermissionCard } from "../agent/permission-card";
import { twoSides } from "../agent/two-sides";
import { handoverOf, isCard, pressHandout, useChatName, useHandout } from "./handouts";

export interface HandoutAsked {
  chatId: string;
  active: boolean;
  disabledReason?: string;
  agentName?: string;
  /** Sends a text once the request is gone. */
  onSay?: (text: string) => void;
}

const ALLOW = "allow", ALWAYS = "always", DENY = "deny";

/** The words that a chat on this Mac has for the same question. */
function handoutRequest(chatId: string, card: HandoutCard, chat: string | null): RequestPermissionRequest {
  const { title, text, details, always } = handoverQuestion(...handoverOf(card, chat));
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

/** Why the computer didn't take their answer, and what helps. */
const REFUSED: Record<NonNullable<HandoutCard["refused"]>, (computer: string) => string> = {
  document: computer => `The question on ${computer} was a different one. Read it again, then answer.`,
  time: computer => `The clock on ${computer} or on this device is wrong. Correct it, then answer again.`,
  signature: computer => `${computer} couldn't confirm it was you. Try again.`,
  app: computer => `This device can't allow work on ${computer}. Answer on another one.`,
};
/** Said once for each question, however often its chat is opened. */
const said = new Set<string>();

function HandoutCards({ chatId, active, disabledReason }: HandoutAsked) {
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const asked = useHandout(chatId);
  // The next one waits until this one is settled.
  const waits = asked && !sending.has(asked.askId) ? asked : null, card = waits && isCard(waits) ? waits : null;
  const press = useCallback(async (asked: HandoutCard | HandoutGoOn, chosen: string | null) => {
    const { askId } = asked;
    setSending(current => new Set(current).add(askId));
    const pressed = await pressHandout(askId, chosen === ALLOW || chosen === ALWAYS, chosen === ALWAYS);
    if (pressed === "over") toast.info("That request is no longer waiting.", { id: `remote-answer-${askId}` });
    if (pressed === "paused") toast.error("Couldn't send your answer", { description: "Zeros has paused connections between computers. Try again later.", id: `remote-answer-${askId}` });
    if (pressed !== "again") return;
    setSending(current => new Set([...current].filter(id => id !== askId)));
    toast.error("Couldn't send your answer", { description: `${"hostId" in asked && asked.hostId !== null ? "The other computer" : "Zeros"} couldn't confirm your answer. Try again.`, id: `remote-answer-${askId}` });
  }, []);
  const refused = card?.refused && REFUSED[card.refused](card.computer), refusedId = refused && card.askId;
  useEffect(() => {
    if (!active || !refused || !refusedId || said.has(refusedId)) return;
    said.add(refusedId);
    toast.error("Your answer didn't count", { description: refused, id: `remote-answer-${refusedId}` });
  }, [active, refused, refusedId]);
  const named = useChatName(active ? card : null), request = useMemo(() => waits && (isCard(waits) ? handoutRequest(chatId, waits, named) : goOnRequest(chatId, waits)), [chatId, waits, named]);
  // A hidden chat's card would still hear the keyboard.
  if (!active || !waits || !request) return null;
  return <PermissionCard key={waits.askId} permissionId={waits.askId} request={request} disabledReason={disabledReason ?? (card?.refused === "app" ? refused : undefined)}
    onRespond={({ outcome }: RequestPermissionResponse) => void press(waits, outcome.outcome === "selected" ? outcome.optionId : null)} />;
}

/** Asks the person whether an agent in this chat may hand work to another of their computers, and whether agents may go on without
 * them, one question at a time. */
export const HandoutApproval = twoSides<HandoutAsked>(HandoutCards, HandoutAsk);
