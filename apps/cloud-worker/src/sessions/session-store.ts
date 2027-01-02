import { rowStub, rowPart, type RowStub } from "@zeros/protocol/transcript-parts";
import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
import { cancelledInteraction, INPUT_CANCELLED, INPUT_STOPPED, interactionRecord, interactionSettled, type InteractionRecord, type SavedInteraction } from "./interaction-history";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { z } from "zod";
import { applyUpdate, decodeStoredAgentMessage, isUserTurnMessage, readQuestionStamp, userTurnSteeredId, type AgentMessage, type AgentTextMessage } from "@zeros/protocol/agent-messages";
import type { CloudPermissionMode, ContentBlock, PromptResponse, SessionNotification } from "@zeros/protocol/agent-events";
import type { AgentPromptBubble, BridgeAgentFailure, SteerOutcome } from "@zeros/protocol/messages";
import { CloudV2MessageRowSchema, type CloudV2MessageRow, type CloudV2HistoryState } from "@zeros/protocol/cloud-v2-relay";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";
import { providerBindingForResume } from "@zeros/protocol/identities";
import { canCutFromWindow, coerceChat, messageWindow, messageWindowRange, upsertRows, type ChatRow, type MessageWindow } from "./chat-history";
import { WorkspaceError } from "../workspace/scope";
import { CloudV2PromptCounterSchema, CloudV2PromptStateSchema, type CloudV2ChatEdit, type CloudV2Prompt, type CloudV2PromptDelivery, type CloudV2PromptState } from "@zeros/protocol/cloud-v2-prompts";
import type { SkippedFile, TurnInfo, TurnResetResult } from "@zeros/protocol/turns";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { messageSearchInput, MessageSearchIndex, MessageSearchError, boundMessageSearchHits, type MessageSearchDatabase, type MessageSearchHit } from "@zeros/protocol/agent-messages";

const require = createRequire(import.meta.url);

const outboxInputSchema = z.object({ deliveryId: z.string().uuid(), epoch: CloudV2PromptCounterSchema, sequence: CloudV2PromptCounterSchema,
  model: z.string().max(256).optional(), effort: z.string().max(64).optional(), mode: z.enum(["prompt", "steer"]).optional(),
  permissionMode: z.enum(["plan", "bypass"]).optional(),
  acknowledged: z.boolean(), dispatchId: z.string().uuid().optional(), accepted: z.boolean().optional(),
  steerDeclined: z.boolean().optional(), reported: CloudV2PromptStateSchema.optional() }).strict();

export interface OutboxInput {
  deliveryId: string; epoch: string; sequence: string;
  model?: string; effort?: string; mode?: "prompt" | "steer"; permissionMode?: "plan" | "bypass";
  acknowledged: boolean; dispatchId?: string; accepted?: boolean;
  steerDeclined?: boolean;
  reported?: CloudV2PromptState;
}

export interface PromptInput {
  requestId: string;
  userMessageId: string;
  prompt: ContentBlock[];
  bubble?: AgentPromptBubble;
  startedAt: number;
  promptId?: string;
  // Keep speed beside outbox. The previous runtime rejects unknown keys inside outbox on restart.
  speed?: CloudV2Prompt["speed"];
  planReview?: CloudV2Prompt["planReview"];
  reviewerUserId?: string;
  senderUserId?: string;
  /** Activated: the sender's name, told to the agent before the message; never part of the bubble. */
  senderName?: string;
  /** Present only for capability-gated HTTPS sends, never for Local/legacy. */
  outbox?: OutboxInput;
}
export interface InboxEntry extends PromptInput {
  state: "queued" | "running" | "completed" | "cancelled" | "failed" | "interrupted";
  response?: PromptResponse;
  error?: string;
  failure?: BridgeAgentFailure;
  // N-1 workers reject new keys inside outbox. This stays private to the receipt.
  modelOverloaded?: true;
  cancelRequested?: boolean;
  /** The control plane stopped accepting this machine while the turn ran: it ends interrupted, not as a Stop. */
  accessEnded?: true;
  historyRemoved?: true;
}
export interface SteerReceipt extends Omit<PromptInput, "startedAt"> {
  attemptId: string;
  executionId: string;
  turnId?: string;
  createdAt: number;
  outcome: SteerOutcome | "pending";
  historyRemoved?: true;
}
/** Worker-only reset authority. Legacy rows use their authored file list. */
// Older workers read files and postSnapshot directly when resetting a turn.
export type StoredTurn = TurnInfo & {
  beforeUntracked?: string[];
  skippedFiles?: SkippedFile[];
  observation?: Pick<TurnInfo, "postSnapshot" | "files">;
  /** Start of the snapshot used as the next background attribution baseline. */
  snapshotStartedAt?: number;
};

export interface ResetUndo {
  replacementId?: string;
  resetId: string;
  snapshot: string | null;
  postSnapshot: string | null;
  paths: string[];
  rows: CloudV2MessageRow[];
  interactionResults?: Record<string, InteractionRecord>;
  turns: StoredTurn[];
  cutRevision?: number;
  expectedHistory?: ExpectedHistory;
  outcomes?: Pick<TurnResetResult, "applied" | "conflicts" | "skipped">;
  transcriptOnly?: true;
  continuation?: number;
}
export interface SessionData {
  version: 1;
  /** Persisted insertion order, matching Local's rowid tie-break for summaries. */
  ordinal?: number;
  workspaceKey: string;
  chatId: string;
  chat: ChatRow | null;
  nativeSessionId?: string;
  /** The worker route the app holds for this chat. A restarted worker
   * re-adopts only this one, so replaced or closed routes stay refused. */
  executionId?: string;
  paused: boolean;
  deliveryEpoch?: string;
  /** Live reducer state; only rows are serialized to disk. */
  messages: AgentMessage[];
  rows: CloudV2MessageRow[];
  inbox: InboxEntry[];
  steers: SteerReceipt[];
  /** Worker-owned Git authority; imported transcript rows cannot replace it. */
  turns?: StoredTurn[];
  /** Setup phases reported to this chat or pending when it opened with a command. */
  setupNotices?: string[];
  pendingInteractions?: SavedInteraction[];
  /** Owned by the resolver. Never copied from provider output or exposed through legacy worker reads. */
  interactionResults?: Record<string, InteractionRecord>;
  parkedPlan?: Extract<SavedInteraction, { kind: "permission" }>;
  /** Length of the retained transcript. Legacy workers stored a flag. */
  replayPending?: boolean | number;
  resets?: ResetUndo[];
  historyRevision?: number;
  userRevision?: number;
  historyBeforeEpoch?: string;
  continuation?: number;
  /** chat-edit-v1: the newest control-plane edit applied to this chat. */
  appliedChatEdit?: string;
}
export interface SessionChange {
  chatId: string;
  chat?: ChatRow;
  deleted?: true;
  rows: CloudV2MessageRow[];
  replace?: true;
  /** A durable control/turn boundary must flush any pending mirrored rows. */
  flush?: true;
  /** This chat row change's number in `chatFeed()`; set only when `chat` or `deleted` is. */
  chatSequence?: number;
}

/** The chat-row change numbers of one store instance. A new epoch (worker
 * restart) means numbers from another epoch say nothing about this store. */
export interface ChatFeed { epoch: string; sequence: number }
/** Chat changes remembered for `chatChangesSince`; an older number reads the whole list. */
const CHAT_CHANGE_LOG = 512;
/** Changed row IDs remembered across every chat for `messageChangesSince`; the oldest go first, and a number
 * before an evicted change reads the whole window. One change touching more rows than CHAT_MESSAGE_CHANGE_ROWS
 * is not remembered at all. */
const MESSAGE_CHANGE_IDS = 8192;
const CHAT_MESSAGE_CHANGE_ROWS = 1024;
/** `stamp` is its latest position in the eviction order; a re-edited (coalesced) change moves to the newest. */
interface MessageChange { chatId: string; sequence: number; ids: string[]; live: boolean; stamp: number }
/** Room left in a bridge frame for the envelopes around a delta reply (carrier, response, negotiated history state). */
const MESSAGE_CHANGES_FRAME_RESERVE = 64 * 1024;
interface MessageChangeLog {
  /** The newest number that changed this chat's rows. */
  last: number;
  /** Rows were removed (a cut, reset or deletion) at this number: an older one can only read the whole window. */
  removedAt: number;
  /** The newest number no longer remembered for this chat: an older one may have missed rows. */
  trimmedAt: number;
  /** Changed row IDs per number, oldest first. Repeated edits of the same rows (streaming) share one entry. */
  entries: MessageChange[];
}

const established = (data: SessionData | undefined): boolean => !!data && !!(
  data.nativeSessionId || data.chat?.providerBinding || data.chat?.sessionId ||
  data.rows.length || data.inbox.length || data.steers.length
);

const pendingInput = (data: SessionData | undefined): boolean => !!data && (
  data.inbox.some(entry => entry.state === "queued") || data.steers.some(steer => steer.outcome === "pending")
);

function claimableHead(data: SessionData | undefined): InboxEntry | undefined {
  const entry = data?.chat && data.inbox.find(item => item.state === "queued" && (!data.paused || !!item.outbox));
  return entry && (!entry.outbox || entry.outbox.acknowledged) ? entry : undefined;
}

export function userMessage(input: PromptInput, steeredTurnId?: string): AgentTextMessage {
  const { bubble } = input;
  return {
    id: input.userMessageId, kind: "text", role: "user",
    text: bubble?.displayText ?? input.prompt.map((block) => block.type === "text" ? block.text : "").join(""),
    createdAt: input.startedAt,
    ...(steeredTurnId ? { steeredTurnId } : {}),
    ...(bubble?.retryText != null ? { retryText: bubble.retryText } : {}),
    ...(bubble?.segments?.length ? { segments: bubble.segments } : {}),
    ...(bubble?.attachments?.length ? { attachments: bubble.attachments } : {}),
    ...(bubble?.autoAction != null ? { autoAction: bubble.autoAction } : {}),
  };
}
const persisted = (message: Exclude<AgentMessage, { kind: "unknown" }>): CloudV2MessageRow => ({ msgId: message.id, kind: message.kind, payload: JSON.stringify(message), createdAt: message.createdAt });
const transcript = (rows: CloudV2MessageRow[]): AgentMessage[] => rows.map(row => decodeStoredAgentMessage(row));

function isTitleSeedToolReply(message: AgentMessage): boolean {
  if (message.kind === "tool") return !isQuietTranscriptNotice(message);
  if (message.kind !== "unknown") return false;
  // Older tool records can establish a reply even when they lack display fields.
  const payload = message.rawPayload;
  return !!payload && typeof payload === "object" && "kind" in payload && payload.kind === "tool" &&
    "id" in payload && payload.id === message.id;
}

async function readSavedSession(path: string): Promise<SessionData | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return null;
      const saved = JSON.parse(await file.readFile("utf8")) as (SessionData & { awaitingRedelivery?: InboxEntry[] }) | null;
      if (saved?.awaitingRedelivery) {
        // A fallback boot may have handled later deliveries while ignoring this field.
        for (const entry of saved.awaitingRedelivery) {
          if (!entry.outbox || !entry.speed || entry.state !== "queued" || entry.outbox.dispatchId) return null;
          if (!saved.inbox.some(item => item.outbox && BigInt(item.outbox.sequence) >= BigInt(entry.outbox!.sequence)))
            saved.inbox.push(entry);
        }
        delete saved.awaitingRedelivery;
      }
      return saved;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

function recordedPrompt(message: AgentTextMessage, turn?: StoredTurn, previous?: AgentMessage): AgentTextMessage {
  const prompt = { ...message };
  delete prompt.turnSummary;
  if (turn) {
    // Keep transport identities and Git object IDs out of mirrored payloads.
    const { ord, agentId, summary, startedAt, endedAt, stopReason, status, files, usage, run } = turn;
    prompt.turnSummary = { ord, agentId, summary, startedAt, endedAt, stopReason, status, files: turn.observation?.files ?? files, usage,
      ...(run ? { run } : {}) };
    // Replaying or importing a prompt cannot change the worker summary's
    // freshness. Keep the stamp paired with the saved summary, even if absent
    // on a legacy row, rather than accepting an imported clock value.
    delete prompt.updatedAt;
    if (previous?.kind === "text" && previous.updatedAt !== undefined) prompt.updatedAt = previous.updatedAt;
  }
  return prompt;
}

