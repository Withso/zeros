// Client-side measurements: per-route latency, statuses, events and errors,
// plus the pure helpers the report uses. Nothing here records a URL's query,
// a header or a body.

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A route template: ids become `:id`, queries and hosts are dropped. */
export function routeOf(method: string, url: string): string {
  const path = new URL(url, "http://route").pathname
    .replace(UUID, ":id")
    .replace(/\/bx_[a-z0-9]+/g, "/:sandbox")
    .replace(/\/\d+(?=\/|$)/g, "/:n");
  return `${method.toUpperCase()} ${path}`;
}

export function quantile(sorted: readonly number[], q: number): number | null {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index]!;
}

/** Bounded reservoir per key, so a long run keeps a fixed memory and an unbiased sample. */
class Reservoir {
  readonly values: number[] = [];
  count = 0;
  sum = 0;
  max = 0;
  constructor(private readonly size = 20_000) {}
  add(value: number): void {
    this.count++; this.sum += value; this.max = Math.max(this.max, value);
    if (this.values.length < this.size) this.values.push(value);
    else { const slot = Math.floor(Math.random() * this.count); if (slot < this.size) this.values[slot] = value; }
  }
  summary() {
    const sorted = [...this.values].sort((a, b) => a - b);
    const round = (value: number | null) => value === null ? null : Math.round(value * 10) / 10;
    return { count: this.count, meanMs: this.count ? round(this.sum / this.count) : null, p50Ms: round(quantile(sorted, 0.5)),
      p90Ms: round(quantile(sorted, 0.9)), p99Ms: round(quantile(sorted, 0.99)), maxMs: round(this.max) };
  }
}

export class Recorder {
  private readonly latency = new Map<string, Reservoir>();
  private readonly statuses = new Map<string, Map<string, number>>();
  private readonly events = new Map<string, number>();
  private readonly errors = new Map<string, number>();
  private readonly samples = new Map<string, Reservoir>();
  measuring = false;

  request(route: string, status: number | "error", ms: number): void {
    if (!this.measuring) return;
    let reservoir = this.latency.get(route);
    if (!reservoir) this.latency.set(route, reservoir = new Reservoir());
    reservoir.add(ms);
    let byStatus = this.statuses.get(route);
    if (!byStatus) this.statuses.set(route, byStatus = new Map());
    byStatus.set(String(status), (byStatus.get(String(status)) ?? 0) + 1);
  }
  event(name: string, count = 1): void { this.events.set(name, (this.events.get(name) ?? 0) + count); }
  /** A closed class only: never an error message, which may carry a URL or value. */
  error(where: string, error: unknown): void {
    const status = (error as { status?: unknown })?.status;
    const kind = typeof status === "number" ? `http_${status}` : (error as { name?: string })?.name === "AbortError" ? "aborted"
      : (error as { code?: unknown })?.code && /^[A-Z_]{2,40}$/.test(String((error as { code?: unknown }).code)) ? String((error as { code: string }).code) : "error";
    const key = `${where}:${kind}`;
    this.errors.set(key, (this.errors.get(key) ?? 0) + 1);
  }
  sample(name: string, value: number): void {
    let reservoir = this.samples.get(name);
    if (!reservoir) this.samples.set(name, reservoir = new Reservoir(5_000));
    reservoir.add(value);
  }

  /** A fetch that times and classifies each call by route template. */
  instrument(inner: typeof fetch): typeof fetch {
    // The arguments pass through as given: re-wrapping them in a Request would turn a string body into a stream, sent
    // chunked without Content-Length, which changes the control plane's read path (worker-routes.ts smallWorkerBody).
    return async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const route = routeOf(method, url), started = performance.now();
      try {
        const response = await inner(input, init);
        // Long polls and streams resolve at headers; that is the latency a client waits for.
        this.request(route, response.status, performance.now() - started);
        return response;
      } catch (error) { this.request(route, "error", performance.now() - started); throw error; }
    };
  }

  snapshot() {
    const routes = Object.fromEntries([...this.latency].sort((a, b) => b[1].count - a[1].count)
      .map(([route, reservoir]) => [route, { ...reservoir.summary(), statuses: Object.fromEntries(this.statuses.get(route) ?? []) }]));
    return { routes, events: Object.fromEntries([...this.events].sort()), errors: Object.fromEntries([...this.errors].sort()),
      samples: Object.fromEntries([...this.samples].map(([name, reservoir]) => [name, reservoir.summary()])) };
  }
  reset(): void { this.latency.clear(); this.statuses.clear(); this.events.clear(); this.errors.clear(); this.samples.clear(); }
}

