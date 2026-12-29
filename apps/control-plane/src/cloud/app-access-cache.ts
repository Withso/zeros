import type pg from "pg";
import { withSystemTx } from "../db.js";
import { SECURITY_STREAM_SCOPE_CHANNEL } from "../security-events.js";
import { sql } from "../sql-fragment.js";
import type { CloudV2AppAccessSnapshot, CloudV2Store } from "./store.js";
import {
  startVerdictCache, WORKER_SESSION_CACHE_INPUTS, WORKER_SESSION_CHANNEL, workerSessionBounds, workerSessionHint,
  type WorkerSessionCache, type WorkerSessionCacheEntry, type WorkerSessionCacheMode, type WorkerSessionCacheRuntime, type WorkerSessionScopes, workerSessionTriggerCheck,
} from "./worker-session-cache.js";

// App-room authority verdicts (CLOUD_V2_APP_ACCESS_CACHE=off|shadow|on, default off).
//
// A creator's (legacy) relay room re-reads its workspace authority and attached sessions (store.appAccessSnapshot)
// every LEGACY_AUTHORITY_WINDOW_MS while it carries traffic. With the cache on, a room whose last read is still an
// entry here skips that reread until the entry ends, at most APP_ACCESS_SAFETY_MS after its read. Every input of the
// read notifies this subscription in its writing transaction: the workspace, organization, membership, seat, user and
// entitlement rows through the 0300 triggers (w:, o:, u: on zeros_cloud_v2_worker_session); a session's or identity's
// status, owner or subject, and their deletes, through 0306, and a shortened session through 0286 (the person, on
// zeros_security_stream_scope). A security event also bumps the relay's own revision, which ends every room's window.
// It is served only while this subscription has delivery proof and its check finds each of those triggers; a load
// that overlapped an invalidation of its scopes is not kept. A deaf but connected listener is therefore bounded by the
// proof window (DELIVERY_PROOF_WINDOW_INTERVALS beats, 30 s), and every entry by APP_ACCESS_SAFETY_MS. Clock-driven changes (a session's
// expiry, a Hold window, an entitlement's validity) end it at their next boundary, read in the same transaction.
// Refusals are never kept.

export type AppAccessCacheMode = WorkerSessionCacheMode;
/** The long safety reread: an entry ends this long after its read even if no notice arrives. */
export const APP_ACCESS_SAFETY_MS = 60_000;

/** The 0300 inputs of the live-access predicate the snapshot reads. auth_sessions and user_identities are its other
 * inputs, covered by APP_ACCESS_SESSION_TRIGGERS. */
export const APP_ACCESS_CACHE_INPUTS = {
  cloud_v2_workspaces: WORKER_SESSION_CACHE_INPUTS.cloud_v2_workspaces,
  organizations: WORKER_SESSION_CACHE_INPUTS.organizations,
  organization_members: WORKER_SESSION_CACHE_INPUTS.organization_members,
  organization_plans: WORKER_SESSION_CACHE_INPUTS.organization_plans,
  organization_member_seat_periods: WORKER_SESSION_CACHE_INPUTS.organization_member_seat_periods,
  users: WORKER_SESSION_CACHE_INPUTS.users,
  account_entitlements: WORKER_SESSION_CACHE_INPUTS.account_entitlements,
  staff_pro_benefits: WORKER_SESSION_CACHE_INPUTS.staff_pro_benefits,
} as const satisfies Record<string, { columns: readonly string[] | "all"; insert: boolean }>;
export const APP_ACCESS_TRIGGER_TABLES: readonly string[] = Object.keys(APP_ACCESS_CACHE_INPUTS);
/** The session and identity triggers: name, function, table. 0306's are unconditional AFTER UPDATE and DELETE; 0286's
 * is AFTER UPDATE of the expiry, when it shortens. */
export const APP_ACCESS_SESSION_TRIGGERS = [
  ["zz_cloud_v2_app_access_session", "notify_cloud_v2_app_access_session", "auth_sessions"],
  ["zz_cloud_v2_app_access_session", "notify_cloud_v2_app_access_session", "user_identities"],
  ["security_stream_session_shortened", "notify_security_stream_scope", "auth_sessions"],
] as const;
/** Present, enabled, row-level and AFTER; 0306's also on UPDATE and DELETE, unconditional, without a column list. */
const APP_ACCESS_TRIGGER_CHECK = sql`SELECT (${workerSessionTriggerCheck(APP_ACCESS_TRIGGER_TABLES)}) + (SELECT count(*)::int
  FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
  WHERE t.tgenabled IN ('O','A') AND (t.tgtype & 1)=1 AND (t.tgtype & 66)=0 AND c.relnamespace='public'::regnamespace
    AND ((t.tgname='zz_cloud_v2_app_access_session' AND p.proname='notify_cloud_v2_app_access_session'
        AND c.relname IN ('auth_sessions','user_identities') AND (t.tgtype & 24)=24 AND t.tgqual IS NULL AND cardinality(t.tgattr::int2[])=0)
      OR (t.tgname='security_stream_session_shortened' AND p.proname='notify_security_stream_scope' AND c.relname='auth_sessions'
        AND (t.tgtype & 16)=16)))`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A 0286 or 0306 notice names the person whose session, identity or membership changed (anything else flushes); the rest are 0300's. */