export function recordUser(draft: SessionData, input: PromptInput, steeredTurnId?: string): void {
  if ([...draft.inbox, ...draft.steers].some(entry => entry.userMessageId === input.userMessageId && entry.historyRemoved)) return;
  const message = recordedPrompt(userMessage(input, steeredTurnId), draft.turns?.find(turn => turn.turnId === input.userMessageId),
    draft.messages.find(message => message.id === input.userMessageId));
  recordNotification(draft, { sessionId: "", update: { sessionUpdate: "user_message_recorded", message } });
}

function dismissal(message: AgentMessage | undefined): string | undefined {
  if (message?.kind !== "tool" || !message.rawOutput || typeof message.rawOutput !== "object") return undefined;
  const reason = (message.rawOutput as { zerosInputDismissal?: unknown }).zerosInputDismissal;
  return typeof reason === "string" ? reason : undefined;
}

function parkedReview(message: AgentMessage | undefined): unknown {
  if (message?.kind !== "tool") return undefined;
  return (message.rawOutput as { zerosPlanReview?: unknown } | null)?.zerosPlanReview;
}

function retainInteractionResult(previous: AgentMessage | undefined, incoming: AgentMessage): AgentMessage {
  if (previous?.kind !== "tool" || incoming.kind !== "tool" || previous.toolCallId !== incoming.toolCallId) return incoming;
  if (parkedReview(previous)) return previous;
  if (dismissal(previous) || readQuestionStamp(previous.rawOutput)) return { ...incoming, status: previous.status, rawOutput: previous.rawOutput, updatedAt: previous.updatedAt };
  return incoming;
}

function lastVisibleMessageAt(session: SessionData): number {
  const quietIds = new Set(session.messages.filter(isQuietTranscriptNotice).map(message => message.id));
  return session.rows.reduce((latest, row) => quietIds.has(row.msgId) ? latest : Math.max(latest, row.createdAt), 0);
}

function foldTranscript(previous: AgentMessage[], notification: SessionNotification) {
  const folded = applyUpdate(previous, notification);
  if (folded === previous) return { messages: previous, rows: [], userChanged: false };
  const unchanged = new Set<AgentMessage>();
  const damagedIds = new Set<string>();
  for (const message of previous) {
    unchanged.add(message);
    if (message.kind === "unknown") damagedIds.add(message.id);
  }
  const rows: CloudV2MessageRow[] = [];
  let userChanged = false;
  const messages = folded.filter(message => {
    if (unchanged.has(message)) return true;
    // A replay can append a new row using a damaged row's existing id.
    if (message.kind === "unknown" || damagedIds.has(message.id)) return false;
    if (message.kind === "text" && message.role === "user" && changedUserText(previous.find(old => old.id === message.id), message))
      userChanged = true;
    rows.push(persisted(message));
    return true;
  });
  return { messages, rows, userChanged };
}

// Compare only the person's words. Replayed turn summaries and provider status
// can rewrite the same payload without changing anything the person wrote.
function changedUserText(previous: AgentMessage | undefined, next: AgentMessage): boolean {
  return !!previous && next.kind === "text" && next.role === "user" &&
    (previous.kind !== "text" || previous.role !== "user" || previous.text !== next.text);
}

function recordNotification(draft: SessionData, notification: SessionNotification): void {
  const { messages, rows, userChanged } = foldTranscript(draft.messages, notification);
  if (userChanged) draft.userRevision = (draft.userRevision ?? 0) + 1;
  draft.messages = messages;
  upsertRows(draft.rows, rows);
}

function recordInteraction(draft: SessionData, notification: SessionNotification, result?: InteractionRecord): void {
  recordNotification(draft, notification);
  const update = notification.update;
  if (update.sessionUpdate !== "tool_call_update" && update.sessionUpdate !== "tool_call") return;
  for (let i = draft.messages.length - 1; i >= 0; --i) {
    const item = draft.messages[i]!;
    if (item.kind !== "tool" || item.toolCallId !== update.toolCallId) continue;
    const key = "msg:" + item.id;
    if (result) (draft.interactionResults ??= {})[key] = result;
    else if (draft.interactionResults) delete draft.interactionResults[key];
    return;
  }
}

function isResumablePlan(value: SavedInteraction): value is Extract<SavedInteraction, { kind: "permission" }> {
  if (value.kind !== "permission") return false;
  const { toolCall, requiresExplicitApproval, options } = value.request;
  const plan = (toolCall.rawInput as { plan?: unknown } | null)?.plan;
  return !requiresExplicitApproval && toolCall.kind === "switch_mode" && /^ExitPlanMode$/i.test(toolCall.title) &&
    typeof plan === "string" && !!plan.trim() &&
    options.some(option => option.kind === "allow_once");
}

function parkPlan(draft: SessionData, value: SavedInteraction): SessionNotification {
  if (!isResumablePlan(value)) throw new Error("This interaction cannot be parked.");
  if (draft.parkedPlan?.id !== value.id) dismissParkedPlan(draft);
  const notification: SessionNotification = { sessionId: value.request.sessionId, update: {
    sessionUpdate: "tool_call_update", toolCallId: value.request.toolCall.toolCallId,
    status: "pending", rawOutput: { zerosPlanReview: value.id },
  } };
  draft.pendingInteractions = (draft.pendingInteractions ?? []).filter(item => item.id !== value.id);
  // Older workers dismiss native resolvers on startup. Keep parked reviews
  // outside that list so a rollback can preserve them without executing them.
  draft.parkedPlan = value;
  recordInteraction(draft, notification, { result: { reason: "parked" } });
  return notification;
}

function dismissParkedPlan(draft: SessionData, reason = INPUT_CANCELLED): SessionNotification | undefined {
  const waiting = draft.parkedPlan;
  if (!waiting) return;
  const notification = interactionSettled(waiting, cancelledInteraction(waiting), reason);
  recordInteraction(draft, notification, { result: { reason: reason === INPUT_STOPPED ? "stopped" : "turn-ended" } });
  delete draft.parkedPlan;
  return notification;
}

function advanceDeliveryEpoch(draft: SessionData, epoch: string, keepPlan = false): void {
  if (BigInt(epoch) <= BigInt(draft.deliveryEpoch ?? "0")) return;
  draft.deliveryEpoch = epoch;
  // A new delivery can prove a Stop before its notice arrives (or after a restart lost the ack).
  // Retire stale queue heads now. Agents.stopOutbox still interrupts any older running turn.
  for (const entry of draft.inbox) if (entry.state === "queued" && entry.outbox && BigInt(entry.outbox.epoch) < BigInt(epoch)) {
    entry.state = "cancelled";
    entry.cancelRequested = true;
  }
  if (!keepPlan) dismissParkedPlan(draft);
}

function currentParkedPlan(draft: SessionData | undefined, id: string) {
  const waiting = draft?.parkedPlan;
  if (draft?.chat?.agentId !== "claude" || draft.chat.lastModeId && draft.chat.lastModeId !== "plan" || waiting?.id !== id ||
      !isResumablePlan(waiting) || !draft.messages.some(message => message.kind === "tool" && message.status === "pending" &&
        message.toolCallId === waiting.request.toolCall.toolCallId && parkedReview(message) === id))
    throw new WorkspaceError("session-expired", "This plan is no longer waiting for review.");
  return waiting;
}

/** The last saved write of a turn: its prompt row and every row up to the next (unsteered) prompt. */
function lastTurnWrite(messages: readonly AgentMessage[], turnId: string): number {
  const start = messages.findIndex(message => message.id === turnId);
  if (start < 0) return 0;
  let last = 0;
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (index > start && isUserTurnMessage(message) && !userTurnSteeredId(message)) break;
    const updatedAt = "updatedAt" in message && typeof message.updatedAt === "number" ? message.updatedAt : 0;
    last = Math.max(last, message.createdAt, updatedAt);
  }
  return last;
}

/** A turn the restart interrupted ends in its own record and in the prompt row's mirrored summary, which every device
 * caches: no copy keeps saying running. Its file observation stays as captured (no post snapshot).
 * It ends at its last saved write, not at this open: a silent or idle stop may reopen hours later. */
function endInterruptedTurn(value: SessionData, turnId: string, status: "failed" | "cancelled"): void {
  const index = value.turns?.findIndex(turn => turn.turnId === turnId) ?? -1;
  const turn = index < 0 ? undefined : value.turns![index]!;
  if (!turn || turn.status !== "running") return;
  const endedAt = Math.max(turn.startedAt, lastTurnWrite(value.messages, turnId));
  const ended: StoredTurn = { ...turn, status, endedAt, stopReason: status === "cancelled" ? "cancelled" : null };
  value.turns![index] = ended;
  const opening = value.messages.find(message => message.id === turnId);
  if (!isUserTurnMessage(opening) || opening.kind !== "text") return;
  const prompt = recordedPrompt(opening, ended, opening);
  // A changed summary advances the stamp the mirror compares, as saveTurn does; this stamp is the write, not the end.
  prompt.updatedAt = Math.max(Date.now(), (opening.updatedAt ?? opening.createdAt) + 1);
  value.messages = applyUpdate(value.messages, { sessionId: "", update: { sessionUpdate: "user_message_recorded", message: prompt } });
  upsertRows(value.rows, [persisted(prompt)]);
}

function recoverSavedSession(value: SessionData): "unchanged" | "changed" | "unreadable" {
  try {
    value.messages = transcript(value.rows);
    const interactions = value.pendingInteractions ?? [];
    const interrupted = value.inbox.some(entry => entry.state === "running" ||
      entry.state === "queued" && (entry.outbox?.acknowledged || !!entry.outbox?.dispatchId)) ||
      value.steers.some(entry => entry.outcome === "pending");
    if (!interactions.length && !interrupted) return "unchanged";
    if (!value.chat) return "unreadable";

    if (interactions.length) value.pendingInteractions = [];
    for (const interaction of interactions) {
      if (value.chat.agentId === "claude" && isResumablePlan(interaction)) parkPlan(value, interaction);
      else recordInteraction(value, interactionSettled(interaction, cancelledInteraction(interaction, true), INPUT_STOPPED), { result: { reason: "stopped" } });
    }

    if (interrupted) {
      value.paused = true;
      // Pull again before dispatch so Stop and authorization are revalidated.
      for (const entry of value.inbox) {
        if (entry.state === "queued" && entry.outbox) entry.outbox.acknowledged = false;
        if (entry.state === "running" || entry.state === "queued" && entry.outbox?.dispatchId) {
          entry.state = "interrupted";
          entry.error = "The worker restarted before this turn finished. Send a new message to continue.";
          endInterruptedTurn(value, entry.userMessageId, entry.cancelRequested && !entry.accessEnded ? "cancelled" : "failed");
        }
      }
      for (const receipt of value.steers) {
        if (receipt.outcome !== "pending") continue;
        receipt.outcome = "interrupted";
        recordUser(value, { ...receipt, startedAt: receipt.createdAt }, receipt.turnId);
      }
    }
    return "changed";
  } catch {
    return "unreadable";
  }
}

/** One atomic JSON snapshot per chat. The VM disk owns the inbox and native
 * identity; changed canonical rows are also mirrored to the control plane. */
/** Where a bounded window read continues: `rows.slice(start, end)` as of message change `after` in run `epoch`. */
export interface WindowCursor { start: number; end: number; epoch: string; after: number }
export type { RowStub } from "@zeros/protocol/transcript-parts";
/** `at`: the read's position, for `rowPart`, whenever a stub is sent. */
export interface BoundedWindow { messages: (CloudV2MessageRow | RowStub)[]; turnOpening?: CloudV2MessageRow | RowStub; continuation?: WindowCursor;
  at?: { epoch: string; after: number } }

const encodedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The newest rows of `rows.slice(start, end)` (and `opening`) whose encoding fits `budget`, each encoded once and
 * only the returned ones copied. A row larger than a part goes as a stub, so every part makes progress. */
