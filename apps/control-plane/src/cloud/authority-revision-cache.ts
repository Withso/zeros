import { createHash } from "node:crypto";
import type pg from "pg";
import { withSystemTx } from "../db.js";
import type { CloudV2Store } from "./store.js";
import {
  type CachedWorkerSession, startVerdictCache, WORKER_SESSION_CACHE_INPUTS, WORKER_SESSION_CHANNEL, workerSessionBounds,
  type WorkerSessionCache, type WorkerSessionCacheMode, type WorkerSessionCacheRuntime, workerSessionTriggerCheck,
} from "./worker-session-cache.js";
import { sql } from "../sql-fragment.js";

// Proxy-token verdicts (CLOUD_V2_AUTHORITY_REVISION_CACHE=off|shadow|on, default off).
//
// A creator's (legacy) workspace sends every Codex model request through the proxy with a workspace proxy token, and
// each request re-reads that token's authority twice: before the vault read and again before the upstream send. An
// entry is one successful read (token, workspace, the creator's live access) and its clock bounds from one
// transaction. While it is fresh both checks are answered from memory, so a request costs its login read alone. The
// entry is keyed by the token's hash and depends on the workspace, its organization, and its creator and owner: the
// 0300 triggers, and 0305's on cloud_v2_tokens, notify zeros_cloud_v2_worker_session in every writing transaction,
// which drops it. It is served only while this process's subscription has delivery proof and its trigger check
// finds every one of those triggers, as worker-session-cache.ts; a load that overlapped an invalidation of its scopes
// is not kept. A clock-driven change (a Hold window, an entitlement's validity, the token's own expiry) ends it at its
// next boundary. Entries also end after WORKER_SESSION_MAX_AGE_MS. Refusals are never kept.
//
// Like the active path's cached re-checks (execution/authorization-cache.ts), a revocation takes effect at the first
// request after its notice arrives, not at its commit.
// That includes the second check before the upstream send: a request whose vault read spans a change that ends the
// token's authority (an activation, a revocation) may still start upstream if the notice has not arrived yet, which is
// milliseconds under delivery proof. Without proof nothing is served from memory and both checks read live.

export type AuthorityRevisionCacheMode = WorkerSessionCacheMode;

/** Every table the proxy token read and its bounds read touch, and the columns that can change their answer. The
 * guard tests measure the reads against this list and check each table's trigger. Only the token row is new here; the
 * rest are the 0300 worker-session inputs the same live-access predicate reads. The guard sees the tables read inside
 * cloud_organization_enabled, organization_member_on_hold and account_pro_active, but not their columns (a plan does
 * not show a SQL function's predicates): those come from the functions' definitions. */
export const AUTHORITY_REVISION_CACHE_INPUTS = {
  cloud_v2_tokens: { columns: ["workspace_id", "token_hash", "kind", "expires_at"], insert: false },
  cloud_v2_workspaces: WORKER_SESSION_CACHE_INPUTS.cloud_v2_workspaces,
  organizations: WORKER_SESSION_CACHE_INPUTS.organizations,
  organization_members: WORKER_SESSION_CACHE_INPUTS.organization_members,
  organization_plans: WORKER_SESSION_CACHE_INPUTS.organization_plans,
  organization_member_seat_periods: WORKER_SESSION_CACHE_INPUTS.organization_member_seat_periods,
  users: WORKER_SESSION_CACHE_INPUTS.users,
  account_entitlements: WORKER_SESSION_CACHE_INPUTS.account_entitlements,
  staff_pro_benefits: WORKER_SESSION_CACHE_INPUTS.staff_pro_benefits,
} as const satisfies Record<string, { columns: readonly string[] | "all"; insert: boolean }>;
/** The tables whose 0300 trigger the run-time check counts; cloud_v2_tokens carries its own (0305). */
export const AUTHORITY_REVISION_TRIGGER_TABLES: readonly string[] = Object.keys(AUTHORITY_REVISION_CACHE_INPUTS).filter(table => table !== "cloud_v2_tokens");
/** The 0300 triggers on AUTHORITY_REVISION_TRIGGER_TABLES plus cloud_v2_tokens' 0305 trigger: present, enabled,
 * row-level, AFTER UPDATE and DELETE, unconditional and without a column list. */
