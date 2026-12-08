/** Railway sends SIGKILL this long after the drain window at the latest: the window leaves it for the rest of shutdown. */
export const DEPLOY_DRAIN_MARGIN_MS = 5_000;
/** The widest spread: long enough that reconnects reach the next replica as a trickle, short enough to finish a deploy. */
export const DEPLOY_DRAIN_MAX_WINDOW_MS = 20_000;
/** How long past its window a drain waits for a connection that has not finished ending. */
export const DEPLOY_DRAIN_GRACE_MS = 2_000;

/** The spread a SIGTERM drain may use within CONTROL_PLANE_DRAIN_SECONDS; 0 closes everything at once, as before. */
export function deployDrainWindowMs(shutdownDrainMs: number | undefined): number {
  return Math.max(0, Math.min(DEPLOY_DRAIN_MAX_WINDOW_MS, (shutdownDrainMs ?? 0) - DEPLOY_DRAIN_MARGIN_MS));
}

type Entry = { end: () => void; timer?: ReturnType<typeof setTimeout> | undefined };

/**
 * CLOUD_V2_DEPLOY_DRAIN: a deploy ends this process's long-lived connections one by one across a window instead of in
 * one loop, so the clients reconnect to the next replica spread out rather than as a herd. A connection enrolls when it
 * opens and leaves when it has ended; `start` gives each its own random point in the window and resolves once every
 * one has left (or the window and a grace have passed).
 */
export class DeployDrain {
  private readonly entries = new Set<Entry>();
  private started: { at: number; windowMs: number } | undefined;
  private settle: (() => void) | undefined;

  constructor(private readonly options: { random?: () => number; now?: () => number } = {}) {}

  get draining(): boolean { return this.started !== undefined; }

  /** `end` runs once, at this connection's point in the drain; call the result once the connection has ended. */
  enroll(end: () => void): () => void {
    const entry: Entry = { end };
    this.entries.add(entry);
    if (this.started) this.schedule(entry);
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
      const deadline = setTimeout(() => this.settle?.(), this.started!.windowMs + DEPLOY_DRAIN_GRACE_MS);
      deadline.unref?.();
      this.settle = () => { clearTimeout(deadline); this.settle = undefined; resolve(); };
      if (!this.entries.size) { this.settle(); return; }
      for (const entry of [...this.entries]) this.schedule(entry);
    });
  }

  /** A connection opened during the drain ends within what is left of the window. */
  private schedule(entry: Entry): void {
    const { at, windowMs } = this.started!, left = Math.max(0, at + windowMs - this.now());
    const run = () => { entry.timer = undefined; try { entry.end(); } catch { /* the connection is ending either way */ } };
    if (left === 0) { run(); return; }
    entry.timer = setTimeout(run, (this.options.random ?? Math.random)() * left);
    entry.timer.unref?.();
  }

  private now(): number { return (this.options.now ?? (() => performance.now()))(); }
}
