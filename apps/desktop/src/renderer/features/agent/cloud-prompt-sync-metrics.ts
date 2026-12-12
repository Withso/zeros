import { logEvent } from "../../platform/observability/logging/renderer-log";

/** Why a prompt status list request was made. */
export type CloudPromptReadCause = "event" | "poll" | "safety" | "gap" | "resync" | "foreignPayload" | "focus" | "sendFollowUp" | "explicit" | "stopFence" | "cause";
/** Why a pushed receipt stream owed this Mac a read. cause: a pushed cancellation, whose frame names no cause. */
export type CloudPromptRepairCause = "gap" | "unknown" | "resync" | "attach" | "cause";
export type CloudPromptFrameOutcome = "applied" | "stale" | "ignored";

export const CLOUD_PROMPT_SYNC_WINDOW_MS = 60_000;

export interface CloudPromptSyncWindow {
  windowMs: number;
  /** Status list requests by cause; one read can make several (pages, another device's payloads). */
  reads: Partial<Record<CloudPromptReadCause, number>>;
  failedReads: number;
  /** Pushed receipt frames: applied, at or below what this Mac already holds, or naming nothing it tracks. */
  frames: Record<CloudPromptFrameOutcome, number>;
  repairs: Partial<Record<CloudPromptRepairCause, number>>;
}

/** One summary per active minute: counts only, never workspace, chat or message identifiers. No timer: a window
 * closes on the first event after it ends. */
export class CloudPromptSyncMetrics {
  private start: number | null = null;
  private reads: Partial<Record<CloudPromptReadCause, number>> = {};
  private failedReads = 0;
  private frames: Record<CloudPromptFrameOutcome, number> = { applied: 0, stale: 0, ignored: 0 };
  private repairs: Partial<Record<CloudPromptRepairCause, number>> = {};

  constructor(
    private readonly sink: (window: CloudPromptSyncWindow) => void = window => logEvent("cloud_prompt_sync_window", { ...window }, ["sync", "prompts"]),
    private readonly now: () => number = () => performance.now(),
  ) {}

  read(cause: CloudPromptReadCause): void { this.tick(); this.reads[cause] = (this.reads[cause] ?? 0) + 1; }
  readFailed(): void { this.tick(); this.failedReads++; }
  frame(outcome: CloudPromptFrameOutcome): void { this.tick(); this.frames[outcome]++; }
  repair(cause: CloudPromptRepairCause): void { this.tick(); this.repairs[cause] = (this.repairs[cause] ?? 0) + 1; }

  flush(): void {
    if (this.start === null) return;
    const windowMs = Math.round(this.now() - this.start);
    const window = { windowMs, reads: this.reads, failedReads: this.failedReads, frames: this.frames, repairs: this.repairs };
    this.start = null; this.reads = {}; this.failedReads = 0; this.frames = { applied: 0, stale: 0, ignored: 0 }; this.repairs = {};
    try { this.sink(window); } catch { /* Observability never affects delivery. */ }
  }

  private tick(): void {
    const now = this.now();
    if (this.start !== null && now - this.start >= CLOUD_PROMPT_SYNC_WINDOW_MS) this.flush();
    this.start ??= now;
  }
}

export const cloudPromptSyncMetrics = new CloudPromptSyncMetrics();
