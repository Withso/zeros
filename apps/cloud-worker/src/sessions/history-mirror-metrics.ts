import type { CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";

type HistoryFrame = Extract<CloudV2WorkerFrame, { t: "history" }>;
export const HISTORY_METRICS_WINDOW_MS = 60_000;
const MAX_SAMPLES = 256;

export interface HistoryMirrorWindow {
  windowMs: number;
  requests: number;
  failedRequests: number;
  frames: number;
  /** Frames carrying only a chat row: each is one control-plane transaction. */
  chatOnly: number;
  messageFrames: number;
  rows: number;
  deletions: number;
  replacements: number;
  sendMsP50: number;
  sendMsMax: number;
  /** For chat rows, the field names that differ from the last row sent for that chat. */
  chatFields: Record<string, number>;
}

/** Journal summary of the durable mirror's write cost: counts, durations and
 * chat-row field names only, one line per active minute and no timer. */
export class HistoryMirrorMetrics {
  private start: number | null = null;
  private requests = 0; private failedRequests = 0; private frames = 0; private chatOnly = 0; private messageFrames = 0;
  private rows = 0; private deletions = 0; private replacements = 0;
  private sendMs: number[] = []; private sendMsMax = 0;
  private chatFields = new Map<string, number>();
  private readonly lastChat = new Map<string, Record<string, unknown>>();

  constructor(private readonly log: (line: string) => void, private readonly now: () => number = () => performance.now()) {}

  /** Call before a request; the returned callback settles it. */
  sending(frames: readonly HistoryFrame[]): (ok: boolean) => void {
    this.tick();
    const startedAt = this.now();
    this.requests++;
    for (const frame of frames) this.frame(frame);
    return ok => {
      this.tick();
      if (!ok) { this.failedRequests++; return; }
      const ms = Math.max(0, this.now() - startedAt);
      if (this.sendMs.length < MAX_SAMPLES) this.sendMs.push(ms);
      this.sendMsMax = Math.max(this.sendMsMax, ms);
    };
  }

  flush(): void {
    if (this.start === null) return;
    const sorted = [...this.sendMs].sort((a, b) => a - b);
    const window: HistoryMirrorWindow = {
      windowMs: Math.round(this.now() - this.start), requests: this.requests, failedRequests: this.failedRequests,
      frames: this.frames, chatOnly: this.chatOnly, messageFrames: this.messageFrames, rows: this.rows,
      deletions: this.deletions, replacements: this.replacements,
      sendMsP50: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), sendMsMax: Math.round(this.sendMsMax),
      chatFields: Object.fromEntries(this.chatFields),
    };
    this.start = null;
    this.requests = this.failedRequests = this.frames = this.chatOnly = this.messageFrames = this.rows = this.deletions = this.replacements = 0;
    this.sendMs = []; this.sendMsMax = 0; this.chatFields = new Map();
    try { this.log(`history-mirror ${JSON.stringify(window)}`); } catch { /* Diagnostics never affect delivery. */ }
  }

  private frame(frame: HistoryFrame): void {
    this.frames++;
    if (frame.messages) {
      this.messageFrames++; this.rows += frame.messages.rows.length;
      if (frame.messages.replace) this.replacements++;
    } else if (frame.chats?.length && !frame.chatDeletions?.length) this.chatOnly++;
    for (const chatId of frame.chatDeletions ?? []) { this.deletions++; this.lastChat.delete(chatId); }
    for (const chat of frame.chats ?? []) {
      const current = chat as Record<string, unknown> & { id: string }, previous = this.lastChat.get(current.id);
      const fields = previous ? [...new Set([...Object.keys(previous), ...Object.keys(current)])]
        .filter(key => JSON.stringify(previous[key]) !== JSON.stringify(current[key])) : ["new"];
      for (const field of fields.length ? fields : ["unchanged"]) this.chatFields.set(field, (this.chatFields.get(field) ?? 0) + 1);
      this.lastChat.set(current.id, current);
    }
  }

  private tick(): void {
    const now = this.now();
    if (this.start !== null && now - this.start >= HISTORY_METRICS_WINDOW_MS) this.flush();
    this.start ??= now;
  }
}
