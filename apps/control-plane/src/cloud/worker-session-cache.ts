import { createHash } from "node:crypto";
import type pg from "pg";
import type { Tx } from "../db.js";
import { DELIVERY_PROOF_INTERVAL_MS, postgresNotificationSubscription } from "../postgres-notifications.js";
import { sql, SqlFragment } from "../sql-fragment.js";
import { CLOUD_ENVIRONMENT_RELOAD_CHANNEL } from "./environment-store.js";
import type { CloudV2WorkerSession } from "./store.js";

// Worker session verdicts (CLOUD_V2_WORKER_SESSION_CACHE=off|shadow|on, default off).
//
// An entry is a successful worker session read (token hash, boot, live access) together with an environment-reload
// read that found nothing for one `known` set, both from one transaction. While it is fresh, environment-reload
// answers that poll with no update and no transaction. It is served only while this process's LISTEN session for
// WORKER_SESSION_CACHE_CHANNELS has been healthy since the entry's load started: ready and disconnect both flush, and a
// load that overlapped a flush or an invalidation of its scopes is not kept. Every write to an input notifies in its
// own transaction (migration 0300; environment saves also notify the reload channel), so revocation takes effect at
// the first poll after that commit's notification arrives. A clock-driven change (a Hold window, an entitlement's
// validity) ends the entry at its next boundary, read in the same transaction. Entries also end after MAX_AGE_MS.
// Refusals and reads that found updates are never kept. Write routes keep their own in-transaction session read.

export type WorkerSessionCacheMode = "off" | "shadow" | "on";
export const WORKER_SESSION_CHANNEL = "zeros_cloud_v2_worker_session";
export const WORKER_SESSION_CACHE_CHANNELS = [WORKER_SESSION_CHANNEL, CLOUD_ENVIRONMENT_RELOAD_CHANNEL] as const;
export const WORKER_SESSION_MAX_AGE_MS = 300_000;
const MAX_ENTRIES = 4_096;
// A load slower than this stores nothing, so per-scope sequences can be pruned after it.
const MAX_LOAD_MS = 30_000;
const MAX_MOVED = 100_000;

/** Every table the cached reads touch (the session statement, the reload read and the boundary read), the columns that
 * can change their answer, and whether a new row can. The guard test measures the tables and columns the reads use and
 * checks each table's 0300 trigger against this list. `cloud_environment_versions` is only LEFT JOINed for material:
 * it never decides whether a pin is returned, so it carries no trigger. */
export const WORKER_SESSION_CACHE_INPUTS = {
  cloud_v2_workspaces: { columns: ["id", "worker_token_hash", "worker_boot_id", "state", "execution_mode", "access_epoch", "login_revision",
    "org_id", "creator_user_id", "archived_at", "execution_transition_id", "bot_parent"], insert: false },
  cloud_workspace_environment_current_pins: { columns: "all", insert: true },
  cloud_v2_github_sources: { columns: ["workspace_id", "source_repository", "repository_id"], insert: true },
  organizations: { columns: ["id", "deleted_at", "cloud_workspaces_allowed", "is_personal", "created_by"], insert: false },
  organization_members: { columns: ["org_id", "user_id", "role", "created_at"], insert: true },
  organization_plans: { columns: ["org_id", "plan", "valid_from", "valid_until"], insert: true },
  organization_member_seat_periods: { columns: ["org_id", "user_id", "hold_periods"], insert: true },
  users: { columns: ["id", "auth_status", "deleted_at", "staff_role"], insert: false },
  account_entitlements: { columns: ["user_id", "plan", "cloud_workspaces_allowed", "status", "valid_from", "valid_until"], insert: true },
  staff_pro_benefits: { columns: ["user_id", "revoked_at"], insert: true },
  cloud_environment_versions: { columns: [], insert: false },
} as const satisfies Record<string, { columns: readonly string[] | "all"; insert: boolean }>;

/** The session fields a cached poll relies on. */
export type CachedWorkerSession = Pick<CloudV2WorkerSession, "id" | "organizationId" | "creatorUserId" | "state" | "executionMode" |
  "accessEpoch" | "loginRevision" | "executionTransitionId">;
