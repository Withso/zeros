import type { CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";

type HistoryFrame = Extract<CloudV2WorkerFrame, { t: "history" }>;
export const HISTORY_METRICS_WINDOW_MS = 60_000;
const MAX_SAMPLES = 256;
/** Chats whose last sent row is kept for field comparison; older ones count as "new" again. */
export const HISTORY_METRICS_MAX_BASELINES = 512;

export interface HistoryMirrorWindow {
  windowMs: number;
  /** One per mirror send. A refused batch can fall back to one HTTP write per frame; the
   * control plane's history_window counts those requests. */
  sends: number;
  failedSends: number;
  frames: number;
  /** Frames carrying only a chat row: each is one control-plane transaction. */
  chatOnly: number;
  messageFrames: number;
  rows: number;
  deletions: number;
  replacements: number;
  /** A uniform sample of at most 256 sends, so an estimate once a window has more. */
  sendMsP50: number;
  sendMsMax: number;
  /** For chat rows, the field names that differ from the last row sent for that chat
   * ("new" without a retained baseline). */
  chatFields: Record<string, number>;
}

interface Sent { frames: number; chatOnly: number; messageFrames: number; rows: number; deletions: number; replacements: number; chatFields: string[] }

/** Journal summary of the durable mirror's write cost: counts, durations and
 * chat-row field names only, one line per active minute and no timer. A send
 * is recorded whole when it settles, in the window it settles in. */
export class HistoryMirrorMetrics {
  private start: number | null = null;
  private sends = 0; private failedSends = 0; private frames = 0; private chatOnly = 0; private messageFrames = 0;
  private rows = 0; private deletions = 0; private replacements = 0;
  private sendMs: number[] = []; private sendMsSeen = 0; private sendMsMax = 0;
  private chatFields = new Map<string, number>();
  private readonly lastChat = new Map<string, string>();

  constructor(private readonly log: (line: string) => void, private readonly now: () => number = () => performance.now(),
    private readonly random: () => number = Math.random) {}

  /** Call before a request; the returned callback settles it. */
  sending(frames: readonly HistoryFrame[]): (ok: boolean) => void {
    const startedAt = this.now(), sent = this.describe(frames);
    let settled = false;
    return ok => {
      if (settled) return;
      settled = true;
      this.tick();
      this.sends++;
      this.frames += sent.frames; this.chatOnly += sent.chatOnly; this.messageFrames += sent.messageFrames;
      this.rows += sent.rows; this.deletions += sent.deletions; this.replacements += sent.replacements;
      for (const field of sent.chatFields) this.chatFields.set(field, (this.chatFields.get(field) ?? 0) + 1);
      if (!ok) { this.failedSends++; return; }
      const ms = Math.max(0, this.now() - startedAt);
      this.sendMsSeen++;
      if (this.sendMs.length < MAX_SAMPLES) this.sendMs.push(ms);
      else {
        const slot = Math.floor(this.random() * this.sendMsSeen);
        if (slot < MAX_SAMPLES) this.sendMs[slot] = ms;
      }
      this.sendMsMax = Math.max(this.sendMsMax, ms);
    };
  }

  flush(): void {
    if (this.start === null) return;
    const sorted = [...this.sendMs].sort((a, b) => a - b);
    const window: HistoryMirrorWindow = {
      windowMs: Math.round(this.now() - this.start), sends: this.sends, failedSends: this.failedSends,
      frames: this.frames, chatOnly: this.chatOnly, messageFrames: this.messageFrames, rows: this.rows,
      deletions: this.deletions, replacements: this.replacements,
      sendMsP50: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), sendMsMax: Math.round(this.sendMsMax),
      chatFields: Object.fromEntries(this.chatFields),
    };
    this.start = null;
    this.sends = this.failedSends = this.frames = this.chatOnly = this.messageFrames = this.rows = this.deletions = this.replacements = 0;
    this.sendMs = []; this.sendMsSeen = 0; this.sendMsMax = 0; this.chatFields = new Map();
    try { this.log(`history-mirror ${JSON.stringify(window)}`); } catch { /* Diagnostics never affect delivery. */ }
  }

  /** Field differences are taken against the rows in send order, before the outcome is known. */
  private describe(frames: readonly HistoryFrame[]): Sent {
    const sent: Sent = { frames: frames.length, chatOnly: 0, messageFrames: 0, rows: 0, deletions: 0, replacements: 0, chatFields: [] };
    for (const frame of frames) {
      if (frame.messages) {
        sent.messageFrames++; sent.rows += frame.messages.rows.length;
        if (frame.messages.replace) sent.replacements++;
      } else if (frame.chats?.length && !frame.chatDeletions?.length) sent.chatOnly++;
      for (const chatId of frame.chatDeletions ?? []) { sent.deletions++; this.lastChat.delete(chatId); }
      for (const chat of frame.chats ?? []) {
        const current = chat as Record<string, unknown> & { id: string }, encoded = this.encode(current);
        const previous = this.lastChat.get(current.id);
        let fields = ["new"];
        if (previous !== undefined) {
          const before = JSON.parse(previous) as Record<string, string>, after = JSON.parse(encoded) as Record<string, string>;
          fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key] !== after[key]);
          if (!fields.length) fields = ["unchanged"];
        }
        sent.chatFields.push(...fields);
        // Reinsertion keeps the map in recency order, so eviction drops the least recently sent chat.
        this.lastChat.delete(current.id);
        this.lastChat.set(current.id, encoded);
        if (this.lastChat.size > HISTORY_METRICS_MAX_BASELINES) this.lastChat.delete(this.lastChat.keys().next().value!);
      }
    }
    return sent;
  }

  /** Each field as its JSON text, so a baseline holds one string per chat. */
  private encode(chat: Record<string, unknown>): string {
    return JSON.stringify(Object.fromEntries(Object.entries(chat).map(([key, value]) => [key, JSON.stringify(value) ?? "undefined"])));
  }

  private tick(): void {
    const now = this.now();
    if (this.start !== null && now - this.start >= HISTORY_METRICS_WINDOW_MS) this.flush();
    this.start ??= now;
  }
}
