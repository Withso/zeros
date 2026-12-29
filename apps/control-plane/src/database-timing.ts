import type { DatabaseWireCensus } from "./database-wire-census.js";

/** Static SQLCommenter dimensions only. Never use an owner, lock key, SQL
 * argument, provider name supplied by a caller, or raw URL as a dimension. */
export const ADVISORY_LOCK_PURPOSES = [
  "agent-credential-owner", "auth-email", "auth-identity", "staff-role-change", "workos-authentication",
  "workos-provider", "workos-user-event", "workos-organization-event", "browser-session-refresh",
  "security-event-publish", "schema-migration", "zeros-dev-auth-rate",
  "dev-connection-outbox", "dev-connection-generation", "dev-connection-bootstrap", "dev-connection-migration",
  "object-storage", "runtime-qualification", "diagnostic-retention", "computer-image-retirement",
  "computer-version", "computer-gc", "workspace-fork", "codex-auth-renewal", "customization",
  "release-canary", "runtime-image-retirement", "device-key-rotation", "replica-command", "replica-receipt",
  "capability-key", "actor-session-capacity", "cloud-v2-computer-build", "cloud-v2-workspace-create", "cloud-v2-fixture-create",
  "mcp-configuration", "mcp-authorization-start", "mcp-repository-admission", "cloud-github-connection", "cloud-environment-write", "cloud-api-session", "cloud-agent-chain",
  "cloud-team-presence-cap", "cloud-v2-ready-copy-claim", "cloud-v2-maintenance-claim",
  "cloud-v2-shared-base-claim", "ios-push-registration", "cloud-v2-file-link-person", "remote-machine-enroll", "agent-handovers", "cloud-agent-always",
] as const;
export type AdvisoryLockPurpose = typeof ADVISORY_LOCK_PURPOSES[number];
const purposes = new Set<string>(ADVISORY_LOCK_PURPOSES);

/** Read only a primitive SQL string or a data property on a QueryConfig.
 * Values and getter-backed configs never participate in observation. */
