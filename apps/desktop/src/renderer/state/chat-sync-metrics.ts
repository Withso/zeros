import { logEvent } from "../platform/observability/logging/renderer-log";

/** One summary per active minute: counts, durations and field names only. */
export const CHAT_SYNC_WINDOW_MS = 60_000;
const MAX_SAMPLES = 256;
/** Chat IDs remembered per window to spot re-pushes; past this, `repushSaturated` is set. */
export const CHAT_SYNC_MAX_PUSHED_IDS = 1024;
/** Owners (Local, or one cloud workspace) with an open change; more are counted as untracked. */
const MAX_PENDING_OWNERS = 64;
/** An open change no snapshot has covered after this long is dropped and counted. */
export const CHAT_SYNC_PENDING_EXPIRY_MS = 5 * 60_000;
/** The owner key for Local changes; cloud owners use their workspace key. */
export const LOCAL_CHAT_OWNER = "local";

export interface ChatSyncWindow {
  windowMs: number;
  /** Change notifications that asked for a snapshot (a client's published reads are `rereads`). */
  changes: number;
  /** Of `changes`, those whose rows were applied on arrival. */
  deltaChanges: number;
  /** A finished read this client published; it asks for a snapshot but opens no change. */
  rereads: number;
  /** Teammate-view events for a workspace read only from the control plane's copy: counted, not timed. */
  mirrorChanges: number;
  /** Numbered cloud changes from arrival to the frame after the snapshot that showed them. */
  paints: number;
  paintMsP50: number;
  paintMsMax: number;
  pulls: number;
  applied: number;
  /** Replies dropped because a newer pull had started. */
  superseded: number;
  failed: number;
  /** From a uniform sample of at most 256 applied pulls. */
  pullMsP50: number;
  pullMsMax: number;
  /** A change to the first applied snapshot whose data for that owner was read after it. */
  changeToApplyMsMax: number;
  /** Open changes dropped after CHAT_SYNC_PENDING_EXPIRY_MS, or past the owner bound. */
  expiredChanges: number;
  untrackedChanges: number;
  pushes: number;
  pushedRows: number;
  /** Rows pushed again within this window: a write-back loop shows here. */
  repushedRows: number;
  /** Too many distinct chats this window to recognize every re-push. */
  repushSaturated: boolean;
  pushFields: Record<string, number>;
}

type Sink = (window: ChatSyncWindow) => void;

/** No timer: a window closes on the first event after it ends, or on flush. */
export class ChatSyncMetrics {
  private start: number | null = null;
  private changes = 0;
  private deltaChanges = 0;
  private rereads = 0;
  private mirrorChanges = 0;
  private paintMs: number[] = [];
  private paintMsSeen = 0;
  private paintMsMax = 0;
  private pulls = 0;
  private applied = 0;
  private superseded = 0;
  private failed = 0;
  private pullMs: number[] = [];
  private pullMsSeen = 0;
  private pullMsMax = 0;
  private changeToApplyMsMax = 0;
  private expiredChanges = 0;
  private untrackedChanges = 0;
  private pushes = 0;
  private pushedRows = 0;
  private repushedRows = 0;
  private repushSaturated = false;
  private pushFields = new Map<string, number>();
  private pushedIds = new Set<string>();
  /** Oldest uncovered change per owner. Kept across windows, cleared when the subscription ends. */
  private readonly pending = new Map<string, number>();

  constructor(
    private readonly sink: Sink = window => logEvent("chat_sync_window", { ...window }, ["sync", "chats"]),
    private readonly now: () => number = () => performance.now(),
    private readonly random: () => number = Math.random,
  ) {}

  /** `at` is when the change reached this client, when that came earlier than this call. */
  change(owners: readonly string[], at = this.now(), delta = false): void {
    this.tick();
    this.changes++;
    if (delta) this.deltaChanges++;
    for (const owner of owners) {
      if (this.pending.has(owner)) continue;
      if (this.pending.size >= MAX_PENDING_OWNERS) { this.untrackedChanges++; continue; }
      this.pending.set(owner, at);
    }
  }

  reread(): void { this.tick(); this.rereads++; }

  mirrorChange(): void { this.tick(); this.mirrorChanges++; }

  painted(ms: number): void {
    this.tick();
    this.paintMsSeen++;
    this.paintMsMax = Math.max(this.paintMsMax, ms);
    if (this.paintMs.length < MAX_SAMPLES) this.paintMs.push(ms);
    else {
      const slot = Math.floor(this.random() * this.paintMsSeen);
      if (slot < MAX_SAMPLES) this.paintMs[slot] = ms;
    }
  }

