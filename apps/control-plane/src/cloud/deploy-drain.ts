/** Railway sends SIGKILL this long after the drain window at the latest: the window leaves it for the rest of shutdown. */
export const DEPLOY_DRAIN_MARGIN_MS = 5_000;
/** The widest spread: long enough that reconnects reach the next replica as a trickle, short enough to finish a deploy. */
export const DEPLOY_DRAIN_MAX_WINDOW_MS = 20_000;
/** How long past its window a drain waits for a connection that has not finished ending. */
export const DEPLOY_DRAIN_GRACE_MS = 2_000;
/** Once a client this drain ended comes back to this process, what is left of the spread ends within this. */
export const DEPLOY_DRAIN_REOPENED_MS = 2_000;

/** The spread a SIGTERM drain may use within CONTROL_PLANE_DRAIN_SECONDS; 0 closes everything at once, as before. */
export function deployDrainWindowMs(shutdownDrainMs: number | undefined): number {
  return Math.max(0, Math.min(DEPLOY_DRAIN_MAX_WINDOW_MS, (shutdownDrainMs ?? 0) - DEPLOY_DRAIN_MARGIN_MS));
}

type Entry = { end: () => void; key: string | undefined; ran?: boolean; timer?: ReturnType<typeof setTimeout> | undefined };

/**
 * CLOUD_V2_DEPLOY_DRAIN: a deploy ends this process's long-lived connections one by one across a window instead of in
 * one loop, so the clients reconnect to the next replica spread out rather than as a herd. A connection enrolls when it
 * opens and leaves when it has ended; `start` gives each its own slot of the window, in a random order, so no second of
 * it ends more than its even share (plus one), and resolves once every one has left (or the window and a grace have
 * passed).
 *
 * A draining process takes nothing new: its routes refuse opens, and a connection that still enrolls once the drain
 * has begun ends at once. A refused open from a client this drain already ended (`reopened`) means no other replica is
 * taking its clients, as in an in-place restart, where the platform may kill the process before a full window: what is
 * left of the spread then ends within DEPLOY_DRAIN_REOPENED_MS, so shutdown still closes what remains cleanly.
 */
export class DeployDrain {
  private readonly entries = new Set<Entry>();
  /** Keys of the connections this drain has ended. */
  private readonly ended = new Set<string>();
  private started: { at: number; windowMs: number } | undefined;
  private shortened = false;
  private settle: (() => void) | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: { random?: () => number; now?: () => number; log?: (line: string) => void } = {}) {}

  get draining(): boolean { return this.started !== undefined; }

  /** `end` runs once, at this connection's point in the drain; call the result once the connection has ended. `key`
   * names its client (a device, a person) so that client's refused reopen here can be recognised. */
  enroll(end: () => void, key?: string): () => void {
    const entry: Entry = { end, key };
    this.entries.add(entry);
    if (this.started) { entry.timer = setTimeout(() => this.run(entry), 0); entry.timer.unref?.(); }
    return () => {
      if (!this.entries.delete(entry)) return;
      clearTimeout(entry.timer);
      if (this.started && !this.entries.size) this.settle?.();
    };
  }

  start(windowMs: number): Promise<void> {
    if (this.started) return Promise.resolve();
    this.started = { at: this.now(), windowMs: Math.max(0, windowMs) };
    return new Promise<void>(resolve => {
      this.settle = () => { clearTimeout(this.deadline); this.settle = undefined; resolve(); };
      this.limit(this.started!.windowMs);
      if (!this.entries.size) { this.settle(); return; }
      this.spread([...this.entries], this.started!.windowMs);
    });
  }

  /** A route refused an open because this process is draining. When it comes from a client this drain already ended,
   * the clients have nowhere else to go: what is left ends within DEPLOY_DRAIN_REOPENED_MS. */
  reopened(key: string): void {
    if (!this.started || this.shortened || !this.ended.has(key)) return;
    this.shortened = true;
    const left = Math.max(0, this.started.at + this.started.windowMs - this.now()), tail = Math.min(left, DEPLOY_DRAIN_REOPENED_MS);
    const pending = [...this.entries].filter(entry => !entry.ran);
    this.options.log?.(`[control-plane] drain: a client reopened on this process; ending the other ${pending.length} within ${Math.round(tail)} ms`);
    for (const entry of pending) clearTimeout(entry.timer);
    if (this.settle) this.limit(tail);
    this.spread(pending, tail);
  }

  /** Each entry gets its own slot of `ms` from now, in a random order: at most an even share plus one in any second. */
  private spread(entries: Entry[], ms: number): void {
    const random = this.options.random ?? Math.random;
    for (let index = entries.length - 1; index > 0; index--) {
      const other = Math.floor(random() * (index + 1));
      [entries[index], entries[other]] = [entries[other]!, entries[index]!];
    }
    entries.forEach((entry, index) => {
      if (ms <= 0) { this.run(entry); return; }
      entry.timer = setTimeout(() => this.run(entry), (index + Math.min(random(), 0.999)) / entries.length * ms);
      entry.timer.unref?.();
    });
  }

  private run(entry: Entry): void {
    entry.timer = undefined;
    if (entry.ran || !this.entries.has(entry)) return;
    entry.ran = true;
    if (entry.key) this.ended.add(entry.key);
    try { entry.end(); } catch { /* the connection is ending either way */ }
  }

  /** The drain resolves `ms` and a grace from now at the latest. */
  private limit(ms: number): void {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.settle?.(), ms + DEPLOY_DRAIN_GRACE_MS);
    this.deadline.unref?.();
  }

  private now(): number { return (this.options.now ?? (() => performance.now()))(); }
}