const AUTHORITY_REVISION_TRIGGER_CHECK = sql`SELECT (${workerSessionTriggerCheck(AUTHORITY_REVISION_TRIGGER_TABLES)}) + (SELECT count(*)::int
  FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
  WHERE t.tgname='zz_cloud_v2_proxy_token' AND p.proname='notify_cloud_v2_proxy_token' AND t.tgenabled IN ('O','A')
    AND (t.tgtype & 1)=1 AND (t.tgtype & 66)=0 AND (t.tgtype & 24)=24 AND t.tgqual IS NULL AND cardinality(t.tgattr::int2[])=0
    AND c.relnamespace='public'::regnamespace AND c.relname='cloud_v2_tokens')`;

/** What the proxy relies on from a verified token. */
export type ProxyTokenWorkspace = { id: string; organizationId: string; creatorUserId: string | null; accessEpoch: string; loginRevision: string };
type Store = Pick<CloudV2Store, "verifyProxyToken" | "verifyProxyTokenIn">;

/** The cache key: the token itself is never kept or logged. */
export function proxyTokenKey(token: string): string {
  return `proxy:${createHash("sha256").update(token).digest("base64url")}`;
}

const FIELDS = ["id", "organizationId", "creatorUserId", "accessEpoch", "loginRevision"] as const satisfies readonly (keyof ProxyTokenWorkspace)[];
/** Why a cached verdict differs from the live read, or null when it does not. Never includes the token. */
export function proxyTokenMismatch(cached: CachedWorkerSession, live: ProxyTokenWorkspace | null): string | null {
  if (!live) return "refused";
  const fields = FIELDS.filter(field => (cached[field] ?? null) !== (live[field] ?? null));
  return fields.length ? `fields:${fields.sort().join(",")}` : null;
}

/** verifyProxyToken, answered from `cache` when it holds a verdict (mode on) or compared with it (shadow). Without a
 * cache it is the store's own read. */
export function proxyTokenVerifier(pool: pg.Pool, store: Store, cache: WorkerSessionCache | undefined):
  { verifyProxyToken(token: string): Promise<ProxyTokenWorkspace | null> } {
  if (!cache) return { verifyProxyToken: token => store.verifyProxyToken(token) as Promise<ProxyTokenWorkspace | null> };
  return {
    async verifyProxyToken(token) {
      const key = proxyTokenKey(token);
      const cached = cache.peek(key, "*");
      if (cached && cache.mode === "on") return verdict(cached.session);
      const started = cache.begin();
      const read = await withSystemTx(pool, async tx => {
        const live = await store.verifyProxyTokenIn(tx, token);
        const bounds = live?.creatorUserId ? await workerSessionBounds(tx, { organizationId: live.organizationId, creatorUserId: live.creatorUserId }) : undefined;
        return live && { live, bounds };
      });
      const live = read ? verdict(read.live) : null;
      if (cached) {
        const reason = proxyTokenMismatch(cached.session, live);
        if (reason) { cache.mismatch(cached.session.id, reason); cache.drop(key); }
      }
      if (read?.bounds && live?.creatorUserId) {
        const remaining = Math.min(read.live.tokenRemainingMs, read.bounds.remainingMs ?? Infinity);
        cache.store(key, started, { session: { ...live, state: "running" }, known: "*", remainingMs: remaining,
          scopes: { workspaceId: live.id, organizationId: live.organizationId,
            userIds: [...new Set([live.creatorUserId, ...(read.bounds.ownerUserId ? [read.bounds.ownerUserId] : [])])] } });
      }
      return live;
    },
  };
}

function verdict(value: ProxyTokenWorkspace): ProxyTokenWorkspace {
  return { id: value.id, organizationId: value.organizationId, creatorUserId: value.creatorUserId, accessEpoch: value.accessEpoch,
    loginRevision: value.loginRevision };
}

/** One cache and one subscription per process; undefined when off, and the proxy reads every time as before. */
export function startAuthorityRevisionCache(mode: AuthorityRevisionCacheMode | undefined, listenerPool: pg.Pool, queryPool: pg.Pool,
  options: { logger?: Pick<Console, "log" | "error">; heartbeatMs?: number } = {}): WorkerSessionCacheRuntime | undefined {
  return startVerdictCache(mode, listenerPool, queryPool, { ...options, name: "authority-revision-cache", channels: [WORKER_SESSION_CHANNEL],
    tables: AUTHORITY_REVISION_TRIGGER_TABLES, subject: "proxy token authority", consequence: "every proxy request reads",
    check: { query: AUTHORITY_REVISION_TRIGGER_CHECK, expected: AUTHORITY_REVISION_TRIGGER_TABLES.length + 1 } });
}