export type WorkerSessionScopes = { workspaceId: string; organizationId: string; userIds: readonly string[] };
/** `known` is a knownDigest, or "*" for an active workspace, whose reload never reads pins. `expiresAt` is monotonic. */
type Entry = { session: CachedWorkerSession; known: string; scopes: WorkerSessionScopes; expiresAt: number; loadedAt: number };
export type WorkerSessionCacheEntry = Readonly<Entry>;
type Counters = { hits: number; loads: number; stale: number; invalidations: number; flushes: number; bypasses: number; mismatches: number;
  /** Proof beats heard by this process; trigger checks run and failed (once per proof window). */
  heartbeatsSeen: number; triggerChecks: number; triggerCheckFailures: number };

/** The cache key: the token itself is never kept or logged. */
export function workerSessionKey(token: string, bootId: string): string {
  return `${createHash("sha256").update(token).digest("base64url")}:${bootId.toLowerCase()}`;
}
/** A worker's `known` update ids, order-insensitive. */
export function knownDigest(known: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([...new Set(known.map(value => value.toLowerCase()))].sort())).digest("base64url");
}
const CACHED_FIELDS = ["id", "organizationId", "creatorUserId", "state", "executionMode", "accessEpoch", "loginRevision",
  "executionTransitionId"] as const satisfies readonly (keyof CachedWorkerSession)[];
export function cachedWorkerSession(session: CloudV2WorkerSession): CachedWorkerSession {
  return { id: session.id, organizationId: session.organizationId, creatorUserId: session.creatorUserId, state: session.state,
    accessEpoch: session.accessEpoch, loginRevision: session.loginRevision,
    ...(session.executionMode ? { executionMode: session.executionMode } : {}),
    ...(session.executionTransitionId ? { executionTransitionId: session.executionTransitionId } : {}) };
}

/** Why a cached verdict differs from the live read, or null when it does not. Never includes the token. */
export function workerSessionMismatch(cached: CachedWorkerSession, live: CloudV2WorkerSession | null, liveUpdates: number): string | null {
  if (!live) return "refused";
  const fields = CACHED_FIELDS.filter(field => (cached[field] ?? null) !== (live[field] ?? null));
  if (fields.length) return `fields:${fields.sort().join(",")}`;
  return liveUpdates ? "updates" : null;
}

/** `w:`, `o:` or `u:` and an id; a bare id on the reload channel is a workspace; `h:` a process's delivery heartbeat.
 * Anything else (including the triggers' bare `flush`) flushes. */
export function workerSessionHint(channel: string, payload: string | undefined):
  Partial<Record<"workspaceId" | "organizationId" | "userId", string>> | { heartbeat: string } | "flush" {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  if (channel === CLOUD_ENVIRONMENT_RELOAD_CHANNEL) return uuid.test(payload ?? "") ? { workspaceId: payload! } : "flush";
  if (channel !== WORKER_SESSION_CHANNEL) return "flush";
  const heartbeat = /^h:([0-9a-f-]{36})$/.exec(payload ?? "");
  if (heartbeat && uuid.test(heartbeat[1]!)) return { heartbeat: heartbeat[1]! };
  const match = /^([wou]):(.+)$/.exec(payload ?? "");
  if (!match || !uuid.test(match[2]!)) return "flush";
  return match[1] === "w" ? { workspaceId: match[2]! } : match[1] === "o" ? { organizationId: match[2]! } : { userId: match[2]! };
}

export class WorkerSessionCache {
  private readonly entries = new Map<string, Entry>();
  /** Scope key (w:, o:, u:) to the entries that depend on it, so a notice touches only its own matches. */
  private readonly byScope = new Map<string, Set<string>>();
  /** Scopes invalidated in the last MAX_LOAD_MS, oldest first (a re-invalidated scope moves to the end). */
  private readonly moved = new Map<string, { sequence: number; at: number }>();
  private sequence = 0;
  private flushedAt = 0;
  readonly counters: Counters = { hits: 0, loads: 0, stale: 0, invalidations: 0, flushes: 0, bypasses: 0, mismatches: 0,
    heartbeatsSeen: 0, triggerChecks: 0, triggerCheckFailures: 0 };
  /** Shadow mode: mismatches by reason, for the census. */
  readonly mismatchReasons = new Map<string, number>();

  constructor(private readonly options: {
    mode: Exclude<WorkerSessionCacheMode, "off">;
    healthy: () => boolean;
    maxAgeMs?: number;
    maxEntries?: number;
    /** Monotonic ms for ages (performance.now()). */
    monotonic?: () => number;
    log?: (line: string) => void;
    /** The census name in log lines; defaults to worker-session-cache. */
    name?: string;
  }) {}

