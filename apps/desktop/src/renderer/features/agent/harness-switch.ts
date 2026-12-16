import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
// In-place agent/model switch: the chat keeps its id while the composer's
// staged pick replaces the active agent or model.

import type { AgentToolMessage } from "./use-agent-session";
import type { TranscriptMode } from "./transcript-format";
import type { ChatEffort } from "../../state/store";
import type { ComposerInitialContent } from "./composer-editor";
import { agentFamily, displayNameForModelValue } from "./model-catalog";

export const HARNESS_SWITCH_TOOL_KIND = "harness_switch";

export interface AgentModelPick {
  agentId: string;
  agentName?: string | null;
  model: string | null;
  /** Set when the user configures a staged pick; applied with it on send. */
  configuration?: { effort: ChatEffort; fast: boolean; speed?: ChatSpeed };
}

/** The transcript the next harness is seeded with: the conversation and
 * reasoning without tool noise. */
export function harnessSwitchTranscriptMode(): TranscriptMode {
  return "handoff";
}

/** A pick that changes provider family needs a new adapter; anything else is
 * the provider's own model change. */
export function isHarnessChange(
  currentAgentId: string | null | undefined,
  nextAgentId: string,
): boolean {
  return agentFamily(currentAgentId ?? null) !== agentFamily(nextAgentId);
}

/** True when the staged pick differs from what the chat runs now. */
export function isPendingPick(
  staged: AgentModelPick | null | undefined,
  active: { agentId?: string | null; model?: string | null },
): staged is AgentModelPick {
  if (!staged) return false;
  return (
    agentFamily(staged.agentId) !== agentFamily(active.agentId ?? null) ||
    (staged.model ?? "") !== (active.model ?? "")
  );
}

export function pickLabel(pick: AgentModelPick): string {
  return (pick.model && displayNameForModelValue(pick.agentId, pick.model)) || pick.agentName || pick.agentId;
}

/** The transcript row recording a user-applied switch. */
export function buildHarnessSwitchMessage(input: {
  id: string;
  from: { agentId?: string | null; model?: string | null };
  to: AgentModelPick;
  now: number;
}): AgentToolMessage {
  const harnessChanged = isHarnessChange(input.from.agentId, input.to.agentId);
  return {
    id: input.id,
    kind: "tool",
    toolCallId: input.id,
    title: `Switched to ${pickLabel(input.to)}`,
    toolKind: HARNESS_SWITCH_TOOL_KIND,
    status: "completed",
    rawInput: {
      fromAgentId: input.from.agentId ?? null,
      fromModel: input.from.model ?? null,
      toAgentId: input.to.agentId,
      toModel: input.to.model,
      harnessChanged,
    },
    createdAt: input.now,
    updatedAt: input.now,
  };
}

export function isHarnessSwitchMessage(message: { kind: string; toolKind?: string }): boolean {
  return message.kind === "tool" && message.toolKind === HARNESS_SWITCH_TOOL_KIND;
}

/** Closing a session drops its unsent queue, so a harness change waits for it. */
export function harnessSwitchBlockedByQueue(
  harnessChanged: boolean,
  queuedCount: number,
): boolean {
  return harnessChanged && queuedCount > 0;
}

/** The composer content of every undelivered message, in order, when all of them are sends that failed and nothing
 *  is delivering them. Null while any message is queued for a live turn, in delivery or not editable, or when its
 *  content cannot be restored whole. */
export function notSentComposerContents<M extends { id: string; queuedDelivery?: string; queuedEditable?: boolean }>(input: {
  notSent: boolean;
  queuedCount: number;
  messages: readonly M[];
  content: (message: M) => (ComposerInitialContent & { prepareAdditional?: unknown }) | null | undefined;
}): ComposerInitialContent[] | null {
  if (!input.notSent || input.queuedCount === 0 || input.messages.length !== input.queuedCount) return null;
  const contents: ComposerInitialContent[] = [];
  for (const message of input.messages) {
    if (message.queuedDelivery || message.queuedEditable === false) return null;
    const content = input.content(message);
    if (!content || content.prepareAdditional) return null;
    contents.push({ json: content.json, attachments: content.attachments });
  }
  return contents;
}

