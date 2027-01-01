import type { CloudV2Prompt, CloudV2PromptState } from "@zeros/protocol/cloud-v2-prompts";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import type { AgentMessage, AgentSessionState, AgentTextMessage } from "./use-agent-session";
import { isProviderTurnTail, isTailProviderTurnSegment, type Turn } from "./turn-grouping";
import { hasBackgroundAgentWork } from "./background-task-state";
import { promptTerminal, type PromptJournalRecord } from "./cloud-prompt-channel";
import { WORKSPACE_START_FAILED } from "./turn-failure";
import { cloudTurnEnding, withCloudTurnPresentation, type CloudTurnPresentation, type CloudTurnEnding } from "./cloud-turn-presentation";

export type CloudPromptRow = AgentTextMessage & { cloudWaiting?: true };

export interface CloudPromptView {
  rows: CloudPromptRow[];
  states: Record<string, CloudV2PromptState | undefined>;
  epochs?: Record<string, string>;
  activeId?: string;
  /** The one optimistic head; independent of provider acceptance. */
  pendingId?: string;
  /** Pending receipts and whether each can own the optimistic head. */
  pending?: Record<string, boolean>;
  presentations?: Record<string, CloudTurnPresentation>;
  waiting: boolean;
  stopId?: string;
  stopTurnId?: string | null;
  stopState?: "pending" | "unconfirmed" | "failed";
  stopRequestedAt?: number;
  pendingCount: number;
}
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function cloudPromptMessage(payload: CloudV2Prompt): CloudPromptRow {
  const { bubble } = payload;
  return { id: payload.userMessageId, kind: "text", role: "user", createdAt: payload.startedAt,
    text: bubble?.displayText ?? payload.prompt.flatMap(block => block.type === "text" ? [block.text] : []).join(""),
    ...(bubble?.retryText !== undefined ? { retryText: bubble.retryText } : {}),
    ...(bubble?.attachments?.length ? { attachments: bubble.attachments } : {}),
    ...(bubble?.segments?.length ? { segments: bubble.segments } : {}),
    ...(bubble?.autoAction ? { autoAction: bubble.autoAction } : {}),
  };
}

