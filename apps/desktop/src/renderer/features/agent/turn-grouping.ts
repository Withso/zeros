// ──────────────────────────────────────────────────────────
// turn-grouping — flat message list → turns (pure, no React)
// ──────────────────────────────────────────────────────────
//
// Every user message starts a visual prompt segment. Unstamped events follow
// the most recent segment. A mid-turn steer is a distinct segment, but points back to
// the opening prompt's provider turn so only the final segment owns its
// footer. Messages arriving before any user prompt land in a "system turn"
// with `userPrompt: null` (rare; agent warm-up).
//
// Extracted from turn-container.tsx (which imports React, the composer
// editor and the workspace store) so non-React consumers — the transcript
// formatter, unit tests — can group without dragging in the renderer tree.
// TurnContainer re-exports these, so existing importers are unaffected.
// ──────────────────────────────────────────────────────────

import type { AgentMessage, AgentTextMessage } from "./use-agent-session";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { isOpenCodeCommandCompletion } from "./transcript-notices";
import { isHarnessSwitchMessage } from "./harness-switch";
import { isLegacyEnvironmentConnection, isRoutineNativeSleep, withoutRedundantAgentTasks } from "./renderers/tool-readiness";

export interface Turn {
  /** Renderer-only identity carried by stabilizeTurns while a resident
   * segment gains or loses older events and its opening user prompt. */
  renderKey?: string;
  /** The user prompt that started this visual segment. null when the resident
   * window starts inside a turn, or for warm-up events before the first prompt. */
  userPrompt: AgentTextMessage | null;
  /** Persisted provider-turn id. Several visual segments can share this when
   *  the user steers an in-flight turn. null for a leading system segment. */
  recordedTurnId: string | null;
  /** Start time of the provider turn, retained across steer segments so the
   *  live footer timer does not restart when a steer bubble is promoted. */
  recordedStartedAt: number;
  /** Cloud summary carried by the provider turn's opening prompt, including steers. */
  recordedSummary?: AgentTextMessage["turnSummary"];
  /** True when this visual segment begins with a mid-turn steer. */
  isSteer: boolean;
  /** All non-user-prompt messages that belong to this turn,
   *  in their arrival order. Includes assistant text, thinking,
   *  tool calls, and any other AgentMessage variants. */
  events: AgentMessage[];
  /** Provider-turn history through this segment, including preceding steers.
   *  The final segment spans the whole provider turn for footer copy/duration.
   *  Earlier prefixes stay unchanged when later steers or output arrive, so
   *  usage projection and render identity survive a change of tail. */
  providerEvents: AgentMessage[];
}

/** React identity for a turn. Stabilization retains an already-mounted key;
 * new containers use the user-prompt id, or their first event without a prompt.
 * Provider ownership and checkpoint ids remain independent of this key. */
export function turnKey(turn: Turn): string {
  if (turn.renderKey) return turn.renderKey;
  if (turn.userPrompt) return `turn-${turn.userPrompt.id}`;
  if (turn.events.length > 0) return `turn-evt-${turn.events[0].id}`;
  return "turn-empty";
}

/** A durable message id names one logical transcript row. Cross-device window
 * reconciliation and mixed-version provider replay used to be able to surface
 * the same row twice, sometimes with an updated payload on the later copy.
 * Keep its original transcript position, adopt the newest payload, and retain
 * reference equality for the overwhelmingly common already-valid list. */
function uniqueDurableMessages(messages: AgentMessage[]): AgentMessage[] {
  const latestById = new Map<string, AgentMessage>();
  let hasDuplicate = false;
  for (const message of messages) {
    if (latestById.has(message.id)) hasDuplicate = true;
    latestById.set(message.id, message);
  }
  if (!hasDuplicate) return messages;
  const emitted = new Set<string>();
  const unique: AgentMessage[] = [];
  for (const message of messages) {
    if (emitted.has(message.id)) continue;
    emitted.add(message.id);
    unique.push(latestById.get(message.id)!);
  }
  return unique;
}

function recordedMetadata(current: Turn | null, prompt: Pick<AgentTextMessage, "createdAt" | "steeredTurnId" | "turnSummary">): Pick<Turn, "recordedStartedAt" | "recordedSummary"> {
  const providerTurn = prompt.steeredTurnId && current?.recordedTurnId === prompt.steeredTurnId ? current : null;
  const summary = providerTurn ? providerTurn.recordedSummary : prompt.turnSummary;
  return { recordedStartedAt: providerTurn?.recordedStartedAt ?? prompt.createdAt,
    ...(summary ? { recordedSummary: summary } : {}) };
}