export function appAccessHint(channel: string, payload: string | undefined): ReturnType<typeof workerSessionHint> {
  if (channel !== SECURITY_STREAM_SCOPE_CHANNEL) return workerSessionHint(channel, payload);
  return UUID.test(payload ?? "") ? { userId: payload! } : "flush";
}

export function appAccessKey(workspaceId: string): string { return `app:${workspaceId}`; }

/** What a cacheable read returns: the snapshot, the scopes it depends on and the time to its next clock boundary. */
export type AppAccessRead = { snapshot: CloudV2AppAccessSnapshot; scopes: WorkerSessionScopes; remainingMs: number | null };
export type AppAccess = {
  cache: WorkerSessionCache;
  /** The snapshot and its bounds in one transaction; null when the workspace refuses. */
  read(workspaceId: string, sessionIds: readonly string[]): Promise<AppAccessRead | null>;
};

export function appAccessReader(pool: pg.Pool, store: Pick<CloudV2Store, "appAccessSnapshotIn">, cache: WorkerSessionCache): AppAccess {
  return {
    cache,
    async read(workspaceId, sessionIds) {
      const started = Date.now();
      return withSystemTx(pool, async tx => {
        const live = await store.appAccessSnapshotIn(tx, workspaceId, sessionIds);
        if (!live) return null;
        const snapshot: CloudV2AppAccessSnapshot = { accessEpoch: live.accessEpoch, loginRevision: live.loginRevision, activeSessionIds: live.activeSessionIds,
          ...(live.sessionRemainingMs !== undefined ? { validUntil: started + live.sessionRemainingMs } : {}) };
        // No creator: nothing is kept (a creator's room is the only one that uses an entry).
        if (!live.creatorUserId) return { snapshot, scopes: { workspaceId, organizationId: live.organizationId, userIds: [] }, remainingMs: 0 };
        const bounds = await workerSessionBounds(tx, { organizationId: live.organizationId, creatorUserId: live.creatorUserId });
        const remaining = Math.min(bounds.remainingMs ?? Infinity, live.sessionRemainingMs ?? Infinity);
        return { snapshot, remainingMs: Number.isFinite(remaining) ? remaining : null,
          scopes: { workspaceId, organizationId: live.organizationId,
            userIds: [...new Set([live.creatorUserId, ...(bounds.ownerUserId ? [bounds.ownerUserId] : [])])] } };
      });
    },
  };
}

/** One cache and one subscription per process; undefined when off, and rooms reread every window as before. */
export function startAppAccessCache(mode: AppAccessCacheMode | undefined, listenerPool: pg.Pool, queryPool: pg.Pool,
  options: { logger?: Pick<Console, "log" | "error">; heartbeatMs?: number } = {}): WorkerSessionCacheRuntime | undefined {
  return startVerdictCache(mode, listenerPool, queryPool, { ...options, name: "app-access-cache",
    channels: [WORKER_SESSION_CHANNEL, SECURITY_STREAM_SCOPE_CHANNEL], hint: appAccessHint, maxAgeMs: APP_ACCESS_SAFETY_MS,
    tables: APP_ACCESS_TRIGGER_TABLES, subject: "app access", consequence: "every relay room rereads its window",
    check: { query: APP_ACCESS_TRIGGER_CHECK, expected: APP_ACCESS_TRIGGER_TABLES.length + APP_ACCESS_SESSION_TRIGGERS.length } });
}

/** Shadow mode: why the live reread differs from the verdict an entry would have served, or null. `sessions` were live
 * at the entry's read; only those this reread asked for again count. */
export function appAccessMismatch(entry: WorkerSessionCacheEntry, sessions: ReadonlySet<string> | undefined, requested: ReadonlySet<string>,
  live: CloudV2AppAccessSnapshot | null): string | null {
  if (!live) return "refused";
  const fields = [entry.session.accessEpoch !== live.accessEpoch && "accessEpoch",
    (entry.session.loginRevision ?? null) !== (live.loginRevision ?? null) && "loginRevision"].filter(Boolean);
  if (fields.length) return `fields:${fields.join(",")}`;
  const active = new Set(live.activeSessionIds);
  return [...sessions ?? []].some(id => requested.has(id) && !active.has(id)) ? "session" : null;
}