export function cloudPromptView(record: PromptJournalRecord, workspaceStatus: string, previous?: CloudPromptView, takeBack = false): CloudPromptView {
  const unavailable = !["ready", "busy"].includes(workspaceStatus), states: CloudPromptView["states"] = {};
  const epochs: Record<string, string> = {}, pendingEntries: Record<string, boolean> = {};
  let activeId: string | undefined, pendingId: string | undefined, pendingCount = 0, stopping = false;
  const presentations: Record<string, CloudTurnPresentation> = {};
  const ordered = record.entries.filter(entry => entry.receipt).sort((a, b) => Number(BigInt(a.receipt!.sequence) - BigInt(b.receipt!.sequence)));
  for (const entry of record.entries.filter(entry => !entry.receipt).sort((a, b) => a.order - b.order)) {
    const before = ordered.findIndex(value => value.receipt && value.order > entry.order);
    ordered.splice(before < 0 ? ordered.length : before, 0, entry);
  }
  const prior = new Map(previous?.rows.map(row => [row.id, row]));
  const rows = ordered.filter(entry => entry.takeBack !== "withdrawn").map(entry => {
    const { payload, state } = entry, bubble = payload.bubble;
    states[payload.userMessageId] = state;
    if (entry.receipt) epochs[payload.userMessageId] = entry.receipt.epoch;
    const active = state === "dispatching" || state === "accepted";
    const pending = entry.phase !== "refused" && !promptTerminal(state);
    const ending = promptTerminal(state) || entry.phase === "refused";
    // The fence's cancellation for a failed start is not a Stop and must not read as one.
    const startFailed = state === "cancelled" && entry.startFailed === true, stopped = state === "cancelled" && !startFailed;
    const status = entry.presentation?.source === "native" ? entry.presentation.status : state === "completed" ? "completed" : stopped ? "cancelled" : "failed";
    const stopCause = stopped && status === "cancelled" && entry.cancelCause !== "user" ? entry.cancelCause : undefined;
    const presentation: CloudTurnPresentation | undefined = ending ? {
      startedAt: entry.presentation?.startedAt ?? payload.startedAt, endedAt: entry.presentation?.endedAt ?? entry.updatedAt,
      source: entry.presentation?.source === "native" ? "native" : "receipt", status,
      stopReason: entry.presentation?.source === "native" ? entry.presentation.stopReason : stopped ? "cancelled" : null,
      ...(stopCause ? { stopCause } : {}),
    } : entry.presentation;
    if (presentation) presentations[payload.userMessageId] = presentation;
    if (pending) {
      const eligible = presentation?.endedAt === undefined && !entry.cancelRequested && (!record.stop || entry.order >= record.stop.before) && (!unavailable || active);
      pendingEntries[payload.userMessageId] = eligible;
      if (eligible) pendingId ??= payload.userMessageId;
    }
    if (active) activeId ??= payload.userMessageId;
    if (pending) pendingCount++;
    if (pending && entry.cancelRequested) stopping = true;
    // A second dispatched prompt can still be waiting inside Codex or Claude.
    // Its own acceptance or native row ends that wait, including after a reload.
    const steering = (payload.agentId === "codex" || payload.agentId === "claude") && payload.mode === "steer" &&
      activeId !== undefined && activeId !== payload.userMessageId && state !== "accepted";
    const waiting = takeBack && !active && payload.mode !== "steer" && !payload.planReview && !bubble?.autoAction &&
      !payload.userMessageId.startsWith("edit-v1-") && (unavailable || pendingId !== payload.userMessageId);
    const queued = pending && presentation?.endedAt === undefined && (unavailable && !active || steering || waiting);
    const failure = state === "interrupted" ? { kind: "transport-closed", message: "The worker restarted before this turn finished" }
      // A failed receipt names no reason. One whose turn began ran on an agent, whose own notice, when present in the
      // turn, names the real reason; one refused before any agent ran (or not said) was never delivered.
      : state === "failed" ? { kind: "protocol-error", message: entry.begun ? "The agent could not complete this request."
        : "This message could not be delivered. Retry to send it again." }
      : startFailed ? { kind: WORKSPACE_START_FAILED, message: "The workspace failed to start before this message ran. Retry to send it again." }
      : entry.refusal?.code === "workspace_unavailable" && entry.failure ? { kind: WORKSPACE_START_FAILED, message: entry.failure }
      : entry.refusal?.code === "workspace_creator_required" && entry.failure ? { kind: "creator-required", message: entry.failure }
      : entry.refusal?.code === "agent_login_required" && entry.failure ? { kind: "auth-required", message: entry.failure,
          cloud: { source: "provider" as const, provider: entry.refusal.agent, reason: "auth-required" as const,
            ...(entry.refusal.loginRequiredFrom ? { loginRequiredFrom: entry.refusal.loginRequiredFrom } : {}) },
          // Only the sender's own missing login is fixed by the sender's own sign-in.
          ...(entry.refusal.loginRequiredFrom !== "creator" ? { ownAccount: true as const } : {}) }
      : entry.failure ? { kind: "transport-closed", message: entry.failure } : undefined;
    const row: CloudPromptRow = { ...cloudPromptMessage(payload),
      ...(queued ? { queued: true, queuedDelivery: "sending" as const,
        queuedEditable: waiting && entry.takeBack === "available" && !entry.cancelRequested && !record.stop,
        ...(waiting ? { cloudWaiting: true as const } : {}) } : {}),
      // Like a Local Send now, Claude's stays in the chat, dimmed, as part of the turn that will read it.
      ...(queued && steering && !unavailable && payload.agentId === "claude" ? { steeredTurnId: activeId } : {}),
      ...(failure ? { recoveryFailure: failure } : {}),
    };
    const old = prior.get(row.id);
    return old && old.text === row.text && old.retryText === row.retryText && old.createdAt === row.createdAt &&
      old.autoAction === row.autoAction && old.queued === row.queued && old.cloudWaiting === row.cloudWaiting && old.queuedEditable === row.queuedEditable && old.queuedDelivery === row.queuedDelivery && old.steeredTurnId === row.steeredTurnId &&
      equal(old.recoveryFailure, row.recoveryFailure) && equal(old.attachments, row.attachments) && equal(old.segments, row.segments) ? old : row;
  });
  const cancelled = ordered.find(entry => entry.cancelRequested && !promptTerminal(entry.state));
  const view: CloudPromptView = { rows, states, ...(Object.keys(epochs).length ? { epochs } : {}), activeId, pendingId, pending: pendingEntries, presentations, pendingCount, waiting: unavailable && rows.some(row => row.queued),
    stopId: record.stop?.id ?? (stopping ? cancelled?.presentation?.operationId ?? `outbox-stop:${record.epoch}` : undefined),
    stopTurnId: record.stop?.turnId ?? cancelled?.payload.userMessageId,
    stopState: record.stop?.state, stopRequestedAt: record.stop?.requestedAt ?? cancelled?.presentation?.endedAt };
  return previous && view.activeId === previous.activeId && view.pendingId === previous.pendingId && equal(view.presentations, previous.presentations) &&
    view.stopTurnId === previous.stopTurnId && view.stopState === previous.stopState && view.stopRequestedAt === previous.stopRequestedAt &&
    view.pendingCount === previous.pendingCount && view.waiting === previous.waiting &&
    view.stopId === previous.stopId && rows.length === previous.rows.length && rows.every((row, index) => row === previous.rows[index]) &&
    equal(states, previous.states) && equal(view.epochs, previous.epochs) && equal(view.pending, previous.pending) ? previous : view;
}

