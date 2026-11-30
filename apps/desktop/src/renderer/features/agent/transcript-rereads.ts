/** A failed notice-driven transcript read is retried, backing off from REREAD_RETRY_MS to REREAD_MAX_MS, then at
 * that rate until a read succeeds or the transcript closes. */
export const REREAD_RETRY_MS = 1_000;
export const REREAD_MAX_MS = 30_000;

/**
 * Keeps a transcript refresh pending until a read that started after it succeeds.
 *
 * A change notice that arrives while a window read is in flight would otherwise share that read, which may predate
 * the change (or belong to a connection that just dropped). A failed read has one paced successor at a time; later
 * notices wait for it rather than reading again at once, and closing the transcript cancels it.
 */
export class TranscriptRereads {
  private readonly pending = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** A refresh was asked for while a read of `chatId` was in flight. */
  requested(chatId: string): void { this.pending.add(chatId); }

  /** The in-flight read finished (either way): whether a fresh one must follow. */
  take(chatId: string): boolean { return this.pending.delete(chatId); }

  /** A paced retry is already scheduled: a new notice is covered by it. */
  waiting(chatId: string): boolean { return this.timers.has(chatId); }

  succeeded(chatId: string): void {
    this.attempts.delete(chatId);
    clearTimeout(this.timers.get(chatId));
    this.timers.delete(chatId);
  }

  /** Schedules the next paced retry. */
  failed(chatId: string, retry: () => void): void {
    if (this.timers.has(chatId)) return;
    const attempt = (this.attempts.get(chatId) ?? 0) + 1;
    this.attempts.set(chatId, attempt);
    this.timers.set(chatId, setTimeout(() => { this.timers.delete(chatId); retry(); },
      Math.min(REREAD_RETRY_MS * 2 ** (attempt - 1), REREAD_MAX_MS)));
  }

  /** The transcript closed, was reset or deleted. */
  forget(chatId: string): void {
    this.pending.delete(chatId);
    this.succeeded(chatId);
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear(); this.attempts.clear(); this.pending.clear();
  }
}
