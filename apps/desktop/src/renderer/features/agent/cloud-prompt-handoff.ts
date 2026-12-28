import type { SendQueue } from "./send-queue";

/** Capability upgrades transfer only unsubmitted FIFO entries. Ownership stays
 * in the legacy queue until the strict journal transaction commits. A steering
 * attempt with an unknown receipt cannot be silently sent through a new path. A
 * message being changed waits, so it and those after it stay where they are. */
export class CloudPromptHandoff {
  private readonly flights = new Map<string, Promise<void>>();
  /** The message each handover is saving right now, and those it claimed. */
  private readonly moving = new Map<string, { id: string; claimed: ReadonlySet<string> }>();
  /** A handover claims its messages, but those that are not on their way yet can still be changed or removed. */
  mayChange(chatId: string, messageId: string): boolean {
    const now = this.moving.get(chatId);
    return !!now && now.id !== messageId && now.claimed.has(messageId);
  }
  run<T extends { bubbleId: string; steerRequest?: object }>(input: {
    chatId: string; queue: SendQueue<T>; cancelReadiness(): void; waits?(entry: T): boolean;
    save(entry: T): Promise<void>; remove(entry: T): void;
  }): Promise<void> {
    const { chatId, queue } = input, existing = this.flights.get(chatId);
    if (existing) return existing;
    const waits = (entry: T) => input.waits?.(entry) === true;
    const all = queue.get(chatId) ?? [], edited = all.findIndex(waits), entries = edited < 0 ? [...all] : all.slice(0, edited);
    if (!entries.length) return Promise.resolve();
    if (entries.some(entry => entry.steerRequest || queue.isSending(chatId, entry.bubbleId)))
      return Promise.reject(new Error("Check the previous delivery before sending again."));
    const paused = queue.isPaused(chatId);
    queue.pause(chatId, queue.pauseReason(chatId)); input.cancelReadiness();
    const claimed = new Set<string>();
    const claim = (entry: T) => claimed.has(entry.bubbleId) || queue.claim(chatId, entry.bubbleId) && !!claimed.add(entry.bubbleId);
    entries.forEach(claim);
    const flight = (async () => {
      try {
        // Read anew each time: a message can have been changed, removed or let go while the one before it went.
        for (let entry = queue.get(chatId)?.[0]; entry && !entry.steerRequest && !waits(entry) && claim(entry); entry = queue.get(chatId)?.[0]) {
          const saving = entry;
          this.moving.set(chatId, { id: saving.bubbleId, claimed });
          await input.save(saving);
          queue.set(chatId, (queue.get(chatId) ?? []).filter(value => value !== saving));
          input.remove(saving);
        }
        if (!queue.get(chatId)?.length) queue.delete(chatId);
        else if (!paused) queue.resume(chatId);
      } finally {
        for (const id of claimed) queue.release(chatId, id);
        this.moving.delete(chatId); this.flights.delete(chatId);
      }
    })().finally(() => { if (this.flights.get(chatId) === flight) this.flights.delete(chatId); });
    this.flights.set(chatId, flight); return flight;
  }
}