/** The control plane holds a receipt for this prompt (only a receipt sets its epoch) and has not failed, cancelled or
 * interrupted it: proof it was accepted, even while a new workspace is still starting. */
export function cloudPromptAccepted(view: CloudPromptView | undefined, id: string): boolean {
  const state = view?.states[id];
  return view?.epochs?.[id] !== undefined && !!state && state !== "failed" && state !== "cancelled" && state !== "interrupted";
}

function currentPromptView(slot: AgentSessionState, view: CloudPromptView): CloudPromptView {
  const before = slot.transcriptHistoryState?.beforeEpoch;
  if (!before || !view.epochs) return view;
  const retired = (id: string) => view.epochs?.[id] !== undefined && BigInt(view.epochs[id]!) < BigInt(before);
  if (!view.rows.some(row => retired(row.id))) return view;
  const native = new Set([...slot.messages.map(row => row.id), ...(slot.leadingPrompt ? [slot.leadingPrompt.id] : [])]);
  const rows = view.rows.filter(row => !retired(row.id) || native.has(row.id));
  const current = rows.filter(row => !retired(row.id));
  const activeId = current.find(row => view.states[row.id] === "dispatching" || view.states[row.id] === "accepted")?.id;
  const pending = view.pending && Object.fromEntries(Object.entries(view.pending).filter(([id]) => !retired(id)));
  const pendingId = pending ? current.find(row => pending[row.id])?.id : view.pendingId && !retired(view.pendingId) ? view.pendingId : undefined;
  return { ...view, rows, activeId, pendingId, waiting: view.waiting && current.some(row => row.queued),
    ...(pending ? { pending, pendingCount: Object.keys(pending).length } : {}) };
}

/** Saved bubbles are presentation state. Native reducers see only canonical
 * rows: a future Send must never absorb the current provider's next chunk or
 * echo. Confirmed native rows keep their position and replace matching IDs. */