function boundedSlice(rows: readonly CloudV2MessageRow[], start: number, end: number, budget: number,
  position: { epoch: string; after: number }, opening?: CloudV2MessageRow, stubbed?: (row: CloudV2MessageRow) => void): BoundedWindow {
  const continuation = { start, end, ...position };
  // The reply around the rows, with a continuation of the largest size it could take.
  let size = encodedBytes({ messages: [], continuation: { ...continuation, end: Number.MAX_SAFE_INTEGER }, at: position });
  let turnOpening: CloudV2MessageRow | RowStub | undefined;
  if (opening) {
    const bytes = encodedBytes(opening);
    turnOpening = bytes > budget / 2 ? rowStub(opening) : structuredClone(opening);
    if (bytes > budget / 2) stubbed?.(opening);
    size += encodedBytes(turnOpening) + 16;
  }
  const messages: (CloudV2MessageRow | RowStub)[] = [];
  let first = end;
  while (first > start) {
    const row = rows[first - 1]!;
    let item: CloudV2MessageRow | RowStub = row, bytes = encodedBytes(row) + 1;
    if (bytes > budget - 1024) { item = rowStub(row); bytes = encodedBytes(item) + 1; stubbed?.(row); }
    if (size + bytes > budget && (messages.length || turnOpening)) break;
    size += bytes; messages.push(item === row ? structuredClone(row) : item); first--;
  }
  messages.reverse();
  const anyStub = [...messages, ...(turnOpening ? [turnOpening] : [])].some(row => "payloadLength" in row);
  return { messages, ...(turnOpening ? { turnOpening } : {}), ...(first > start ? { continuation: { ...continuation, end: first } } : {}),
    ...(anyStub ? { at: position } : {}) };
}

/** Stubbed rows kept for their reads' pieces: at most this many characters in all, each for at most this long. */
const STUB_MAX_CHARS = 32 * 1024 * 1024;
const STUB_KEEP_MS = 120_000;
const stubKey = (chatId: string, position: { epoch: string; after: number }, msgId: string) => `${chatId}\0${position.epoch}\0${position.after}\0${msgId}`;

export const ExpectedHistorySchema = z.object({
  revision: z.number().int().nonnegative(),
  lastMsgId: CloudV2MessageRowSchema.shape.msgId,
  userRevision: z.number().int().nonnegative().default(0),
  sequence: CloudV2PromptCounterSchema.default("0"),
}).strict();
export type ExpectedHistory = z.infer<typeof ExpectedHistorySchema>;
export type CutGuard = { fromMsgId: string; expected: ExpectedHistory; editResetId?: string; preserveQueue?: boolean };

function pendingReplacement(chat: SessionData, reset: ResetUndo): boolean {
  if (!reset.replacementId || reset.cutRevision !== chat.historyRevision) return false;
  const entry = chat.inbox.find(item => item.userMessageId === reset.replacementId);
  // Undo can win before delivery, between enqueue and claim, or before the
  // first provider row. A different send or any output closes the window.
  if ((chat.continuation ?? 0) !== (reset.continuation ?? 0) + (entry ? 1 : 0)) return false;
  const index = chat.rows.findIndex(row => row.msgId === reset.replacementId);
  return index < 0 || chat.messages.slice(index + 1).every(message =>
    message.kind === "error_notice" && message.turnFailure?.turnId === reset.replacementId);
}

function cutIndex(chat: SessionData, fromMsgId: string, expected?: ExpectedHistory): number {
  const index = chat.rows.findIndex(row => row.msgId === fromMsgId);
  // An absent target is already gone, including a retry after a lost reply.
  if (index >= 0 && expected && ((chat.historyRevision ?? 0) !== expected.revision ||
      (chat.userRevision ?? 0) !== expected.userRevision || !canCutFromWindow(chat.rows, expected.lastMsgId)))
    throw new WorkspaceError("CHAT_HISTORY_CHANGED", "This conversation changed. Reload it before editing.");
  return index;
}

export class SessionStore {
  private readonly stubs = new Map<string, { payload: string; at: number }>();
  private stubChars = 0;
  private readonly sessions = new Map<string, SessionData>();
  private readonly cutting = new Set<string>();
  /** Chats whose number the control plane gave this process. */
  private readonly numberedChats = new Set<string>();
  private readonly unreadableFiles = new Set<string>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<(change: SessionChange) => void>();
  private readonly dirty = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly writeFailures = new Map<string, unknown>();
  private readonly errorListeners = new Set<(chatId: string) => void>();
  private nextOrdinal = 0;
  private readonly chatEpoch = randomUUID();
  private chatSequence = 0;
  /** Changed chat ID per number, oldest first, for the last CHAT_CHANGE_LOG numbers. */
  private readonly chatChanges: string[] = [];
  /** Transcript change numbers share `chatEpoch` and one counter across chats. */
  private messageSequence = 0;
  private readonly messageLogs = new Map<string, MessageChangeLog>();
  /** Remembered changes in eviction order, oldest first; an item is current only while its stamp matches. */
  private messageChangeOrder: Array<{ change: MessageChange; stamp: number }> = [];
  private messageChangeIds = 0;
  private messageChangeEntries = 0;
  private messageOrderStamp = 0;

  private constructor(private readonly directory: string, readonly workspaceKey: string) {}

  get runtimeBusy(): boolean {
    return this.pending.size > 0 || this.dirty.size > 0 || this.writeFailures.size > 0 || [...this.sessions.values()].some(session =>
      session.inbox.some(entry => entry.state === "queued" || entry.state === "running") ||
      session.steers.some(entry => entry.outcome === "pending") || !!session.pendingInteractions?.length);
  }

  static async open(directory: string, workspaceKey: string): Promise<SessionStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const store = new SessionStore(directory, workspaceKey);
    let foreignWorkspace = false;
    for (const name of await readdir(directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const value = await readSavedSession(join(directory, name));
      if (value?.version === 1 && typeof value.workspaceKey === "string" && value.workspaceKey !== workspaceKey)
        foreignWorkspace = true;
      if (!value || value.version !== 1 || value.workspaceKey !== workspaceKey ||
          typeof value.chatId !== "string" || store.filename(value.chatId) !== name ||
          !Array.isArray(value.rows) || !Array.isArray(value.inbox) || !Array.isArray(value.steers) ||
          value.rows.some(row => !row || typeof row.msgId !== "string" || !row.msgId || typeof row.kind !== "string" ||
            typeof row.payload !== "string" || !Number.isSafeInteger(row.createdAt) || row.createdAt < 0) ||
          (value.executionId !== undefined && typeof value.executionId !== "string") ||
          (value.deliveryEpoch !== undefined && !CloudV2PromptCounterSchema.safeParse(value.deliveryEpoch).success) ||
          (value.userRevision !== undefined && (!Number.isSafeInteger(value.userRevision) || value.userRevision < 0)) ||
          (value.historyRevision !== undefined && (!Number.isSafeInteger(value.historyRevision) || value.historyRevision < 0)) ||
          (value.historyBeforeEpoch !== undefined && !CloudV2PromptCounterSchema.safeParse(value.historyBeforeEpoch).success) ||
          (value.continuation !== undefined && (!Number.isSafeInteger(value.continuation) || value.continuation < 0)) ||
          (value.appliedChatEdit !== undefined && !CloudV2PromptCounterSchema.safeParse(value.appliedChatEdit).success) ||
          (value.resets !== undefined && (!Array.isArray(value.resets) || value.resets.length > 5 || value.resets.some(reset =>
            !reset || typeof reset.resetId !== "string" || !Array.isArray(reset.paths) || !Array.isArray(reset.rows) || !Array.isArray(reset.turns)))) ||
          value.inbox.some(entry => !entry || entry.outbox !== undefined && !outboxInputSchema.safeParse(entry.outbox).success ||
            entry.speed !== undefined && (!entry.outbox || entry.speed !== "off" && entry.speed !== "fast")) ||
          value.steers.some(entry => !entry) ||
          (value.chat !== null && (!coerceChat(value.chat) || value.chat.id !== value.chatId)) ||
          (value.pendingInteractions !== undefined && (!Array.isArray(value.pendingInteractions) || value.pendingInteractions.some(item =>
            !item || (item.kind !== "question" && item.kind !== "permission") || typeof item.id !== "string" || !Number.isFinite(item.expiresAt) || !item.request)))) {
        store.unreadableFiles.add(name);
        continue;
      }
      const recovery = recoverSavedSession(value);
      if (recovery === "unreadable") {
        store.unreadableFiles.add(name);
        continue;
      }
      if (recovery === "changed") await store.save(value);
      if (Number.isSafeInteger(value.ordinal) && value.ordinal! > store.nextOrdinal) store.nextOrdinal = value.ordinal!;
      store.sessions.set(value.chatId, value);
    }
    if (!store.sessions.size && foreignWorkspace) throw new Error("Session store belongs to a different workspace.");
    for (const value of store.sessions.values()) if (!Number.isSafeInteger(value.ordinal) || value.ordinal! <= 0) value.ordinal = ++store.nextOrdinal;
    return store;
  }

  snapshot(chatId: string): SessionData | undefined {
    const value = this.sessions.get(chatId);
    return value ? structuredClone(value) : undefined;
  }

  /** Routing reads must not clone the transcript on every prompt or event. */
  metadata(chatId: string): Pick<SessionData, "chat" | "nativeSessionId" | "executionId" | "paused"> | undefined {
    const value = this.sessions.get(chatId);
    return value ? structuredClone({ chat: value.chat, nativeSessionId: value.nativeSessionId, executionId: value.executionId, paused: value.paused }) : undefined;
  }

  chatForExecution(executionId: string): string | undefined {
    for (const value of this.sessions.values()) if (value.chat && value.executionId === executionId) return value.chatId;
    return undefined;
  }

  interactionResult(chatId: string, msgId: string): InteractionRecord | undefined {
    return this.sessions.get(chatId)?.interactionResults?.["msg:" + msgId];
  }
  firstPrompt(chatId: string, turnId: string): boolean {
    return this.sessions.get(chatId)?.messages.find(message => isUserTurnMessage(message) &&
      (message.kind !== "text" || (!message.localNote && !message.resumeBoundary)))?.id === turnId;
  }

  setupNotices(chatId: string): readonly string[] { return this.sessions.get(chatId)?.setupNotices ?? []; }
  history(chatId: string): readonly CloudV2MessageRow[] { return this.sessions.get(chatId)?.rows ?? []; }
  /** Whether a turn is running in this chat (R3: the history mirror keeps holding its streaming row only then). */
  running(chatId: string): boolean { return !!this.sessions.get(chatId)?.inbox.some(entry => entry.state === "running"); }
  userRevision(chatId: string): number { return this.sessions.get(chatId)?.userRevision ?? 0; }
  historyRevision(chatId: string): number { return this.sessions.get(chatId)?.historyRevision ?? 0; }
  historyState(chatId: string): CloudV2HistoryState {
    const value = this.sessions.get(chatId);
    return { revision: value?.historyRevision ?? 0, ...(value?.historyBeforeEpoch !== undefined ? { beforeEpoch: value.historyBeforeEpoch } : {}) };
  }

