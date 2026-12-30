import { CLOUD_V2_MAX_PROMPT_BYTES, CloudV2PromptSchema, type CloudPromptReceiptFrame, type CloudV2Prompt, type CloudV2PromptCancelCause,
  type CloudV2PromptReceipt, type CloudV2PromptState, type CloudV2PromptStatus } from "@zeros/protocol/cloud-v2-prompts";
import { withCloudTurnPresentation, type CloudTurnPresentation } from "./cloud-turn-presentation";
import type { CloudPromptFrameOutcome, CloudPromptReadCause, CloudPromptRepairCause, CloudPromptSyncMetrics } from "./cloud-prompt-sync-metrics";

export interface CloudPromptOwner {
  backend: string; accountId: string; organizationId: string; workspaceId: string; chatId: string;
}
export const promptOwnerKey = (owner: CloudPromptOwner) => JSON.stringify([
  owner.backend, owner.accountId, owner.organizationId, owner.workspaceId, owner.chatId,
]);
export const promptTerminal = (state?: CloudV2PromptState) => !!state && ["completed", "failed", "cancelled", "interrupted"].includes(state);
const RANK: Record<CloudV2PromptState, number> = { queued: 0, inboxed: 1, dispatching: 2, accepted: 3, completed: 4, failed: 4, cancelled: 4, interrupted: 4 };
/** Waiting in the workspace, or handed to a turn: a follow-up that its turn did not take goes back from the second to the first. */
const eitherWay = (state?: CloudV2PromptState) => state === "inboxed" || state === "dispatching";
/** A server status replaces a saved entry's only while it moves forward: a terminal state is final and a
 * state never moves to a lower rank (but see `reported`). Status reads and pushed receipts both apply it. */
function promptStatusAdvances(previous: PromptJournalEntry | undefined, state: CloudV2PromptState, cancelRequested: boolean): boolean {
  if (previous && promptTerminal(previous.state)) return false;
  if (previous?.state && RANK[previous.state] > RANK[state]) return false;
  return !(previous && previous.state === state && previous.cancelRequested === cancelRequested && previous.phase === "saved");
}
export interface PromptJournalEntry {
  payload: CloudV2Prompt;
  order: number;
  takeBack?: CloudV2PromptStatus["takeBack"];
  /** This device requested Edit. Keep the original payload until a confirmed withdrawal is claimed. */
  editRequested?: true;
  phase: "pending" | "uncertain" | "saved" | "refused";
  receipt?: CloudV2PromptReceipt;
  state?: CloudV2PromptState;
  failure?: string;
  /** Older journals lack a reason. An omitted loginRequiredFrom means the sender's account. */
  refusal?: { code: "agent_login_required"; agent: "claude" | "codex" | "cursor"; loginRequiredFrom?: "self" | "creator" } |
    { code: "workspace_creator_required" } | { code: "workspace_unavailable" };
  cancelRequested?: boolean;
  /** Cancelled because the workspace failed to start, not by a Stop. */
  startFailed?: true;
  /** What asked to cancel it, when the control plane recorded a cause. */
  cancelCause?: CloudV2PromptCancelCause;
  /** Failed after its turn began, so an agent ran it (prompt-begun-v1). Absent: refused before any agent ran, or not said. */
  begun?: true;
  /** Client-only feedback; never used to admit, retry or retire delivery. */
  presentation?: CloudTurnPresentation;
  /** Zeros sends this message by itself: when a person had last stopped the workspace as this was planned (null: never).
   * The server refuses it after a newer Stop. */
  lastStop?: string | null;
  updatedAt: number;
}
export interface PromptJournalRecord {
  version: 1; owner: CloudPromptOwner; entries: PromptJournalEntry[];
  nextOrder: number; epoch: string; cursor: string;
  /** Saved before the first Stop POST; a lost reply retries this exact epoch. */
  stop?: { id: string; before: number; throughEpoch?: string; turnId?: string | null; requestedAt?: number; state?: "pending" | "unconfirmed" | "failed" };
}
export const emptyPromptJournal = (owner: CloudPromptOwner): PromptJournalRecord => ({ version: 1, owner, entries: [], nextOrder: 0, epoch: "0", cursor: "0" });
export interface CloudPromptJournal {
  read(owner: CloudPromptOwner): Promise<PromptJournalRecord>;
  change(owner: CloudPromptOwner, update: (record: PromptJournalRecord) => PromptJournalRecord): Promise<PromptJournalRecord>;
  owners(pendingOnly?: boolean): Promise<CloudPromptOwner[]>;
  erase(owner: CloudPromptOwner): Promise<void>;
}
export interface CloudPromptApi {
  enqueue(payload: CloudV2Prompt, lastStop?: string | null): Promise<CloudV2PromptReceipt>;
  list(after: string, includePayload: boolean): Promise<{ epoch: string; items: CloudV2PromptStatus[]; nextAfter: string | null; queueRevision?: number }>;
  takeBack?(userMessageId: string): Promise<boolean>;
  stop(throughEpoch: string): Promise<{ chatId: string; epoch: string }>;
}
const httpStatus = (error: unknown) => Number(error && typeof error === "object" && "status" in error ? error.status : 0);
const definitive = (error: unknown) => httpStatus(error) >= 400 && httpStatus(error) < 500 && ![408, 425, 429].includes(httpStatus(error));
/** How long a message that Zeros sends by itself may wait for a connection. */
const RESUME_EXPIRES_MS = 24 * 60 * 60_000;
const stoppedSince = (error: unknown) => httpStatus(error) === 409 && (error as { code?: unknown }).code === "workspace_stopped";
const refusal = (error: unknown) => [401, 403].includes(httpStatus(error))
  ? "This message wasn't sent. Check your cloud access and retry."
  : httpStatus(error) === 413 ? "This message is too large."
  : "This message wasn't accepted. Retry to send it again.";