  get mode() { return this.options.mode; }
  get size() { return this.entries.size; }
  /** This process has delivery proof: see startWorkerSessionCache. */
  healthy(): boolean { return this.options.healthy(); }

  /** A fresh entry for this key and `known` set, or undefined. A served entry must be re-checked with `still` before
   * an answer that relied on it across a wait. */
  peek(key: string, known: string): Entry | undefined {
    if (!this.options.healthy()) {
      this.counters.bypasses += 1;
      if (this.entries.size) this.flush();
      return undefined;
    }
    const entry = this.fresh(key);
    if (!entry || (entry.known !== "*" && entry.known !== known)) return undefined;
    this.counters.hits += 1;
    return entry;
  }

  /** The entry served by `peek` is still the current one: nothing invalidated or flushed it, and it has not aged out. */
  still(key: string, entry: Entry): boolean {
    return this.options.healthy() && this.fresh(key) === entry;
  }

  /** Marks the start of a load: pass the result to `store`. */
  begin(): { sequence: number; startedAt: number } {
    this.counters.loads += 1;
    return { sequence: this.sequence, startedAt: this.monotonic() };
  }

  /** Keeps a quiet read loaded since `started`, unless anything that could change it moved meanwhile. `remainingMs` is
   * the time from the read's own database clock to its next clock boundary (null: none); measured from the load's
   * start, it ends the entry no later than that boundary whatever the skew between the two clocks. */
  store(key: string, started: { sequence: number; startedAt: number }, value: { session: CachedWorkerSession; known: string;
    scopes: WorkerSessionScopes; remainingMs: number | null }): WorkerSessionCacheEntry | undefined {
    const now = this.monotonic();
    const expiresAt = started.startedAt + Math.min(value.remainingMs ?? Infinity, this.options.maxAgeMs ?? WORKER_SESSION_MAX_AGE_MS);
    if (!Number.isFinite(expiresAt) || !this.options.healthy() || now - started.startedAt >= MAX_LOAD_MS || this.flushedAt > started.sequence ||
        scopeKeys(value.scopes).some(scope => (this.moved.get(scope)?.sequence ?? 0) > started.sequence) || now >= expiresAt) {
      this.counters.stale += 1;
      return undefined;
    }
    this.remove(key);
    const entry = { session: value.session, known: value.known, scopes: value.scopes, expiresAt, loadedAt: started.startedAt };
    this.entries.set(key, entry);
    for (const scope of scopeKeys(value.scopes)) {
      const keys = this.byScope.get(scope) ?? new Set<string>();
      keys.add(key); this.byScope.set(scope, keys);
    }
    // Oldest first: entries are kept in load order.
    while (this.entries.size > (this.options.maxEntries ?? MAX_ENTRIES)) this.remove(this.entries.keys().next().value!);
    return this.entries.get(key);
  }

  /** Shadow mode: the live read disagreed with a cached verdict. */
  mismatch(workspaceId: string, reason: string): void {
    this.counters.mismatches += 1;
    this.mismatchReasons.set(reason, (this.mismatchReasons.get(reason) ?? 0) + 1);
    this.options.log?.(`[cloud-v2] ${this.options.name ?? "worker-session-cache"} mismatch ${JSON.stringify({ workspaceId, reason })}`);
  }

  drop(key: string): void { this.remove(key); }

  invalidate(scope: Partial<Record<"workspaceId" | "organizationId" | "userId", string>>): void {
    const now = this.monotonic();
    const keys = [scope.workspaceId && `w:${scope.workspaceId}`, scope.organizationId && `o:${scope.organizationId}`, scope.userId && `u:${scope.userId}`]
      .filter((value): value is string => Boolean(value));
    if (!keys.length) return this.flush();
    this.sequence += 1;
    this.counters.invalidations += 1;
    for (const key of keys) {
      this.moved.delete(key);
      this.moved.set(key, { sequence: this.sequence, at: now });
      for (const entry of [...this.byScope.get(key) ?? []]) this.remove(entry);
    }
    // A load older than MAX_LOAD_MS stores nothing, so older marks can go; past the cap, a flush is the safe bound.
    for (const [key, value] of this.moved) { if (now - value.at <= MAX_LOAD_MS) break; this.moved.delete(key); }
    if (this.moved.size > MAX_MOVED) this.flush();
  }

  flush(): void {
    this.sequence += 1;
    this.flushedAt = this.sequence;
    this.counters.flushes += 1;
    this.entries.clear();
    this.byScope.clear();
    this.moved.clear();
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    for (const scope of scopeKeys(entry.scopes)) {
      const keys = this.byScope.get(scope);
      if (!keys) continue;
      keys.delete(key);
      if (!keys.size) this.byScope.delete(scope);
    }
  }