const projected = new WeakMap<AgentSessionState, AgentSessionState>();
export function projectCloudPromptSession(slot: AgentSessionState): AgentSessionState {
  if (!isCloudWorkspace(slot.cwd)) return slot;
  const cached = projected.get(slot); if (cached) return cached;
  if (!slot.cloudOutbox) {
    const receipts = slot.transcriptState === "loading" ? slot.transcriptPresentation?.cloudCache?.receiptRows : undefined;
    if (!receipts?.length) return slot;
    const native = new Set([...slot.messages.map(row => row.id), ...(slot.leadingPrompt ? [slot.leadingPrompt.id] : [])]);
    const extra = receipts.filter(row => !native.has(row.id));
    const value = extra.length ? { ...slot, messages: [...slot.messages, ...extra] } : slot;
    projected.set(slot, value); return value;
  }
  const view = currentPromptView(slot, slot.cloudOutbox);
  const original = slot;
  if (view !== slot.cloudOutbox) slot = { ...slot, ...cloudPromptSessionPatch(slot, view) };
  const nativeIds = new Set(slot.messages.map(row => row.id));
  const windowStart = slot.messages.reduce((first, row) => Math.min(first, row.createdAt), Infinity);
  // Until the history is here, only what waits or runs: an ended message would stand there alone, without its chat.
  const historyMissing = slot.transcriptState === "loading" && !slot.transcriptPresentation;
  // An edit keeps the queue's epoch. Older terminal receipts cannot put
  // removed prompts back, and only the worker publishes an accepted edit.
  const edit = slot.transcriptHistoryState?.revision
    ? view.rows.reduce((last, row, index) => row.id.startsWith("edit-v1-") ? index : last, -1) : -1;
  const pending = new Map(view.rows.filter((row, index) => {
    if (nativeIds.has(row.id)) return true;
    if (row.id.startsWith("edit-v1-") || index < edit && promptTerminal(view.states[row.id])) return false;
    return (historyMissing ? view.pending?.[row.id] !== undefined : view.states[row.id] !== "completed") ||
    slot.transcriptState === "resident" && (windowStart === Infinity || row.createdAt >= windowStart);
  }).map(row => [row.id,
      row.queued && cloudTurnEnding(slot, row.id) ? { ...row, queued: false, cloudWaiting: undefined, queuedDelivery: undefined, queuedEditable: undefined } : row]));
  const position = new Map(view.rows.map((row, index) => [row.id, index]));
  let cursor = 0;
  const messages: AgentMessage[] = [];
  for (const message of slot.messages) {
    const saved = pending.get(message.id);
    if (!saved) { messages.push(message); continue; }
    const before = position.get(message.id)!;
    while (cursor < before) {
      const row = view.rows[cursor++]!;
      if (pending.has(row.id) && !nativeIds.has(row.id)) { messages.push(pending.get(row.id)!); pending.delete(row.id); }
    }
    pending.delete(message.id);
    messages.push(message.kind === "text" && message.role === "user" && !equal(saved.recoveryFailure, message.recoveryFailure)
      ? { ...message, recoveryFailure: saved.recoveryFailure } : message);
  }
  messages.push(...pending.values());
  const value = { ...slot, messages: messages.length === slot.messages.length && messages.every((row, index) => row === slot.messages[index]) ? slot.messages : messages };
  projected.set(original, value); return value;
}

/** A private send can disappear before its receipt. A saved wait can become the optimistic head while
 * the server confirms its withdrawal. Neither gets a provider ending. */
export function cloudPromptWithdrawn(slot: AgentSessionState | undefined, view = slot?.cloudOutbox): boolean {
  const id = slot?.foregroundTurnId, before = slot?.cloudOutbox;
  return !!id && !!before && !!view && before !== view && Object.hasOwn(before.states, id) && !Object.hasOwn(view.states, id) &&
    (!Object.hasOwn(before.epochs ?? {}, id) || before.states[id] === "queued" || before.states[id] === "inboxed");
}