export type TimingSeries = { method: string; route: string; operation?: string; client: string; kind: string; count: number; failed: number; sumMs: number; maxMs: number };

/** The control plane's `[database] timing` lines: transactions per label (method + route + operation + client). */
export function parseTimingLine(line: string): { windowMs: number; series: TimingSeries[]; droppedSpans: number } | null {
  const at = line.indexOf("[database] timing ");
  if (at < 0) return null;
  try {
    const value = JSON.parse(line.slice(at + "[database] timing ".length)) as { windowMs: number; series: TimingSeries[]; droppedSpans: number };
    return Array.isArray(value.series) ? value : null;
  } catch { return null; }
}

export function timingLabel(series: Pick<TimingSeries, "method" | "route" | "operation" | "client">): string {
  return `${series.method} ${series.route}${series.operation ? ` op=${series.operation}` : ""}${series.client === "desktop" ? " [desktop]" : ""}`;
}

/** Sums transaction spans per label over the lines of a measured window. */
export function tallyTransactions(lines: readonly string[]) {
  const labels = new Map<string, { tx: number; failed: number; sumMs: number; maxMs: number }>();
  let droppedSpans = 0, poolWaitMs = 0, poolWaits = 0;
  for (const line of lines) {
    const parsed = parseTimingLine(line);
    if (!parsed) continue;
    droppedSpans += parsed.droppedSpans;
    for (const series of parsed.series) {
      if (series.kind === "pool-wait") { poolWaits += series.count; poolWaitMs += series.sumMs; continue; }
      if (series.kind !== "transaction") continue;
      const label = timingLabel(series), entry = labels.get(label) ?? { tx: 0, failed: 0, sumMs: 0, maxMs: 0 };
      entry.tx += series.count; entry.failed += series.failed; entry.sumMs += series.sumMs; entry.maxMs = Math.max(entry.maxMs, series.maxMs);
      labels.set(label, entry);
    }
  }
  return { labels: Object.fromEntries([...labels].sort((a, b) => b[1].tx - a[1].tx)), droppedSpans,
    poolWait: { count: poolWaits, meanMs: poolWaits ? Math.round(poolWaitMs / poolWaits * 10) / 10 : 0 } };
}

export type PhaseReport = { windowMs: number; commits: number; commitsPerMinute: number; dbCpu: { msPerTransaction: number | null } | null;
  wakes?: number; busyAgents?: number };

/** Marginal costs from adjacent phases, as Run 11 derived them. Commits only; the wake figure also holds the
 * woken workers' own steady traffic for the rest of its window, so it is an upper bound. */
export function derive(phases: Record<string, PhaseReport>, users: number) {
  const { empty, idle, wake, busy } = phases;
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    fixedTxPerMinute: empty ? empty.commitsPerMinute : null,
    idleMacTxPerMinute: empty && idle ? round((idle.commitsPerMinute - empty.commitsPerMinute) / users) : null,
    txPerWakeUpperBound: idle && wake?.wakes ? round((wake.commits - idle.commitsPerMinute * wake.windowMs / 60_000) / wake.wakes) : null,
    busyAgentTxPerMinute: idle && busy?.busyAgents ? round((busy.commitsPerMinute - idle.commitsPerMinute) / busy.busyAgents) : null,
    dbCpuMsPerTransaction: Object.fromEntries(Object.entries(phases).map(([name, phase]) => [name, phase.dbCpu?.msPerTransaction ?? null])),
  };
}