  private fresh(key: string): Entry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.monotonic() >= entry.expiresAt) {
      this.remove(key);
      return undefined;
    }
    return entry;
  }

  private monotonic() { return this.options.monotonic?.() ?? performance.now(); }
}

function scopeKeys(scopes: WorkerSessionScopes): string[] {
  return [`w:${scopes.workspaceId}`, `o:${scopes.organizationId}`, ...scopes.userIds.map(id => `u:${id}`)];
}

/** Read in the session's transaction: the organization owner (whose Pro decides a Personal organization's access) and
 * the time from this transaction's clock to the next instant a clock-driven input of the session read can flip: a Hold
 * window of the creator's seat, or an organization plan or account entitlement starting or ending. */
export async function workerSessionBounds(tx: Tx, session: Pick<CloudV2WorkerSession, "organizationId" | "creatorUserId">):
  Promise<{ ownerUserId: string | null; remainingMs: number | null }> {
  const row = (await tx.query<{ owner_user_id: string | null; remaining_ms: number | null }>(
    `SELECT o.created_by::text AS owner_user_id, (SELECT extract(epoch FROM min(b) - now()) * 1000 FROM (
        SELECT lower(r) AS b FROM organization_member_seat_periods p, unnest(p.hold_periods) r WHERE p.org_id=o.id AND p.user_id=$2
        UNION ALL SELECT upper(r) FROM organization_member_seat_periods p, unnest(p.hold_periods) r WHERE p.org_id=o.id AND p.user_id=$2
        UNION ALL SELECT organization_plan_next_boundary(o.id)
        UNION ALL SELECT e.valid_from FROM account_entitlements e WHERE e.user_id IN ($2, o.created_by)
        UNION ALL SELECT e.valid_until FROM account_entitlements e WHERE e.user_id IN ($2, o.created_by)) bounds
      WHERE b > now())::float8 AS remaining_ms
     FROM organizations o WHERE o.id=$1`, [session.organizationId, session.creatorUserId])).rows[0];
  // No organization row: the session read itself would have refused; keep nothing.
  return row ? { ownerUserId: row.owner_user_id, remainingMs: row.remaining_ms } : { ownerUserId: null, remainingMs: 0 };
}

export const WORKER_SESSION_HEARTBEAT_MS = DELIVERY_PROOF_INTERVAL_MS;
/** The tables whose 0300 trigger the heartbeat checks before the cache may serve anything. */
export const WORKER_SESSION_TRIGGER_TABLES: readonly string[] = Object.entries(WORKER_SESSION_CACHE_INPUTS)
  .filter(([, input]) => input.columns === "all" || input.columns.length).map(([table]) => table);
/** Present, enabled, row-level, AFTER, unconditional and without a column list, on each table: a count of tables. */
export function workerSessionTriggerCheck(tables: readonly string[]): SqlFragment {
  return sql`SELECT count(DISTINCT c.relname)::int FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
  JOIN pg_proc p ON p.oid=t.tgfoid
  WHERE t.tgname='zz_cloud_v2_worker_session' AND p.proname='notify_cloud_v2_worker_session' AND t.tgenabled IN ('O','A')
    AND (t.tgtype & 1)=1 AND (t.tgtype & 66)=0 AND t.tgqual IS NULL AND cardinality(t.tgattr::int2[])=0
    AND c.relnamespace='public'::regnamespace
    AND c.relname IN (${SqlFragment.list(tables.map(table => SqlFragment.text(table, /^[a-z_][a-z0-9_]*$/)))})`;
}

export type WorkerSessionCacheRuntime = { cache: WorkerSessionCache; stop: () => Promise<void> };

/** One cache and one LISTEN subscription per process. Undefined when off: environment-reload runs exactly as before.
 * The cache serves only while the subscription is healthy, which its deliveryProof makes mean that this process's
 * listener heard its own beat within the proof window, and the last trigger check found every 0300 trigger present,
 * enabled and row-level; otherwise every poll reads. Both ride on the listener's shared beat, not one of their own:
 * per process, a beat every 10 s and this check once per 30 s window, about 8 transactions a minute, in the census. */
