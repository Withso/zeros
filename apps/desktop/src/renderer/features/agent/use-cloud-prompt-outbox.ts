import * as notes from "./next/around/chat-note-words";
import { sayInChat } from "./next/around/chat-notes";
import { useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import { CloudV2PromptSchema, type CloudV2Prompt } from "@zeros/protocol/cloud-v2-prompts";
import { cloudPromptApi } from "../../platform/cloud-prompt-api";
import { subscribeCloudPromptErasure } from "../../platform/cloud-prompt-erasure";
import { cloudScopedId, cloudWorkspaceKey, parseCloudScopedId, parseCloudWorkspaceKey, type CloudWorkspaceTarget } from "../../platform/bridge/cloud-workspace-key";
import { cloudCatalogGeneration, cloudWorkspaceOwnerGeneration, cloudWorkspaceDocument, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { useWorkspaceStore } from "../../state/workspace-store";
import { CONTROL_PLANE_URL } from "../team/control-plane";
import { getOrganizationStoreGeneration, getTeamStoreState, subscribeOrganizationSnapshots } from "../team/team-store";
import { hasCloudWorkspaceAccountAccess } from "../team/cloud-workspace-account-access";
import { attachmentOwner } from "./attachment-owner";
import { messageToEditorContent } from "./composer-editor/reconstruct";
import { editTakenBackMessage, pendingCloudComposerSend } from "./composer-live-drafts";
import { withoutAutomaticDesignFrames } from "./design-frame-attachment";
import { CloudPromptCoordinator } from "./cloud-prompt-coordinator";
import { createCloudPromptJournal } from "./cloud-prompt-journal";
import { promptTerminal, promptOwnerKey, type CloudPromptChannel, type CloudPromptOwner, type PromptJournalRecord } from "./cloud-prompt-channel";
import { cloudPromptMessage, cloudPromptView, cloudPromptSessionPatch, cloudPromptHasLegacyActivity, cloudPromptWithdrawn } from "./cloud-prompt-presentation";
import { cloudTurnEnding, cloudTurnStart } from "./cloud-turn-presentation";
import { BLANK, useSessionsStore } from "./sessions-store";
import type { QueuedEditPayload } from "./sessions-context";
import type { BridgeMessage } from "../../platform/bridge/messages";
import type { CloudPromptReceiptEvent } from "../../platform/bridge/workspace-runtime-client";
import { accountPresentationOwner, getAccountPresentationOwner } from "../../platform/account-presentation-cache";
import { noteLocalChatPrompt } from "./chat-transcript-summaries-cache";
import { isResumedMessageId, noteCloudMessageSent, type ResumedMessage } from "./limit-resume";
import { permissionModesAvailable } from "./chat-feature-availability";
import { permissionModeIdForDisplay } from "./permission-mode-display";
import { watchStoredProgress } from "./cloud-stored-progress";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { readParkedCloudPlan } from "./cloud-plan-review";
import { provideCloudPromptQueueProof } from "../../platform/cloud-prompt-queue-proof";
import { accountStreamBehind, accountStreamProvesHistoryFor, accountStreamQueueRevisionFor, accountStreamState,
  subscribeAccountStream } from "../../state/cloud-account-stream";
import { accountStreamFollows, accountStreamQueueRevision, type AccountStreamNotice, type AccountStreamState } from "../../../../shared/cloud-account-stream";

const promptWorkspaceKey = (owner: Pick<CloudPromptOwner, "organizationId" | "workspaceId">) =>
  cloudWorkspaceKey({ organizationId: owner.organizationId, workspaceId: owner.workspaceId });
/** Ready to answer status (running): only ready or busy. Unknown (no document yet) is treated as ready, as today. */
function workspaceReady(owner: Pick<CloudPromptOwner, "organizationId" | "workspaceId">): boolean {
  const doc = cloudWorkspaceDocument({ organizationId: owner.organizationId, workspaceId: owner.workspaceId });
  return !doc || ["ready", "busy"].includes(doc.status);
}

type ReceiptBridge = { statusForWorkspace?: (folder: string) => string; promptReceiptsLiveForWorkspace?: (folder: string) => boolean;
  promptReceiptStreamForWorkspace?: (folder: string) => number | undefined };
/** The workspace's live connection is up, so its turn events reach this Mac and wake status reads. */
function liveConnected(target: CloudWorkspaceTarget): boolean {
  const bridge = getActiveBridge() as ReceiptBridge | null;
  return bridge?.statusForWorkspace?.(cloudWorkspaceKey(target)) === "connected";
}
/** The stream a chat's receipts arrive on: a queue revision read under one stream stays proven while it lasts. The
 * relay's generations are positive; the account stream's are negative, so the two never compare equal. */
function receiptStream(owner: Pick<CloudPromptOwner, "organizationId" | "workspaceId" | "chatId">): number | undefined {
  const bridge = getActiveBridge() as ReceiptBridge | null, target = { organizationId: owner.organizationId, workspaceId: owner.workspaceId };
  if (receiptsPushed(target)) return bridge?.promptReceiptStreamForWorkspace?.(cloudWorkspaceKey(target));
  return accountStreamQueueRevisionFor(owner.workspaceId, owner.chatId) === undefined ? undefined : -1 - accountStreamState().generation;
}
const pageVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
/** The live connection also pushes this workspace's prompt receipt status (prompt-receipts-v1). */
function receiptsPushed(target: CloudWorkspaceTarget): boolean {
  const bridge = getActiveBridge() as ReceiptBridge | null, key = cloudWorkspaceKey(target);
  return bridge?.statusForWorkspace?.(key) === "connected" && bridge.promptReceiptsLiveForWorkspace?.(key) === true;
}
/** This chat's receipt status arrives pushed: by its workspace's live connection, or by the account stream while it is
 * open and live and its last complete answer granted receipts. Checked at each coordinator tick, so a lost proof
 * returns to the short polls at once. */
function chatReceiptsPushed(owner: Pick<CloudPromptOwner, "organizationId" | "workspaceId" | "chatId">): boolean {
  return receiptsPushed({ organizationId: owner.organizationId, workspaceId: owner.workspaceId }) ||
    accountStreamQueueRevisionFor(owner.workspaceId, owner.chatId) !== undefined;
}
type HistoryNoticeBridge = { historyNotice?: (target: CloudWorkspaceTarget, chatId: string, revision: number) => void;
  retainStreamRevisions?: (keep: (target: CloudWorkspaceTarget) => boolean) => void };

/** Process-owned delivery, independent of React's retained chat surfaces and
 * the current bridge. Hooks only subscribe it to exact account/catalog changes. */
export class CloudPromptRuntime {
  /** `historyNoticed`: a change notice for an open transcript, counted so a read already in flight reads once more. */
  constructor(private readonly historyChanged: (chatId: string) => void = () => {},
    private readonly historyNoticed: (chatId: string) => void = historyChanged) {}
  /** The active chat announced while the window was hidden: it reads once when the window is visible. */
  private hiddenNotice: string | null = null;
  private streamGeneration = 0;
  private readonly journal = createCloudPromptJournal();
  private coordinator = this.newCoordinator();
  /** A committed prompt's status is not re-read while its workspace is not ready; readiness releases it. */
  private newCoordinator(): CloudPromptCoordinator {
    return new CloudPromptCoordinator(this.journal, () => this.scheduleReconcile(), owner => !workspaceReady(owner),
      owner => liveConnected({ organizationId: owner.organizationId, workspaceId: owner.workspaceId }),
      owner => chatReceiptsPushed(owner), undefined,
      owner => receiptStream(owner),
      // Open: its session is kept (closing the conversation detaches it).
      owner => useSessionsStore.getState().sessions[cloudScopedId(owner, owner.chatId)] !== undefined);
  }
  private readyWorkspaces = new Set<string>();
  /** On a catalog change, any workspace that became ready releases its parked status reads (one read each). */
  private noticeReadiness(): void {
    const ready = new Set<string>();
    for (const channel of this.channels.values()) if (workspaceReady(channel.owner)) ready.add(promptWorkspaceKey(channel.owner));
    const became = new Set([...ready].filter(key => !this.readyWorkspaces.has(key)));
    this.readyWorkspaces = ready;
    if (became.size) this.coordinator.refreshPending(owner => became.has(promptWorkspaceKey(owner)));
  }
  private owners: CloudPromptOwner[] = [];
  private restoredAccount?: string;
  private readonly restored = new Set<string>();
  private readonly channels = new Map<string, CloudPromptChannel>();
  private readonly withdrawals = new Set<string>();
  private readonly stopFlights = new Map<string, { id: string; promise: Promise<boolean> }>();
  private activeChat?: string | null;
  private queued = false;
  private stopped = false;
  private cleanups: (() => void)[] = [];

  available(chatId: string): boolean { return this.context(chatId) !== null; }
  private context(chatId: string): CloudPromptOwner | null {
    const chat = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId), slot = useSessionsStore.getState().sessions[chatId];
    const target = parseCloudWorkspaceKey(chat?.folder ?? slot?.cwd), native = parseCloudScopedId(chatId);
    const accountId = getTeamStoreState().me?.user.id;
    if (!target || !native || native.organizationId !== target.organizationId || native.workspaceId !== target.workspaceId ||
        !CONTROL_PLANE_URL || !accountId || !this.allowed(target)) return null;
    return { ...target, backend: CONTROL_PLANE_URL, accountId, chatId: native.id };
  }
  private allowed(target: CloudWorkspaceTarget): boolean {
    const doc = cloudWorkspaceDocument(target);
    return hasCloudWorkspaceAccountAccess(target.organizationId) && doc?.capabilities.promptOutbox === 1 &&
      !doc.deletedAt && !["deleting", "deleted"].includes(doc.status);
  }
  private channel(owner: CloudPromptOwner): CloudPromptChannel {
    const account = getOrganizationStoreGeneration(), catalog = cloudCatalogGeneration(), generation = cloudWorkspaceOwnerGeneration(owner), chatId = cloudScopedId(owner, owner.chatId);
    const channel = this.coordinator.channel(owner, cloudPromptApi(owner, owner.chatId), () => !this.stopped &&
      account === getOrganizationStoreGeneration() && catalog === cloudCatalogGeneration() &&
      generation !== undefined && generation === cloudWorkspaceOwnerGeneration(owner) &&
      CONTROL_PLANE_URL === owner.backend && getTeamStoreState().me?.user.id === owner.accountId && this.allowed(owner),
    record => this.publish(chatId, record));
    this.channels.set(promptOwnerKey(owner), channel);
    if (!this.owners.some(value => promptOwnerKey(value) === promptOwnerKey(owner))) this.owners.push(owner);
    for (const [key, value] of this.channels) if (!this.coordinator.owns(value)) this.channels.delete(key);
    return channel;
  }
  private async restoreEdit(chatId: string, channel: CloudPromptChannel, id: string): Promise<void> {
    const pending = pendingCloudComposerSend(chatId);
    if (pending) await pending;
    if (!this.coordinator.owns(channel)) return;
    const payload = await channel.claimEdit(id);
    if (!payload) return;
    // Another send may have started while the journal transaction was running.
    const startedDuringClaim = pendingCloudComposerSend(chatId);
    if (startedDuringClaim) await startedDuringClaim;
    if (!this.coordinator.owns(channel)) return;
    const row = withoutAutomaticDesignFrames(cloudPromptMessage(payload));
    const content = messageToEditorContent(row);
    const source = attachmentOwner(cloudWorkspaceKey(channel.owner));
    const state = useWorkspaceStore.getState();
    const saved = editTakenBackMessage(chatId, id, { text: row.text, json: content.json,
      attachments: content.attachments.map(file => ({ ...file, owner: source })) }, state.chatComposerDrafts?.[chatId]);
    if (saved) state.dispatch({ type: "SET_CHAT_DRAFT", chatId, draft: saved });
  }
  private publish(chatId: string, record: PromptJournalRecord): void {
    const ownerKey = promptOwnerKey(record.owner), channel = this.channels.get(ownerKey);
    // A reload or a lost reply can leave Edit waiting for its first confirmed status.
    if (channel) for (const entry of record.entries) {
      if (!entry.editRequested || entry.takeBack !== "withdrawn") continue;
      const id = entry.payload.userMessageId, key = JSON.stringify([ownerKey, id]);
      if (this.withdrawals.has(key)) continue;
      this.withdrawals.add(key);
      void this.restoreEdit(chatId, channel, id).catch(() => {
        if (this.coordinator.owns(channel)) sayInChat(chatId, notes.NOT_BACK_YET, () => toast.error("Couldn’t restore the message."));
      }).finally(() => this.withdrawals.delete(key));
    }
    const state = useSessionsStore.getState(), slot = state.sessions[chatId];
    if (!slot || slot.cwd !== cloudWorkspaceKey(record.owner)) return;
    const refusedStop = record.stop?.state === "failed" ? record.stop.id : undefined;
    const retained = refusedStop ? Object.fromEntries(Object.entries(slot.cloudTurnPresentations ?? {}).map(([id, value]) =>
      [id, value.source === "stop" && value.operationId === refusedStop ? { startedAt: value.startedAt, status: "running" as const, source: "send" as const } : value])) : slot.cloudTurnPresentations;
    const workspace = cloudWorkspaceDocument(record.owner);
    let view = cloudPromptView({ ...record, entries: record.entries.map(entry => {
      const presentation = retained?.[entry.payload.userMessageId];
      return presentation ? { ...entry, presentation } : entry;
    }) }, workspace?.status ?? "stopped", slot.cloudOutbox, workspace?.capabilities.promptTakeBack === 1);
    if (view.pendingId && cloudPromptHasLegacyActivity(slot, view)) view = { ...view, pendingId: undefined };
    if (view === slot.cloudOutbox) return;
    if (view.pendingId && !view.presentations?.[view.pendingId]) {
      const row = view.rows.find(row => row.id === view.pendingId)!;
      const wasQueued = slot.cloudOutbox?.rows.some(value => value.id === row.id) && slot.cloudOutbox.pendingId !== row.id;
      view = { ...view, presentations: { ...view.presentations, [row.id]: { startedAt: wasQueued ? Date.now() : row.createdAt, status: "running", source: "send" } } };
    }
    const patch = cloudPromptSessionPatch({ ...slot, cloudTurnPresentations: retained }, view);
    const pendingId = view.pendingId && !cloudTurnEnding({ ...slot, ...patch }, view.pendingId) ? view.pendingId : null;
    // One publication owns both the saved bubble and its first-frame pending
    // turn. Never consume a legacy sender's independent pending owner.
    const localTurn = state.pendingLocalTurns[chatId];
    // A resumed message is only ever this outbox's, also once the server refused it and it is gone.
    const ownsPending = !localTurn || view.rows.some(row => row.id === localTurn) || isResumedMessageId(localTurn) ||
      localTurn === slot.foregroundTurnId && cloudPromptWithdrawn(slot, view);
    state.patchSession(chatId, patch, ownsPending ? pendingId : undefined);
    if (channel) for (const [id, value] of Object.entries(patch.cloudTurnPresentations ?? {})) {
      if (value !== slot.cloudTurnPresentations?.[id]) void channel.rememberPresentation(id, value).catch(() => {});
    }
    if (record.entries.some(entry => entry.takeBack !== "withdrawn" && promptTerminal(entry.state) && entry.state !== slot.cloudOutbox?.states[entry.payload.userMessageId])) {
      const activeOwner = useWorkspaceStore.getState().activeChatId === chatId && this.context(chatId);
      if (channel && this.coordinator.owns(channel) && activeOwner &&
          promptOwnerKey(activeOwner) === promptOwnerKey(record.owner) && slot.transcriptState === "resident") {
        const parked = readParkedCloudPlan(slot.cwd, slot.messages);
        const ended = record.entries.find(entry => {
          const previous = slot.cloudOutbox?.states[entry.payload.userMessageId];
          return entry.payload.planReview && previous !== undefined && !promptTerminal(previous) &&
            (entry.state === "failed" && entry.payload.planReview.id === parked?.id ||
              entry.state === "interrupted" || entry.state === "cancelled");
        });
        if (ended) {
          const title = ended.state === "cancelled" ? "Plan decision cancelled"
            : ended.state === "interrupted" ? "Plan decision interrupted" : "Couldn’t deliver the plan decision";
          const still = parked?.id === ended.payload.planReview?.id;
          sayInChat(chatId, notes.planAnswer(ended.state ?? "failed", still), () => toast.error(title, {
            id: `cloud-plan-delivery-${ended.payload.userMessageId}`,
            description: still ? "The plan is still available. Try again from the review." : undefined,
          }));
        }
      }
      this.historyChanged(chatId);
    }
    if (!view.stopId && !view.activeId && slot.foregroundTurnId && promptTerminal(view.states[slot.foregroundTurnId])) {
      state.setCancelling(chatId, false);
    }
  }
  private permissionMode(chatId: string, owner: CloudPromptOwner): CloudV2Prompt["permissionMode"] {
    const chat = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId), slot = useSessionsStore.getState().sessions[chatId];
    const exact = slot?.cwd === cloudWorkspaceKey(owner) && slot.agentId === (chat?.agentId ?? slot.agentId);
    const modeId = permissionModeIdForDisplay({ status: exact ? slot.status : "idle", liveModeId: exact ? slot.currentModeId : null,
      persistedModeId: chat?.lastModeId ?? null, fallbackModeId: chat?.permissionMode === "plan" ? "plan" : null });
    if (modeId === "plan" || modeId === "read-only") return "plan";
    // Old control planes strictly decode prompts. Only explicit Plan must
    // survive unknown support and be refused rather than silently broadened.
    return exact && permissionModesAvailable(slot.cwd, slot.availableModes) ? "bypass" : undefined;
  }
  async send(chatId: string, input: QueuedEditPayload, options: { id?: string; autoAction?: string; mode?: "prompt" | "steer"; accepted?: (sequence?: string) => void; committed?: () => void; deferDelivery?: boolean; planReview?: CloudV2Prompt["planReview"] } = {}): Promise<void> {
    const owner = this.context(chatId); if (!owner) throw new Error("Cloud message delivery is unavailable for this conversation.");
    const chat = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId), state = useSessionsStore.getState();
    const slot = state.sessions[chatId], agentId = chat?.agentId ?? slot?.agentId;
    if (agentId !== "codex" && agentId !== "claude" && agentId !== "cursor") throw new Error("Choose an agent before sending.");
    if (!slot) state.setSession(chatId, { ...BLANK, cwd: cloudWorkspaceKey(owner), agentId, transcriptState: "resident" });
    const channel = this.channel(owner), id = options.id ?? crypto.randomUUID(), startedAt = Date.now();
    // Freeze selection and rich input before any attachment read or network yield.
    const permissionMode = this.permissionMode(chatId, owner);
    const selection = options.planReview ? { agentId, planReview: options.planReview } :
      { agentId, ...(permissionMode ? { permissionMode } : {}), ...(chat?.model ? { model: chat.model } : {}), ...(chat?.effort ? { effort: chat.effort } : {}) };
    const frozen = structuredClone({ text: input.text, displayText: input.displayText, attachments: input.attachments,
      bubbleAttachments: input.bubbleAttachments, segments: input.segments });
    const savedId = await channel.enqueue(async () => {
      const pendingReview = options.planReview && channel.snapshot.entries.find(entry =>
        entry.payload.planReview?.id === options.planReview?.id &&
        entry.phase !== "refused" && !promptTerminal(entry.state));
      if (pendingReview) {
        if (pendingReview.payload.planReview?.decision !== options.planReview?.decision)
          throw new Error("Another answer for this plan is awaiting confirmation.");
        return pendingReview.payload;
      }
      if (input.cloudQueue && !input.cloudQueue.prepareDurable) throw new Error("Restore this saved draft in the composer before sending it.");
      const prepared = await input.cloudQueue?.prepareDurable?.() ?? frozen;
      return CloudV2PromptSchema.parse({ chatId: owner.chatId, userMessageId: id, ...selection, mode: options.mode ?? "prompt", startedAt,
        prompt: [{ type: "text", text: prepared.text }, ...(prepared.attachments ?? [])],
        bubble: { retryText: prepared.text, displayText: prepared.displayText ?? prepared.text, attachments: prepared.bubbleAttachments,
          segments: prepared.segments, ...(options.autoAction ? { autoAction: options.autoAction } : {}) } });
    }, { cancelOnStop: !!input.cloudQueue || !!options.planReview });
    noteCloudMessageSent(chatId, savedId, cloudWorkspaceDocument(owner)?.personStoppedAt);
    if (this.coordinator.owns(channel)) {
      const saved = channel.snapshot.entries.find(entry => entry.payload.userMessageId === savedId)?.payload;
      if (saved && getAccountPresentationOwner() === accountPresentationOwner(owner.backend, owner.accountId))
        noteLocalChatPrompt({ chatId, folder: cloudWorkspaceKey(owner), promptId: savedId, at: saved.startedAt,
          text: saved.bubble?.displayText ?? frozen.displayText ?? frozen.text,
          title: chat?.title, agentId, agentName: chat?.agentName });
      options.committed?.();
    }
    if (options.deferDelivery) return;
    // The optimistic bubble already exists. Finish the foreground send after
    // its HTTPS attempt, independently of bridge readiness and provider work.
    // Only a committed receipt is cloud acceptance; a lost reply keeps the
    // exact private attempt visibly unconfirmed until same-id repair succeeds.
    await this.coordinator.flush(channel);
    const receipt = channel.snapshot.entries.find(entry => entry.payload.userMessageId === savedId)?.receipt;
    if (receipt) options.accepted?.(receipt.sequence);
  }
  async takeBack(chatId: string, id: string, edit: boolean): Promise<void> {
    const owner = this.context(chatId);
    if (!owner || cloudWorkspaceDocument(owner)?.capabilities.promptTakeBack !== 1) return;
    const row = useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows.find(item => item.id === id);
    const key = JSON.stringify([promptOwnerKey(owner), id]);
    if (this.withdrawals.has(key)) return;
    if (!row?.cloudWaiting || !row.queuedEditable) return;
    const channel = this.channel(owner);
    this.withdrawals.add(key);
    try {
      let removed: boolean;
      try {
        removed = await channel.takeBack(id, edit);
      } catch (error) {
        if (!edit || !this.coordinator.owns(channel)) throw error;
        // The server may have committed before the reply was lost.
        await channel.refresh().catch(() => {});
        if (!channel.snapshot.entries.some(entry => entry.payload.userMessageId === id && entry.takeBack === "withdrawn")) throw error;
        removed = true;
      }
      if (!this.coordinator.owns(channel)) return;
      if (!removed) {
        sayInChat(chatId, notes.ALREADY_SENT, () => toast.error("That message was already sent."));
        void channel.refresh().catch(() => {});
      } else if (edit) await this.restoreEdit(chatId, channel, id);
    } catch {
      if (this.coordinator.owns(channel)) sayInChat(chatId, notes.notTakenBack(), () => toast.error("Couldn’t take back the message. Try again."));
    } finally {
      this.withdrawals.delete(key);
    }
  }

  async stop(chatId: string): Promise<boolean> {
    const owner = this.context(chatId); if (!owner) return false;
    const state = useSessionsStore.getState(), stop = state.presentCloudStop(chatId);
    const channel = this.channel(owner), slot = useSessionsStore.getState().sessions[chatId];
    const key = promptOwnerKey(owner), existing = this.stopFlights.get(key);
    if (existing && existing.id === stop?.operationId) return existing.promise;
    const current = () => this.coordinator.owns(channel) && useSessionsStore.getState().sessions[chatId]?.cloudStop?.operationId === stop?.operationId;
    const unconfirmed = () => {
      if (!stop || !current()) return;
      const store = useSessionsStore.getState(), slot = store.sessions[chatId]!;
      store.patchSession(chatId, { cloudStop: { ...slot.cloudStop!, state: "unconfirmed" } });
      void channel.unconfirmedStop(stop.operationId).catch(() => {});
    };
    const promise = (async () => {
      const timer = setTimeout(unconfirmed, 15_000);
      let prepared = channel.snapshot.stop?.throughEpoch !== undefined;
      try {
        await channel.stop(stop ? { id: stop.operationId, turnId: stop.turnId, requestedAt: stop.requestedAt ?? Date.now(),
          startedAt: slot && stop.turnId ? cloudTurnStart(slot, stop.turnId) : Date.now() } : undefined);
        prepared = true;
        await this.coordinator.flush(channel); return true;
      } catch {
        if (prepared) unconfirmed();
        else if (stop && current()) {
          const store = useSessionsStore.getState();
          store.rejectCloudStopPresentation(chatId, stop.operationId);
          store.patchSession(chatId, { cloudStop: { ...store.sessions[chatId]!.cloudStop!, state: "failed", preparing: false } });
        }
        return false;
      } finally { clearTimeout(timer); if (this.stopFlights.get(key)?.id === stop?.operationId) this.stopFlights.delete(key); }
    })();
    if (stop) this.stopFlights.set(key, { id: stop.operationId, promise });
    return promise;
  }
  async confirmStop(chatId: string): Promise<boolean> {
    const owner = this.context(chatId); if (!owner) return false;
    const channel = this.channel(owner), deadline = Date.now() + 15_000;
    let done = false, timer: ReturnType<typeof setTimeout> | undefined;
    const confirmation = (async () => {
      await channel.stop();
      do {
        try { await this.coordinator.flush(channel); if (!done) await channel.refresh(); } catch { return false; }
        if (done || !this.coordinator.owns(channel)) return false;
        if (!channel.pending) return true;
        await new Promise(resolve => setTimeout(resolve, 250));
      } while (!done && Date.now() < deadline);
      return false;
    })();
    try {
      return await Promise.race([confirmation, new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 15_000); })]);
    } finally { done = true; clearTimeout(timer); }
  }
  async recover(chatId: string, messageId: string, retry = false, resumeAs?: ResumedMessage): Promise<boolean> {
    const owner = this.context(chatId); if (!owner) return false;
    const chat = useWorkspaceStore.getState().chats.find(chat => chat.id === chatId), permissionMode = this.permissionMode(chatId, owner);
    // A retry runs on the chat's current agent, which an in-place switch may have changed.
    const agentId = CloudV2PromptSchema.shape.agentId.safeParse(chat?.agentId);
    const selection = { model: chat?.model, effort: chat?.effort || undefined, ...(permissionMode ? { permissionMode } : {}),
      ...(agentId.success ? { agentId: agentId.data } : {}) };
    const channel = this.channel(owner); await channel.refresh();
    const entry = channel.snapshot.entries.find(entry => entry.payload.userMessageId === messageId);
    if (!entry) return false;
    if (entry.phase === "pending" || entry.phase === "uncertain" || entry.phase === "saved" && !promptTerminal(entry.state)) {
      this.coordinator.wake(channel); return true;
    }
    if (entry.state === "completed") return true;
    if (!retry) return false;
    // Nobody is there to notice a second copy: a later message, from any of this person's devices, ends the resume.
    if (resumeAs && (!entry.receipt || BigInt(channel.snapshot.cursor) > BigInt(entry.receipt.sequence) ||
        channel.snapshot.entries.some(other => other.order > entry.order && !other.receipt))) return true;
    const { permissionMode: _previousMode, ...payload } = entry.payload;
    const retrySelection = payload.planReview ? {} : { ...selection, model: selection.model ?? payload.model };
    const id = resumeAs?.id ?? crypto.randomUUID(), lastStop = resumeAs?.lastStop;
    await channel.enqueue(async () => ({ ...payload, ...retrySelection, userMessageId: id, startedAt: Date.now(), mode: "prompt" }), { lastStop });
    noteCloudMessageSent(chatId, id, lastStop === undefined ? cloudWorkspaceDocument(owner)?.personStoppedAt : lastStop);
    this.coordinator.wake(channel); return true;
  }
  refresh(chatId: string): void { const owner = this.context(chatId); if (owner) this.coordinator.wake(this.channel(owner), true, "focus"); }
  /** A frame from a workspace's relay. Only conversations that already have a channel on this Mac react. */
  promptReceipts(event: CloudPromptReceiptEvent): void {
    const accountId = getTeamStoreState().me?.user.id;
    if (this.stopped || !CONTROL_PLANE_URL || !accountId) return;
    const sameWorkspace = (owner: CloudPromptOwner) => owner.backend === CONTROL_PLANE_URL && owner.accountId === accountId &&
      owner.organizationId === event.organizationId && owner.workspaceId === event.workspaceId;
    if (event.frame.type === "CLOUD_PROMPT_RECEIPTS") {
      if (event.frame.state === "resync") {
        const chatId = useWorkspaceStore.getState().activeChatId, active = chatId ? this.context(chatId) : null;
        this.coordinator.resync(sameWorkspace, active && sameWorkspace(active) ? this.channel(active) : undefined);
      }
      return;
    }
    const channel = this.channels.get(promptOwnerKey({ backend: CONTROL_PLANE_URL, accountId,
      organizationId: event.organizationId, workspaceId: event.workspaceId, chatId: event.frame.chatId }));
    if (channel && sameWorkspace(channel.owner) && this.coordinator.owns(channel)) this.coordinator.receipt(channel, event.frame);
  }
  /** account-stream-v1 notices, already checked against this Mac's cache in main. */
  accountStreamNotice(notice: AccountStreamNotice): void {
    if (this.stopped) return;
    if (notice.kind === "receipt") { this.promptReceipts({ organizationId: notice.organizationId, workspaceId: notice.workspaceId, frame: notice.frame }); return; }
    const target = { organizationId: notice.organizationId, workspaceId: notice.workspaceId };
    (getActiveBridge() as HistoryNoticeBridge | null)?.historyNotice?.(target, notice.chatId, notice.revision);
    // While the relay is up, its own notices drive the live window; this one is kept for when it drops.
    if (liveConnected(target)) return;
    const active = useWorkspaceStore.getState().activeChatId;
    if (!active || active !== cloudScopedId(target, notice.chatId) || !this.available(active)) return;
    // The chat on screen reads once; a hidden window waits until it is shown. Other chats are only marked stale.
    if (pageVisible()) this.historyNoticed(active); else this.hiddenNotice = active;
  }
  private shown(): void {
    const chatId = this.hiddenNotice;
    if (!chatId || !pageVisible()) return;
    this.hiddenNotice = null;
    if (!this.stopped && useWorkspaceStore.getState().activeChatId === chatId && this.available(chatId)) this.historyNoticed(chatId);
  }
  /** A new proof. Conversations its queue revisions are ahead of, against what their last complete read covered, owe a
   * repair read until one succeeds. The chat on screen reads once when the new baseline names a history this Mac does
   * not store. Revision hints are kept only for workspaces the stream still follows. */
  accountStreamChanged(state: AccountStreamState): void {
    (getActiveBridge() as HistoryNoticeBridge | null)?.retainStreamRevisions?.(target => accountStreamFollows(state, target.workspaceId));
    if (this.stopped) return;
    const behind = new Set<string>();
    for (const channel of this.channels.values()) {
      const named = accountStreamQueueRevision(state, channel.owner.workspaceId, channel.owner.chatId);
      if (named !== undefined && this.coordinator.owns(channel) && named > (channel.coveredQueueRevision ?? 0)) behind.add(promptOwnerKey(channel.owner));
    }
    const active = useWorkspaceStore.getState().activeChatId, owner = active ? this.context(active) : null;
    if (behind.size) this.coordinator.resync(candidate => behind.has(promptOwnerKey(candidate)), owner ? this.channel(owner) : undefined);
    if (state.generation === this.streamGeneration) return;
    this.streamGeneration = state.generation;
    const native = active ? parseCloudScopedId(active) : null;
    if (!active || !native || !this.available(active) || !accountStreamProvesHistoryFor(native.workspaceId)) return;
    void accountStreamBehind({ organizationId: native.organizationId, workspaceId: native.workspaceId }, native.id).then(behindHere => {
      if (behindHere && !this.stopped && useWorkspaceStore.getState().activeChatId === active) this.historyNoticed(active);
    }, () => {});
  }
  observe(raw: BridgeMessage): void {
    if (raw.type === "ENGINE_READY") {
      const chatId = useWorkspaceStore.getState().activeChatId, owner = chatId ? this.context(chatId) : null;
      this.coordinator.reattached(owner ? this.channel(owner) : undefined);
      if (chatId && owner) this.historyChanged(chatId);
      return;
    }
    if (raw.type !== "AGENT_SESSION_UPDATE" || !raw.chatId) return;
    const owner = this.context(raw.chatId); if (!owner) return;
    const update = raw.notification.update, state = useSessionsStore.getState(), slot = state.sessions[raw.chatId];
    if (!slot) return;
    if (update.sessionUpdate === "turn_state" && update.turnId) {
      const known = slot.cloudOutbox?.rows.some(row => row.id === update.turnId);
      if (known && !cloudTurnEnding(slot, update.turnId) && !promptTerminal(slot.cloudOutbox?.states[update.turnId])) {
        // A headless delivery creates/adopts its own route. The authenticated
        // worker's exact chat+message identity authorizes this route handoff;
        // a late terminal event for another message cannot replace it.
        const executionId = raw.executionId ?? raw.notification.executionId ?? raw.notification.sessionId;
        if (update.state === "running" || !slot.executionId) state.patchSession(raw.chatId, { executionId, sessionId: executionId,
          ...(update.state === "running" ? { cloudBegunTurnId: update.turnId } : {}) });
      }
      // Pushed receipts carry the status; worker events still drive presentation.
      if (!chatReceiptsPushed(owner)) this.coordinator.wake(this.channel(owner), false, "event");
    } else if (update.sessionUpdate === "user_message_recorded" && !chatReceiptsPushed(owner)) this.coordinator.wake(this.channel(owner), false, "event");
  }
  /** Without the live connection, the active running chat re-reads stored history (cloud-stored-progress). */
  private watchStoredProgress(): () => void {
    const workspaceOf = (chatId: string) => parseCloudWorkspaceKey(useSessionsStore.getState().sessions[chatId]?.cwd);
    return watchStoredProgress({
      runningChat: () => {
        const chatId = useWorkspaceStore.getState().activeChatId;
        // Cheap checks first: this runs on store changes, including stream chunks.
        if (!chatId || !useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.activeId) return null;
        const target = workspaceOf(chatId);
        return target && ["ready", "busy"].includes(cloudWorkspaceDocument(target)?.status ?? "") && this.available(chatId) ? chatId : null;
      },
      // The account stream retires this clock where its answer granted history; its history notices then reread instead.
      liveConnected: chatId => {
        const target = workspaceOf(chatId);
        return !!target && (liveConnected(target) || accountStreamProvesHistoryFor(target.workspaceId));
      },
      visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
      reread: chatId => this.historyChanged(chatId),
      subscribe: listener => {
        // The stream's proof too: losing it restarts the clock at once.
        const offs = [useSessionsStore.subscribe(listener), useWorkspaceStore.subscribe(listener), subscribeCloudWorkspaces(listener),
          subscribeAccountStream({ state: listener })];
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", listener);
        return () => { for (const off of offs) off(); if (typeof document !== "undefined") document.removeEventListener("visibilitychange", listener); };
      },
    });
  }
  start(): () => void {
    if (this.stopped) { this.stopped = false; this.coordinator = this.newCoordinator(); this.restoredAccount = undefined; }
    const reconcile = () => this.scheduleReconcile();
    this.cleanups = [subscribeCloudWorkspaces(reconcile), subscribeCloudWorkspaces(() => this.noticeReadiness()), subscribeOrganizationSnapshots(reconcile),
      useWorkspaceStore.subscribe((state, previous) => { if (state.activeChatId !== previous.activeChatId || state.chats !== previous.chats) reconcile(); }),
      useSessionsStore.subscribe((state, previous) => {
        // Stream chunks do not rescan conversations or start network reads.
        for (const [key, slot] of Object.entries(state.sessions)) {
          const old = previous.sessions[key];
          if (slot.cloudTurnPresentations !== old?.cloudTurnPresentations) {
            const owner = this.context(key), channel = owner && this.channels.get(promptOwnerKey(owner));
            if (channel && this.coordinator.owns(channel)) for (const [id, value] of Object.entries(slot.cloudTurnPresentations ?? {})) {
              if (value !== old?.cloudTurnPresentations?.[id]) void channel.rememberPresentation(id, value).catch(() => {});
            }
          }
          if (!old || slot.cwd !== old.cwd || slot.agentId !== old.agentId || old.cloudOutbox && !slot.cloudOutbox ||
              cloudPromptHasLegacyActivity(old) && !cloudPromptHasLegacyActivity(slot)) { reconcile(); break; }
        }
      }),
      this.watchStoredProgress(),
      subscribeCloudPromptErasure(target => {
        const accountId = getTeamStoreState().me?.user.id;
        const matches = (owner: CloudPromptOwner) => owner.backend === CONTROL_PLANE_URL && owner.accountId === accountId &&
          owner.organizationId === target.organizationId && owner.workspaceId === target.workspaceId && (!target.chatId || owner.chatId === target.chatId);
        for (const [key, channel] of this.channels) if (matches(channel.owner)) {
          this.channels.delete(key); this.restored.delete(key); void this.coordinator.erase(channel.owner).catch(() => {});
        }
        this.owners = this.owners.filter(owner => !matches(owner));
        void this.journal.owners().then(owners => Promise.all(owners.filter(matches).map(owner => this.coordinator.erase(owner)))).catch(() => {});
      })];
    this.cleanups.push(provideCloudPromptQueueProof(target => {
      const accountId = getTeamStoreState().me?.user.id;
      if (this.stopped || !CONTROL_PLANE_URL || !accountId) return undefined;
      const channel = this.channels.get(promptOwnerKey({ backend: CONTROL_PLANE_URL, accountId, ...target }));
      return channel && this.coordinator.owns(channel) ? this.coordinator.provenQueueRevision(channel) : undefined;
    }, target => chatReceiptsPushed(target)));
    this.cleanups.push(subscribeAccountStream({ state: state => this.accountStreamChanged(state), notice: notice => this.accountStreamNotice(notice) }));
    if (typeof document !== "undefined") {
      const shown = () => this.shown();
      document.addEventListener("visibilitychange", shown); this.cleanups.push(() => document.removeEventListener("visibilitychange", shown));
    }
    const online = () => this.coordinator.refreshPending();
    window.addEventListener("online", online); this.cleanups.push(() => window.removeEventListener("online", online));
    reconcile();
    return () => { this.stopped = true; for (const stop of this.cleanups.splice(0)) stop(); this.coordinator.stop(); };
  }
  private scheduleReconcile(): void {
    if (this.queued || this.stopped) return;
    this.queued = true;
    queueMicrotask(() => { this.queued = false; if (!this.stopped) void this.reconcile().catch(() => {}); });
  }
  private async reconcile(): Promise<void> {
    const account = `${getOrganizationStoreGeneration()}:${cloudCatalogGeneration()}:${getTeamStoreState().me?.user.id ?? ""}`;
    if (account !== this.restoredAccount) {
      this.restoredAccount = account;
      this.restored.clear(); this.channels.clear();
      try { this.owners = await this.journal.owners(true); } catch { this.owners = []; this.restoredAccount = undefined; }
      if (account !== this.restoredAccount || this.stopped) return;
      this.activeChat = undefined;
    }
    for (const [key, channel] of this.channels) if (!this.coordinator.owns(channel)) {
      this.channels.delete(key); this.restored.delete(key);
    }
    for (const owner of this.owners) {
      const key = promptOwnerKey(owner);
      if (owner.backend !== CONTROL_PLANE_URL || owner.accountId !== getTeamStoreState().me?.user.id) continue;
      if (!this.allowed(owner)) { this.restored.delete(key); continue; }
      if (!this.restored.has(key)) {
        // A full scheduler resumes the remainder when a job finishes. No chat
        // view needs to be mounted for a restored batch to make progress.
        let channel: CloudPromptChannel;
        try { channel = this.channel(owner); } catch { break; }
        this.coordinator.wake(channel, false, "focus"); this.restored.add(key);
      }
    }
    const chatId = useWorkspaceStore.getState().activeChatId;
    const active = chatId && this.available(chatId) ? chatId : null;
    if (active !== this.activeChat) { this.activeChat = active; if (active) this.refresh(active); }
    for (const channel of this.channels.values()) {
      const scoped = cloudScopedId(channel.owner, channel.owner.chatId);
      if (channel.hasSnapshot && this.context(scoped)) this.publish(scoped, channel.snapshot);
    }
  }
}

export function useCloudPromptOutbox(historyChanged?: (chatId: string) => void, historyNoticed?: (chatId: string) => void): CloudPromptRuntime {
  const history = useRef(historyChanged); history.current = historyChanged;
  const noticed = useRef(historyNoticed); noticed.current = historyNoticed;
  const runtime = useMemo(() => new CloudPromptRuntime(chatId => history.current?.(chatId),
    chatId => (noticed.current ?? history.current)?.(chatId)), []);
  useEffect(() => runtime.start(), [runtime]);
  return runtime;
}