/** Capability rollout can overlap a turn sent by an older bridge path. Only
 * a receipt for its exact id allows outbox status to retire that native work. */
export function cloudPromptHasLegacyActivity(slot?: AgentSessionState, view = slot?.cloudOutbox): boolean {
  return !!slot && isCloudWorkspace(slot.cwd) && (slot.status === "streaming" || slot.activeTurnStartedAt != null ||
    !!slot.cloudPromptPending || hasBackgroundAgentWork(slot)) &&
    (!slot.foregroundTurnId || !Object.hasOwn(view?.states ?? {}, slot.foregroundTurnId) && !cloudPromptWithdrawn(slot, view));
}

export function cloudPromptSessionPatch(slot: AgentSessionState, view: CloudPromptView): Partial<AgentSessionState> {
  if (!isCloudWorkspace(slot.cwd)) return {};
  view = currentPromptView(slot, view);
  if (slot.transcriptReplacementPending) return { cloudOutbox: view };
  if (!view.stopId && cloudPromptHasLegacyActivity(slot, view)) return { cloudOutbox: view };
  const foreground = slot.foregroundTurnId, state = foreground ? view.states[foreground] : undefined;
  let cloudTurnPresentations = slot.cloudTurnPresentations;
  for (const [id, presentation] of Object.entries(view.presentations ?? {}))
    cloudTurnPresentations = withCloudTurnPresentation(cloudTurnPresentations, id, presentation);
  const withdrawn = cloudPromptWithdrawn(slot, view);
  if (withdrawn && cloudTurnPresentations?.[foreground!]) {
    const { [foreground!]: _withdrawn, ...kept } = cloudTurnPresentations;
    cloudTurnPresentations = kept;
  }
  const terminal = promptTerminal(state) || !!(foreground && (cloudTurnPresentations?.[foreground]?.endedAt !== undefined ||
    slot.transcriptHistoryState?.beforeEpoch && view.epochs?.[foreground] && BigInt(view.epochs[foreground]!) < BigInt(slot.transcriptHistoryState.beforeEpoch)));
  const active = view.activeId && cloudTurnPresentations?.[view.activeId]?.endedAt === undefined ? view.activeId : view.pendingId;
  const ownsActivity = !!foreground && Object.hasOwn(view.states, foreground);
  const row = view.rows.find(row => row.id === active);
  const nativeSettled = !!(active && cloudTurnPresentations?.[active]?.endedAt !== undefined) || active === foreground && slot.activeTurnStartedAt === null &&
    ["ready", "failed", "auth-required"].includes(slot.status);
  const ending = foreground ? cloudTurnPresentations?.[foreground] : undefined;
  const nativeFailure = ending?.source === "native" && ending.status === "failed";
  // Messages can still wait in the app, behind an edit or after Stop. Their pause isn't the outbox's to end.
  const waitsInApp = slot.messages.some(message => message.kind === "text" && message.queued);
  return { cloudOutbox: view, cloudTurnPresentations, cloudPromptPending: false,
    ...(waitsInApp ? {} : { queuePaused: false, queuePauseReason: undefined }),
    cloudSendWait: view.waiting ? { state: "waiting", phase: "starting-workspace", turnId: view.rows.find(row => row.queued)?.id,
      startedAt: slot.cloudSendWait?.startedAt ?? Date.now() } : undefined,
    cloudStop: view.stopId ? { operationId: view.stopId, turnId: view.stopTurnId ?? active ?? null, state: view.stopState ?? "pending", requestedAt: view.stopRequestedAt }
      : slot.cloudStop?.preparing ? slot.cloudStop : undefined,
    ...(active && !view.stopId && !nativeSettled ? { status: "streaming", foregroundTurnId: active, activeTurnStartedAt: cloudTurnPresentations?.[active]?.startedAt ?? row?.createdAt ?? null,
      error: null, failure: null, lastStopReason: null } : {}),
    ...(!active && (withdrawn || ownsActivity && terminal || slot.cloudStop && !view.stopId && !cloudPromptHasLegacyActivity(slot)) ? {
      status: nativeFailure ? slot.status === "auth-required" ? "auth-required" : "failed" : "ready", activeTurnStartedAt: null,
      error: nativeFailure ? slot.error : null, failure: nativeFailure ? slot.failure : null,
      pendingPermission: null, pendingPermissions: [], pendingQuestions: [],
      ...(withdrawn ? { foregroundTurnId: null } : ending ? { lastStopReason: ending.stopReason ?? null } : state === "cancelled" || slot.cloudStop ? { lastStopReason: "cancelled" } : {}),
    } : {}),
  };
}