export function groupMessagesIntoTurns(messages: AgentMessage[], { includeQuiet = false } = {}): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | null = null;
  const moved = new Set<AgentMessage>();
  let outOfOrder: Map<string, AgentMessage[]> | undefined;
  for (const m of withoutRedundantAgentTasks(uniqueDurableMessages(messages))) {
    if (m.kind === "tool" && isLegacyEnvironmentConnection(m)) continue;
    if (!includeQuiet && isQuietTranscriptNotice(m) && !isOpenCodeCommandCompletion(m)) continue;
    if (m.kind === "text" && m.resumeBoundary) {
      // Session-continuity notices are invisible by design (2026-07-06 user
      // spec: no resume/continuation UI, ever). Newer sessions no longer
      // emit them; this skip hides the ones persisted by older builds.
      continue;
    }
    if (m.kind === "unknown" && m.userTurn) {
      const { steeredTurnId } = m.userTurn;
      const metadata = recordedMetadata(current, { steeredTurnId, createdAt: m.createdAt });
      const switches: AgentMessage[] = current ? takeTrailingSwitches(current.events, moved) : [];
      if (current && !isEmptyTurn(current) && !isSleepOnlySystemTurn(current)) turns.push(current);
      const events: AgentMessage[] = [m, ...switches];
      current = {
        userPrompt: null,
        recordedTurnId: steeredTurnId ?? m.id,
        ...metadata,
        isSteer: steeredTurnId != null,
        events,
        providerEvents: events,
      };
    } else if (m.kind === "text" && m.role === "user") {
      const steeredTurnId = m.steeredTurnId;
      if (m.localNote && steeredTurnId && current?.recordedTurnId === steeredTurnId) {
        current.events.push(m);
        continue;
      }
      const metadata = recordedMetadata(current, m);
      // A switch applied with this message is recorded just before it. Show it
      // in this turn, after the previous turn's footer, with its first work.
      const switches = current && !m.localNote ? takeTrailingSwitches(current.events, moved) : [];
      if (current && !isEmptyTurn(current) && !isSleepOnlySystemTurn(current)) turns.push(current);
      const events: AgentMessage[] = m.localNote ? [m] : switches;
      current = {
        userPrompt: m.localNote ? null : m,
        recordedTurnId: steeredTurnId ?? m.id,
        ...metadata,
        isSteer: steeredTurnId != null,
        events,
        providerEvents: events,
      };
    } else {
      if (m.turnId && m.turnId !== current?.recordedTurnId) {
        outOfOrder ??= new Map();
        const events = outOfOrder.get(m.turnId);
        if (events) events.push(m);
        else outOfOrder.set(m.turnId, [m]);
        continue;
      }
      if (!current) {
        // Leading event before any user prompt — rare
        const events: AgentMessage[] = [];
        current = {
          userPrompt: null,
          recordedTurnId: null,
          recordedStartedAt: m.createdAt,
          isSteer: false,
          events,
          providerEvents: events,
        };
      }
      current.events.push(m);
    }
  }
  if (current && !isSleepOnlySystemTurn(current)) turns.push(current);
  if (outOfOrder) {
    // A provider may resume after the next prompt, or after its opening row
    // left the resident window. Keep it with the last segment of its own turn.
    const byTurn = new Map(turns.map(turn => [turn.recordedTurnId, turn]));
    const leading: Turn[] = [];
    for (const [turnId, events] of outOfOrder) {
      const owner = byTurn.get(turnId);
      if (owner) owner.events.push(...events);
      else leading.push({ userPrompt: null, recordedTurnId: turnId, recordedStartedAt: events[0].createdAt,
        isSteer: false, events, providerEvents: events });
    }
    turns.unshift(...leading);
  }
  for (let index = 1; index < turns.length; index += 1) {
    if (isProviderTurnTail(turns, index - 1)) continue;
    const preceding = turns[index - 1].providerEvents;
    const events = turns[index].events;
    turns[index].providerEvents = events.length > 0
      ? [...preceding, ...events]
      : preceding;
  }
  return turns;
}

/** A switch moves once: a prompt that stopped before any output must not hand
 * its own switch on to the next prompt. */
function takeTrailingSwitches(events: AgentMessage[], moved: Set<AgentMessage>): AgentMessage[] {
  let start = events.length;
  while (start > 0 && isHarnessSwitchMessage(events[start - 1]) && !moved.has(events[start - 1])) start -= 1;
  const taken = start < events.length ? events.splice(start) : [];
  for (const event of taken) moved.add(event);
  return taken;
}

function isEmptyTurn(turn: Turn): boolean {
  return !turn.userPrompt && turn.events.length === 0;
}

/** Keep sleeps in owned turns for duration/identity, but don't manufacture an
 * empty system turn from a window containing only routine wait bookkeeping. */
function isSleepOnlySystemTurn(turn: Turn): boolean {
  return !turn.userPrompt && turn.events.every((event) =>
    event.kind === "tool" && isRoutineNativeSleep(event));
}

/** True only for the last visual segment belonging to a provider turn. The
 *  footer is authoritative provider state, so a steered turn renders it once
 *  after the final segment instead of once per user bubble. */
export function isProviderTurnTail(
  turns: readonly Turn[],
  index: number,
): boolean {
  const turnId = turns[index]?.recordedTurnId;
  return turnId == null || turns[index + 1]?.recordedTurnId !== turnId;
}

/** True for every visual prompt segment that belongs to the provider turn at
 * the tail of the transcript. A steer adds a new user bubble without starting
 * a new provider turn, so the earlier segment must remain live/expanded until
 * that shared turn settles. For the rare id-less system turn, only the visual
 * tail qualifies; two unrelated null owners must never merge. */
export function isTailProviderTurnSegment(
  turns: readonly Turn[],
  index: number,
): boolean {
  const tailIndex = turns.length - 1;
  if (index < 0 || index > tailIndex) return false;
  if (index === tailIndex) return true;
  const tailTurnId = turns[tailIndex]?.recordedTurnId;
  return tailTurnId != null && turns[index]?.recordedTurnId === tailTurnId;
}

/** Best-effort mixed-version fallback when an older engine acknowledges a
 *  steer without returning its provider turn id. Follow any prior steer back
 *  to its opening prompt so repeated steers keep one owner. */
export function activeProviderTurnId(
  messages: readonly AgentMessage[],
  excludedMessageId?: string,
): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message.kind !== "text" ||
      message.role !== "user" ||
      message.queued ||
      message.id === excludedMessageId
    ) {
      continue;
    }
    return message.steeredTurnId ?? message.id;
  }
  return undefined;
}
