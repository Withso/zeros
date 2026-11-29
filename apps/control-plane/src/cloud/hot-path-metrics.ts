import { emitCloudV2Timing, type CloudV2TimingRecord } from "./lifecycle.js";

export const HOT_PATH_WINDOW_MS = 60_000;
const MAX_KEYS = 256, MAX_SAMPLES = 256;
type Phase = "relay_window" | "history_window";
type Window = { start: number; counts: Map<string, number>; samples: Map<string, number[]>; maxima: Map<string, number> };

/** Per-workspace, per-minute counts and durations for interactive paths. Only
 * the workspace id prefix, closed counter names and numbers leave the process.
 * `<name>MsP50` comes from a uniform sample of at most 256 durations, so it is an
 * estimate once a window has more; `<name>Count` and `<name>MsMax` are exact. */
export class HotPathMetrics {
  private readonly windows = new Map<string, Window>();
  private sweeper?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(private readonly phase: Phase, private readonly observer: ((record: CloudV2TimingRecord) => void) | undefined,
    private readonly now: () => number = () => performance.now(), private readonly windowMs = HOT_PATH_WINDOW_MS,
    private readonly random: () => number = Math.random) {}

  count(workspaceId: string, name: string, by = 1): void {
    const window = this.window(workspaceId);
    if (window) window.counts.set(name, (window.counts.get(name) ?? 0) + by);
  }

  duration(workspaceId: string, name: string, ms: number): void {
    const window = this.window(workspaceId);
    if (!window) return;
    const value = Math.max(0, ms), samples = window.samples.get(name) ?? [];
    const seen = (window.counts.get(`${name}Count`) ?? 0) + 1;
    window.counts.set(`${name}Count`, seen);
    if (samples.length < MAX_SAMPLES) samples.push(value);
    else {
      const slot = Math.floor(this.random() * seen);
      if (slot < MAX_SAMPLES) samples[slot] = value;
    }
    window.samples.set(name, samples);
    window.maxima.set(name, Math.max(window.maxima.get(name) ?? 0, value));
  }

  max(workspaceId: string, name: string, value: number): void {
    const window = this.window(workspaceId);
    if (window) window.maxima.set(name, Math.max(window.maxima.get(name) ?? 0, value));
  }

  /** Emits every window that has ended (all of them with `all`). */
  sweep(all = false): void {
    const now = this.now();
    for (const [key, window] of this.windows) {
      if (!all && now - window.start < this.windowMs) continue;
      this.windows.delete(key);
      this.emit(key, window, now);
    }
    if (!this.windows.size && this.sweeper) { clearInterval(this.sweeper); delete this.sweeper; }
  }

  close(): void { this.closed = true; this.sweep(true); }

  private window(workspaceId: string): Window | null {
    if (!this.observer || this.closed) return null;
    const key = workspaceId.slice(0, 8), now = this.now();
    let window = this.windows.get(key);
    if (window && now - window.start >= this.windowMs) { this.windows.delete(key); this.emit(key, window, now); window = undefined; }
    if (!window) {
      if (this.windows.size >= MAX_KEYS) return null;
      window = { start: now, counts: new Map(), samples: new Map(), maxima: new Map() };
      this.windows.set(key, window);
      if (!this.sweeper) { this.sweeper = setInterval(() => this.sweep(), this.windowMs); this.sweeper.unref?.(); }
    }
    return window;
  }

  private emit(key: string, window: Window, now: number): void {
    const counters: Record<string, number> = Object.fromEntries(window.counts);
    for (const [name, samples] of window.samples) {
      const sorted = [...samples].sort((a, b) => a - b);
      counters[`${name}MsP50`] = Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0);
    }
    for (const [name, value] of window.maxima) counters[window.samples.has(name) ? `${name}MsMax` : `${name}Max`] = Math.round(value);
    emitCloudV2Timing(this.observer, { workspaceId: key, phase: this.phase, durationMs: Math.round(now - window.start), counters });
  }
}