/** Appends restored content after the current draft, a blank line apart, keeping every attachment. */
export function appendComposerContent(
  current: ComposerInitialContent | null,
  restored: readonly ComposerInitialContent[],
): ComposerInitialContent {
  const blocks: object[] = [];
  for (const part of current ? [current, ...restored] : restored) {
    const content = (part.json as { content?: object[] } | null)?.content ?? [];
    if (content.length === 0) continue;
    if (blocks.length > 0) blocks.push({ type: "paragraph" });
    blocks.push(...content);
  }
  return {
    json: { type: "doc", content: blocks.length > 0 ? blocks : [{ type: "paragraph" }] },
    attachments: [...(current?.attachments ?? []), ...restored.flatMap((part) => part.attachments)],
  };
}

/** Wire-text prefix that hands the previous harness's conversation to the new
 *  one inside the user's next prompt. The bubble shows only what the user typed. */
export function handoffContextPrefix(input: { fromLabel: string; text: string; complete?: boolean }): string {
  const omitted = input.complete === false
    ? "\n\nEarlier messages were omitted because the conversation exceeded the transcript read limit."
    : "";
  return `${HANDOFF_CONTEXT_OPEN} from="${input.fromLabel.replace(/"/g, "'")}">
This chat was handed over from another agent. The transcript below is the earlier conversation, for context only; it is not a new request. Answer the user message that follows it.

${input.text.trimEnd()}${omitted}
</context_handoff>

User message:
`;
}

export const HANDOFF_CONTEXT_OPEN = "<context_handoff";

export type HarnessSwitchCommit = "switched" | "stale" | "unsupported";

/** Cloud must commit the switch before a renderer settings upsert will be accepted. */
export async function commitHarnessSwitch(steps: {
  cloud: boolean;
  switchCloudAgent: () => Promise<HarnessSwitchCommit>;
  recordRow: () => Promise<void>;
  closeSession: () => Promise<unknown> | null | undefined | void;
  stillCurrent: () => boolean;
  updateSettings: () => void;
}): Promise<HarnessSwitchCommit> {
  if (steps.cloud) {
    const outcome = await steps.switchCloudAgent();
    if (outcome !== "switched") return outcome;
  }
  if (!steps.stillCurrent()) return "stale";
  const closing = steps.closeSession();
  if (closing && (await closing) === false) return "stale";
  if (closing && !steps.stillCurrent()) return "stale";
  steps.updateSettings();
  await steps.recordRow();
  return "switched";
}

export function stagedPickOnSend(state: {
  harnessChanged: boolean;
  hasDraft: boolean;
  queuedCount: number;
  running: boolean;
}): "none" | "model" | "blocked" | "hold" | "switch" {
  if (!state.hasDraft) return "none";
  if (!state.harnessChanged) return "model";
  if (harnessSwitchBlockedByQueue(true, state.queuedCount)) return "blocked";
  return state.running ? "hold" : "switch";
}

/** A send held for the running turn goes once the turn ends, unless Stop
 *  (a new cancel generation) cancelled it with the turn. */
export function heldSwitchSend(
  held: { chatId: string; generation: number | undefined } | null,
  state: { chatId: string; running: boolean; generation: number | undefined },
): "wait" | "send" | "drop" {
  if (!held || held.chatId !== state.chatId || state.running) return "wait";
  return held.generation === state.generation ? "send" : "drop";
}

/** The handoff the new harness has not received yet. `auto` is its one
 *  automatic send; later composer sends carry it until one is accepted. */
export interface PendingHandoff {
  chatId: string;
  agentId: string;
  handoff: string;
  auto: boolean;
}

export function handoffAppliesTo(
  pending: PendingHandoff | null,
  chatId: string | null | undefined,
  agentId: string | null | undefined,
): pending is PendingHandoff {
  return !!pending && pending.chatId === chatId && pending.agentId === agentId;
}
