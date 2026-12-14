/** A failed transcript read is retried, backing off from REREAD_RETRY_MS to REREAD_MAX_MS, then at that rate until a
 * read succeeds or the transcript closes. */
export const REREAD_RETRY_MS = 1_000;
export const REREAD_MAX_MS = 30_000;
const QUIET_READ_ATTEMPTS = 3;

/**
 * Keeps a transcript refresh owed until a read that started after the latest change notice succeeds.
 *
 * Each notice counts a change. A read takes the count when it starts and, on success, settles only up to it; a notice
 * that arrived while it was out (on a connection that may since have dropped) is still owed, so its completion reads
 * again. A failed read hands the next attempt to one paced timer, which later notices wait for.
 */
export class TranscriptRereads {
  /** Per chat: changes noticed, and the count the last successful read covered. */
  private readonly noticedCount = new Map<string, number>();
  private readonly settled = new Map<string, number>();
  private readonly attempts = new Map<string, number>();
  private readonly timers = new Map<string, { timer: ReturnType<typeof setTimeout>; retryAfter: number; run: () => void }>();
  private readonly readEnds = new Map<string, () => void>();
  /** Streaming cloud chats whose relay reconnected since their last applied read: live updates may have been lost. */
  private readonly streamGaps = new Set<string>();
  private disposed = false;

  /** The chat's live updates may have a gap (its workspace caught up after a reconnect or wake). */
  streamGap(chatId: string): void {
    this.streamGaps.delete(chatId); this.streamGaps.add(chatId);
    while (this.streamGaps.size > 1024) this.streamGaps.delete(this.streamGaps.values().next().value!);
  }
  /** A gap is owed a repair read even while the chat's turn streams. */
  streamGapOwed(chatId: string): boolean { return this.streamGaps.has(chatId); }
  /** A read that covers the gap was applied. */
  streamGapRepaired(chatId: string): void { this.streamGaps.delete(chatId); }
  /** A catch-up read is still owed: a counted change, or a streaming gap (a hidden chat's notices do not repair it). */
  owesRead(chatId: string): boolean { return this.take(chatId) || this.streamGaps.has(chatId); }

  noticed(chatId: string): void { this.noticedCount.set(chatId, (this.noticedCount.get(chatId) ?? 0) + 1); }

  /** Resolves when the chat's current or next read ends, before any reread it chains (or when the chat is forgotten). One
   * waiter per chat: a later call releases the earlier one. */
  readEnded(chatId: string): Promise<void> {
    this.endRead(chatId);
    return new Promise(resolve => this.readEnds.set(chatId, resolve));
  }

  private endRead(chatId: string): void {
    const end = this.readEnds.get(chatId);
    this.readEnds.delete(chatId);
    end?.();
  }

  /** A read is starting: the count it can show. */
  started(chatId: string): number { return this.noticedCount.get(chatId) ?? 0; }

  succeeded(chatId: string, generation: number): void {
    this.settled.set(chatId, Math.max(this.settled.get(chatId) ?? 0, generation));
    this.attempts.delete(chatId);
    clearTimeout(this.timers.get(chatId)?.timer);
    this.timers.delete(chatId);
    this.endRead(chatId);
  }

  /** A change noticed after the last successful read began is still owed a read. */
  take(chatId: string): boolean { return (this.noticedCount.get(chatId) ?? 0) > (this.settled.get(chatId) ?? 0); }

  /** A paced retry is scheduled: it owns the next read. */
  waiting(chatId: string): boolean { return this.timers.has(chatId); }

  shouldSurfaceFailure(chatId: string): boolean {
    return (this.attempts.get(chatId) ?? 0) >= QUIET_READ_ATTEMPTS;
  }

  /** A manual read can replace local backoff once the server's wait has elapsed. */
  requestManualRetry(chatId: string): number | undefined {
    const scheduled = this.timers.get(chatId);
    if (!scheduled) return;
    clearTimeout(scheduled.timer);
    const wait = scheduled.retryAfter - Date.now();
    if (wait > 0) {
      scheduled.timer = setTimeout(scheduled.run, wait);
      return scheduled.retryAfter;
    }
    this.timers.delete(chatId);
  }

  /** Schedules the next paced retry. */
  failed(chatId: string, retry: () => void, retryAfterMs = 0): void {
    this.endRead(chatId);
    if (this.disposed || this.timers.has(chatId)) return;
    const attempt = (this.attempts.get(chatId) ?? 0) + 1;
    this.attempts.set(chatId, attempt);
    const backoff = Math.min(REREAD_RETRY_MS * 2 ** (attempt - 1), REREAD_MAX_MS);
    const delay = Math.min(2_147_483_647, Math.max(retryAfterMs, backoff));
    const run = () => { this.timers.delete(chatId); retry(); };
    this.timers.set(chatId, {
      timer: setTimeout(run, delay), run,
      retryAfter: Date.now() + Math.min(retryAfterMs, 2_147_483_647),
    });
  }

  /** The transcript closed, was reset, evicted or deleted. */
  forget(chatId: string): void {
    clearTimeout(this.timers.get(chatId)?.timer);
    for (const map of [this.noticedCount, this.settled, this.attempts, this.timers]) map.delete(chatId);
    this.streamGaps.delete(chatId);
    this.endRead(chatId);
  }

  clear(): void {
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    for (const map of [this.noticedCount, this.settled, this.attempts, this.timers]) map.clear();
    this.streamGaps.clear();
    for (const chatId of [...this.readEnds.keys()]) this.endRead(chatId);
  }

  /** The provider retired: nothing more is scheduled. */
  dispose(): void { this.disposed = true; this.clear(); }
}

/**
 * A change notice for an open transcript, from any path (a worker DB_CHANGED, an account stream notice). Counted before
 * anything else, so a read already in flight, which may predate it, reads once more when it completes; a paced retry
 * keeps the next read; otherwise it reads now.
 */
export function transcriptNoticeReader(rereads: TranscriptRereads, inFlight: ReadonlyMap<string, unknown>,
  read: (chatId: string) => void): (chatId: string) => void {
  return chatId => {
    rereads.noticed(chatId);
    if (!rereads.waiting(chatId) && !inFlight.has(chatId)) read(chatId);
  };
}