const AGENT_NAMES = { claude: "Claude", codex: "Codex", cursor: "Cursor" } as const;
const promptRefusal = (error: unknown): PromptJournalEntry["refusal"] => {
  const value = error as { status?: unknown; code?: unknown; agent?: unknown; loginRequiredFrom?: unknown } | null;
  if (value?.status === 409 && (value.code === "workspace_creator_required" || value.code === "workspace_unavailable")) return { code: value.code };
  return value && value.status === 409 && value.code === "agent_login_required" && (value.agent === "claude" || value.agent === "codex" || value.agent === "cursor")
    ? { code: "agent_login_required", agent: value.agent, ...(value.loginRequiredFrom === "self" || value.loginRequiredFrom === "creator" ? { loginRequiredFrom: value.loginRequiredFrom } : {}) }
    : undefined;
};
/** The refusal's stored copy. The Creator's name is filled in where the workspace and roster are known (turnFailureDisplay). */
const refusalCopy = (value: PromptJournalEntry["refusal"], error: unknown): string =>
  !value || value.code === "workspace_unavailable" ? refusal(error)
    : value.code === "workspace_creator_required" ? "This workspace has no Creator. An admin can reassign it."
    : value.loginRequiredFrom === "creator" ? `The workspace's Creator needs to connect ${AGENT_NAMES[value.agent]} before messages can run here.`
      : `Connect your ${AGENT_NAMES[value.agent]} account to send messages in this workspace.`;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const causeOf = (row: CloudV2PromptStatus): Pick<PromptJournalEntry, "takeBack" | "startFailed" | "cancelCause" | "begun"> =>
  ({ ...(row.takeBack ? { takeBack: row.takeBack } : {}), ...(row.startFailed ? { startFailed: true as const } : {}), ...(row.cancelCause ? { cancelCause: row.cancelCause } : {}),
    ...(row.begun && row.state === "failed" ? { begun: true as const } : {}) });
/** Ended without a stated cause: a cancellation without its cause, or a failure without whether its turn began. */
const causeless = (entry: Pick<PromptJournalEntry, "state" | "startFailed" | "cancelCause" | "begun">) =>
  entry.state === "cancelled" ? !entry.startFailed && !entry.cancelCause : entry.state === "failed" && !entry.begun;
/** A read names the cause of an ending this Mac settled without one (a pushed receipt carries none). */
const lateCause = (entry: PromptJournalEntry, row: CloudV2PromptStatus) =>
  row.state === entry.state && causeless(entry) && !causeless({ ...row, ...causeOf(row) });

/** One exact account/workspace/conversation. HTTPS receipt ownership is
 * independent of the live execution. A failed request never invents another
 * message ID; a possibly consumed provider turn is never automatically retried.
 * Scheduling lives with the app's bounded coordinator, not a retained view. */
