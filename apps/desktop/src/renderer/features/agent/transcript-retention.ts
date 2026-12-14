import type { AgentSessionState } from "./use-agent-session";

/** Display readiness is deliberately weaker than transcript authority. Only
 * an eligible cached window or a Local chat known to be empty can
 * bypass a loading presentation. */
export function hasTranscriptPresentation(slot: AgentSessionState | undefined): boolean {
  return !!slot && (slot.transcriptState === "resident" || slot.transcriptState === "loading" &&
    !!slot.transcriptPresentation && (slot.transcriptPresentation.empty === true && slot.messages.length === 0 ||
      slot.messages.some(message => message.kind !== "text" || !message.queued)));
}

/** A turn can start and finish during one history read. Ready → ready does
 * not prove freshness: compare the immutable transcript and execution captured
 * before awaiting I/O, including edits, resets and local queued messages. */
export function canApplyTranscriptRead(
  before: AgentSessionState,
  current: AgentSessionState | undefined,
): boolean {
  return Boolean(current && current.transcriptState === "resident" &&
    current.status !== "streaming" && current.messages === before.messages &&
    current.executionId === before.executionId && current.sessionId === before.sessionId);
}

/** Work in a slot that keeps its transcript payload in memory (the eviction pass also checks local send state). */
function turnWorkActive(slot: AgentSessionState, background: (slot: AgentSessionState) => boolean): boolean {
  return slot.status === "streaming" || slot.activeTurnStartedAt != null || !!slot.pendingPermission ||
    slot.pendingPermissions.length > 0 || slot.pendingQuestions.length > 0 || !!slot.cloudPromptPending || !!slot.cloudStop ||
    (slot.cloudOutbox?.pendingCount ?? 0) > 0 || background(slot);
}

/** Resident transcripts outside the committed deck that a store change affects: one whose turn just finished the work
 *  that kept it in memory (`ended`), or a scrolled-up copy past `limit` rows (`overgrown`). A cloud turn ends by push,
 *  with no local send left to run the eviction pass, so the store change itself must report it. Null when neither. */
export function hiddenTranscriptChanges(
  sessions: Readonly<Record<string, AgentSessionState>>,
  previous: Readonly<Record<string, AgentSessionState>>,
  retained: ReadonlySet<string>,
  background: (slot: AgentSessionState) => boolean,
  limit: number,
): { ended: string[]; overgrown: string[] } | null {
  if (sessions === previous) return null;
  let ended: string[] | undefined, overgrown: string[] | undefined;
  for (const [chatId, slot] of Object.entries(sessions)) {
    const before = previous[chatId];
    if (!before || before === slot || retained.has(chatId) || slot.transcriptState !== "resident") continue;
    if (turnWorkActive(before, background) && !turnWorkActive(slot, background)) (ended ??= []).push(chatId);
    if (slot.historyExpanded && slot.messages.length > limit) (overgrown ??= []).push(chatId);
  }
  return ended || overgrown ? { ended: ended ?? [], overgrown: overgrown ?? [] } : null;
}

export interface TranscriptRetentionPins {
  /** The chat still owns one of the bounded retained transcript views. */
  retained: boolean;
  /** A local prompt pipeline may read/promote message objects in its finally. */
  sending: boolean;
  /** FIFO placeholders are renderer-only until they are promoted and written. */
  queued: boolean;
  /** A queued-message edit is holding those same placeholder objects. */
  queueHeld: boolean;
  /** Session create/load carries the existing transcript across its reset. */
  ensuring: boolean;
}

/** Exact-chat safety gate for releasing a transcript payload. Remote/live
 *  runtime activity is intentionally not a pin: its routing shell remains in
 *  memory and SQLite receives the durable stream. Only local operations that
 *  still hold or mutate renderer message objects delay eviction. */
export function shouldEvictTranscriptPayload(
  pins: TranscriptRetentionPins,
): boolean {
  return !(
    pins.retained ||
    pins.sending ||
    pins.queued ||
    pins.queueHeld ||
    pins.ensuring
  );
}

/** Invalidate one chat's in-flight disk request. A late resolution checks the
 *  missing identity and drops its result instead of re-residenting an evicted
 *  payload. */
export function invalidateTranscriptRequest<T>(
  requests: Map<string, T>,
  chatId: string,
): void {
  requests.delete(chatId);
}

export function isCurrentTranscriptRequest<T>(
  requests: ReadonlyMap<string, T>,
  chatId: string,
  request: T,
): boolean {
  return requests.get(chatId) === request;
}

/** Identity-checked release: an old request's finally must not delete the
 *  replacement that a fast reopen installed under the same chat id. */
export function releaseTranscriptRequest<T>(
  requests: Map<string, T>,
  chatId: string,
  request: T,
): void {
  if (isCurrentTranscriptRequest(requests, chatId, request)) {
    requests.delete(chatId);
  }
}
