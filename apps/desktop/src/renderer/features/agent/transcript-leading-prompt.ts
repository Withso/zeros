import type { AgentMessage, AgentTextMessage, AgentUnknownMessage } from "@zeros/protocol/agent-messages";

export type LeadingPrompt = AgentTextMessage | (AgentUnknownMessage & {
  userTurn: NonNullable<AgentUnknownMessage["userTurn"]>;
});

// ──────────────────────────────────────────────────────────
// Leading prompt — the opening prompt of a turn the window starts inside
// ──────────────────────────────────────────────────────────
//
// A resident transcript is a contiguous tail window: `messages[0]` is the
// older-page cursor. One long autonomous turn (hours of tool calls) can be
// longer than that window, so its opening prompt sits outside it and the turn
// renders with no prompt bubble. The engine reports that opening beside the
// window and the slot keeps it here, outside `messages`, so paging cursors,
// caps and equality checks keep their meaning. It never becomes a paging
// cursor or an edit baseline. A confirmed resident window can also use it to
// revalidate an explicit retry; a provisional cache copy cannot.
// ──────────────────────────────────────────────────────────

export function isUserPromptRow(
  message: AgentMessage | null | undefined,
): message is LeadingPrompt {
  return (message?.kind === "text" && message.role === "user") ||
    (message?.kind === "unknown" && message.userTurn != null);
}

function steeredTurnId(message: LeadingPrompt): string | undefined {
  return message.kind === "text" ? message.steeredTurnId : message.userTurn.steeredTurnId;
}

function continuesTurn(message: AgentMessage | undefined, opening: LeadingPrompt): boolean {
  return !!message && message.id !== opening.id &&
    (!isUserPromptRow(message) || steeredTurnId(message) === opening.id);
}

function openingForWindow(first: AgentMessage | undefined, opening: LeadingPrompt | null | undefined): LeadingPrompt | null {
  return opening && continuesTurn(first, opening) ? opening : null;
}

/** The message list the turn grouper should see. A still-valid leading prompt
 * is prepended only while the window starts inside its turn. */
export function presentLeadingPrompt(
  messages: AgentMessage[],
  leading: LeadingPrompt | null | undefined,
): AgentMessage[] {
  if (!leading || !continuesTurn(messages[0], leading)) {
    return messages;
  }
  if (messages.some((message) => message.id === leading.id)) return messages;
  return [leading, ...messages];
}

/** The opening prompt of the turn the first kept row belongs to, after
 * `dropped` rows left the front of the window. A steer is followed back to its
 * owner; a steer whose owner is unknown still beats a headless turn. */
function leadingPromptAfterTrim(
  dropped: readonly AgentMessage[],
  previous: LeadingPrompt | null,
): LeadingPrompt | null {
  for (let index = dropped.length - 1; index >= 0; index -= 1) {
    const message = dropped[index];
    if (!isUserPromptRow(message)) continue;
    const owner = steeredTurnId(message);
    if (!owner) return message;
    for (let earlier = index - 1; earlier >= 0; earlier -= 1) {
      const candidate = dropped[earlier];
      if (isUserPromptRow(candidate) && candidate.id === owner) return candidate;
    }
    return previous?.id === owner ? previous : message;
  }
  return previous;
}

/** Newest `max` messages, retaining the opening prompt of the turn the cut
 * lands in. Returns the input reference when nothing is trimmed. */
export function capMessagesKeepingLeadingPrompt(
  messages: AgentMessage[],
  max: number,
  previous: LeadingPrompt | null | undefined,
): { messages: AgentMessage[]; leadingPrompt: LeadingPrompt | null } {
  if (messages.length <= max) {
    return {
      messages,
      leadingPrompt: openingForWindow(messages[0], previous),
    };
  }
  const kept = messages.slice(-max);
  const leadingPrompt = openingForWindow(kept[0],
    leadingPromptAfterTrim(messages.slice(0, messages.length - max), previous ?? null));
  return { messages: kept, leadingPrompt };
}

/** The leading prompt after `previousMessages` became `nextMessages`.
 *
 * - `proposed` is an explicit value from a window read; `undefined` (or the
 *   unchanged previous value) means "derive it".
 * - Same front: unchanged. Front trimmed: follow the dropped rows. Older rows
 *   prepended: retain the opening while the page stays inside its turn,
 *   including any steers it owns. Wholesale
 *   replacement without a proposal: unknown. */
export function settleLeadingPrompt(
  previousMessages: readonly AgentMessage[],
  previous: LeadingPrompt | null | undefined,
  nextMessages: readonly AgentMessage[],
  proposed: LeadingPrompt | null | undefined,
): LeadingPrompt | null {
  const first = nextMessages[0];
  if (!first) return null;
  const prior = previous ?? null;
  if (proposed !== undefined && proposed !== prior) {
    return isUserPromptRow(proposed) &&
      !nextMessages.some((message) => message.id === proposed.id)
      ? openingForWindow(first, proposed)
      : null;
  }
  if (previousMessages[0]?.id === first.id) return openingForWindow(first, prior);
  const trimmed = previousMessages.findIndex((message) => message.id === first.id);
  if (trimmed > 0) {
    return openingForWindow(first, leadingPromptAfterTrim(previousMessages.slice(0, trimmed), prior));
  }
  const oldFirst = previousMessages[0];
  const prepended = oldFirst ? nextMessages.findIndex((message) => message.id === oldFirst.id) : -1;
  if (prepended > 0 && prior) {
    return nextMessages.slice(0, prepended).every(message => continuesTurn(message, prior)) ? prior : null;
  }
  return null;
}