export class CloudPromptChannel {
  snapshot: PromptJournalRecord;
  private loaded?: Promise<void>;
  private confirmed = false;
  get hasSnapshot(): boolean { return this.confirmed; }
  /** The newest queue revision this channel has seen, from a complete status read or a pushed frame. */
  get queueRevision(): number | undefined {
    return this.covered === undefined && this.seen === undefined ? undefined : Math.max(this.covered ?? 0, this.seen ?? 0);
  }
  /** The queue revision the last complete status read covered; a pushed frame alone does not cover its revision. */
  get coveredQueueRevision(): number | undefined { return this.covered; }
  private preparing: Promise<unknown> = Promise.resolve();
  private flushing?: Promise<void>;
  private refreshing?: Promise<void>;
  private stopsPreparing = 0;
  private readonly cancellablePreparations = new Set<AbortController>();
  /** Queue revisions, in memory only: `covered` by the last complete status read, and the highest pushed frame `seen`. */
  private covered?: number;
  private seen?: number;
  /** Cancellations without a cause this channel already re-read once. In memory, so a relaunch (after a control-plane
   * backfill, say) asks once more. */
  private readonly causeReread = new Set<string>();
  /** The newest queue revision that named each message as waiting or handed over, in memory only. */
  private readonly told = new Map<string, number>();
  private receipts: Promise<unknown> = Promise.resolve();
  constructor(readonly owner: CloudPromptOwner, private readonly journal: CloudPromptJournal, private readonly api: CloudPromptApi,
    private readonly current: () => boolean, private readonly changed: (record: PromptJournalRecord) => void,
    private readonly metrics?: Pick<CloudPromptSyncMetrics, "read">) {
    this.snapshot = emptyPromptJournal(owner);
  }
  private assertOwner(): void { if (!this.current()) throw new Error("The cloud account or owner changed."); }
  private async load(): Promise<void> {
    this.loaded ??= this.journal.read(this.owner).then(value => { this.assertOwner(); this.snapshot = value; this.confirmed = true; this.changed(value); })
      .catch(error => { this.loaded = undefined; throw error; });
    await this.loaded;
  }
  private async edit(update: (record: PromptJournalRecord) => PromptJournalRecord): Promise<void> {
    this.assertOwner();
    const value = await this.journal.change(this.owner, record => { this.assertOwner(); return update(record); });
    if (!this.current()) return;
    this.snapshot = value; this.changed(value);
  }
  private ordered<T>(work: () => Promise<T>): Promise<T> {
    const next = this.preparing.then(work);
    this.preparing = next.catch(() => {}); return next;
  }
  enqueue(prepare: () => Promise<CloudV2Prompt>, options?: { cancelOnStop?: boolean; lastStop?: string | null }): Promise<string> {
    // Reserve order before attachment reads can yield. The composer releases
    // its draft only after this transaction commits, never on a cache write.
    const controller = new AbortController();
    if (options?.cancelOnStop) this.cancellablePreparations.add(controller);
    return this.ordered(async () => {
      controller.signal.throwIfAborted();
      await this.load(); this.assertOwner();
      controller.signal.throwIfAborted();
      const prepared = await new Promise<CloudV2Prompt>((resolve, reject) => {
        const abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener("abort", abort, { once: true });
        void Promise.resolve().then(prepare).then(resolve, reject).finally(() => controller.signal.removeEventListener("abort", abort));
      });
      controller.signal.throwIfAborted();
      const payload = CloudV2PromptSchema.parse(prepared); this.assertOwner();
      if (payload.chatId !== this.owner.chatId) throw new Error("This message belongs to another conversation.");
      if (new TextEncoder().encode(JSON.stringify(payload)).length > CLOUD_V2_MAX_PROMPT_BYTES) throw new Error("This message is too large. Send fewer attachments.");
      await this.edit(record => {
        const existing = record.entries.find(entry => entry.payload.userMessageId === payload.userMessageId);
        if (existing) { if (!same(existing.payload, payload)) throw new Error("The saved message payload changed."); return record; }
        return { ...record, nextOrder: record.nextOrder + 1, entries: [...record.entries,
          { payload, order: record.nextOrder, phase: "pending", takeBack: "available", ...(options?.lastStop !== undefined ? { lastStop: options.lastStop } : {}), updatedAt: Date.now() }] };
      });
      return payload.userMessageId;
    }).finally(() => this.cancellablePreparations.delete(controller));
  }
  async takeBack(id: string, edit = false): Promise<boolean> {
    await this.load();
    let local = false, remote = false;
    await this.edit(record => {
      const entry = record.entries.find(item => item.payload.userMessageId === id);
      if (!entry || entry.takeBack !== "available" || entry.payload.mode === "steer" || entry.cancelRequested ||
          entry.phase === "refused" || entry.state && !["queued", "inboxed"].includes(entry.state)) return record;
      // Only a pending entry is known never to have left this device. The delivery claim uses the same transaction.
      if (entry.phase === "pending") {
        local = true;
        if (!edit) return { ...record, entries: record.entries.filter(item => item !== entry) };
        return { ...record, entries: record.entries.map(item => item !== entry ? item : {
          ...entry, phase: "saved", state: "cancelled", takeBack: "withdrawn", editRequested: true,
        }) };
      }
      remote = true;
      if (!edit && !entry.editRequested) return record;
      return { ...record, entries: record.entries.map(item => item === entry ? { ...entry, editRequested: edit || undefined } : item) };
    });
    if (!remote) return local;
    this.assertOwner();
    if (!await this.api.takeBack?.(id)) {
      if (edit) await this.edit(record => ({ ...record, entries: record.entries.map(entry =>
        entry.payload.userMessageId === id && entry.takeBack !== "withdrawn" ? { ...entry, editRequested: undefined } : entry) }));
      return false;
    }
    await this.edit(record => ({ ...record, entries: record.entries.map(entry => entry.payload.userMessageId === id
      ? { ...entry, phase: "saved", state: "cancelled", cancelRequested: true, cancelCause: "user", takeBack: "withdrawn", updatedAt: Date.now() }
      : entry) }));
    return true;
  }

