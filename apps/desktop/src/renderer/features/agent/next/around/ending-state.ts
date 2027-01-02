import { Check } from "lucide-react";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import type { CloudV2PromptState } from "@zeros/protocol/cloud-v2-prompts";
import { classifyRpcError, type AgentFailure } from "../../../../platform/bridge/failure";
import type { RemoteHostNotice } from "../../../../platform/bridge/remote-transcripts";
import type { TurnInfo } from "../../../../platform/turns";
import { readParkedCloudPlan } from "../../cloud-plan-review";
import type { CloudTurnEnding, CloudTurnStopCause } from "../../cloud-turn-presentation";
import { isProviderWorkEvent, openCodeCommandCompletionLabel } from "../../transcript-notices";
import { latestTerminalNotice, turnFailureForCard, turnFailureRecovered, type TurnFailure } from "../../turn-failure";
import { contextFullEnding, isInterruptedTurn } from "../../turn-footer";
import type { AgentMessage } from "../../use-agent-session";
import { endWords, failureWords, stopWords, tooLong, type FailureContext, type FailureWords, type PastWords } from "./failure-words";
import { hostEnd, stopsForWord, type HostEnd } from "./host-notes";

/** What is known about the end of one answer. */
export interface EndingFacts {
  /** The turn: the id of the message that opened it. */
  turnId: string;
  folder: string | null | undefined;
  events: AgentMessage[];
  /** The recorded turn, as the line below the answer reads it. */
  turn: (Pick<TurnInfo, "status" | "stopReason"> & { stopCause?: CloudTurnStopCause; agentId?: string | null; usage?: unknown }) | null;
  /** Nothing came after it. */
  last: boolean;
  live: boolean;
  /** Zeros sends it again by itself right now. */
  retrying?: boolean;
  /** The chat's own failure. It belongs to the last answer. */
  failure: AgentFailure | null;
  recoveryFailure?: AgentTextMessage["recoveryFailure"];
  /** Whether the message of this turn waits for a sign-in, and how that went. */
  signIn: "sign-in" | "stopped" | "signed-in" | null;
  /** A message a Cloud workspace keeps: it can be sent again also when others came after it. */
  durablePrompt?: boolean;
  receiptState?: CloudV2PromptState;
  presentation?: CloudTurnEnding;
  fallbackStopReason?: string | null;
}
export interface Ending {
  failure: TurnFailure | null;
  /** The answer ended by itself, and can go on. */
  stop?: "max_tokens" | "budget_exhausted";
  words: (context: FailureContext) => FailureWords | PastWords;
}

/** What the agent last wrote names the limit it ran into. */
function lastWords(events: readonly AgentMessage[]): string {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.kind === "error_notice") return event.message;
    if (event.kind === "text" && event.role === "agent") return event.text;
  }
  return "";
}

/** What another computer wrote below its answer, or Codex about ending it by itself. A later answer in the same turn is newer than that. */
function closingNote(events: readonly AgentMessage[]): { end: HostEnd } | { text: string } | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.kind === "error_notice" && !event.parentToolId) {
      const end = stopsForWord(event.code, event.message);
      if (end) return { end };
    }
    if ((event as RemoteHostNotice).hostNotice) return { text: (event as RemoteHostNotice).text };
    if (isProviderWorkEvent(event)) return null;
  }
  return null;
}

/** How an answer ended, when it didn't end well. Null for a good end, and while it isn't over. */
export function readEnding(facts: EndingFacts, agent: string): Ending | null {
  const { turnId, folder, events, turn, last, live, retrying, failure, signIn, presentation, fallbackStopReason } = facts;
  if (live || retrying) return null;
  const ended = presentation ? { status: presentation.status, stopReason: presentation.stopReason ?? null, stopCause: presentation.stopCause } : turn;
  const note = closingNote(events), end = note && ("end" in note ? note.end : hostEnd(note.text));
  if (end) return { failure: null, words: (context) => endWords(end, context) };
  if (isInterruptedTurn(ended, fallbackStopReason))
    // A Cloud workspace may end the call while its plan still waits for an answer.
    return presentation?.source !== "stop" && readParkedCloudPlan(folder ?? null, events) ? null : { failure: null, words: () => stopWords("cancelled", ended?.stopCause)! };
  // They signed in and it answered since. That it once stopped for it isn't said any more.
  if (signIn === "signed-in") return null;
  const mine = last || !!facts.durablePrompt;
  const shown = (note && "text" in note ? turnFailureForCard({ events: [], turnId, fallback: classifyRpcError({ error: note.text, agentId: agent, stage: "prompt" }), provider: agent }) : null)
    ?? turnFailureForCard({ events, turnId, fallback: mine ? failure : null, provider: agent, recoveryFailure: facts.recoveryFailure, live, retrying,
    status: presentation?.status ?? facts.receiptState ?? turn?.status, stopReason: fallbackStopReason ?? turn?.stopReason })
    ?? (signIn ? { kind: "auth-required", message: "", newChatAllowed: false, remedy: "sign-in" as const, provider: agent } : null);
  const stops = [ended?.stopReason, fallbackStopReason], notice = latestTerminalNotice(events, turnId);
  if (contextFullEnding(stops, shown)) return { failure: shown, words: tooLong };
  if (shown) return { failure: shown, words: (context) => failureWords(shown, notice, context) };
  for (const stop of stops) {
    const words = stopWords(stop, undefined, stop === "blocking_limit" ? lastWords(events) : "");
    if (words) return { failure: null, words: () => words, ...(stop === "max_tokens" || stop === "budget_exhausted" ? { stop } : {}) };
  }
  if (turnFailureRecovered(events, turnId)) return null;
  const late = last && failure?.stage === "prompt" ? turnFailureForCard({ events: [], turnId: "", fallback: failure, provider: agent }) : null;
  if (late) return { failure: null, words: (context) => failureWords(late, undefined, context).past };
  if (ended?.status === "failed") return { failure: null, words: ({ name }) => ({ place: "card", agent, title: `${name} couldn’t finish`, main: { do: "again", label: "Try again" }, past: { agent, title: `${name} couldn’t finish` } }) };
  const well = (stop: string | null | undefined) => !stop || stop === "end_turn";
  const ran = agent === "opencode" && !turn?.usage && (!ended || ended.status === "completed" && well(ended.stopReason)) && well(fallbackStopReason) ? openCodeCommandCompletionLabel(events, turnId) : undefined;
  if (!ran) return null;
  const command = /\bran (\/\S+?)\.?(?:\s|$)/.exec(ran)?.[1];
  return { failure: null, words: () => ({ sign: Check, title: command ? `Ran ${command}` : "Ran the command" }) };
}
