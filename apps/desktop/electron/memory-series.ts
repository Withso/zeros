export const MEMORY_SERIES_INTERVAL_MS = 5 * 60_000;

/** One unreferenced timer in main for the `[Zeros procmem]` / `[Zeros rendermem]` series, whatever the window state.
 * The next interval starts when a tick settles, so ticks never overlap; each tick bounds its own waits and checks
 * `active()` after each one, which turns false once the series stops. */
export function startMemorySeries(tick: (active: () => boolean) => Promise<void>, intervalMs = MEMORY_SERIES_INTERVAL_MS): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const active = () => !stopped;
  const schedule = () => {
    timer = setTimeout(() => {
      timer = null;
      void Promise.resolve(active).then(tick).catch(() => {
        // The next interval retries; a native error object can carry argv or output.
      }).finally(() => { if (!stopped) schedule(); });
    }, intervalMs);
    timer.unref?.();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}

/** The value if `promise` fulfils within `ms`, otherwise undefined; never rejects and leaves no timer behind. */
export function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
    promise.then(resolve, () => resolve(undefined)).finally(() => clearTimeout(timer));
  });
}

interface MetricMemory { workingSetSize?: number; peakWorkingSetSize?: number; privateBytes?: number }
export interface ProcmemMetric { pid: number; type: string; memory?: MetricMemory }
export interface ProcmemExtra {
  /** macOS physical footprint by pid, from a recent read. */
  footprintByPid?: ReadonlyMap<number, number>;
  /** Main's own `process.getProcessMemoryInfo()`; Electron offers no private/shared split for other processes on macOS. */
  mainPrivateBytes?: number;
  mainSharedBytes?: number;
  reason?: "periodic";
}

const mb = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(0)}MB`;
const kb = (value: number | undefined) => (typeof value === "number" && Number.isFinite(value) ? value * 1024 : undefined);

/** Product process types and byte totals only, never page or owner names. The prefix up to the per-type working sets
 * is the original line; split fields are appended. */
export function procmemLine(metrics: readonly ProcmemMetric[], extra: ProcmemExtra = {}): string {
  const groups = new Map<string, { count: number; bytes: number; peak: number; footprint?: number; private?: number }>();
  let total = 0, footprintTotal = 0, footprintCovered = 0;
  for (const metric of metrics) {
    const bytes = kb(metric.memory?.workingSetSize) ?? 0;
    total += bytes;
    const group = groups.get(metric.type) ?? { count: 0, bytes: 0, peak: 0 };
    group.count += 1; group.bytes += bytes; group.peak += kb(metric.memory?.peakWorkingSetSize) ?? bytes;
    const footprint = extra.footprintByPid?.get(metric.pid);
    if (footprint !== undefined) {
      group.footprint = (group.footprint ?? 0) + footprint; footprintTotal += footprint; footprintCovered += 1;
    }
    const privateBytes = kb(metric.memory?.privateBytes);
    if (privateBytes !== undefined) group.private = (group.private ?? 0) + privateBytes;
    groups.set(metric.type, group);
  }
  const sorted = [...groups].sort((a, b) => b[1].bytes - a[1].bytes);
  const key = (type: string) => type.replace(/[^A-Za-z0-9]/g, "");
  const parts = [`[Zeros procmem] total=${mb(total)}`, ...sorted.map(([type, group]) => `${type}=${group.count}/${mb(group.bytes)}`)];
  parts.push(...sorted.map(([type, group]) => `peak.${key(type)}=${mb(group.peak)}`));
  // A process started after the read has no footprint; the coverage marks a partial total.
  if (footprintCovered > 0) {
    parts.push(`footprint=${mb(footprintTotal)}`, `footprintCoverage=${footprintCovered}/${metrics.length}`);
    for (const [type, group] of sorted) if (group.footprint !== undefined) parts.push(`footprint.${key(type)}=${mb(group.footprint)}`);
  }
  for (const [type, group] of sorted) if (group.private !== undefined) parts.push(`private.${key(type)}=${mb(group.private)}`);
  if (extra.mainPrivateBytes !== undefined) parts.push(`mainPrivate=${mb(extra.mainPrivateBytes)}`);
  if (extra.mainSharedBytes !== undefined) parts.push(`mainShared=${mb(extra.mainSharedBytes)}`);
  if (extra.reason) parts.push(`reason=${extra.reason}`);
  return parts.join(" ");
}