  /** The journal transaction lets only one window return the original message. */
  async claimEdit(id: string): Promise<CloudV2Prompt | undefined> {
    let payload: CloudV2Prompt | undefined;
    await this.edit(record => {
      const entry = record.entries.find(item => item.payload.userMessageId === id);
      if (!entry?.editRequested || entry.takeBack !== "withdrawn") return record;
      payload = entry.payload;
      if (!entry.receipt && !entry.cancelRequested) return { ...record, entries: record.entries.filter(item => item !== entry) };
      return { ...record, entries: record.entries.map(item => item === entry ? { ...entry, editRequested: undefined } : item) };
    });
    return payload;
  }

  stop(intent?: { id: string; turnId: string | null; requestedAt: number; startedAt: number }): Promise<void> {
    const oldStop = intent && this.snapshot.entries.some(entry => entry.cancelRequested && entry.payload.userMessageId === intent.turnId);
    if (!this.stopsPreparing && !this.snapshot.stop && !oldStop) {
      for (const controller of this.cancellablePreparations) controller.abort(new Error("Sending was cancelled. The attachment remains in your composer."));
    }
    this.stopsPreparing++;
    return this.ordered(async () => {
      await this.load();
      await this.edit(record => {
        // A confirmed epoch fence may still await native retirement. Retrying
        // its observation cannot advance the epoch across a successor Send.
        if (!record.stop && intent && record.entries.some(entry => entry.cancelRequested && entry.payload.userMessageId === intent.turnId)) return record;
        return { ...record,
        stop: record.stop ? { ...record.stop, state: "pending" } : { id: intent?.id ?? crypto.randomUUID(), before: record.nextOrder,
          ...(intent ? { turnId: intent.turnId, requestedAt: intent.requestedAt } : {}) },
        // Untouched entries keep their reference, so the journal does not rewrite them (or renew their retention).
        entries: record.entries.map(entry => {
          const unsent = !record.stop && entry.phase === "pending" && !entry.receipt;
          const turnId = intent && entry.payload.userMessageId === intent.turnId ? entry.payload.userMessageId : undefined;
          return !unsent && !turnId ? entry : { ...entry,
            ...(unsent ? { phase: "saved" as const, state: "cancelled" as const, updatedAt: Date.now() } : {}),
            ...(intent && turnId ? { presentation: withCloudTurnPresentation(
              entry.presentation ? { [turnId]: entry.presentation } : undefined, turnId, {
                source: "stop", status: "cancelled", stopReason: "cancelled", operationId: intent.id,
                startedAt: intent.startedAt, endedAt: intent.requestedAt,
              })[turnId] } : {}),
          };
        }),
      }; });
    }).finally(() => { this.stopsPreparing--; });
  }
  rememberPresentation(turnId: string, presentation: CloudTurnPresentation): Promise<void> {
    const entry = this.snapshot.entries.find(entry => entry.payload.userMessageId === turnId);
    if (!entry || same(entry.presentation, presentation)) return Promise.resolve();
    return this.edit(record => ({ ...record, entries: record.entries.map(entry => entry.payload.userMessageId === turnId ? {
      ...entry, presentation: withCloudTurnPresentation(entry.presentation ? { [turnId]: entry.presentation } : undefined, turnId, presentation)[turnId],
    } : entry) }));
  }
  unconfirmedStop(id: string): Promise<void> {
    return this.edit(record => record.stop?.id === id ? { ...record, stop: { ...record.stop, state: "unconfirmed" } } : record);
  }
  get needsDelivery(): boolean {
    return !!this.snapshot.stop || this.snapshot.entries.some(entry => entry.phase === "pending" || entry.phase === "uncertain");
  }
  get pending(): boolean {
    return this.needsDelivery || this.snapshot.entries.some(entry => entry.receipt && !promptTerminal(entry.state));
  }
  private ownsReceipt(receipt: CloudV2PromptReceipt, id?: string): void {
    if (receipt.workspaceId !== this.owner.workspaceId || receipt.chatId !== this.owner.chatId || id && receipt.userMessageId !== id)
      throw new Error("Cloud returned another conversation's receipt.");
  }
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.deliver().finally(() => { this.flushing = undefined; }); return this.flushing;
  }
  private async deliver(): Promise<void> {
    await this.load();
    for (;;) {
      if (!this.current() || this.stopsPreparing) return;
      const fence = this.snapshot.stop;
      const entry = this.snapshot.entries.find(value => (value.phase === "pending" || value.phase === "uncertain") &&
        (!fence || value.order < fence.before));
      if (entry) {
        const id = entry.payload.userMessageId;
        const withdraw = () => this.edit(record => ({ ...record, entries: record.entries.filter(value => value.payload.userMessageId !== id || value.receipt) }));
        // Sent by Zeros itself, and offline since: after this long nobody expects it to start work any more.
        if (entry.lastStop !== undefined && !entry.receipt && Date.now() - entry.payload.startedAt > RESUME_EXPIRES_MS) { await withdraw(); continue; }
        // A crash after this fsync retries the exact payload, including if the
        // control plane committed it before the response was lost.
        await this.edit(record => ({ ...record, entries: record.entries.map(value => value.payload.userMessageId === id && value.phase === "pending"
          ? { ...value, phase: "uncertain", updatedAt: Date.now() } : value) }));
        if (!this.snapshot.entries.some(value => value.payload.userMessageId === id && value.phase === "uncertain")) continue;
        try {
          this.assertOwner(); const receipt = await (entry.lastStop === undefined ? this.api.enqueue(entry.payload) : this.api.enqueue(entry.payload, entry.lastStop)); this.ownsReceipt(receipt, id);
          if (!this.current()) return;
          await this.edit(record => ({ ...record, entries: record.entries.map(value => value.payload.userMessageId === id && !value.receipt
            ? { ...value, receipt, phase: "saved", state: value.state ?? "queued", failure: undefined, updatedAt: Date.now() } : value) }));
        } catch (error) {
          if (!this.current()) return;
          // A person stopped the workspace. The message was never theirs, so nothing of it stays, and they can resume later.
          if (stoppedSince(error)) { await withdraw(); continue; }
          const reason = promptRefusal(error);
          await this.edit(record => ({ ...record, entries: record.entries.map(value => value.payload.userMessageId === id && value.phase === "uncertain"
            ? { ...value, phase: definitive(error) ? "refused" : "uncertain", failure: definitive(error) ? refusalCopy(reason, error)
              : "Saved on this device. Delivery will resume when connected.", ...(reason ? { refusal: reason } : {}), updatedAt: Date.now() } : value) }));
          if (!definitive(error)) return;
        }
        continue;
      }
      if (!fence) return;
      try {
        if (fence.throughEpoch === undefined) {
          this.metrics?.read("stopFence");
          const page = await this.api.list("0", false); this.assertOwner();
          await this.edit(record => ({ ...record, epoch: page.epoch, stop: record.stop?.id === fence.id ? { ...record.stop, throughEpoch: page.epoch } : record.stop }));
        }
        const stop = this.snapshot.stop; if (!stop) continue;
        this.assertOwner(); const reply = await this.api.stop(stop.throughEpoch!);
        if (reply.chatId !== this.owner.chatId) throw new Error("Invalid conversation Stop receipt.");
        if (!this.current()) return;
        // Even this Mac's own Stop leaves the cause unproven (another stop, a failed start or a failed checkout may have
        // cancelled the turn first, without a sign in this reply): the one payload-free cause read settles it.
        // Untouched entries keep their reference, so the journal does not rewrite them (or renew their retention).
        await this.edit(record => ({ ...record, epoch: reply.epoch, stop: record.stop?.id === stop.id ? undefined : record.stop,
          entries: record.entries.map(value => value.receipt && BigInt(value.receipt.epoch) < BigInt(reply.epoch) && !promptTerminal(value.state)
            ? { ...value, cancelRequested: true, ...(value.state === "queued" || value.state === "inboxed" ? { state: "cancelled" as const } : {}), updatedAt: Date.now() } : value) }));
      } catch (error) {
        if (!this.current()) return;
        await this.edit(record => record.stop?.id === fence.id ? { ...record,
          stop: { ...record.stop, state: definitive(error) ? "failed" : "unconfirmed" },
          entries: definitive(error) ? record.entries.map(entry => entry.presentation?.source === "stop" && entry.presentation.operationId === fence.id
            ? { ...entry, presentation: { startedAt: entry.presentation.startedAt, status: "running", source: "send" } } : entry) : record.entries,
        } : record);
        return; // The persisted fence still precedes every future send.
      }
    }
  }
  /** `includePayload` re-reads every receipt with its payload; "cursor" fetches payloads from the routine cursor,
   * for another device's message a pushed receipt named. */
  /** A status read is under way; refresh() joins it instead of starting one. */
  get reading(): boolean { return !!this.refreshing; }
  /** A cancellation whose cause, or a failure whether its turn began, no read has looked for yet (pushed receipts carry
   * neither; this Mac's own Stop proves none).
   * A channel opened on the journal owes a read for it, as the pushed receipt that settled it did, and so does a read
   * that left it unread. */
  get causeUnread(): boolean { return this.unreadCauses > 0; }
  /** How many such cancellations; a read that lowers it made progress. */
  get unreadCauses(): number { return this.snapshot.entries.filter(entry => this.uncaused(entry)).length; }
  private uncaused(entry: PromptJournalEntry): boolean {
    return !!entry.receipt && causeless(entry) && !this.causeReread.has(entry.payload.userMessageId);
  }
  refresh(includePayload: boolean | "cursor" = false, cause: CloudPromptReadCause = "explicit"): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.readStatus(includePayload, cause).finally(() => { this.refreshing = undefined; }); return this.refreshing;
  }
  /** Whether a report moves this entry. Between waiting and handed over both ways are real, so there the queue revision
   * decides: an older report never does. Without one (an older control plane) nothing goes back, nor on the first report
   * after the saved chat was opened again: it only sets the starting point. Asked once for each report. */
  private reported(previous: PromptJournalEntry | undefined, id: string, state: CloudV2PromptState, cancelRequested: boolean, revision?: number): boolean {
    if (revision === undefined || !eitherWay(state)) return promptStatusAdvances(previous, state, cancelRequested);
    const told = this.told.get(id);
    this.told.set(id, Math.max(told ?? 0, revision));
    if (!previous || previous.state === state || !eitherWay(previous.state) || previous.cancelRequested) return promptStatusAdvances(previous, state, cancelRequested);
    // One transaction can do both, first back and then on again.
    return state === "inboxed" ? told !== undefined && revision > told : revision >= (told ?? 0);
  }
  /** One pushed receipt. Ordered by arrival; resolves with what this Mac still owes a read for. */
  applyReceipt(frame: CloudPromptReceiptFrame): Promise<{ outcome: CloudPromptFrameOutcome; repair?: CloudPromptRepairCause }> {
    // One transaction can change several receipts under one revision: siblings at `seen` still apply.
    if (this.covered !== undefined && frame.revision <= this.covered || this.seen !== undefined && frame.revision < this.seen)
      return Promise.resolve({ outcome: "stale" });
    const gap = this.covered === undefined && this.seen === undefined || frame.revision > Math.max(this.covered ?? 0, this.seen ?? 0) + 1;
    this.seen = Math.max(this.seen ?? 0, frame.revision);
    const work = this.receipts.then(async () => {
      await this.load(); this.assertOwner();
      const id = "userMessageId" in frame ? frame.userMessageId : undefined;
      const unknown = id !== undefined && !this.snapshot.entries.some(entry => entry.payload.userMessageId === id);
      const repair: CloudPromptRepairCause | undefined = unknown && "state" in frame && frame.state !== "completed" ? "unknown" : gap ? "gap" : undefined;
      if (BigInt(frame.epoch) < BigInt(this.snapshot.epoch)) return { outcome: "stale" as const, ...(repair ? { repair } : {}) };
      const names = (entry: PromptJournalEntry) => "state" in frame && entry.payload.userMessageId === id && entry.phase !== "refused";
      const moves = (entry: PromptJournalEntry) => "state" in frame && names(entry) && (eitherWay(entry.state) && eitherWay(frame.state) ||
        (entry.state !== frame.state || entry.cancelRequested !== frame.cancelRequested) && promptStatusAdvances(entry, frame.state, frame.cancelRequested));
      if (!this.snapshot.entries.some(moves) && frame.epoch === this.snapshot.epoch)
        return { outcome: !id ? "applied" as const : unknown ? "ignored" as const : "stale" as const, ...(repair ? { repair } : {}) };
      let applied = false, uncaused = false;
      await this.edit(record => {
        if (BigInt(frame.epoch) < BigInt(record.epoch)) return record;
        // Status only: a send's own reply still owns its receipt and phase (deliver keeps a state set here).
        const entries = record.entries.map(entry => {
          if (!("state" in frame) || !names(entry) || !this.reported(entry, id!, frame.state, frame.cancelRequested, frame.revision) ||
              entry.state === frame.state && entry.cancelRequested === frame.cancelRequested) return entry;
          applied = true;
          // A frame names no cause, so a cancellation or failure without one owes one read, even after this Mac's own Stop.
          uncaused ||= causeless({ ...entry, state: frame.state });
          return { ...entry, state: frame.state, cancelRequested: frame.cancelRequested, updatedAt: Date.now() };
        });
        return { ...record, epoch: frame.epoch, entries };
      });
      const owed = repair ?? (uncaused ? "cause" as const : undefined);
      return { outcome: applied || !id ? "applied" as const : "stale" as const, ...(owed ? { repair: owed } : {}) };
    });
    this.receipts = work.catch(() => {});
    return work;
  }
  private async readStatus(includePayload: boolean | "cursor", cause: CloudPromptReadCause): Promise<void> {
    await this.load(); this.assertOwner();
    const outstanding = this.snapshot.entries.filter(entry => entry.receipt && !promptTerminal(entry.state)).map(entry => BigInt(entry.receipt!.sequence) - 1n);
    const floor = outstanding.reduce((min, value) => value < min ? value : min, BigInt(this.snapshot.cursor));
    // The cursor is past a cancellation already settled without its cause (pushed receipts carry none, and the control
    // plane may record it later). A payload-free read reaches back for each one once; below the floor a row only names
    // an entry's cause. A payload read never reaches back: it would fetch historical payloads.
    const uncaused = includePayload === false ? this.snapshot.entries.filter(entry => this.uncaused(entry)) : [];
    // stale: a page predated this Mac's epoch. partial: the reach-back was cut short to fetch another device's payload.
    // looked: cancelled rows a page returned, with whatever cause the control plane holds. A payload read (a recovery
    // read, or another device's bytes) that saw one has looked for its cause; a routine read still reaches back once.
    let stale = false, partial = false; const looked = new Set<string>();
    const saw = (row: CloudV2PromptStatus) => { this.ownsReceipt(row.receipt); if (row.state === "cancelled" || row.state === "failed") looked.add(row.receipt.userMessageId); };
    // A cause never changes once recorded, so any page, even a stale one, may name it.
    const nameCauses = (page: { epoch: string; items: CloudV2PromptStatus[] }) => this.edit(record => {
      if (BigInt(page.epoch) < BigInt(record.epoch)) stale = true;
      return { ...record, entries: record.entries.map(entry => {
        const row = page.items.find(value => value.receipt.userMessageId === entry.payload.userMessageId);
        return row && lateCause(entry, row) ? { ...entry, ...causeOf(row), updatedAt: Date.now() } : entry;
      }) };
    });
    const rereadOnly = (row: CloudV2PromptStatus) => includePayload !== true && BigInt(row.receipt.sequence) <= floor;
    let after = includePayload === true ? "0" : uncaused.map(entry => BigInt(entry.receipt!.sequence) - 1n)
      .reduce((min, value) => value < min ? value : min, floor).toString();
    let covered: number | undefined;
    for (let pages = 0; pages < 100; pages++) {
      this.assertOwner(); this.metrics?.read(cause); let page = await this.api.list(after, !!includePayload); this.assertOwner();
      // Another device may have sent while this one was open. Fetch its bytes
      // once; routine pending-state polls never retransmit attachment bodies.
      if (!includePayload && page.items.some(row => row.state !== "completed" && !rereadOnly(row) && !this.snapshot.entries.some(entry => entry.payload.userMessageId === row.receipt.userMessageId))) {
        if (BigInt(after) < floor) {
          // A reach-back for causes: this page names them, and the bytes come from the cursor, never from history.
          for (const row of page.items) saw(row);
          await nameCauses(page); partial = true; after = floor.toString(); continue;
        }
        this.metrics?.read("foreignPayload");
        page = await this.api.list(after, true); this.assertOwner();
      }
      if (page.queueRevision !== undefined) covered = Math.min(covered ?? page.queueRevision, page.queueRevision);
      for (const row of page.items) saw(row);
      await this.edit(record => {
        // A status read may predate a concurrently committed Stop. Epochs and
        // terminal receipts only move forward; delayed pages cannot revive it.
        // A cause never changes once recorded, so even a stale page still names it.
        if (BigInt(page.epoch) < BigInt(record.epoch)) {
          stale = true;
          return { ...record, entries: record.entries.map(entry => {
            const row = page.items.find(value => value.receipt.userMessageId === entry.payload.userMessageId);
            return row && lateCause(entry, row) ? { ...entry, ...causeOf(row), updatedAt: Date.now() } : entry;
          }) };
        }
        const entries = [...record.entries]; let nextOrder = record.nextOrder, cursor = record.cursor;
        for (const row of page.items) {
          const index = entries.findIndex(value => value.payload.userMessageId === row.receipt.userMessageId), previous = entries[index];
          if (row.payload && (row.payload.chatId !== this.owner.chatId || row.payload.userMessageId !== row.receipt.userMessageId)) throw new Error("Invalid saved cloud message.");
          if (BigInt(row.receipt.sequence) > BigInt(cursor)) cursor = row.receipt.sequence;
          // Completed native history is not retry storage. Importing it can
          // consume the private quota before a newer pending receipt is read.
          if (!previous && (row.state === "completed" || rereadOnly(row))) continue;
          const payload = previous?.payload ?? row.payload; if (!payload) continue;
          // A pushed receipt carries no cause, so a read may still name the cause of a cancellation it already applied.
          if (previous && lateCause(previous, row)) {
            entries[index] = { ...previous, ...causeOf(row), updatedAt: Date.now() }; continue;
          }
          if (previous && row.takeBack === "available" && !previous.takeBack && previous.state === row.state)
            entries[index] = { ...previous, takeBack: row.takeBack };
          if (!this.reported(previous, row.receipt.userMessageId, row.state, row.cancelRequested, page.queueRevision)) continue;
          const next: PromptJournalEntry = { ...previous, payload, order: previous?.order ?? nextOrder++, phase: "saved", receipt: row.receipt,
            state: row.state, cancelRequested: row.cancelRequested, ...causeOf(row),
            failure: undefined, updatedAt: Date.now() };
          if (index < 0) entries.push(next); else entries[index] = next;
        }
        return { ...record, epoch: page.epoch, cursor, entries, nextOrder };
      });
      if (!page.nextAfter) {
        if (covered !== undefined) this.covered = Math.max(this.covered ?? 0, covered);
        // Looked for only if every page applied: a whole reach-back covers its cancellations, otherwise only the rows a
        // page returned. The rest wait for the next read.
        if (!stale) {
          for (const entry of uncaused) if (!partial || looked.has(entry.payload.userMessageId)) this.causeReread.add(entry.payload.userMessageId);
          if (includePayload !== false)
            for (const entry of this.snapshot.entries) if (looked.has(entry.payload.userMessageId)) this.causeReread.add(entry.payload.userMessageId);
        }
        return;
      }
      if (BigInt(page.nextAfter) <= BigInt(after)) throw new Error("Invalid cloud receipt cursor.");
      after = page.nextAfter;
    }
    throw new Error("Too many cloud receipts to load.");
  }
}