  search(query: unknown, limit?: unknown, chatId?: string): { hits: MessageSearchHit[] } {
    try {
      const input = messageSearchInput(query, limit);
      if (!input.match || !input.limit) return { hits: [] };
      const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => MessageSearchDatabase };
      const index = new MessageSearchIndex<MessageSearchHit>(new DatabaseSync(":memory:"));
      try {
        for (const session of [...this.sessions.values()].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0))) {
          if (!session.chat || chatId !== undefined && session.chatId !== chatId) continue;
          for (const row of session.rows) index.add({ chatId: session.chatId, msgId: row.msgId, payload: row.payload, createdAt: row.createdAt }, row.payload);
        }
        const hits = boundMessageSearchHits(index.search(input));
        index.remaining();
        return { hits };
      } finally { index.close(); }
    } catch (error) {
      if (error instanceof MessageSearchError) throw new WorkspaceError(error.code, error.message);
      throw error;
    }
  }

  turnRecords(chatId?: string, options?: { resettableOnly: boolean }): StoredTurn[] {
    return structuredClone([...this.sessions.values()].filter(session => session.chat && (!chatId || session.chatId === chatId))
      .flatMap(session => (session.turns ?? []).map(turn => this.turnInfo(turn, options?.resettableOnly))));
  }

  turnRecord(chatId: string, turnId: string, options?: { resettableOnly: boolean }): TurnInfo | undefined {
    const turn = this.storedTurn(chatId, turnId);
    return turn ? this.turnInfo(turn, options?.resettableOnly) : undefined;
  }

  storedTurn(chatId: string, turnId: string): StoredTurn | undefined {
    const session = this.sessions.get(chatId);
    const turn = session?.chat && session.turns?.find(turn => turn.turnId === turnId);
    return turn ? structuredClone(turn) : undefined;
  }

  private turnInfo({ observation, beforeUntracked: _beforeUntracked, skippedFiles, snapshotStartedAt: _snapshotStartedAt, ...turn }: StoredTurn, resettableOnly = false): StoredTurn {
    if (resettableOnly && skippedFiles !== undefined) return { ...turn, skippedFiles };
    return !resettableOnly && observation
      ? { ...turn, files: observation.files, postSnapshot: observation.postSnapshot }
      : turn;
  }

  resetRecord(resetId: string): { chatId: string; record: ResetUndo } | undefined {
    for (const session of this.sessions.values()) {
      const record = session.chat && session.resets?.find(reset => reset.resetId === resetId);
      if (record) return structuredClone({ chatId: session.chatId, record });
    }
    return undefined;
  }

  previousReset(chatId: string, fromMsgId: string, expected: ExpectedHistory, transcriptOnly: boolean): ResetUndo | undefined {
    return this.sessions.get(chatId)?.resets?.find(reset => reset.rows[0]?.msgId === fromMsgId &&
      !!reset.transcriptOnly === transcriptOnly && JSON.stringify(reset.expectedHistory) === JSON.stringify(expected));
  }

  editResult(chatId: string, id: string) {
    const chat = this.sessions.get(chatId);
    if (!chat?.inbox.some(entry => entry.userMessageId === id)) return;
    const reset = chat.resets?.find(item => item.replacementId === id);
    return { resetId: reset?.resetId ?? "", replacementId: id, applied: [], conflicts: [], skipped: [], ...reset?.outcomes };
  }

  replay(chatId: string, turnId: string) {
    const chat = this.sessions.get(chatId);
    if (typeof chat?.replayPending === "number") return chat.messages.slice(0, chat.replayPending);
    return chat?.replayPending ? chat.messages.filter(message => message.id !== turnId) : undefined;
  }

  async saveReset(chatId: string, reset: ResetUndo, fromMsgId?: string, applyFiles?: () => Promise<void>, delivery?: CloudV2PromptDelivery): Promise<number> {
    const cut = async (draft: SessionData) => {
      // Keep the guard and the file operation under the same chat lock as the cut.
      const removed = fromMsgId === undefined ? 0 : this.cut(draft, fromMsgId, reset, reset.expectedHistory);
      if (reset.expectedHistory && !removed) throw new WorkspaceError("VALIDATION_FAILED", "This turn is no longer available.");
      await applyFiles?.();
      if (!delivery || reset.turns.some(turn => turn.turnId === fromMsgId))
        draft.resets = [...(draft.resets ?? []), reset].slice(-5);
      return removed;
    };
    if (!delivery) return this.change(chatId, cut);
    let count = 0;
    await this.receiveOutbox(delivery, undefined, undefined, async draft => {
      count = await cut(draft);
    });
    return count;
  }

  // Avoid stopping a newer turn on a stale request or retry. The locked edit checks again after Stop.
  checkCut(chatId: string, fromMsgId: string, expected: ExpectedHistory): boolean {
    const chat = this.sessions.get(chatId);
    if (!chat?.chat) throw new WorkspaceError("WORKSPACE_NOT_FOUND", "This conversation is unavailable.");
    return cutIndex(chat, fromMsgId, expected) >= 0;
  }

  editUndoGuard(chatId: string, reset: ResetUndo, receiptSequence?: unknown): CutGuard | undefined {
    const chat = this.sessions.get(chatId), id = reset.replacementId;
    if (!chat || !id || !pendingReplacement(chat, reset)) return;
    const entry = chat.inbox.find(item => item.userMessageId === id);
    const sequence = CloudV2PromptCounterSchema.safeParse(entry?.outbox?.sequence ?? receiptSequence ?? "0");
    if (!sequence.success) return;
    return { fromMsgId: id, editResetId: reset.resetId, preserveQueue: id.startsWith("edit-v1-"), expected: { lastMsgId: id, revision: this.historyRevision(chatId),
      userRevision: this.userRevision(chatId), sequence: sequence.data } };
  }

  // Wait for already admitted writes. New sends wait outside the chat mutation.
  prepareCut(chatId: string, { fromMsgId, expected, editResetId, preserveQueue }: CutGuard, commit?: () => Promise<void>): Promise<boolean> {
    return this.serialize(chatId, async () => {
      if (!editResetId && !this.checkCut(chatId, fromMsgId, expected)) return false;
      const chat = this.sessions.get(chatId)!;
      if (editResetId && !chat.resets?.some(reset => reset.resetId === editResetId && pendingReplacement(chat, reset))) return false;
      if (!preserveQueue && chat.inbox.some(entry => entry.state === "queued" && !(editResetId && entry.userMessageId === fromMsgId) &&
          (!entry.outbox || BigInt(entry.outbox.sequence) > BigInt(expected.sequence))))
        throw new WorkspaceError("CHAT_HISTORY_CHANGED", "This conversation has newer messages. Reload it before editing.");
      if (commit) {
        // Order the final conditional Stop with writes. On refusal let all
        // pending events through. On success fence late output until the cut.
        await commit();
        this.cutting.add(chatId);
      }
      return true;
    });
  }

  finishCut(chatId: string): void { this.cutting.delete(chatId); }

  async truncateMessages(chatId: string, fromMsgId: string, expected?: ExpectedHistory): Promise<number> {
    return this.change(chatId, draft => this.cut(draft, fromMsgId, undefined, expected));
  }

  private cut(draft: SessionData, fromMsgId: string, reset?: ResetUndo, expected?: ExpectedHistory): number {
    const index = cutIndex(draft, fromMsgId, expected);
    if (index < 0) return 0;
    const removed = draft.rows.slice(index), ids = new Set(removed.map(row => row.msgId));
    if (reset) {
      reset.rows = removed;
      reset.turns = draft.turns?.filter(turn => ids.has(turn.turnId)) ?? [];
    }
    draft.turns = draft.turns?.filter(turn => !ids.has(turn.turnId));
    for (const entry of [...draft.inbox, ...draft.steers]) if (ids.has(entry.userMessageId)) entry.historyRemoved = true;
    if (draft.interactionResults) for (const id of ids) {
      const key = "msg:" + id, result = draft.interactionResults[key];
      if (reset && result) (reset.interactionResults ??= {})[key] = result;
      delete draft.interactionResults[key];
    }
    this.replaceTranscript(draft, draft.rows.slice(0, index));
    if (reset) { reset.cutRevision = draft.historyRevision; reset.continuation = draft.continuation ?? 0; }
    return removed.length;
  }

  private replaceTranscript(draft: SessionData, rows: CloudV2MessageRow[]): void {
    draft.replayPending = rows.length;
    draft.rows = rows; draft.messages = transcript(rows);
    draft.historyRevision = (draft.historyRevision ?? 0) + 1;
    draft.historyBeforeEpoch = draft.deliveryEpoch;
    draft.nativeSessionId = undefined; draft.executionId = undefined;
    draft.chat!.sessionId = null; draft.chat!.providerBinding = null; draft.chat!.providerMetadata = null;
    draft.chat!.updatedAt = Math.max(Date.now(), (draft.chat!.updatedAt ?? 0) + 1);
  }

  async undoReset(chatId: string, resetId: string, restoreFiles?: () => Promise<void>): Promise<{ transcriptRestored: boolean; messagesRestored: number }> {
    return this.change(chatId, async draft => {
      const reset = draft.resets?.find(record => record.resetId === resetId);
      if (!reset || (reset.replacementId && !pendingReplacement(draft, reset)))
        return { transcriptRestored: false, messagesRestored: 0 };
      await restoreFiles?.();
      const restore = !!reset.rows.length && reset.cutRevision === draft.historyRevision &&
        (!!reset.replacementId || reset.continuation === (draft.continuation ?? 0));
      if (restore) {
        if (reset.replacementId) {
          const index = draft.rows.findIndex(row => row.msgId === reset.replacementId);
          if (index >= 0) draft.rows.splice(index);
          draft.turns = draft.turns?.filter(turn => turn.turnId !== reset.replacementId);
          const entry = draft.inbox.find(item => item.userMessageId === reset.replacementId);
          if (entry) {
            entry.historyRemoved = true;
            if (entry.state === "queued") entry.state = "cancelled";
          }
        }
        this.replaceTranscript(draft, [...draft.rows, ...reset.rows]);
        if (reset.interactionResults) Object.assign(draft.interactionResults ??= {}, reset.interactionResults);
        draft.turns = [...(draft.turns ?? []), ...reset.turns];
        const ids = new Set(reset.rows.map(row => row.msgId));
        for (const entry of [...draft.inbox, ...draft.steers]) if (ids.has(entry.userMessageId)) delete entry.historyRemoved;
      }
      draft.resets = draft.resets?.filter(record => record.resetId !== resetId);
      return { transcriptRestored: restore, messagesRestored: restore ? reset.rows.length : 0 };
    });
  }

  messagesForTurn(chatId: string, turnId: string): AgentMessage[] {
    const messages = this.sessions.get(chatId)?.messages ?? [];
    const start = messages.findIndex(message => message.id === turnId);
    if (start < 0) return [];
    const next = messages.findIndex((message, index) => index > start && isUserTurnMessage(message) && !userTurnSteeredId(message));
    return messages.slice(start + 1, next < 0 ? undefined : next);
  }

  async saveTurn(turn: StoredTurn): Promise<AgentTextMessage | undefined> {
    let prompt: AgentTextMessage | undefined;
    await this.update(turn.chatId, draft => {
      const opening = draft.messages.find(message => message.id === turn.turnId);
      if (draft.historyRevision && !isUserTurnMessage(opening)) return;
      const turns = draft.turns ??= [];
      const index = turns.findIndex(value => value.turnId === turn.turnId);
      if (index < 0) turns.push(turn); else turns[index] = turn;
      if (!isUserTurnMessage(opening) || opening.kind !== "text") return;
      prompt = recordedPrompt(opening, turn, opening);
      if (JSON.stringify(prompt.turnSummary) !== JSON.stringify(opening.turnSummary)) {
        // The mirror uses this existing field to prove a newer summary after
        // a lost live event. Background captures can share a millisecond or
        // follow a clock correction, so every changed summary must advance.
        prompt.updatedAt = Math.max(Date.now(), (opening.updatedAt ?? opening.createdAt) + 1);
      }
      draft.messages = applyUpdate(draft.messages, { sessionId: "", update: { sessionUpdate: "user_message_recorded", message: prompt } });
      upsertRows(draft.rows, [persisted(prompt)]);
    });
    return prompt;
  }

  canRebind(chatId: string): boolean {
    const data = this.sessions.get(chatId);
    return data?.chat !== null && !established(data);
  }

  hasQueued(chatId: string, canClaim?: (entry: InboxEntry) => boolean): boolean {
    const entry = claimableHead(this.sessions.get(chatId));
    return !!entry && (!canClaim || canClaim(entry));
  }

  receipt(chatId: string, requestId: string): InboxEntry | undefined {
    return structuredClone(this.sessions.get(chatId)?.inbox.find((entry) => entry.requestId === requestId));
  }

  latestReceipt(chatId: string): InboxEntry | undefined {
    const inbox = this.sessions.get(chatId)?.inbox;
    for (let i = (inbox?.length ?? 0) - 1; i >= 0; i--) {
      if (inbox![i].state !== "queued") return structuredClone(inbox![i]);
    }
    return undefined;
  }

  steerReceipt(chatId: string, executionId: string, attemptId: string): SteerReceipt | undefined {
    return structuredClone(this.sessions.get(chatId)?.steers.find((entry) => entry.executionId === executionId && entry.attemptId === attemptId));
  }

  list(): { chats: ChatRow[]; chatDeletions: string[] } {
    return structuredClone({
      chats: [...this.sessions.values()].flatMap((value) => value.chat ? [value.chat] : []).sort((a, b) => b.updatedAt - a.updatedAt),
      chatDeletions: [...this.sessions.values()].filter((value) => !value.chat).map((value) => value.chatId),
    });
  }

  chatFeed(): ChatFeed { return { epoch: this.chatEpoch, sequence: this.chatSequence }; }

  /** The number of the newest change to this chat's rows: a window read now holds every change up to it. */
  messageFeed(chatId: string): ChatFeed { return { epoch: this.chatEpoch, sequence: this.messageLogs.get(chatId)?.last ?? 0 }; }

  /** What the latest window of `limit` rows (as `messages.window` reads it now) looks like to a reader whose window
   * holds every change up to `after`: unchanged, or the window's row IDs in order with only the rows inside it
   * changed since, and its turn opening's ID (its body only if that changed). `reset` when rows were removed since,
   * the chat is gone, the number is from another epoch or a change after it is no longer remembered, or the encoded
   * reply would not fit a bridge frame less MESSAGE_CHANGES_FRAME_RESERVE. */
  messageChangesSince(chatId: string, epoch: string, after: number, limit?: number, maxBytes = Number.POSITIVE_INFINITY):
    { messageFeed: ChatFeed; reset: true } | { messageFeed: ChatFeed; unchanged: true } |
    { messageFeed: ChatFeed; ids: string[]; messages: CloudV2MessageRow[]; turnOpeningId?: string; turnOpening?: CloudV2MessageRow } {
    const messageFeed = this.messageFeed(chatId), log = this.messageLogs.get(chatId), session = this.sessions.get(chatId);
    if (!session?.chat || epoch !== this.chatEpoch || after > messageFeed.sequence || log && (after < log.removedAt || after < log.trimmedAt))
      return { messageFeed, reset: true };
    if (after === messageFeed.sequence) return { messageFeed, unchanged: true };
    const changed = new Set(log?.entries.filter(entry => entry.sequence > after).flatMap(entry => entry.ids));
    const range = messageWindowRange(session.rows, limit, undefined), inside = session.rows.slice(range.start, range.end);
    const messages = inside.filter(row => changed.has(row.msgId));
    const opening = range.opening !== undefined ? session.rows[range.opening] : undefined;
    const sendOpening = !!opening && changed.has(opening.msgId);
    const reply = { messageFeed, ids: inside.map(row => row.msgId), messages,
      ...(opening ? { turnOpeningId: opening.msgId, ...(sendOpening ? { turnOpening: opening } : {}) } : {}) };
    // The encoded reply as the relay will carry it (UTF-8, JSON escaping included): sent whenever it fits a frame, even
    // if a full window would not; only a delta that cannot fit answers reset.
    // A reader's own bound (a relay-safe part) is honored too: over it, the reader reads the window in parts.
    if (Buffer.byteLength(JSON.stringify(reply)) > Math.min(MAX_BRIDGE_FRAME_BYTES - MESSAGE_CHANGES_FRAME_RESERVE, maxBytes)) return { messageFeed, reset: true };
    return structuredClone(reply);
  }

  private recordMessageChange(chatId: string, ids: string[], removed: boolean): void {
    const sequence = ++this.messageSequence;
    const log = this.messageLogs.get(chatId) ?? { last: 0, removedAt: 0, trimmedAt: 0, entries: [] };
    log.last = sequence;
    if (removed) { log.removedAt = sequence; this.forgetMessageChanges(log.entries.splice(0)); }
    this.messageLogs.set(chatId, log);
    const tail = log.entries.at(-1);
    if (tail && tail.ids.length === ids.length && tail.ids.every((id, index) => id === ids[index])) {
      tail.sequence = sequence;
      this.orderMessageChange(tail);
      return;
    }
    if (!ids.length) return;
    if (ids.length > CHAT_MESSAGE_CHANGE_ROWS) { log.trimmedAt = sequence; return; }
    const change: MessageChange = { chatId, sequence, ids, live: true, stamp: 0 };
    log.entries.push(change);
    this.messageChangeIds += ids.length;
    this.messageChangeEntries++;
    this.orderMessageChange(change);
    while (this.messageChangeIds > MESSAGE_CHANGE_IDS) {
      const oldest = this.messageChangeOrder.shift()!;
      if (!oldest.change.live || oldest.stamp !== oldest.change.stamp) continue;
      const owner = this.messageLogs.get(oldest.change.chatId);
      if (owner) {
        owner.entries = owner.entries.filter(entry => entry !== oldest.change);
        owner.trimmedAt = Math.max(owner.trimmedAt, oldest.change.sequence);
      }
      this.forgetMessageChanges([oldest.change]);
    }
  }

  /** Moves a change to the newest end of the eviction order. */
  private orderMessageChange(change: MessageChange): void {
    change.stamp = ++this.messageOrderStamp;
    this.messageChangeOrder.push({ change, stamp: change.stamp });
    this.compactMessageOrder();
  }

  /** A deleted chat keeps no change log; its number reads as reset. */
  private dropMessageLog(chatId: string): void {
    const log = this.messageLogs.get(chatId);
    if (!log) return;
    this.forgetMessageChanges(log.entries.splice(0));
    this.messageLogs.delete(chatId);
  }

  private forgetMessageChanges(entries: MessageChange[]): void {
    for (const entry of entries) {
      if (!entry.live) continue;
      entry.live = false;
      this.messageChangeIds -= entry.ids.length;
      this.messageChangeEntries--;
      entry.ids = [];
    }
    this.compactMessageOrder();
  }

  /** Drops superseded and forgotten positions once they outnumber the live ones. */
  private compactMessageOrder(): void {
    if (this.messageChangeOrder.length <= 1024 + 2 * this.messageChangeEntries) return;
    this.messageChangeOrder = this.messageChangeOrder.filter(item => item.change.live && item.stamp === item.change.stamp);
  }

  /** The current row (or deletion) of each chat changed after `after`, or
   * `reset` when that number is from another epoch or no longer remembered. */
  chatChangesSince(epoch: string, after: number): { chatFeed: ChatFeed; reset: true } | { chatFeed: ChatFeed; chats: ChatRow[]; chatDeletions: string[] } {
    const chatFeed = this.chatFeed();
    const oldest = this.chatSequence - this.chatChanges.length;
    if (epoch !== this.chatEpoch || after > this.chatSequence || after < oldest) return { chatFeed, reset: true };
    const ids = [...new Set(this.chatChanges.slice(after - oldest))];
    const chats: ChatRow[] = [], chatDeletions: string[] = [];
    for (const id of ids) {
      const chat = this.sessions.get(id)?.chat;
      if (chat) chats.push(chat);
      else chatDeletions.push(id);
    }
    return structuredClone({ chatFeed, chats, chatDeletions });
  }

  titleSeeds(chatIds: readonly string[]) {
    return [...new Set(chatIds.slice(0, 50))].flatMap(chatId => {
      const session = this.sessions.get(chatId);
      if (!session?.chat) return [];
      const index = session.messages.findIndex(message => message.kind === "text" && message.role === "user"
        && message.localNote == null && typeof message.text === "string");
      const first = session.messages[index];
      if (first?.kind !== "text" || !first.text.trim()) return [];
      const answered = session.messages.slice(index + 1).some(message => isTitleSeedToolReply(message) ||
        (message.kind === "text" && message.role === "agent" && message.modelFallback == null && message.wakeupNotice == null && !!message.text.trim())) ||
        session.inbox.some(entry => entry.userMessageId === first.id && ["completed", "failed", "cancelled", "interrupted"].includes(entry.state));
      // The renderer's title request keeps the first 400 and last 100 Unicode
      // characters. Bound the wire payload to that same input, without secrets
      // or full transcripts leaving the VM just to name a chat.
      const chars = Array.from(first.text.trim());
      const prompt = chars.length <= 500 ? chars.join("") : chars.slice(0, 400).join("") + chars.slice(-100).join("");
      return [{ chatId, messageId: first.id, prompt, answered }];
    });
  }

  summariesForFolder(folder: string, excludeChatId?: string) {
    return [...this.sessions.values()].filter(session => session.chat?.folder === folder && session.chatId !== excludeChatId)
      .sort((a, b) => b.chat!.createdAt - a.chat!.createdAt || (b.ordinal ?? 0) - (a.ordinal ?? 0)).flatMap(session => {
        const chat = session.chat!;
        const user = session.messages.filter(message => message.kind === "text" && message.role === "user");
        if (!user.length) return [];
        const first = user.find(message => message.kind === "text" && typeof message.text === "string");
        return [{ chatId: chat.id, title: chat.title, folder: chat.folder, summary: first?.kind === "text" ? first.text : "", summaryAt: 0,
          agentId: chat.agentId, agentName: chat.agentName, userMessageCount: user.length,
          lastMessageAt: lastVisibleMessageAt(session) }];
      });
  }

  async upsert(input: unknown): Promise<void> {
    const chat = coerceChat(input);
    if (!chat) return;
    await this.change(chat.id, (draft) => {
      const previous = draft.chat;
      if (previous) {
        // Devices push whole rows. An older one comes from a copy compared
        // against stale data; accepting it lets two devices overwrite each
        // other forever. Equal times still apply: older builds changed pickers
        // without touching updatedAt.
        if (chat.updatedAt < previous.updatedAt) return;
        if (established(draft) && chat.agentId !== previous.agentId) throw new Error("This chat belongs to a different agent.");
        draft.chat = { ...chat, createdAt: previous.createdAt, composerModeRevision: previous.composerModeRevision,
          sessionId: previous.sessionId, providerBinding: previous.providerBinding, providerMetadata: previous.providerMetadata };
      } else draft.chat = chat;
    }, chat);
  }

  /** Serialize selection with the inbox and imported history. Only untouched
   * conversations may change provider; a queued first Send already owns it. */
  async selectAgent(input: { id: string; folder: string; agentId: string; agentName: string; model?: string; effort?: string; fast?: boolean; speed?: ChatSpeed; executionId: string;
    /** Only the row this call creates takes it; an existing chat is never renamed. */
    title?: string }, admit: () => void): Promise<ChatRow> {
    const { executionId, ...selection } = input;
    const initial = coerceChat({ ...selection, createdAt: Date.now(), updatedAt: Date.now() })!;
    return this.change(input.id, (draft) => {
      admit();
      draft.executionId = executionId;
      const chat = draft.chat!;
      if (chat.agentId !== input.agentId) {
        if (established(draft)) throw new WorkspaceError("session-expired", "This conversation belongs to another agent.");
        chat.agentId = input.agentId; chat.agentName = input.agentName;
        chat.model = input.model ?? null; chat.effort = input.effort ?? "";
        chat.fast = input.fast ?? false; chat.speed = input.speed;
        chat.updatedAt = Date.now();
      } else if (!established(draft)) {
        if (input.model !== undefined && input.model !== chat.model) { chat.model = input.model; chat.effort = ""; }
        if (input.effort !== undefined) chat.effort = input.effort;
        if (input.fast !== undefined) { chat.fast = input.fast; chat.speed = input.speed; }
      }
      return chat;
    }, initial);
  }

  /** Moves an established chat to another provider in place. The old provider's
   * resume identity never carries across families, so it is cleared with the
   * agent change. Returns false when the chat is no longer on `fromAgentId`. */
  async switchAgent(chatId: string, input: { fromAgentId: string; agentId: string; agentName: string; model: string | null; effort: string; fast: boolean; speed?: ChatSpeed; row?: CloudV2MessageRow }): Promise<boolean> {
    return this.change(chatId, (draft) => {
      const chat = draft.chat;
      if (!chat || chat.agentId !== input.fromAgentId) return false;
      if (pendingInput(draft)) throw new WorkspaceError("VALIDATION_FAILED", "Send or remove queued messages before switching agent.");
      // The switch marker is worker-authored, so unlike a legacy import it is
      // kept after a history cut.
      if (input.row && !draft.rows.some(existing => existing.msgId === input.row!.msgId)) {
        upsertRows(draft.rows, [input.row]);
        draft.messages = [...draft.messages, ...transcript([input.row])];
        draft.continuation = (draft.continuation ?? 0) + 1;
      }
      // A restarted worker has no live route for closeChat to retire, so the
      // old provider's execution must not stay adoptable by the new agent.
      draft.nativeSessionId = undefined; draft.executionId = undefined;
      chat.agentId = input.agentId; chat.agentName = input.agentName;
      chat.model = input.model; chat.effort = input.effort; chat.fast = input.fast; chat.speed = input.speed;
      chat.sessionId = null; chat.providerBinding = null; chat.providerMetadata = null;
      chat.updatedAt = Date.now();
      return true;
    });
  }

  hasPendingInput(chatId: string): boolean { return pendingInput(this.sessions.get(chatId)); }

  /** A control-plane rename or archive: title and archived only, never
   * updatedAt, and each version at most once. Unknown or deleted chats are
   * left for a later offer. */
  async applyChatEdit(edit: CloudV2ChatEdit): Promise<"unknown" | "applied" | "already"> {
    if (!this.sessions.get(edit.chatId)?.chat) return "unknown";
    return this.change(edit.chatId, (draft) => {
      const chat = draft.chat;
      if (!chat) return "unknown";
      if (draft.appliedChatEdit !== undefined && BigInt(draft.appliedChatEdit) >= BigInt(edit.version)) return "already";
      if (edit.title !== undefined) chat.title = edit.title.trim();
      if (edit.archived !== undefined) chat.archived = edit.archived;
      draft.appliedChatEdit = edit.version;
      return "applied";
    }).catch(error => { if (error instanceof Error && error.message === "Cloud conversation was deleted.") return "unknown" as const; throw error; });
  }

  async bind(chatId: string, agentId: string, nativeSessionId: string): Promise<void> {
    await this.update(chatId, (draft) => {
      if (draft.chat!.agentId && draft.chat!.agentId !== agentId) throw new Error("This chat belongs to a different agent.");
      draft.nativeSessionId = nativeSessionId;
      draft.chat!.agentId = agentId;
      draft.chat!.sessionId = nativeSessionId;
      draft.chat!.providerBinding = providerBindingForResume(agentId, nativeSessionId);
    });
  }

  async delete(chatId: string): Promise<void> {
    // Tombstones also cover an unknown id, so a delayed renderer upsert cannot
    // resurrect a conversation after a deletion races its initial creation.
    await this.change(chatId, (draft) => {
      draft.chat = null; draft.rows = []; draft.messages = []; draft.inbox = []; draft.steers = []; draft.turns = []; draft.pendingInteractions = []; delete draft.interactionResults; draft.resets = [];
      delete draft.parkedPlan;
      draft.nativeSessionId = undefined; draft.executionId = undefined; draft.paused = true;
    }, null, true);
  }

  window(chatId: string, limit = 200, before?: number): MessageWindow {
    this.requireReadable(chatId);
    return messageWindow(this.sessions.get(chatId)?.rows ?? [], limit, before);
  }

  older(chatId: string, beforeMsgId: string, limit = 200): MessageWindow {
    this.requireReadable(chatId);
    const rows = this.sessions.get(chatId)?.rows ?? [];
    const index = rows.findIndex((row) => row.msgId === beforeMsgId);
    return index < 0 ? { messages: [] } : messageWindow(rows, limit, index + 1);
  }

  /** The first part of a window read bounded to `budget` encoded bytes: the latest window, or the older page
   * before `beforeMsgId`. It holds the newest rows that fit; `continuation` names the rest (`windowPart`). A row too
   * large for any part (and a large turn opening) is sent as a stub with its payload length, its payload read by
   * `rowPart`. */
  boundedWindow(chatId: string, read: { limit?: number; before?: number; beforeMsgId?: string }, budget: number): BoundedWindow {
    this.requireReadable(chatId);
    const rows = this.sessions.get(chatId)?.rows ?? [];
    let range: { start: number; end: number; opening?: number } = { start: 0, end: 0 };
    if (read.beforeMsgId === undefined) range = messageWindowRange(rows, read.limit, read.before);
    else {
      const index = rows.findIndex(row => row.msgId === read.beforeMsgId);
      if (index >= 0) range = messageWindowRange(rows, read.limit, index + 1);
    }
    const feed = this.messageFeed(chatId), position = { epoch: feed.epoch, after: feed.sequence };
    return boundedSlice(rows, range.start, range.end, budget, position,
      range.opening !== undefined ? rows[range.opening] : undefined, row => this.keepStub(chatId, position, row));
  }

  /** The next part of a bounded read, or null when it can no longer be completed consistently: a row was removed
   * (positions moved) or a row of this range changed since its first part, the change log no longer covers that,
   * or the worker run or chat changed. Appends and edits of other rows (streaming) do not matter. */
  windowPart(chatId: string, cursor: WindowCursor, budget: number): BoundedWindow | null {
    this.requireReadable(chatId);
    const rows = this.sessions.get(chatId)?.rows, changed = this.changedSince(chatId, cursor);
    if (!rows || !changed || cursor.start < 0 || cursor.end < cursor.start || cursor.end > rows.length) return null;
    if (changed.size) for (let index = cursor.start; index < cursor.end; index++) if (changed.has(rows[index]!.msgId)) return null;
    return boundedSlice(rows, cursor.start, cursor.end, budget, cursor, undefined, row => this.keepStub(chatId, cursor, row));
  }

  /** Part of one row's payload from `offset` (UTF-16 units) within `budget` encoded bytes, or null as for windowPart
   * when the row changed. `done` once the payload is complete. */
  rowPart(chatId: string, msgId: string, offset: number, cursor: Pick<WindowCursor, "epoch" | "after">, budget: number): { chunk: string; done: boolean } | null {
    this.requireReadable(chatId);
    // The version this read's stub was taken from, while kept: a row still streaming does not restart the read.
    const kept = this.stubs.get(stubKey(chatId, cursor, msgId)), log = this.messageLogs.get(chatId);
    // A kept version stands for edits since (a streaming answer), never across a removal, a replaced history, a
    // deleted chat or another worker run: those reset the read.
    if (kept && (!this.sessions.get(chatId)?.chat || cursor.epoch !== this.chatEpoch || (log && log.removedAt > cursor.after))) return null;
    let payload = kept?.payload;
    if (payload === undefined) {
      const row = this.sessions.get(chatId)?.rows.find(candidate => candidate.msgId === msgId), changed = this.changedSince(chatId, cursor);
      if (!row || !changed || changed.has(msgId)) return null;
      payload = row.payload;
    }
    return rowPart(payload, offset, budget);
  }

  /** Keeps the version of a row sent as a stub for its read's pieces, bounded in total size and age. */
  private keepStub(chatId: string, position: { epoch: string; after: number }, row: CloudV2MessageRow): void {
    const key = stubKey(chatId, position, row.msgId), now = Date.now();
    if (this.stubs.has(key)) return;
    for (const [old, entry] of this.stubs) if (now - entry.at > STUB_KEEP_MS) { this.stubs.delete(old); this.stubChars -= entry.payload.length; }
    if (row.payload.length > STUB_MAX_CHARS) return;
    while (this.stubChars + row.payload.length > STUB_MAX_CHARS && this.stubs.size) {
      const [old, entry] = this.stubs.entries().next().value!;
      this.stubs.delete(old); this.stubChars -= entry.payload.length;
    }
    this.stubs.set(key, { payload: row.payload, at: now });
    this.stubChars += row.payload.length;
  }

  /** Row IDs changed in this chat after `after`, or null when that can no longer be known. */
  private changedSince(chatId: string, cursor: Pick<WindowCursor, "epoch" | "after">): Set<string> | null {
    const log = this.messageLogs.get(chatId);
    if (!this.sessions.get(chatId)?.chat || cursor.epoch !== this.chatEpoch || cursor.after > this.messageFeed(chatId).sequence ||
        (log && (log.removedAt > cursor.after || log.trimmedAt > cursor.after))) return null;
    return new Set(log?.entries.filter(entry => entry.sequence > cursor.after).flatMap(entry => entry.ids));
  }

  async importMessages(chatId: string, input: unknown[]): Promise<number> {
    if (input.length > 5000) throw new Error("messages.import: batch too large (max 5000 messages).");
    const rows = input.flatMap((value) => {
      if (!value || typeof value !== "object") return [];
      const row = value as Record<string, unknown>;
      const parsed = CloudV2MessageRowSchema.safeParse({ msgId: row.msgId, kind: typeof row.kind === "string" ? row.kind : "", payload: row.payload, createdAt: typeof row.createdAt === "number" ? row.createdAt : 0 });
      if (!parsed.success) return [];
      try { JSON.parse(parsed.data.payload); return [parsed.data]; } catch { return []; }
    });
    let imported = 0;
    await this.update(chatId, (draft) => {
      if (this.cutting.has(chatId)) throw new WorkspaceError("CONVERSATION_MUTATING", "This conversation is being reset.");
      // Legacy imports carry no cut revision. After a worker-owned cut, none
      // can prove they precede its retained history rather than resurrect it.
      if (draft.historyRevision) return;
      imported = rows.length;
      if (rows.some(row => !draft.rows.some(existing => existing.msgId === row.msgId))) draft.continuation = (draft.continuation ?? 0) + 1;
      const turns = new Map(draft.turns?.map(turn => [turn.turnId, turn]));
      const current = new Map(draft.messages.map((message) => [message.id, message]));
      // Another device can import an older prompt. Reapply the worker's own
      // summary, and never accept a snapshot claim for an unrecorded turn.
      const canonicalRows = rows.map(row => {
        const message = JSON.parse(row.payload);
        if (message?.kind === "text" && message.role === "user")
          return { ...row, payload: JSON.stringify(recordedPrompt(message, message.id === row.msgId ? turns.get(row.msgId) : undefined, current.get(row.msgId))) };
        if (message?.kind === "tool") {
          const previous = current.get(row.msgId);
          const pending = draft.pendingInteractions?.some(value => (value.kind === "question" ? value.request.toolCallId : value.request.toolCall.toolCallId) === message.toolCallId);
          const kept = pending && previous?.kind === "tool" ? previous : retainInteractionResult(previous, message);
          return { ...row, payload: JSON.stringify(kept) };
        }
        return row;
      });
      upsertRows(draft.rows, canonicalRows);
      const incoming = new Map(transcript(canonicalRows).map((message) => [message.id, message]));
      if ([...incoming.values()].some(message => changedUserText(current.get(message.id), message)))
        draft.userRevision = (draft.userRevision ?? 0) + 1;
      draft.messages = draft.rows.flatMap((row) => {
        const message = incoming.get(row.msgId) ?? current.get(row.msgId);
        return message ? [message] : [];
      });
    });
    return imported;
  }

  async saveInteraction(chatId: string, value: SavedInteraction, notification: SessionNotification): Promise<void> {
    await this.update(chatId, draft => {
      if (draft.executionId !== value.request.executionId) throw new WorkspaceError("session-expired", "This execution has ended.");
      if (value.kind === "permission") dismissParkedPlan(draft);
      (draft.pendingInteractions ??= []).push(value);
      recordInteraction(draft, notification, value.kind === "permission" ? { permission: { state: "waiting" } } : undefined);
    });
  }

  async finishInteraction(chatId: string, value: SavedInteraction, notification: SessionNotification, result: InteractionRecord): Promise<void> {
    await this.update(chatId, draft => {
      if (draft.executionId !== value.request.executionId ||
          !draft.pendingInteractions?.some(item => item.id === value.id && item.kind === value.kind))
        throw new WorkspaceError("session-expired", "This request is no longer pending.");
      draft.pendingInteractions = (draft.pendingInteractions ?? []).filter(item => item.id !== value.id);
      recordInteraction(draft, notification, result);
    });
  }

  async parkInteraction(chatId: string, value: SavedInteraction): Promise<SessionNotification | undefined> {
    if (!isResumablePlan(value)) return undefined;
    return this.change(chatId, draft => {
      if (draft.executionId !== value.request.executionId ||
          !draft.pendingInteractions?.some(item => item.id === value.id && item.kind === value.kind))
        throw new WorkspaceError("session-expired", "This request is no longer pending.");
      return parkPlan(draft, value);
    });
  }

  hasParkedPlan(chatId: string): boolean {
    return !!this.sessions.get(chatId)?.parkedPlan;
  }

  /** Chats whose running turn waits for its plan to be reviewed. */
  openPlanChats(): string[] {
    return [...this.sessions.values()].filter(value => value.chat?.agentId === "claude" && value.pendingInteractions?.some(isResumablePlan))
      .map(value => value.chatId);
  }

  /** A workspace Stop ends the turn, not the plan it waited on. It raises the number of a chat with a turn under way by
   * one, which the next start would read as a Stop of the conversation. Any other number holds such a Stop. */
  async keepPlanThroughWorkspaceStop(chatId: string, epoch: string): Promise<void> {
    await this.update(chatId, draft => {
      if (BigInt(epoch) === BigInt(draft.deliveryEpoch ?? "0") + 1n) advanceDeliveryEpoch(draft, epoch, true);
    });
  }

  async dismissCreatorPlans(publish: (chatId: string, notification: SessionNotification) => Promise<void>): Promise<void> {
    for (const [chatId, session] of this.sessions) {
      if (!session.parkedPlan || session.parkedPlan.userId !== undefined) continue;
      const dismissed = await this.change(chatId, draft => draft.parkedPlan?.userId === undefined
        ? dismissParkedPlan(draft, "Dismissed because this plan was created before individual execution was enabled. Request a new plan to review it.")
        : undefined);
      if (dismissed) await publish(chatId, dismissed);
    }
  }

  async setPermissionMode(chatId: string, mode: CloudPermissionMode, modeId: string, current: () => void,
    dismissPlan: boolean): Promise<SessionNotification | undefined> {
    return this.change(chatId, draft => {
      current();
      draft.chat!.permissionMode = mode === "plan" ? "plan" : "danger";
      draft.chat!.lastModeId = modeId;
      return dismissPlan ? dismissParkedPlan(draft) : undefined;
    });
  }

  parkedPlanText(chatId: string, id: string, userId: string | undefined): string {
    const waiting = currentParkedPlan(this.sessions.get(chatId), id);
    if (waiting.userId !== userId) throw new WorkspaceError("session-expired", "This plan is no longer waiting for your review.");
    return (waiting.request.toolCall.rawInput as { plan: string }).plan;
  }

  async settleParkedPlan(chatId: string, executionId: string, requestId: string, mode: CloudPermissionMode,
    current: () => boolean, reviewerUserId: string | undefined, start: () => void): Promise<SessionNotification> {
    return this.change(chatId, draft => {
      const entry = draft.inbox.find(item => item.requestId === requestId);
      if (!current() || draft.executionId !== executionId || !entry?.planReview || !entry.outbox || entry.state !== "running" || entry.cancelRequested ||
          entry.outbox.epoch !== (draft.deliveryEpoch ?? "0"))
        throw new WorkspaceError("session-expired", "This plan review is no longer current.");
      const waiting = currentParkedPlan(draft, entry.planReview.id);
      if (waiting.userId !== reviewerUserId || entry.reviewerUserId !== reviewerUserId)
        throw new WorkspaceError("session-expired", "This plan is no longer waiting for your review.");
      const approved = entry.planReview.decision === "approve";
      if (mode !== (approved ? "bypass" : "plan")) throw new WorkspaceError("invalid-params", "Invalid Cloud plan review mode.");
      const choice = waiting.request.options.find(option => option.kind === (approved ? "allow_once" : "reject_once"));
      const response = choice ? { outcome: { outcome: "selected" as const, optionId: choice.optionId } } : cancelledInteraction(waiting);
      const notification = interactionSettled(waiting, response);
      if (notification.update.sessionUpdate === "tool_call_update") {
        notification.update.rawOutput = { ...notification.update.rawOutput as object, zerosPlanReview: waiting.id };
      }
      draft.chat!.permissionMode = approved ? "danger" : "plan";
      draft.chat!.lastModeId = mode;
      recordUser(draft, entry);
      recordInteraction(draft, notification, interactionRecord(waiting, response, { reason: "answered" }));
      delete draft.parkedPlan;
      return notification;
    }, undefined, false, () => {
      if (!current()) throw new WorkspaceError("session-expired", "This plan review is no longer current.");
      start();
    });
  }

  async fold(chatId: string, notification: SessionNotification, currentOwner?: () => boolean): Promise<false | void> {
    return this.serialize(chatId, () => {
      if (this.cutting.has(chatId)) return false;
      if (currentOwner && !currentOwner()) return;
      const current = this.sessions.get(chatId);
      if (!current) throw new Error("Unknown chat.");
      if (!current.chat) throw new Error("Cloud conversation was deleted.");
      if (this.writeFailures.has(chatId)) throw new Error("Cannot save this conversation.");
      const previous = current.messages;
      if (notification.update.sessionUpdate === "tool_call_update" || notification.update.sessionUpdate === "tool_call") {
        const update = notification.update;
        const saved = previous.find(message => message.kind === "tool" && message.toolCallId === update.toolCallId);
        if (parkedReview(saved)) return false;
        if (dismissal(saved) && saved?.kind === "tool") notification = { ...notification,
          update: { ...update, status: "failed", rawOutput: saved.rawOutput } };
      }
      const { messages: folded, rows: changed, userChanged } = foldTranscript(previous, notification);
      if (!changed.length) return;
      // Keep immutable message objects and row payload strings shared. A token
      // must not clone or JSON-encode all earlier turns in a long conversation.
      const rows = current.rows.slice();
      upsertRows(rows, changed);
      // A failed start can arrive through the live stream or finish(). The
      // matching notice is part of the prompt, not a continuation past it.
      const update = notification.update;
      const failure = update.sessionUpdate === "error_notice" && update.turnFailure?.turnId;
      const failedStart = failure && current.resets?.some(reset =>
        reset.replacementId === failure && reset.cutRevision === current.historyRevision);
      const continuation = (current.continuation ?? 0) + (!failedStart && changed.some(row =>
        !current.rows.some(existing => existing.msgId === row.msgId)) ? 1 : 0);
      const next = { ...current, continuation, messages: folded, rows };
      if (userChanged) next.userRevision = (current.userRevision ?? 0) + 1;
      this.sessions.set(chatId, next);
      this.recordMessageChange(chatId, changed.map(row => row.msgId), false);
      this.dirty.add(chatId);
      if (!this.timers.has(chatId)) {
        // Crash window: 500 ms of streamed transcript plus in-flight disk I/O.
        // Inbox, metadata and turn completion remain immediately durable.
        const timer = setTimeout(() => {
          this.timers.delete(chatId);
          void this.flushChat(chatId).catch((error: unknown) => {
            this.writeFailures.set(chatId, error);
            for (const listener of this.errorListeners) listener(chatId);
          });
        }, 500);
        timer.unref?.();
        this.timers.set(chatId, timer);
      }
      for (const listener of this.listeners) listener(structuredClone({ chatId, rows: changed }));
    });
  }

  async enqueue(chatId: string, input: PromptInput, admit?: () => void, edit?: (draft: SessionData) => Promise<void>): Promise<{ entry: InboxEntry; duplicate: boolean }> {
    return this.change(chatId, async (draft) => {
      admit?.();
      const existing = draft.inbox.find((entry) => entry.requestId === input.requestId || entry.userMessageId === input.userMessageId);
      if (existing) {
        if (JSON.stringify(existing.prompt) !== JSON.stringify(input.prompt) || JSON.stringify(existing.bubble) !== JSON.stringify(input.bubble) ||
            existing.planReview?.id !== input.planReview?.id || existing.planReview?.decision !== input.planReview?.decision ||
            existing.reviewerUserId !== input.reviewerUserId || existing.speed !== input.speed ||
            existing.senderUserId !== undefined && input.senderUserId !== undefined && existing.senderUserId !== input.senderUserId)
          throw new Error("That message was already submitted with different content.");
        if (!input.planReview && input.outbox) this.numbered(draft, input.outbox.epoch);
        // Offered again after a restart ended it here: the control plane had taken this declined steer back, so no agent has it.
        if (input.outbox && existing.state === "interrupted" && existing.outbox?.steerDeclined) {
          existing.state = "queued"; existing.error = undefined; existing.outbox.dispatchId = undefined;
        }
        if (input.outbox) existing.outbox = { ...input.outbox, ...existing.outbox, deliveryId: input.outbox.deliveryId,
          acknowledged: false, reported: undefined };
        if (input.senderUserId) existing.senderUserId ??= input.senderUserId;
        if (input.senderName) existing.senderName ??= input.senderName;
        return { entry: existing, duplicate: true };
      }
      if (input.planReview) {
        const waiting = currentParkedPlan(draft, input.planReview.id);
        if (waiting.userId !== input.reviewerUserId || input.outbox?.epoch !== (draft.deliveryEpoch ?? "0"))
          throw new WorkspaceError("session-expired", "This plan is no longer waiting for your review.");
        if (draft.inbox.some(entry => entry.planReview?.id === waiting.id && (entry.state === "queued" || entry.state === "running")))
          throw new WorkspaceError("session-expired", "A decision for this plan is already awaiting confirmation.");
      } else if (input.outbox) this.numbered(draft, input.outbox.epoch);
      // The server offers a later sequence only once earlier queued deliveries
      // have settled. A refused speed delivery can therefore never hold the head.
      if (input.outbox) draft.inbox = draft.inbox.filter(item =>
        !item.speed || item.state !== "queued" || !item.outbox || item.outbox.acknowledged || item.outbox.dispatchId ||
        BigInt(item.outbox.sequence) >= BigInt(input.outbox!.sequence));
      if (edit) await edit(draft);
      const entry: InboxEntry = { ...input, state: "queued" };
      draft.continuation = (draft.continuation ?? 0) + 1;
      // A new explicit Send resumes Stop's pause and takes precedence over
      // retained follow-ups; a duplicate receipt lookup never releases it.
      const firstQueued = draft.inbox.findIndex((item) => item.state === "queued");
      if (draft.paused && firstQueued >= 0) draft.inbox.splice(firstQueued, 0, entry);
      else draft.inbox.push(entry);
      if (edit) recordUser(draft, entry);
      draft.paused = false;
      return { entry, duplicate: false };
    });
  }

  async claim(chatId: string, canClaim?: (entry: InboxEntry) => boolean): Promise<InboxEntry | undefined> {
    return this.change(chatId, (draft) => {
      if (draft.inbox.some((entry) => entry.state === "running")) return undefined;
      const entry = claimableHead(draft);
      if (!entry || canClaim && !canClaim(entry)) return undefined;
      if (!entry.planReview) dismissParkedPlan(draft);
      if (!entry.outbox) { entry.state = "running"; recordUser(draft, entry); }
      return entry;
    });
  }

  async finish(chatId: string, requestId: string, response?: PromptResponse, error?: string, failureNotice?: SessionNotification, failure?: BridgeAgentFailure, modelOverloaded = false): Promise<void> {
    await this.update(chatId, (draft) => {
      const entry = draft.inbox.find((entry) => entry.requestId === requestId);
      if (!entry || (entry.state !== "running" && !(entry.outbox && entry.state === "queued"))) return;
      if (entry.outbox && !entry.planReview) recordUser(draft, entry);
      entry.state = entry.accessEnded ? "interrupted" : entry.cancelRequested || response?.stopReason === "cancelled" ? "cancelled" : error ? "failed" : "completed";
      entry.response = entry.state === "cancelled" ? { ...response, stopReason: "cancelled" } : response;
      entry.error = error;
      if (entry.state === "failed" && failure) entry.failure = failure;
      if (entry.state === "failed" && entry.outbox && modelOverloaded) entry.modelOverloaded = true;
      if (entry.state === "failed" && failureNotice) {
        // The reporter observes this terminal state as soon as change() saves
        // it. Commit the user row and notice in that same durable snapshot.
        recordNotification(draft, failureNotice);
      }
    });
  }

  async retireExecution(chatId: string, executionId: string): Promise<void> {
    if (this.sessions.get(chatId)?.executionId !== executionId) return;
    await this.update(chatId, (draft) => { if (draft.executionId === executionId) draft.executionId = undefined; });
  }

  outboxEntries(chatId?: string): Array<{ chatId: string; entry: InboxEntry }> {
    return structuredClone([...this.sessions.values()].filter(value => value.chat && (!chatId || value.chatId === chatId))
      .flatMap(value => value.inbox.filter(entry => entry.outbox).map(entry => ({ chatId: value.chatId, entry }))));
  }

  async receiveOutbox(item: CloudV2PromptDelivery, admit?: () => void, reviewerUserId?: string, edit?: (draft: SessionData) => Promise<void>): Promise<InboxEntry> {
    const { payload, receipt, deliveryId } = item;
    const { entry } = await this.enqueue(payload.chatId, { requestId: `outbox:${payload.userMessageId}`,
      userMessageId: payload.userMessageId, prompt: payload.prompt, bubble: payload.bubble, startedAt: payload.startedAt,
      ...(item.senderUserId ? { senderUserId: item.senderUserId } : {}),
      ...(item.senderUserId && item.senderName ? { senderName: item.senderName } : {}),
      ...(payload.planReview ? { planReview: payload.planReview, reviewerUserId } : {}),
      ...(payload.speed !== undefined ? { speed: payload.speed } : {}),
      outbox: { deliveryId, epoch: receipt.epoch, sequence: receipt.sequence, model: payload.model, effort: payload.effort, mode: payload.mode, permissionMode: payload.permissionMode, acknowledged: false } }, admit, edit);
    return entry;
  }

  async acknowledgeOutbox(chatId: string, requestId: string, state: CloudV2PromptState): Promise<void> {
    await this.update(chatId, draft => {
      const entry = draft.inbox.find(value => value.requestId === requestId);
      if (!entry?.outbox) return;
      entry.outbox.acknowledged = true;
      if (entry.state === "queued" && (["cancelled", "failed", "interrupted", "completed"].includes(state) ||
          BigInt(entry.outbox.epoch) < BigInt(draft.deliveryEpoch ?? "0"))) {
        entry.state = state === "failed" || state === "interrupted" || state === "completed" ? state : "cancelled";
        entry.cancelRequested = true;
      }
    });
  }

  /** This is the narrow uncertainty boundary: after this fsync a crash may
   * have reached the provider. A new process reports interrupted, never replay. */
  async prepareOutboxDispatch(chatId: string, requestId: string, steering = false): Promise<InboxEntry | undefined> {
    return this.change(chatId, draft => {
      const entry = draft.inbox.find(value => value.requestId === requestId);
      if (!entry?.outbox || entry.state !== "queued" || !entry.outbox.acknowledged || entry.cancelRequested ||
          BigInt(entry.outbox.epoch) < BigInt(draft.deliveryEpoch ?? "0")) return undefined;
      entry.outbox.dispatchId ??= randomUUID();
      entry.state = "running";
      if (!steering && !entry.planReview) recordUser(draft, entry);
      return entry;
    });
  }

  async finishOutboxSteer(chatId: string, requestId: string, outcome: SteerOutcome, turnId: string, cancelled = false): Promise<void> {
    await this.update(chatId, draft => {
      const entry = draft.inbox.find(value => value.requestId === requestId);
      if (!entry?.outbox || entry.state !== "running") return;
      if (entry.accessEnded) entry.state = "interrupted";
      // Only a confirmed Codex read wins a race with Stop. Revocation still wins.
      else if (cancelled || (entry.cancelRequested && !(draft.chat?.agentId === "codex" && outcome === "delivered"))) entry.state = "cancelled";
      else if (outcome === "queued") { entry.state = "queued"; entry.outbox.steerDeclined = true; }
      else if (outcome === "delivered") { entry.state = "completed"; entry.outbox.accepted = true; recordUser(draft, entry, turnId); }
      else entry.state = "interrupted";
    });
  }

  /** The control plane took this declined message back. Its delivery is named after the declined dispatch from now on, so
   * that a late begin under the old one is refused, and its next begin gets a new dispatch. */
  async releaseOutboxDispatch(chatId: string, requestId: string, dispatchId: string): Promise<void> {
    await this.update(chatId, draft => {
      const entry = draft.inbox.find(value => value.requestId === requestId);
      if (entry?.outbox?.dispatchId === dispatchId) { entry.outbox.deliveryId = dispatchId; entry.outbox.dispatchId = undefined; }
    });
  }

  async acceptOutbox(chatId: string, requestId: string): Promise<void> {
    await this.update(chatId, draft => {
      const entry = draft.inbox.find(value => value.requestId === requestId);
      if (entry?.outbox && entry.state === "running") entry.outbox.accepted = true;
    });
  }

  async reportOutbox(chatId: string, requestId: string, state: CloudV2PromptState): Promise<void> {
    await this.update(chatId, draft => {
      const entry = draft.inbox.find(value => value.requestId === requestId);
      if (entry?.outbox) entry.outbox.reported = state;
    });
  }

  /** Null ends everything saved and leaves the chat's number alone. Only the control plane gives one: a higher number
   * of its own would make this machine drop every later message. */
  async stopOutbox(chatId: string, epoch: string | null): Promise<void> {
    if (!this.metadata(chatId)?.chat) return;
    await this.update(chatId, draft => {
      if (epoch !== null) this.numbered(draft, epoch);
      for (const entry of draft.inbox) if (entry.outbox && (epoch === null || BigInt(entry.outbox.epoch) < BigInt(epoch))) {
        // Nobody asked to stop what lost access ends, unless a Stop came first.
        if (epoch === null && entry.state === "running" && !entry.cancelRequested) entry.accessEnded = true;
        if (entry.state === "queued") entry.state = epoch === null ? "interrupted" : "cancelled";
        if (entry.state === "running" || entry.state === "cancelled") entry.cancelRequested = true;
      }
    });
  }

  /** The control plane's own number for this chat. It never falls, so a higher one saved before this process started was
   * raised here by an earlier version. The control plane's counts. */
  private numbered(draft: SessionData, epoch: string): void {
    if (!this.numberedChats.has(draft.chatId) && BigInt(epoch) < BigInt(draft.deliveryEpoch ?? "0")) draft.deliveryEpoch = epoch;
    advanceDeliveryEpoch(draft, epoch);
    this.numberedChats.add(draft.chatId);
  }

  deliveryEpoch(chatId: string): string { return this.sessions.get(chatId)?.deliveryEpoch ?? "0"; }

  async stop(chatId: string, current: () => boolean = () => true, preservePlan = false): Promise<void> {
    await this.update(chatId, (draft) => {
      if (!current()) return;
      if (!preservePlan) dismissParkedPlan(draft);
      draft.paused = true;
      for (const entry of draft.inbox) if (entry.state === "running") entry.cancelRequested = true;
    });
  }

  async update(chatId: string, edit: (draft: SessionData) => void): Promise<void> { await this.change(chatId, edit); }
  onChange(listener: (change: SessionChange) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  onError(listener: (chatId: string) => void): () => void { this.errorListeners.add(listener); return () => this.errorListeners.delete(listener); }
  async flush(): Promise<void> {
    await Promise.all(this.pending.values());
    await Promise.all([...this.dirty].map((chatId) => this.flushChat(chatId)));
    if (this.writeFailures.size) throw new Error("Cannot save this conversation.");
  }

  private async flushChat(chatId: string): Promise<void> {
    await this.serialize(chatId, async () => {
      this.clearTimer(chatId);
      if (!this.dirty.has(chatId)) return;
      await this.save(this.sessions.get(chatId)!);
      this.dirty.delete(chatId);
      this.writeFailures.delete(chatId);
    });
  }

  private clearTimer(chatId: string): void {
    clearTimeout(this.timers.get(chatId));
    this.timers.delete(chatId);
  }

  private change<T>(chatId: string, edit: (draft: SessionData) => T | Promise<T>, initial?: ChatRow | null,
    allowDeleted = false, beforePublish?: () => void): Promise<T> {
    return this.serialize(chatId, async () => {
      const unreadable = this.isUnreadable(chatId);
      if (unreadable && !allowDeleted) this.requireReadable(chatId);
      const previous = this.sessions.get(chatId);
      if (previous?.chat === null && !allowDeleted) throw new Error("Cloud conversation was deleted.");
      if (!previous && initial === undefined) throw new Error("Unknown chat.");
      const draft: SessionData = structuredClone(previous ?? {
        version: 1, ordinal: ++this.nextOrdinal, workspaceKey: this.workspaceKey, chatId, chat: initial ?? null, paused: false, messages: [], rows: [], inbox: [], steers: [],
      });
      const edited = edit(draft);
      const result = edited instanceof Promise ? await edited : edited;
      if (JSON.stringify(draft) === JSON.stringify(previous)) return structuredClone(result);
      const filename = this.filename(chatId);
      if (unreadable) {
        const path = join(this.directory, filename);
        // Keep the original path intact until save atomically replaces it with the tombstone.
        await link(path, `${path}.unreadable-${randomUUID()}`);
      }
      await this.save(draft);
      let rollbackFailure: AggregateError | undefined;
      if (previous && beforePublish) {
        // A review can lose its lease during fsync. Restore the prior snapshot under
        // the same chat lock before exposing the rejected decision to any reader.
        try { beforePublish(); }
        catch (error) {
          let restored = false;
          try { await this.save(previous, () => { restored = true; }); }
          catch (rollbackError) {
            if (restored) throw new AggregateError([error, rollbackError], "Could not sync the restored session.");
            // The draft still owns the persisted path. Publish that snapshot
            // even though the operation must report its failure.
            rollbackFailure = new AggregateError([error, rollbackError], "Could not restore the previous session.");
          }
          if (!rollbackFailure) throw error;
        }
      }
      if (unreadable) this.unreadableFiles.delete(filename);
      this.clearTimer(chatId);
      this.dirty.delete(chatId);
      this.writeFailures.delete(chatId);
      this.sessions.set(chatId, draft);
      const oldRows = new Map(previous?.rows.map((row) => [row.msgId, row]));
      const replace = (draft.historyRevision ?? 0) !== (previous?.historyRevision ?? 0);
      const changed = replace ? draft.rows : draft.rows.filter((row) => JSON.stringify(oldRows.get(row.msgId)) !== JSON.stringify(row));
      const chatChanged = JSON.stringify(previous?.chat) !== JSON.stringify(draft.chat);
      const kept = new Set(draft.rows.map(row => row.msgId));
      const removed = replace || !!previous?.rows.some(row => !kept.has(row.msgId));
      if (previous?.chat && !draft.chat) this.dropMessageLog(chatId);
      else if (removed || changed.length) this.recordMessageChange(chatId, changed.map(row => row.msgId), removed);
      // Numbered in the same synchronous step that publishes the row, so a list read sees exactly the numbered changes.
      if (chatChanged) {
        this.chatSequence++;
        this.chatChanges.push(chatId);
        if (this.chatChanges.length > CHAT_CHANGE_LOG) this.chatChanges.shift();
      }
      for (const listener of this.listeners) listener(structuredClone({
        chatId, rows: changed, flush: true as const, ...(replace ? { replace: true as const } : {}),
        ...(chatChanged ? { ...(draft.chat ? { chat: draft.chat } : { deleted: true as const }), chatSequence: this.chatSequence } : {}),
      }));
      if (rollbackFailure) throw rollbackFailure;
      return structuredClone(result);
    });
  }

  private serialize<T>(chatId: string, action: () => T | Promise<T>): Promise<T> {
    const operation = (this.pending.get(chatId) ?? Promise.resolve()).catch(() => {}).then(action);
    this.pending.set(chatId, operation);
    // Observe rejections for the event-stream callers; the returned operation
    // still rejects to its owner. A failed write never publishes a new snapshot.
    void operation.catch(() => {}).finally(() => { if (this.pending.get(chatId) === operation) this.pending.delete(chatId); });
    return operation;
  }

  isUnreadable(chatId: string): boolean {
    return this.unreadableFiles.size > 0 && this.unreadableFiles.has(this.filename(chatId));
  }

  private requireReadable(chatId: string): void {
    if (this.isUnreadable(chatId)) throw new WorkspaceError("CLOUD_CHAT_UNREADABLE", "This is an unreadable persisted chat. Its data has been retained.");
  }

  private filename(chatId: string): string { return `${createHash("sha256").update(chatId).digest("hex")}.json`; }
  private async save(data: SessionData, onReplace?: () => void): Promise<void> {
    const destination = join(this.directory, this.filename(data.chatId));
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      const { messages: _liveMessages, ...saved } = data;
      // Before the dispatch fsync, only a fresh server delivery can authorize
      // this message. Keep it off a previous worker's FIFO: that worker cannot
      // receive the speed choice and would wait forever for its ACK.
      const awaitingRedelivery = saved.inbox.filter(item => item.speed && item.state === "queued" && !item.outbox?.dispatchId);
      const disk = awaitingRedelivery.length ? { ...saved, awaitingRedelivery,
        inbox: saved.inbox.filter(item => !awaitingRedelivery.includes(item)) } : saved;
      try { await file.writeFile(JSON.stringify(disk)); await file.sync(); } finally { await file.close(); }
      await rename(temporary, destination);
      onReplace?.();
      const directory = await open(this.directory, constants.O_RDONLY);
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
}
