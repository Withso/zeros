import { HttpError } from "../../authz.js";

/** Half the realtime role's interactive pool (6), so the account stream's own reads keep the rest. */
export const DEVICE_TOPIC_CONCURRENCY = 3;
/** While the gate is full, a caller first waits up to this long, so a wake of every stream spreads instead of queueing at once. */
export const DEVICE_TOPIC_JITTER_MS = 2_000;
/** Priority grants in a row before the oldest other waiter goes next, so hinted wakes cannot starve the rest. */
export const DEVICE_TOPIC_PRIORITY_RUN = 3;

/**
 * The device topic's database work on one replica: at most `limit` transactions at once. The device streams of every
 * socket on a replica share it, so a wake of all of them (a security event for an organization, a LISTEN reconnect), a
 * deploy's resubscribes, or a burst of opens never asks the pool for more than `limit` connections, whose 1 s connect
 * deadline would otherwise fail the rest. A priority caller (a stream woken by its own device's hint: a request, a
 * notification) skips the jitter and waits ahead of every other caller, so a wake-all cannot delay a delivery; `urgent`
 * lets a caller already waiting become one. After DEVICE_TOPIC_PRIORITY_RUN priority grants in a row, the oldest other
 * caller goes next.
 */
export class DeviceTopicGate {
  private active = 0;
  private priorityRun = 0;
  private readonly queue: Ticket[] = [];
  /** Census: the most transactions in flight at once, and calls that waited for a slot. */
  peak = 0;
  waited = 0;

  constructor(readonly limit = DEVICE_TOPIC_CONCURRENCY, readonly jitterMs = DEVICE_TOPIC_JITTER_MS,
    private readonly random: () => number = Math.random) {}

  async run<T>(work: () => Promise<T>, signal?: AbortSignal, priority = false, urgent?: (promote: () => void) => void): Promise<T> {
    const ticket: Ticket = { priority };
    urgent?.(() => this.promote(ticket));
    if (!ticket.priority && this.active >= this.limit && this.jitterMs > 0) await this.jitter(ticket, signal);
    await this.acquire(ticket, signal);
    try { return await work(); }
    finally { ticket.done = true; this.release(); }
  }

  private jitter(ticket: Ticket, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", aborted); ticket.wake = undefined; };
      const aborted = () => { done(); reject(signal!.reason instanceof Error ? signal!.reason : new Error("aborted")); };
      const timer = setTimeout(() => { done(); resolve(); }, this.random() * this.jitterMs);
      ticket.wake = () => { done(); resolve(); };
      if (signal?.aborted) aborted(); else signal?.addEventListener("abort", aborted, { once: true });
    });
  }

  private acquire(ticket: Ticket, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.active < this.limit) { this.peak = Math.max(this.peak, ++this.active); return Promise.resolve(); }
    this.waited++;
    return new Promise<void>((resolve, reject) => {
      ticket.resolve = () => { signal?.removeEventListener("abort", aborted); resolve(); };
      const aborted = () => {
        const index = this.queue.indexOf(ticket);
        if (index >= 0) this.queue.splice(index, 1);
        reject(signal!.reason instanceof Error ? signal!.reason : new Error("aborted"));
      };
      signal?.addEventListener("abort", aborted, { once: true });
      this.enqueue(ticket);
    });
  }

  /** Priority callers wait in arrival order, ahead of every other. */
  private enqueue(ticket: Ticket): void {
    const behind = ticket.priority ? this.queue.findIndex(other => !other.priority) : -1;
    if (behind >= 0) this.queue.splice(behind, 0, ticket); else this.queue.push(ticket);
  }

  private promote(ticket: Ticket): void {
    if (ticket.priority || ticket.done) return;
    ticket.priority = true;
    ticket.wake?.();
    const index = this.queue.indexOf(ticket);
    if (index >= 0) { this.queue.splice(index, 1); this.enqueue(ticket); }
  }

  /** A released slot passes straight to the next waiter, so `active` counts it throughout. */
  private release(): void {
    const other = this.priorityRun >= DEVICE_TOPIC_PRIORITY_RUN ? this.queue.findIndex(ticket => !ticket.priority) : -1;
    const next = other >= 0 ? this.queue.splice(other, 1)[0] : this.queue.shift();
    if (!next) { this.active--; return; }
    this.priorityRun = next.priority ? this.priorityRun + 1 : 0;
    next.resolve!();
  }
}
type Ticket = { priority: boolean; done?: boolean; wake?: (() => void) | undefined; resolve?: () => void };

/** A failure that may pass: no connection within the pool's deadline, a statement timeout, the database unavailable. A
 * refusal (`HttpError` below 500) is an answer and never retried. */
export function transientDeviceFailure(error: unknown): boolean {
  return !(error instanceof HttpError) || error.status >= 500;
}

/** 1 s, 2 s, 4 s … to 30 s, each ±25%. */
export function deviceRetryMs(attempt: number, random: () => number = Math.random): number {
  return Math.round(Math.min(30_000, 1_000 * 2 ** Math.max(0, attempt - 1)) * (0.75 + random() * 0.5));
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")); return; }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", aborted); resolve(); }, ms);
    const aborted = () => { clearTimeout(timer); reject(signal!.reason instanceof Error ? signal!.reason : new Error("aborted")); };
    signal?.addEventListener("abort", aborted, { once: true });
  });
}
