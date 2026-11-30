/** Retries for a failed notice-driven transcript read, backing off from REREAD_RETRY_MS. */
export const REREAD_RETRIES = 3;
export const REREAD_RETRY_MS = 1_000;

/**
 * Keeps a transcript refresh pending until a read that started after it succeeds.
 *
 * A change notice that arrives while a window read is in flight would otherwise share that read, which may predate
 * the change (or belong to a connection that just dropped). A failed read retries a few times, paced, instead of
 * leaving the transcript stale until some later notice.
 */
export class TranscriptRereads {
  private readonly pending = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** A refresh was asked for while a read of `chatId` was in flight. */
  requested(chatId: string): void { this.pending.add(chatId); }

  /** The in-flight read finished (either way): whether a fresh one must follow. */
  take(chatId: string): boolean { return this.pending.delete(chatId); }

  succeeded(chatId: string): void {
    this.attempts.delete(chatId);
    clearTimeout(this.timers.get(chatId));
    this.timers.delete(chatId);
  }

  /** Schedules one paced retry, at most REREAD_RETRIES in a row. */
  failed(chatId: string, retry: () => void): void {
    if (this.timers.has(chatId)) return;
    const attempt = (this.attempts.get(chatId) ?? 0) + 1;
    if (attempt > REREAD_RETRIES) return;
    this.attempts.set(chatId, attempt);
    this.timers.set(chatId, setTimeout(() => { this.timers.delete(chatId); retry(); }, REREAD_RETRY_MS * 2 ** (attempt - 1)));
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear(); this.attempts.clear(); this.pending.clear();
  }
}
