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
// entry here skips that reread until the entry ends, at most APP_ACCESS_SAFETY_MS after its read. The snapshot's
// inputs reach this process three ways, each of which ends the entry or the room's window:
// - the workspace, organization, membership, seat, user and entitlement rows: the 0300 triggers notify
//   zeros_cloud_v2_worker_session in every writing transaction (w:, o:, u: scopes, as authority-revision-cache.ts);
// - a session shortened in place: 0286's trigger on auth_sessions notifies zeros_security_stream_scope with its person;
// - a session or identity ended: every writer records a security event (session.revoked, account.revoked,
//   organization.access_revoked) whose trigger notifies zeros_security_event, which already bumps the relay's security
//   revision for every room; the relay serves an entry only while that broker also has delivery proof.
// It is served only while this subscription has delivery proof and its check finds each of those triggers; a load
// that overlapped an invalidation of its scopes is not kept. Clock-driven changes (a session's expiry, a Hold window,
// an entitlement's validity) end it at their next boundary, read in the same transaction. Refusals are never kept.

export type AppAccessCacheMode = WorkerSessionCacheMode;
/** The long safety reread: an entry ends this long after its read even if no notice arrives. */
export const APP_ACCESS_SAFETY_MS = 60_000;

/** The 0300 inputs of the live-access predicate the snapshot reads. auth_sessions and user_identities are its other
 * inputs; their changes arrive through security events and 0286 (above), which the trigger check also counts. */
export const APP_ACCESS_CACHE_INPUTS = {
  cloud_v2_workspaces: WORKER_SESSION_CACHE_INPUTS.cloud_v2_workspaces,
  organizations: WORKER_SESSION_CACHE_INPUTS.organizations,
  organization_members: WORKER_SESSION_CACHE_INPUTS.organization_members,
  organization_member_seat_periods: WORKER_SESSION_CACHE_INPUTS.organization_member_seat_periods,
  users: WORKER_SESSION_CACHE_INPUTS.users,
  account_entitlements: WORKER_SESSION_CACHE_INPUTS.account_entitlements,
  staff_pro_benefits: WORKER_SESSION_CACHE_INPUTS.staff_pro_benefits,
} as const satisfies Record<string, { columns: readonly string[] | "all"; insert: boolean }>;
export const APP_ACCESS_TRIGGER_TABLES: readonly string[] = Object.keys(APP_ACCESS_CACHE_INPUTS);
/** Each trigger outside 0300 that carries a session or identity change: name, function and table. */
export const APP_ACCESS_SESSION_TRIGGERS = [
  ["security_stream_session_shortened", "notify_security_stream_scope", "auth_sessions"],
  ["security_events_notify_after_insert", "notify_security_event", "security_events"],
  ["cloud_v2_security_access", "revoke_cloud_v2_security_access", "security_events"],
] as const;
const APP_ACCESS_TRIGGER_CHECK = sql`SELECT (${workerSessionTriggerCheck(APP_ACCESS_TRIGGER_TABLES)}) + (SELECT count(*)::int
  FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
  WHERE t.tgenabled IN ('O','A') AND (t.tgtype & 1)=1 AND c.relnamespace='public'::regnamespace
    AND (t.tgname, p.proname, c.relname) IN (('security_stream_session_shortened','notify_security_stream_scope','auth_sessions'),
      ('security_events_notify_after_insert','notify_security_event','security_events'),
      ('cloud_v2_security_access','revoke_cloud_v2_security_access','security_events')))`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A 0286 notice names the person whose session shortened or membership moved (anything else flushes); the rest are 0300's. */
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