export function startWorkerSessionCache(mode: WorkerSessionCacheMode | undefined, listenerPool: pg.Pool, queryPool: pg.Pool,
  options: { logger?: Pick<Console, "log" | "error">; heartbeatMs?: number } = {}): WorkerSessionCacheRuntime | undefined {
  return startVerdictCache(mode, listenerPool, queryPool, { ...options, name: "worker-session-cache", channels: WORKER_SESSION_CACHE_CHANNELS,
    tables: WORKER_SESSION_TRIGGER_TABLES, subject: "worker session", consequence: "every environment-reload poll reads" });
}

/** A verdict cache on its own LISTEN subscription to the 0300 notices, served only while that subscription has delivery
 * proof and the trigger check finds `tables` covered. Each cache is a subscription on the process's shared listener: it
 * adds its own trigger check (one statement per proof window) but no beat. */
export function startVerdictCache(mode: WorkerSessionCacheMode | undefined, listenerPool: pg.Pool, queryPool: pg.Pool,
  options: { logger?: Pick<Console, "log" | "error">; heartbeatMs?: number; name: string; channels: readonly string[];
    tables: readonly string[]; subject: string; consequence: string;
    /** A check that counts more triggers than the 0300 ones on `tables`, and the count it must reach. */
    check?: { query: SqlFragment; expected: number };
    /** Reads a notice on `channels`; defaults to workerSessionHint. */
    hint?: typeof workerSessionHint;
    /** Longest life of an entry; defaults to WORKER_SESSION_MAX_AGE_MS. */
    maxAgeMs?: number }): WorkerSessionCacheRuntime | undefined {
  if (!mode || mode === "off") return undefined;
  const logger = options.logger ?? console, heartbeatMs = options.heartbeatMs ?? WORKER_SESSION_HEARTBEAT_MS, name = options.name;
  const check = options.check ?? { query: workerSessionTriggerCheck(options.tables), expected: options.tables.length };
  let triggers = false;
  const cache = new WorkerSessionCache({ mode, name, healthy: () => listener.healthy() && triggers, log: line => logger.log(line),
    ...(options.maxAgeMs ? { maxAgeMs: options.maxAgeMs } : {}) });
  const hint = options.hint ?? workerSessionHint;
  const checked = (value: unknown) => {
    cache.counters.triggerChecks += 1;
    const complete = value === check.expected;
    if (complete === triggers) return;
    // Either way, nothing loaded before now may be kept: a write made while a trigger was missing sent no notice, so a
    // load that started before the check turned true could still be stored afterwards.
    cache.flush();
    if (!complete) {
      logger.error(`[cloud-v2] ${name} disabled: ${Number(value)} of ${check.expected} ${options.subject} ` +
        `triggers are present, enabled and row-level; ${options.consequence}`);
    } else logger.log(`[cloud-v2] ${name} triggers verified`);
    triggers = complete;
  };
  const listener = postgresNotificationSubscription(listenerPool, {
    channels: options.channels,
    deliveryProof: { pool: queryPool, intervalMs: heartbeatMs,
      heard: () => { cache.counters.heartbeatsSeen += 1; },
      check: { query: check.query, result: checked, failed: () => { cache.counters.triggerCheckFailures += 1; } } },
    // Proof arriving (at connect or after a lapse) or lost: notices may have been missed, so nothing cached survives.
    onReady: () => cache.flush(),
    onDisconnect: () => cache.flush(),
    onNotification: notice => {
      const scope = hint(notice.channel, notice.payload);
      if (scope === "flush") return cache.flush();
      // An N-1 process's own heartbeat on this channel; proof now travels on the listener pool's beat.
      if ("heartbeat" in scope) return;
      cache.invalidate(scope);
    },
  });
  const report = setInterval(() => {
    const counters = { ...cache.counters };
    if (!Object.values(counters).some(Boolean)) return;
    for (const key of Object.keys(cache.counters) as (keyof typeof counters)[]) cache.counters[key] = 0;
    const reasons = Object.fromEntries(cache.mismatchReasons);
    cache.mismatchReasons.clear();
    logger.log(`[cloud-v2] ${name} ${JSON.stringify({ mode, entries: cache.size, healthy: cache.healthy(), triggers, ...counters,
      ...(counters.mismatches ? { mismatchReasons: reasons } : {}) })}`);
  }, 60_000);
  report.unref();
  // The shared listener retries on its own; until it is proven and the triggers are checked, every read goes to the database.
  void listener.start().catch(() => {});
  return { cache, stop: async () => { clearInterval(report); cache.flush(); await listener.stop(); } };
}
