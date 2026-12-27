import { createHash } from "node:crypto";
import { CLOUD_V2_MAX_FRAME_BYTES, CLOUD_V2_MAX_HISTORY_BATCH_FRAMES, CLOUD_V2_MAX_HISTORY_ROWS, CloudV2HistoryDigestsReplySchema, type CloudV2HistoryState, type CloudV2MessageRow, type CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";
import type { Transport } from "../transport";
import type { ChatRow } from "./chat-history";
import type { SessionChange, SessionStore } from "./session-store";
import type { HistoryMirrorMetrics } from "./history-mirror-metrics";
import { boundToolRow } from "./tool-output";

interface Held { row: CloudV2MessageRow; since: number; last: number; timer?: ReturnType<typeof setTimeout>;
  /** turn-30s: the version that rode with the chat's last send; a release with nothing newer sends nothing. */
  sent?: CloudV2MessageRow }
interface Pending { chat?: ChatRow; deleted?: true; replace?: true; revision: number; historyState?: CloudV2HistoryState; rows: Map<string, CloudV2MessageRow>; due: number;
  /** chat-edit-v1: acknowledged only in the frame that carries this chat's row. */
  ack?: string }

/** R3 durable channel. Live viewers get every token over bridge frames; the control plane gets whole items and state
 * (Conductor's split). The row a turn streams into (the chat's last row) is held: it goes when the next row starts,
 * with an edit that carries rows, at turn end or a flush (Stop), 5 s after its last fold, or as progress at most every
 * 10 s for readers of the server copy (read-only teammates, other devices, API, search). An edit with no rows while the
 * turn runs (outbox accept/report) keeps holding. Sends are single-flight; whole items a running turn completes gather
 * for six seconds (two outside a turn): one ingest write per six seconds per streaming chat, while a turn's start, end,
 * Stop, deletions and replacements still go at once. Reconnect takes a current snapshot instead of buffering offline
 * streams. */
export const HELD_QUIET_MS = 5_000;
export const HELD_PROGRESS_MS = 10_000;
export const SETTLED_GATHER_MS = 2_000;
export const STREAMING_GATHER_MS = 6_000;
/** What a running turn's server copy waits for; outside a turn the timings stay the defaults. */
export interface HistoryCadence { readonly heldQuietMs: number; readonly heldProgressMs: number; readonly streamingGatherMs: number }
export const DEFAULT_HISTORY_CADENCE: HistoryCadence = { heldQuietMs: HELD_QUIET_MS, heldProgressMs: HELD_PROGRESS_MS, streamingGatherMs: STREAMING_GATHER_MS };
/** history-cadence-v1 "turn-30s" (Conductor's batched notifications): within a running turn a chat's server copy goes at
 * most once per 30 s plus boundaries, and that send carries the held row's current version as its progress. */
export const TURN_30S_HISTORY_CADENCE: HistoryCadence = { heldQuietMs: 15_000, heldProgressMs: 30_000, streamingGatherMs: 30_000 };
/** history-batch-v1: like Conductor's ~80% of 1 MiB per notification request; a single larger frame still goes alone. */
export const HISTORY_BATCH_TARGET_BYTES = 800 * 1024;
export class HistoryMirror {
  private online = false;
  private epoch = 0;
  private pending = new Map<string, Pending>();
  private sending?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  /** Per chat, the row a turn is streaming into, since when it has been held, and its release timer. */
  private readonly held = new Map<string, Held>();
  /** turn-30s: when each chat's server copy last went, so a held row's release waits out the chat's window. */
  private readonly sentAt = new Map<string, number>();
  private unsubscribe: () => void;
  /** Chats the store already had or this mirror has seen created; bounded by the store's chats. */
  private readonly knownChats = new Set<string>();

  constructor(private readonly store: SessionStore, private readonly transport: Transport, private readonly replacement = () => false,
    private readonly sanitize: <T>(value: T) => T = value => value,
    /** history-digest-v1: enabled when the control plane serves digests; `restored` (a boot from a checkpoint, possibly
     * older than the control plane's rows) replaces every remaining live chat. */
    private readonly digests?: { enabled(): boolean; restored(): boolean; delivered?(): void },
    /** history-batch-v1 negotiated: every ready chat's frames go in one request per drain. */
    private readonly batching: () => boolean = () => false,
    private readonly metrics?: HistoryMirrorMetrics,
    /** history-cadence-v1: the control plane's negotiated cadence, read per change (absent: today's timings). */
    private readonly cadence: () => HistoryCadence = () => DEFAULT_HISTORY_CADENCE,
    private readonly interactionResults = () => false) {
    for (const chat of store.list().chats) this.knownChats.add(chat.id);
    this.unsubscribe = store.onChange((change) => this.change(change));
  }

  connect(): void {
    const { chats, chatDeletions } = this.store.list();
    for (const chat of chats) this.knownChats.add(chat.id);
    if (!this.replacement() && chats.some(chat => this.store.historyRevision(chat.id) > 0)) { this.disconnect(); return; }
    // Replica attaches and login pushes do not reconnect the HTTPS mirror.
    // Backfill only after an actual loss of its durable delivery channel.
    if (this.online) return;
    this.online = true;
    this.epoch++;
    this.pending.clear();
    const tombstone = (chatId: string) => this.pending.set(chatId, { deleted: true, revision: 0, rows: new Map(), due: 0 });
    // A lost connection keeps the restored replacement obligation until one connection drains it in full.
    this.restoredOwed ??= !!this.digests?.restored();
    const restored = this.restoredOwed;
    if (this.negotiated() && this.transport.historyDigests) {
      // One read of the stored digests; only chats whose content differs are replaced (a restored boot replaces all, but
      // the read still proves the route). flush() and runtimeBusy wait for it.
      const epoch = this.epoch;
      const sending = this.reconcile(epoch, restored, chatDeletions).catch(() => {
        if (epoch !== this.epoch) return;
        this.disconnect();
      }).finally(() => {
        if (this.sending !== sending) return;
        this.sending = undefined; this.drain();
      });
      this.sending = sending;
      return;
    }
    for (const chatId of chatDeletions) tombstone(chatId);
    for (const chat of chats) this.pending.set(chat.id, this.snapshot(chat));
    this.drain();
  }

  private restoredOwed?: boolean;
  private settleRestored(): void {
    if (!this.restoredOwed || !this.online || this.sending || this.pending.size) return;
    this.restoredOwed = false;
    this.digests?.delivered?.();
  }
  /** The connection epoch whose digests read succeeded with a valid reply (an empty one included). */
  private stampEpoch = -1;
  private negotiated(): boolean { return !!this.digests?.enabled() && this.replacement(); }
  /** Digests go out only after this connection's read proved the control plane serves them: after a failed or invalid
   * read the replacement carries no optional field, so an older control plane's strict schema still accepts it. */
  private stamping(): boolean { return this.negotiated() && this.stampEpoch === this.epoch; }
  private snapshot(chat: ChatRow): Pending {
    return { chat, ...(this.replacement() ? { replace: true, historyState: this.store.historyState(chat.id) } : {}),
      revision: this.store.historyRevision(chat.id), rows: new Map(this.store.history(chat.id).map((row) => [row.msgId, row])), due: 0 };
  }
  /** What the control plane stores for a chat after its final replacement frame: chat row, history state and rows. */
  private result(chatId: string, row: CloudV2MessageRow) {
    return this.interactionResults() && row.kind === "tool" ? this.store.interactionResult(chatId, row.msgId) : undefined;
  }

  private digestOf(chat: ChatRow, historyState: CloudV2HistoryState | undefined, rows: Iterable<CloudV2MessageRow>): string {
    const hash = createHash("sha256");
    hash.update(`chat\0${JSON.stringify(this.sanitize(chat))}\n`).update(`state\0${JSON.stringify(historyState ?? null)}\n`);
    for (const source of rows) {
      const row = boundToolRow(this.sanitize(source));
      const result = this.result(chat.id, source);
      if (result) hash.update(JSON.stringify(result));
      hash.update(`${row.msgId}\0${row.kind}\0${row.createdAt}\0${createHash("sha256").update(row.payload).digest("hex")}\n`);
    }
    return hash.digest("hex");
  }
  private async reconcile(epoch: number, restored: boolean, tombstones: readonly string[]): Promise<void> {
    let stored: Map<string, string | null> | undefined, deleted: Set<string> | undefined;
    // Any doubt (error, 404, an older control plane, an invalid reply) means today's full replacement, unstamped.
    try {
      const reply = CloudV2HistoryDigestsReplySchema.parse(await this.transport.historyDigests!());
      stored = new Map(reply.chats.map(entry => [entry.chatId, entry.digest]));
      if (reply.deleted) deleted = new Set(reply.deleted);
    } catch { stored = undefined; }
    if (epoch !== this.epoch || !this.online) return;
    if (stored) this.stampEpoch = epoch;
    // Explicit deletions survive checkpoint rollback; absence alone never deletes a live local chat.
    const guarded = new Set(tombstones);
    if (deleted) for (const chatId of deleted) {
      if (!guarded.has(chatId) && !this.store.isUnreadable(chatId)) await this.store.delete(chatId);
      if (epoch !== this.epoch || !this.online) return;
      this.pending.delete(chatId);
    }
    // Keep the durable local guard against delayed upserts; server acknowledgement only suppresses its POST.
    for (const chatId of tombstones) {
      if (deleted?.has(chatId)) continue;
      if (!stored || restored || stored.has(chatId)) { this.pending.set(chatId, { deleted: true, revision: 0, rows: new Map(), due: 0 }); continue; }
    }
    if (restored) stored = undefined;
    for (const chat of this.store.list().chats) {
      const full = this.snapshot(chat), digest = stored?.get(chat.id);
      if (digest && digest === this.digestOf(full.chat!, full.historyState, full.rows.values())) continue;
      // A chat edit acknowledged during the read rides with the replacement (which then carries no digest).
      const ack = this.pending.get(chat.id)?.ack;
      this.pending.set(chat.id, ack === undefined ? full : { ...full, ack });
    }
  }

  /** Call after the edit is in the store. The next frame for this chat sends
   * its current row with the acknowledgement; offline, the control plane
   * offers the edit again and it is acknowledged again. */
  acknowledgeChatEdit(chatId: string, version: string): void {
    const chat = this.store.metadata(chatId)?.chat;
    if (!this.online || !chat) return;
    const pending: Pending = this.pending.get(chatId) ?? { rows: new Map(), revision: this.store.historyRevision(chatId), due: 0 };
    if (pending.deleted) return;
    pending.chat = chat; pending.due = 0;
    if (pending.ack === undefined || BigInt(version) > BigInt(pending.ack)) pending.ack = version;
    this.pending.set(chatId, pending);
    this.drain();
  }

  get runtimeBusy(): boolean { return !this.online || this.pending.size > 0 || this.held.size > 0 || !!this.sending; }
  disconnect(): void {
    this.online = false; this.epoch++; this.pending.clear();
    for (const entry of this.held.values()) clearTimeout(entry.timer);
    this.held.clear(); this.sentAt.clear();
    clearTimeout(this.timer); this.timer = undefined;
  }
  /** Moves held rows (one chat, or all for a final mirror: Stop, shutdown, runtime handoff) into the next send. */
  private release(chatId?: string, gathered = false): void {
    for (const [id, entry] of [...this.held]) {
      if (chatId !== undefined && id !== chatId) continue;
      clearTimeout(entry.timer); this.held.delete(id);
      if (entry.sent === entry.row) continue;
      const existing = this.pending.get(id);
      const pending: Pending = existing ?? { rows: new Map(), revision: this.store.historyRevision(id), due: 0 };
      // A timer release joins a gather already running rather than cutting it short, and waits out turn-30s's window.
      if (!gathered || !existing) pending.due = gathered ? this.window(id) : 0;
      if (!pending.deleted) { pending.rows.set(entry.row.msgId, entry.row); this.pending.set(id, pending); }
    }
  }
  private hold(chatId: string, row: CloudV2MessageRow): void {
    const now = Date.now(), previous = this.held.get(chatId);
    const same = previous?.row.msgId === row.msgId ? previous : undefined;
    const entry: Held = { row, since: same?.since ?? now, last: now, timer: previous?.timer, ...(same?.sent ? { sent: same.sent } : {}) };
    this.arm(chatId, entry);
    this.held.set(chatId, entry);
  }
  private arm(chatId: string, entry: Held): void {
    clearTimeout(entry.timer);
    const epoch = this.epoch, cadence = this.turnCadence(chatId);
    entry.timer = setTimeout(() => {
      if (epoch !== this.epoch || this.held.get(chatId) !== entry) return;
      this.release(chatId, true); this.drain();
    }, Math.max(0, Math.min(entry.last + cadence.heldQuietMs, entry.since + cadence.heldProgressMs) - Date.now()));
    entry.timer.unref?.();
  }
  private turnCadence(chatId: string): HistoryCadence { return this.store.running(chatId) ? this.cadence() : DEFAULT_HISTORY_CADENCE; }
  private spaced(chatId: string): boolean { return this.store.running(chatId) && this.cadence() !== DEFAULT_HISTORY_CADENCE; }
  /** When a held row's timer release for this chat may go: at once, or under turn-30s one window after its last send. */
  private window(chatId: string): number {
    const sent = this.sentAt.get(chatId);
    return this.spaced(chatId) && sent !== undefined ? sent + this.cadence().streamingGatherMs : 0;
  }
  /** A chat's pending change is about to go: under turn-30s its held row's current version rides along as the progress,
   * and the row's progress clock restarts. */
  private taking(chatId: string, pending: Pending): void {
    if (pending.deleted || !this.spaced(chatId)) return;
    this.sentAt.set(chatId, Date.now());
    const entry = this.held.get(chatId);
    if (!entry || entry.sent === entry.row) return;
    pending.rows.set(entry.row.msgId, entry.row);
    entry.sent = entry.row; entry.since = Date.now();
    this.arm(chatId, entry);
  }
  async flush(): Promise<boolean> {
    if (this.online) this.release();
    do {
      for (const pending of this.pending.values()) pending.due = 0;
      this.drain();
      await this.sending;
    } while (this.sending || (this.online && this.pending.size));
    return this.online;
  }
  async dispose(): Promise<void> { this.unsubscribe(); await this.flush(); this.disconnect(); this.metrics?.flush(); }

  private change(change: SessionChange): void {
    if (!this.online) return;
    if (change.replace && !this.replacement()) { this.disconnect(); return; }
    const { chatId } = change;
    let rows = change.rows;
    if (change.deleted || change.replace) { clearTimeout(this.held.get(chatId)?.timer); this.held.delete(chatId); if (change.deleted) this.sentAt.delete(chatId); }
    else if (!change.flush && !change.chat) {
      // A token fold: the chat's last row is the one being streamed into and is held; earlier rows are whole.
      const last = this.store.history(chatId).at(-1)?.msgId, tail = this.held.get(chatId);
      const settled: CloudV2MessageRow[] = [];
      if (tail && tail.row.msgId !== last) {
        // A new item started: the held one is whole (its newest version may ride in this fold).
        clearTimeout(tail.timer); this.held.delete(chatId);
        if (tail.sent !== tail.row && !rows.some(row => row.msgId === tail.row.msgId)) settled.push(tail.row);
      }
      for (const row of rows) { if (row.msgId === last) this.hold(chatId, row); else settled.push(row); }
      if (!settled.length) return;
      rows = settled;
    } else {
      // An edit with nothing of its own to send while the turn runs (an outbox accept or report) keeps holding; the
      // turn's end releases the row at once.
      if (!rows.length && !change.chat && !change.deleted && !change.replace && this.store.running(chatId)) return;
      // A durable boundary carrying rows: the held version rides in the same frame; later folds are held again.
      const tail = this.held.get(chatId);
      clearTimeout(tail?.timer); this.held.delete(chatId);
      if (tail && tail.sent !== tail.row && !rows.some(row => row.msgId === tail.row.msgId)) rows = [tail.row, ...rows];
    }
    // A known chat's row with nothing else (a rename, a picker or binding change) gathers like settled rows: one durable
    // write per chat per gather window, however fast the row changes. Live clients already have it from the bridge; a
    // new chat still goes at once.
    const known = this.knownChats.has(chatId);
    if (change.deleted) this.knownChats.delete(chatId); else if (change.chat) this.knownChats.add(chatId);
    const chatOnly = known && !!change.chat && !rows.length && !change.deleted && !change.replace;
    const boundary = !chatOnly && !!(change.flush || change.chat || change.deleted || change.replace);
    const gather = this.store.running(chatId) ? this.cadence().streamingGatherMs : SETTLED_GATHER_MS;
    const pending: Pending = this.pending.get(chatId) ?? { rows: new Map(), revision: this.store.historyRevision(chatId), due: boundary ? 0 : Date.now() + gather };
    if (boundary) pending.due = 0;
    if (change.deleted) { pending.deleted = true; pending.chat = undefined; pending.rows.clear(); }
    else {
      if (change.replace) { pending.replace = true; pending.rows.clear(); pending.revision = this.store.historyRevision(chatId); pending.historyState = this.store.historyState(chatId); }
      if (change.chat) pending.chat = change.chat;
      for (const row of rows) pending.rows.set(row.msgId, row);
    }
    this.pending.set(chatId, pending);
    this.drain();
  }

  private drain(): void {
    if (this.sending || !this.online) return;
    clearTimeout(this.timer); this.timer = undefined;
    const ready = () => [...this.pending].find(([, pending]) => pending.due <= Date.now());
    if (!ready()) {
      if (!this.pending.size) this.settleRestored();
      if (this.pending.size) {
        const delay = Math.max(0, Math.min(...[...this.pending.values()].map(pending => pending.due)) - Date.now());
        this.timer = setTimeout(() => { this.timer = undefined; this.drain(); }, delay);
        this.timer.unref?.();
      }
      return;
    }
    const epoch = this.epoch;
    const sending = Promise.resolve().then(async () => {
      if (this.batching() && this.transport.sendHistoryBatch) { await this.sendBatches(epoch, ready); return; }
      while (this.online && epoch === this.epoch && this.pending.size) {
        const entry = ready();
        if (!entry) break;
        const [chatId, pending] = entry;
        this.pending.delete(chatId);
        this.taking(chatId, pending);
        const frames = this.framesFor(chatId, pending);
        for (const frame of frames) {
          if (!this.online || epoch !== this.epoch) break;
          // A cut supersedes every unsent chunk of an older backfill. The
          // in-flight chunk precedes its replacement on the ordered carrier.
          if (!pending.deleted && (this.store.historyRevision(chatId) !== pending.revision || !this.store.metadata(chatId)?.chat)) break;
          if (frame.t === "history" && frame.messages?.replace && !this.replacement()) { this.disconnect(); break; }
          const settle = this.metrics?.sending([frame]);
          const sent = await this.transport.send(frame).catch((error: unknown) => { settle?.(false); throw error; });
          settle?.(sent);
          if (!sent) { if (epoch === this.epoch) this.disconnect(); break; }
        }
      }
    }).catch(() => { if (epoch === this.epoch) this.disconnect(); })
      .finally(() => {
        if (this.sending !== sending) return;
        this.sending = undefined; this.drain();
      });
    this.sending = sending;
  }

  /** One chat's pending change as ordered history frames (chat row first, then message chunks; digest on the last). */
  private framesFor(chatId: string, pending: Pending): Array<Extract<CloudV2WorkerFrame, { t: "history" }>> {
        const frames: Array<Extract<CloudV2WorkerFrame, { t: "history" }>> = [];
        if (pending.deleted) frames.push({ t: "history", chatDeletions: [chatId] });
        else {
          if (pending.chat) frames.push({ t: "history", chats: [{ ...this.sanitize(pending.chat) }],
            ...(pending.ack !== undefined ? { chatEditAcks: [{ chatId, version: pending.ack }] } : {}) });
          let rows: CloudV2MessageRow[] = [], size = 1024;
          let replace = pending.replace;
          const batch = () => { frames.push({ t: "history", messages: { chatId, rows, ...(replace ? { replace, historyState: pending.historyState } : {}) } }); replace = undefined; };
          // history-digest-v1: a full replacement with no chat-edit ACK pending stamps its digest on its final frame.
          const digest = pending.replace && pending.chat && pending.ack === undefined && this.stamping()
            ? this.digestOf(pending.chat, pending.historyState, pending.rows.values()) : undefined;
          for (const source of pending.rows.values()) {
            const bounded = boundToolRow(this.sanitize(source));
            const result = this.result(chatId, source);
            const row = result ? { ...bounded, ...result } : bounded;
            const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
            if (rows.length && (rows.length === CLOUD_V2_MAX_HISTORY_ROWS || size + bytes > CLOUD_V2_MAX_FRAME_BYTES)) {
              batch(); rows = []; size = 1024;
            }
            rows.push(row); size += bytes;
          }
          if (rows.length || replace) batch();
          const last = frames.at(-1);
          if (digest && last?.t === "history" && last.messages) last.messages = { ...last.messages, digest };
        }
        return frames;
  }

  /** history-batch-v1: drains every ready chat into as few requests as fit (each chat's frames stay contiguous and in order,
   * so a replacement's chat frame and message frames keep consecutive sequences), single-flight like Conductor's. */
  private async sendBatches(epoch: number, ready: () => [string, Pending] | undefined): Promise<void> {
    const size = (frame: CloudV2WorkerFrame) => Buffer.byteLength(JSON.stringify(frame));
    while (this.online && epoch === this.epoch && this.pending.size) {
      const batch: Array<Extract<CloudV2WorkerFrame, { t: "history" }>> = [];
      let bytes = 0;
      for (let entry = ready(); entry; entry = ready()) {
        const [chatId, pending] = entry;
        // A cut supersedes an unsent backfill; the next change for this chat carries current rows.
        if (!pending.deleted && (this.store.historyRevision(chatId) !== pending.revision || !this.store.metadata(chatId)?.chat)) { this.pending.delete(chatId); continue; }
        this.taking(chatId, pending);
        const frames = this.framesFor(chatId, pending);
        if (frames.some(frame => frame.messages?.replace) && !this.replacement()) { this.disconnect(); return; }
        const total = frames.reduce((sum, frame) => sum + size(frame), 0);
        if (batch.length && (batch.length + frames.length > CLOUD_V2_MAX_HISTORY_BATCH_FRAMES || bytes + total > HISTORY_BATCH_TARGET_BYTES)) break;
        this.pending.delete(chatId);
        if (!batch.length && (frames.length > CLOUD_V2_MAX_HISTORY_BATCH_FRAMES || total > HISTORY_BATCH_TARGET_BYTES)) {
          // One chat larger than a batch: its frames go in order across several requests.
          let chunk: typeof frames = [], chunkBytes = 0;
          for (const frame of frames) {
            const frameBytes = size(frame);
            if (chunk.length && (chunk.length === CLOUD_V2_MAX_HISTORY_BATCH_FRAMES || chunkBytes + frameBytes > HISTORY_BATCH_TARGET_BYTES)) {
              if (!await this.sendBatch(epoch, chunk)) return;
              chunk = []; chunkBytes = 0;
              // A cut while a chunk was in flight supersedes the rest of this backfill, as for single frames.
              if (!pending.deleted && (this.store.historyRevision(chatId) !== pending.revision || !this.store.metadata(chatId)?.chat)) break;
            }
            chunk.push(frame); chunkBytes += frameBytes;
          }
          if (chunk.length && (pending.deleted || this.store.historyRevision(chatId) === pending.revision && this.store.metadata(chatId)?.chat)
            && !await this.sendBatch(epoch, chunk)) return;
          continue;
        }
        batch.push(...frames); bytes += total;
      }
      if (!batch.length) break;
      if (!await this.sendBatch(epoch, batch)) return;
    }
  }
  private async sendBatch(epoch: number, frames: Array<Extract<CloudV2WorkerFrame, { t: "history" }>>): Promise<boolean> {
    if (!this.online || epoch !== this.epoch) return false;
    const settle = this.metrics?.sending(frames);
    const sent = await this.transport.sendHistoryBatch!(frames).catch((error: unknown) => { settle?.(false); throw error; });
    settle?.(sent);
    if (sent) return true;
    if (epoch === this.epoch) this.disconnect();
    return false;
  }
}
