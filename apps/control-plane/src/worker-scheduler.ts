/** Event scheduling (WORKER_EVENT_SCHEDULING): the LISTEN session that carries a worker's hints. While it is up, every
 * write that makes the worker's work due, or due sooner, notifies, so the fallback poll can wait `safetyMs`; the durable
 * deadline read still wakes the worker on time. A LISTEN change runs every registered worker at once. */
export type WorkerWakes = { healthy(): boolean; readonly safetyMs: number; register(worker: { listenerChanged(): void }): void };
export const WORKER_SAFETY_POLL_MS = 10 * 60_000;

export class WorkerWakeSource implements WorkerWakes {
  readonly safetyMs = WORKER_SAFETY_POLL_MS;
  private source: { healthy(): boolean } | undefined;
  private readonly workers = new Set<{ listenerChanged(): void }>();
  attach(source: { healthy(): boolean }): void { this.source = source; }
  healthy(): boolean { return this.source?.healthy() === true; }
  register(worker: { listenerChanged(): void }): void { this.workers.add(worker); }
  changed(): void { for (const worker of this.workers) worker.listenerChanged(); }
}

/** Notifications and durable deadlines are hints to claim work. Keep a separate poll deadline
 * so hints cannot postpone retries/maintenance, and retain one pending hint
 * while a tick is active so work committed during that tick is not lost. */
export class CloudWorkerScheduler {
  private timer: NodeJS.Timeout | undefined;
  private active: Promise<void> | undefined;
  private started = false;
  private stopped = false;
  private pending = false;
  private pollAt = 0;
  private workAt = Infinity;

  constructor(
    private readonly intervalMs: number,
    private readonly run: (periodic: boolean) => Promise<void>,
    private readonly onError: () => void,
    private readonly readNextDelayMs?: () => Promise<number | null>,
    private readonly options: { readBeforeRun?: boolean; jitter?: boolean; wakes?: WorkerWakes } = {},
  ) { options.wakes?.register(this); }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.execute();
  }

  /** The LISTEN session connected or dropped: run a periodic pass now, which also sets the next fallback for the new
   * state (`safetyMs` only while healthy). */
  listenerChanged(): void {
    if (!this.started || this.stopped) return;
    this.pollAt = 0;
    this.notify();
  }

  /** A hinted deadline (epoch ms): work may be due then, so read no later than that. It only brings the next read
   * forward. Coming from another clock, it is a hint, and the read decides what is due. */
  notifyAt(at: number): void {
    if (!this.started || this.stopped || !Number.isFinite(at) || at >= this.workAt) return;
    this.workAt = at;
    if (!this.active && !this.pending) this.schedule();
  }

  notify(): void {
    if (!this.started || this.stopped || this.pending) return;
    this.pending = true;
    if (!this.active) this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.execute(), this.pending ? 0 : Math.max(0, Math.min(this.pollAt, this.workAt) - Date.now()));
    this.timer.unref();
  }

  private execute(): void {
    if (this.stopped) return;
    this.pending = false;
    this.workAt = Infinity;
    const periodic = Date.now() >= this.pollAt;
    this.active = Promise.resolve().then(async () => {
      try {
        if (this.options.readBeforeRun && this.readNextDelayMs) {
          const delay = await this.readNextDelayMs();
          if (this.stopped) return;
          // An empty queue only needs this read. Do not open a claim/write
          // transaction until the durable deadline says work can be due.
          if (delay === null || !Number.isFinite(delay) || delay > 0) {
            if (delay !== null && Number.isFinite(delay)) this.workAt = Math.min(this.workAt, Date.now() + Math.max(100, delay));
            return;
          }
        }
        await this.run(periodic);
      } finally {
        if (periodic) {
          const interval = this.options.wakes?.healthy() ? Math.max(this.intervalMs, this.options.wakes.safetyMs) : this.intervalMs;
          this.pollAt = Date.now() + (this.options.jitter ? interval * (0.5 + Math.random() * 0.5) : interval);
        }
      }
      if (this.stopped || !this.readNextDelayMs) return;
      const delay = await this.readNextDelayMs();
      // Another replica may hold an already-due claim. Debounce that case;
      // eligibility and ownership still come only from the normal transaction.
      if (delay !== null && Number.isFinite(delay)) this.workAt = Math.min(this.workAt, Date.now() + Math.max(100, delay));
    }).catch(this.onError).finally(() => {
      this.active = undefined;
      if (!this.stopped) this.schedule();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.active;
  }
}
