import { logEvent } from "../platform/observability/logging/renderer-log";

/** One summary per active minute: counts, durations and field names only. */
export const CHAT_SYNC_WINDOW_MS = 60_000;

export interface ChatSyncWindow {
  windowMs: number;
  /** Change notifications that asked for a snapshot. */
  changes: number;
  pulls: number;
  applied: number;
  /** Replies dropped because a newer pull had started. */
  superseded: number;
  failed: number;
  pullMsP50: number;
  pullMsMax: number;
  /** Oldest unapplied change notification to the next applied snapshot. */
  changeToApplyMsMax: number;
  pushes: number;
  pushedRows: number;
  /** Rows pushed again within this window: a write-back loop shows here. */
  repushedRows: number;
  pushFields: Record<string, number>;
}

type Sink = (window: ChatSyncWindow) => void;
const MAX_SAMPLES = 256;

/** No timer: a window closes on the first event after it ends, or on flush. */
export class ChatSyncMetrics {
  private start: number | null = null;
  private changes = 0;
  private pulls = 0;
  private applied = 0;
  private superseded = 0;
  private failed = 0;
  private pullMs: number[] = [];
  private pullMsMax = 0;
  private changeToApplyMsMax = 0;
  private pushes = 0;
  private pushedRows = 0;
  private repushedRows = 0;
  private pushFields = new Map<string, number>();
  private pushedIds = new Set<string>();
  private oldestUnapplied: number | null = null;

  constructor(
    private readonly sink: Sink = window => logEvent("chat_sync_window", { ...window }, ["sync", "chats"]),
    private readonly now: () => number = () => performance.now(),
  ) {}

  change(): void { this.tick(); this.changes++; this.oldestUnapplied ??= this.now(); }

  /** Returns the pull's start time for `pullSettled`. */
  pullStarted(): number { this.tick(); this.pulls++; return this.now(); }

  pullSettled(startedAt: number, outcome: "applied" | "superseded" | "failed"): void {
    this.tick();
    const now = this.now(), ms = Math.max(0, now - startedAt);
    if (outcome === "failed") { this.failed++; return; }
    if (outcome === "superseded") { this.superseded++; return; }
    this.applied++;
    if (this.pullMs.length < MAX_SAMPLES) this.pullMs.push(ms);
    this.pullMsMax = Math.max(this.pullMsMax, ms);
    // A change that arrived after this pull began is not covered by its reply.
    if (this.oldestUnapplied !== null && this.oldestUnapplied <= startedAt) {
      this.changeToApplyMsMax = Math.max(this.changeToApplyMsMax, now - this.oldestUnapplied);
      this.oldestUnapplied = null;
    }
  }

  pushed(rows: ReadonlyArray<{ id: string; fields: readonly string[] }>): void {
    if (!rows.length) return;
    this.tick();
    this.pushes++;
    for (const row of rows) {
      this.pushedRows++;
      if (this.pushedIds.has(row.id)) this.repushedRows++;
      else this.pushedIds.add(row.id);
      for (const field of row.fields) this.pushFields.set(field, (this.pushFields.get(field) ?? 0) + 1);
    }
  }

  flush(): void {
    if (this.start === null) return;
    const sorted = [...this.pullMs].sort((a, b) => a - b);
    const window: ChatSyncWindow = {
      windowMs: Math.round(this.now() - this.start),
      changes: this.changes, pulls: this.pulls, applied: this.applied, superseded: this.superseded, failed: this.failed,
      pullMsP50: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), pullMsMax: Math.round(this.pullMsMax),
      changeToApplyMsMax: Math.round(this.changeToApplyMsMax),
      pushes: this.pushes, pushedRows: this.pushedRows, repushedRows: this.repushedRows,
      pushFields: Object.fromEntries(this.pushFields),
    };
    const pending = this.oldestUnapplied;
    this.reset();
    this.oldestUnapplied = pending;
    try { this.sink(window); } catch { /* Diagnostics never affect sync. */ }
  }

  private tick(): void {
    const now = this.now();
    if (this.start !== null && now - this.start >= CHAT_SYNC_WINDOW_MS) this.flush();
    this.start ??= now;
  }

  private reset(): void {
    this.start = null;
    this.changes = this.pulls = this.applied = this.superseded = this.failed = 0;
    this.pullMs = []; this.pullMsMax = 0; this.changeToApplyMsMax = 0;
    this.pushes = this.pushedRows = this.repushedRows = 0;
    this.pushFields = new Map(); this.pushedIds = new Set();
  }
}

export const chatSyncMetrics = new ChatSyncMetrics();