/** How long a running workspace may leave a sent message unbegun before the turn shows it waits on the cloud computer
 * rather than working: about one missed worker pull and lease, well before the silent-worker stop. */
export const CLOUD_COMPUTER_WAIT_MS = 60_000;
export const cloudComputerWaitDue = (sentAt: number, now: number) => now - sentAt >= CLOUD_COMPUTER_WAIT_MS;
export const CLOUD_COMPUTER_WAIT_LABEL = "Waiting for cloud computer";

/** Future saved bubbles can follow the running turn. Only its actual provider
 * segments own activity; being the transcript's visual tail is not evidence. */
export function cloudPromptTurnActivity(slot: AgentSessionState, turns: Turn[], index: number): {
  active: boolean; activityTail: boolean; current: boolean; durable: boolean; state?: CloudV2PromptState; presentation?: CloudTurnEnding; startedAt?: number;
  /** The send time of a message the running workspace has not begun (cloudComputerWaitDue). */
  waitingSince?: number;
} {
  const turn = turns[index], view = isCloudWorkspace(slot.cwd) ? slot.cloudOutbox : undefined;
  const presentation = cloudTurnEnding(slot, turn?.recordedTurnId);
  if (!view) {
    const active = !presentation && isTailProviderTurnSegment(turns, index);
    return { active, activityTail: index === turns.length - 1, current: index === turns.length - 1, durable: false, presentation };
  }
  // A message that waits inside the running turn shows that turn's state and clock, not its own.
  const id = turn?.isSteer && turn.userPrompt?.queued ? turn.recordedTurnId : turn?.userPrompt?.id ?? turn?.recordedTurnId, state = id ? view.states[id] : undefined;
  const current = !!turn?.recordedTurnId && (turn.recordedTurnId === slot.foregroundTurnId || turn.recordedTurnId === view.pendingId);
  const active = !presentation && current && (slot.status === "streaming" || turn.recordedTurnId === view.pendingId && turn.recordedTurnId !== view.activeId) && !promptTerminal(view.states[turn.recordedTurnId!]);
  // pendingId is set only while the workspace is ready or busy (cloudPromptView). A queued or inboxed receipt is not
  // begun unless the worker already reported this exact message running, or its output is here.
  const notBegun = active && turn.recordedTurnId === view.pendingId && (state === "queued" || state === "inboxed") &&
    slot.cloudBegunTurnId !== id && !turn.providerEvents.length;
  const sentAt = notBegun ? view.rows.find(row => row.id === id)?.createdAt : undefined;
  return { active, activityTail: active && isProviderTurnTail(turns, index), current: current && isProviderTurnTail(turns, index),
    durable: !!id && view.rows.some(row => row.id === id), state, presentation, ...(sentAt !== undefined ? { waitingSince: sentAt } : {}),
    // A running prompt's timer counts from the user's send, so it does not
    // restart when the worker's own start time arrives.
    startedAt: (state && !promptTerminal(state) ? view.rows.find(row => row.id === id)?.createdAt : undefined) ??
      (turn?.recordedTurnId ? slot.cloudTurnPresentations?.[turn.recordedTurnId]?.startedAt : undefined) };
}