  /** Returns the pull's start time for `pullSettled`. */
  pullStarted(): number { this.tick(); this.pulls++; return this.now(); }

  /** `freshAt` gives, per owner, when the read behind the applied data started; only those owners can close. */
  pullSettled(startedAt: number, outcome: "applied" | "superseded" | "failed", freshAt: ReadonlyMap<string, number> = new Map()): void {
    this.tick();
    const now = this.now();
    if (outcome === "failed") { this.failed++; return; }
    if (outcome === "superseded") { this.superseded++; return; }
    this.applied++;
    const ms = Math.max(0, now - startedAt);
    this.pullMsSeen++;
    if (this.pullMs.length < MAX_SAMPLES) this.pullMs.push(ms);
    else {
      const slot = Math.floor(this.random() * this.pullMsSeen);
      if (slot < MAX_SAMPLES) this.pullMs[slot] = ms;
    }
    this.pullMsMax = Math.max(this.pullMsMax, ms);
    for (const [owner, since] of [...this.pending]) {
      const readAt = freshAt.get(owner);
      if (readAt === undefined || readAt < since) continue;
      this.changeToApplyMsMax = Math.max(this.changeToApplyMsMax, now - since);
      this.pending.delete(owner);
    }
  }

  pushed(rows: ReadonlyArray<{ id: string; fields: readonly string[] }>): void {
    if (!rows.length) return;
    this.tick();
    this.pushes++;
    for (const row of rows) {
      this.pushedRows++;
      if (this.pushedIds.has(row.id)) this.repushedRows++;
      else if (this.pushedIds.size < CHAT_SYNC_MAX_PUSHED_IDS) this.pushedIds.add(row.id);
      else this.repushSaturated = true;
      for (const field of row.fields) this.pushFields.set(field, (this.pushFields.get(field) ?? 0) + 1);
    }
  }

  /** Window rollover: pending changes carry into the next window. */
  flush(): void {
    if (this.start === null) return;
    this.expire();
    const sorted = [...this.pullMs].sort((a, b) => a - b), paints = [...this.paintMs].sort((a, b) => a - b);
    const window: ChatSyncWindow = {
      windowMs: Math.round(this.now() - this.start),
      changes: this.changes, deltaChanges: this.deltaChanges, rereads: this.rereads, mirrorChanges: this.mirrorChanges, pulls: this.pulls, applied: this.applied, superseded: this.superseded, failed: this.failed,
      pullMsP50: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), pullMsMax: Math.round(this.pullMsMax),
      changeToApplyMsMax: Math.round(this.changeToApplyMsMax),
      paints: this.paintMsSeen, paintMsP50: Math.round(paints[Math.floor(paints.length / 2)] ?? 0), paintMsMax: Math.round(this.paintMsMax),
      expiredChanges: this.expiredChanges, untrackedChanges: this.untrackedChanges,
      pushes: this.pushes, pushedRows: this.pushedRows, repushedRows: this.repushedRows, repushSaturated: this.repushSaturated,
      pushFields: Object.fromEntries(this.pushFields),
    };
    this.reset();
    try { this.sink(window); } catch { /* Diagnostics never affect sync. */ }
  }

  /** The subscription ended: report the window and forget its open changes. */
  end(): void {
    this.flush();
    this.pending.clear();
  }

  private expire(): void {
    const now = this.now();
    for (const [owner, since] of [...this.pending]) {
      if (now - since < CHAT_SYNC_PENDING_EXPIRY_MS) continue;
      this.pending.delete(owner);
      this.expiredChanges++;
    }
  }

  private tick(): void {
    const now = this.now();
    if (this.start !== null && now - this.start >= CHAT_SYNC_WINDOW_MS) this.flush();
    this.start ??= now;
    this.expire();
  }

  private reset(): void {
    this.start = null;
    this.changes = this.deltaChanges = this.rereads = this.mirrorChanges = this.pulls = this.applied = this.superseded = this.failed = 0;
    this.pullMs = []; this.pullMsSeen = 0; this.pullMsMax = 0; this.changeToApplyMsMax = 0;
    this.paintMs = []; this.paintMsSeen = 0; this.paintMsMax = 0;
    this.expiredChanges = this.untrackedChanges = 0;
    this.pushes = this.pushedRows = this.repushedRows = 0; this.repushSaturated = false;
    this.pushFields = new Map(); this.pushedIds = new Set();
  }
}

export const chatSyncMetrics = new ChatSyncMetrics();