export function advisoryLockPurpose(value: unknown): AdvisoryLockPurpose | null {
  let sql: unknown = value;
  if (typeof sql !== "string") {
    if (sql === null || typeof sql !== "object") return null;
    try { sql = Object.getOwnPropertyDescriptor(sql, "text")?.value; } catch { return null; }
  }
  if (typeof sql !== "string" || sql.length > 65_536 || !/\bpg_(?:try_)?advisory_(?:xact_)?(?:lock|unlock)(?:_shared)?\s*\(/.test(sql)) return null;
  const tags = [...sql.matchAll(/\/\*\s*lock_purpose='([a-z][a-z0-9-]{1,63})'\s*\*\//g)];
  const purpose = tags.length === 1 ? tags[0]![1] : undefined;
  return purpose && purposes.has(purpose) ? purpose as AdvisoryLockPurpose : null;
}

export type DatabaseTimingSpan = Readonly<{
  kind: "pool-wait" | "transaction" | "advisory-lock";
  offsetMs: number; durationMs: number; purpose: AdvisoryLockPurpose | null;
  /** A transaction: true when it rolled back (including a COMMIT answered as ROLLBACK), false when it committed, null when
   * its connection was lost and the outcome is unknown. */
  failed: boolean | null;
}>;
/** A request's coarse client: the verified session's kind, else the `X-Zeros-Client` family, else other. */
export type RequestClient = "ios" | "android" | "desktop" | "web" | "other";
export type RequestDatabaseTiming = Readonly<{
  version: 1; scope: "transaction-helpers-and-provider-locks";
  /** BACKGROUND: work outside any request, `route` is its code origin. DETACHED: work that outlived its request,
   * `route` is that request's template and `operation` the code origin. */
  method: string; route: string; status: number | "error" | "background"; client: RequestClient;
  /** A multiplexed route's fixed operation (allowlisted by its route), when it named one. */
  operation?: string;
  spans: readonly DatabaseTimingSpan[]; droppedSpans: number;
  /** Helper transactions the request began, including any whose spans were dropped past the per-request cap. */
  transactions?: number;
}>;

// Disjoint histogram buckets. The final null means >60s, never a finite p99.
export const DATABASE_TIMING_BUCKETS_MS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000, null] as const;
type Series = {
  method: string; route: string; operation?: string; client: RequestClient; kind: DatabaseTimingSpan["kind"]; purpose: AdvisoryLockPurpose | null;
  count: number; failed: number; unknownOutcome: number; sumMs: number; maxMs: number; buckets: number[];
};

type RequestSeries = { method: string; route: string; operation?: string; client: RequestClient;
  status: "2xx" | "3xx" | "4xx" | "5xx" | "other" | "error"; count: number; transactions: number };
const statusClass = (status: number | "error"): RequestSeries["status"] =>
  status === "error" ? "error" : status >= 200 && status < 600 ? `${Math.floor(status / 100)}xx` as RequestSeries["status"] : "other";

/** Whole series packed greedily into lines under `maxLineBytes`, each line numbered `part` of `parts`. */
function packLines<T>(all: T[], maxLineBytes: number,
  line: (part: number, parts: number, chunk: T[], first: boolean) => string): string[] {
  // The part numbers are placeholders of the widest final width while measuring; the first line carries the window's
  // dropped count, so it is measured with it.
  const chunks: T[][] = [[]];
  for (const entry of all) {
    const current = chunks[chunks.length - 1]!;
    if (current.length && Buffer.byteLength(line(all.length, all.length, [...current, entry], chunks.length === 1)) > maxLineBytes)
      chunks.push([entry]);
    else current.push(entry);
  }
  return chunks.map((chunk, index) => line(index + 1, chunks.length, chunk, index === 0));
}

/** One bounded, payload-free histogram report per active minute, and beside it the minute's completed requests by
 * route template, client and status class (`[http] requests`), with or without database work. No DB query or idle
 * polling; raw spans are delivered only to an injected local observer. Quantiles derived from buckets are upper
 * bounds, not exact latency samples. */
export function createDatabaseTimingReporter(options: {
  log?: (line: string) => void; intervalMs?: number; maxSeries?: number; maxRequestSeries?: number;
  /** The window's wire census (database-wire-census.ts), taken at each flush and carried on the first timing line. */
  wire?: () => DatabaseWireCensus | undefined;
  /** Railway truncates a log line at 8,000 bytes, which cut busy-minute reports; each line stays under this. */
  maxLineBytes?: number;
} = {}) {
  const log = options.log ?? ((line: string) => console.info(line));
  const intervalMs = options.intervalMs ?? 60_000, maxSeries = options.maxSeries ?? 384, maxLineBytes = options.maxLineBytes ?? 7_500;
  const maxRequestSeries = options.maxRequestSeries ?? 384;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || !Number.isSafeInteger(maxSeries) || maxSeries < 1 || maxSeries > 1024 ||
      !Number.isSafeInteger(maxRequestSeries) || maxRequestSeries < 1 || maxRequestSeries > 1024 ||
      !Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1_000)
    throw new RangeError("Invalid database timing bounds");
  const series = new Map<string, Series>(), requests = new Map<string, RequestSeries>();
  let timer: ReturnType<typeof setTimeout> | undefined, started = 0, droppedSpans = 0, droppedRequests = 0;
  const flush = () => {
    clearTimeout(timer); timer = undefined;
    let wire: DatabaseWireCensus | undefined;
    try { wire = options.wire?.(); } catch { wire = undefined; }
    if (!series.size && !droppedSpans && !requests.size && !droppedRequests && !wire) return;
    const windowMs = Math.max(0, performance.now() - started), all = [...series.values()], dropped = droppedSpans;
    const counted = [...requests.values()], uncounted = droppedRequests;
    series.clear(); droppedSpans = 0; requests.clear(); droppedRequests = 0;
    const lines = [
      ...all.length || dropped || wire ? packLines(all, maxLineBytes, (part, parts, chunk, first) => `[database] timing ${JSON.stringify({ version: 1,
        scope: "transaction-helpers-and-provider-locks", windowMs, part, parts, bucketUpperBoundsMs: DATABASE_TIMING_BUCKETS_MS,
        series: chunk, droppedSpans: first ? dropped : 0, ...first && wire ? { wire } : {} })}`) : [],
      ...counted.length || uncounted ? packLines(counted, maxLineBytes, (part, parts, chunk, first) => `[http] requests ${JSON.stringify({ version: 1,
        windowMs, part, parts, series: chunk, droppedRequests: first ? uncounted : 0 })}`) : [],
    ];
    try { lines.forEach(entry => log(entry)); }
    catch { /* Telemetry cannot break a request or timer. */ }
  };
  const count = (request: RequestDatabaseTiming) => {
    if (request.status === "background") return;
    const status = statusClass(request.status), client = request.client ?? "other";
    const key = JSON.stringify([request.method, request.route, request.operation ?? null, client, status]);
    let value = requests.get(key);
    if (!value) {
      if (requests.size >= maxRequestSeries) { droppedRequests++; return; }
      value = { method: request.method, route: request.route, ...(request.operation ? { operation: request.operation } : {}),
        client, status, count: 0, transactions: 0 };
      requests.set(key, value);
    }
    value.count++;
    value.transactions += request.transactions ?? request.spans.filter(span => span.kind === "transaction").length;
  };
  /** Starts the window: a request, background work or the wire census's first count since the last flush. */
  const arm = () => { if (!timer) { started = performance.now(); timer = setTimeout(flush, intervalMs); timer.unref(); } };
  const observe = (request: RequestDatabaseTiming) => {
    arm();
    count(request);
    droppedSpans += request.droppedSpans;
    for (const span of request.spans) {
      const key = JSON.stringify([request.method, request.route, request.operation ?? null, request.client, span.kind, span.purpose]);
      let value = series.get(key);
      if (!value) {
        if (series.size >= maxSeries) { droppedSpans++; continue; }
        value = { method: request.method, route: request.route, ...(request.operation ? { operation: request.operation } : {}),
          client: request.client, kind: span.kind, purpose: span.purpose,
          count: 0, failed: 0, unknownOutcome: 0, sumMs: 0, maxMs: 0, buckets: DATABASE_TIMING_BUCKETS_MS.map(() => 0) };
        series.set(key, value);
      }
      value.count++; value.failed += Number(span.failed === true); value.unknownOutcome += Number(span.failed === null);
      value.sumMs += span.durationMs; value.maxMs = Math.max(value.maxMs, span.durationMs);
      const bucket = DATABASE_TIMING_BUCKETS_MS.findIndex(bound => bound === null || span.durationMs <= bound);
      value.buckets[bucket] = value.buckets[bucket]! + 1;
    }
  };
  return { observe, flush, arm };
}
