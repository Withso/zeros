import { createHash } from "node:crypto";
import type pg from "pg";
import type { AuthedUser, AuthenticatedIdentityInput } from "./auth.js";
import { ExecutionAuthorizationCache, type ExecutionAuthorizationMode } from "./cloud/execution/authorization-cache.js";
import { postgresNotificationSubscription, type DeliveryProof } from "./postgres-notifications.js";
import { SIGN_IN_HINT_CHANNEL, signInHint } from "./sign-in-verdicts.js";
import { sql, SqlFragment } from "./sql-fragment.js";

// AUTH_SESSION_VERDICTS: a desktop renews its WorkOS access token about every four minutes, and each new token costs one
// database sign-in check (with its advisory locks) on every process it reaches. The check's result depends on the
// token's claims, not the token: with this on, a verified token whose claims other than its expiry equal an earlier
// token's reuses that check's verdict. Every request still verifies its own token's signature, expiry and claims; only
// the database half is skipped. A verdict is served until `until`: the check's start plus the checked token's lifetime
// (exp - iat), never more than SESSION_VERDICT_MAX_AGE_MS. No cache that stores it, AUTH_SIGN_IN_CACHE's per-token entry
// included, may serve it later. It is served only while this process's LISTEN session is proven to hear (deliveryProof)
// and the proof window's trigger check finds every 0293 trigger present and enabled. Each write that could change the
// verdict notifies zeros_sign_in in its own transaction (0293: account status and revision, identities, a session's
// status or binding, browser bindings), which drops that person's verdicts. A lost proof, a disconnect, a failed or
// incomplete trigger check, or an unrecognized hint drops all of them. Refusals and deletion recovery are never kept.
// A skipped check also skips its bookkeeping (auth_sessions.last_token_expires_at and last_seen_at), which then lags by
// at most the same bound.

/** Never longer than one WorkOS access token lives. */
export const SESSION_VERDICT_MAX_AGE_MS = 300_000;

/** The 0293 triggers (migration 0293_sign_in_verdict_hints.sql) and the events each fires on (pg_trigger.tgtype bits:
 * 4 insert, 8 delete, 16 update). */
export const SESSION_VERDICT_TRIGGERS = [
  ["users", "sign_in_verdict_account", 16], ["users", "sign_in_verdict_account_delete", 8],
  ["user_identities", "sign_in_verdict_identity", 28],
  ["auth_sessions", "sign_in_verdict_session", 16], ["auth_sessions", "sign_in_verdict_session_delete", 8],
  ["workos_browser_sessions", "sign_in_verdict_browser", 4], ["workos_browser_sessions", "sign_in_verdict_browser_update", 16],
] as const;
/** How many SESSION_VERDICT_TRIGGERS are present, enabled, row-level, AFTER, on their table and events, and call the
 * 0293 function. */
export const SESSION_VERDICT_TRIGGER_CHECK = sql`SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
  JOIN pg_proc p ON p.oid=t.tgfoid
  WHERE p.proname='notify_sign_in_verdict' AND p.pronamespace='public'::regnamespace AND NOT t.tgisinternal
    AND t.tgenabled IN ('O','A') AND (t.tgtype & 1)=1 AND (t.tgtype & 66)=0 AND c.relnamespace='public'::regnamespace
    AND (c.relname::text, t.tgname::text, (t.tgtype & 28)::int) IN (VALUES ${SqlFragment.list(SESSION_VERDICT_TRIGGERS.map(([table, name, events]) =>
      sql`(${SqlFragment.text(table, /^[a-z_]+$/)},${SqlFragment.text(name, /^[a-z_]+$/)},${SqlFragment.integer(events, 0, 28)})`))})`;

/** The cache key: a hash of every claim the database check reads except the expiry. It holds no token material. */
export function sessionVerdictKey(identity: AuthenticatedIdentityInput): string | null {
  const session = identity.session;
  if (!session?.id) return null;
  return createHash("sha256").update(JSON.stringify(["session-verdict-v1", identity.provider, identity.providerSubject, session.id,
    session.clientKind, session.authTime, identity.email, identity.displayName, identity.avatarUrl ?? null])).digest("base64url");
}

/** The fields a cached verdict must agree on with the live check (shadow mode counts any difference). */
function sameVerdict(a: AuthedUser, b: AuthedUser): boolean {
  return a.id === b.id && a.identity.provider === b.identity.provider && a.identity.subject === b.identity.subject && a.email === b.email
    && a.displayName === b.displayName && a.avatarUrl === b.avatarUrl && a.staffRole === b.staffRole && a.accountRevision === b.accountRevision
    && a.accountStatus === b.accountStatus && a.authentication.sessionId === b.authentication.sessionId
    && a.authentication.clientKind === b.authentication.clientKind;
}

/** A verdict, and the wall ms after which nothing may serve it: its check's start plus the cap. */
export type SessionVerdict = { user: AuthedUser; until: number };

export type SessionVerdicts = {
  readonly mode: ExecutionAuthorizationMode;
  /** The verdict for this verified identity: kept (on), or `live` (off, shadow, a miss, or a lapsed listener).
   * `lifetimeMs`: the verified token's exp - iat, which caps the verdict below SESSION_VERDICT_MAX_AGE_MS. */
  resolve(identity: AuthenticatedIdentityInput, live: () => Promise<AuthedUser>, lifetimeMs: number): Promise<SessionVerdict>;
  readonly cache: ExecutionAuthorizationCache<SessionVerdict>;
  readonly counters: { sessionMismatches: number; valueMismatches: number };
};

export function createSessionVerdicts(options: { mode: ExecutionAuthorizationMode; healthy: () => boolean;
  monotonic?: () => number; wall?: () => number }): SessionVerdicts {
  const wall = options.wall ?? Date.now;
  const cache = new ExecutionAuthorizationCache<SessionVerdict>({ mode: options.mode, healthy: options.healthy, maxAgeMs: SESSION_VERDICT_MAX_AGE_MS,
    ...(options.monotonic ? { monotonic: options.monotonic } : {}), wall });
  const counters = { sessionMismatches: 0, valueMismatches: 0 };
  const check = async (live: () => Promise<AuthedUser>, lifetimeMs: number): Promise<SessionVerdict> => {
    const started = wall();
    return { user: await live(), until: started + Math.max(0, Math.min(SESSION_VERDICT_MAX_AGE_MS, lifetimeMs)) };
  };
  const load = (live: () => Promise<AuthedUser>, lifetimeMs: number) => async () => {
    const value = await check(live, lifetimeMs);
    return { value, scopes: { userIds: [value.user.id] }, expiresAt: value.until };
  };
  return {
    mode: options.mode, cache, counters,
    async resolve(identity, live, lifetimeMs) {
      const key = options.mode === "off" ? null : sessionVerdictKey(identity);
      if (!key) return check(live, lifetimeMs);
      if (options.mode === "shadow") {
        const kept = cache.peek(key), value = await cache.get(key, load(live, lifetimeMs));
        if (kept && !sameVerdict(kept.user, value.user)) {
          counters.valueMismatches += 1;
          cache.mismatchCodes.set("verdict_changed", (cache.mismatchCodes.get("verdict_changed") ?? 0) + 1);
        }
        return value;
      }
      const value = await cache.get(key, load(live, lifetimeMs));
      // The key already binds these; a kept verdict that disagrees with the verified token is never served.
      if (value.user.identity.subject !== identity.providerSubject || value.user.authentication.sessionId !== identity.session!.id
        || value.user.authentication.clientKind !== identity.session!.clientKind) {
        counters.sessionMismatches += 1;
        cache.flush();
        return check(live, lifetimeMs);
      }
      return value;
    },
  };
}

export type SessionVerdictRuntime = { verdicts: SessionVerdicts; healthy: () => boolean; stop: () => Promise<void> };
const running = new WeakMap<pg.Pool, SessionVerdictRuntime>();

/** Undefined when off. One runtime per listener pool, shared by the API middleware and the account stream. `proof` is
 * required: without a proven LISTEN session and a complete trigger check nothing is kept. */
export function startSessionVerdicts(mode: ExecutionAuthorizationMode | undefined, listenerPool: pg.Pool, proof: DeliveryProof,
  logger: Pick<Console, "log" | "error"> = console): SessionVerdictRuntime | undefined {
  if (!mode || mode === "off") return undefined;
  const existing = running.get(listenerPool);
  if (existing) return existing;
  let triggers = false;
  // The listener is assigned below; healthy() is first called on a request, after both exist.
  const healthy = () => triggers && listener.healthy();
  const verdicts = createSessionVerdicts({ mode, healthy });
  const checked = (complete: boolean, found?: unknown) => {
    if (complete === triggers) return;
    // Either way nothing loaded before now is kept: a write made while a trigger was missing sent no hint.
    verdicts.cache.flush();
    triggers = complete;
    if (complete) logger.log("[auth] session-verdicts triggers verified");
    else logger.error(`[auth] session-verdicts disabled: ${found === undefined ? "trigger check failed" :
      `${Number(found)} of ${SESSION_VERDICT_TRIGGERS.length} sign-in triggers are present and enabled`}; every check reads`);
  };
  const listener = postgresNotificationSubscription(listenerPool, {
    channels: [SIGN_IN_HINT_CHANNEL],
    deliveryProof: { ...proof, check: { query: SESSION_VERDICT_TRIGGER_CHECK,
      result: value => checked(value === SESSION_VERDICT_TRIGGERS.length, value), failed: () => checked(false) } },
    // Proof arriving or lost: a hint may have been missed, so no verdict survives.
    onReady: () => verdicts.cache.flush(),
    onDisconnect: () => verdicts.cache.flush(),
    onNotification: notice => {
      const hint = signInHint(notice.payload);
      if (hint === "flush") verdicts.cache.flush(); else verdicts.cache.invalidate(hint);
    },
  });
  const report = setInterval(() => {
    const counters = { ...verdicts.cache.counters, ...verdicts.counters };
    if (!Object.values(counters).some(Boolean)) return;
    for (const key of Object.keys(verdicts.cache.counters) as (keyof typeof verdicts.cache.counters)[]) verdicts.cache.counters[key] = 0;
    verdicts.counters.sessionMismatches = 0; verdicts.counters.valueMismatches = 0;
    const codes = Object.fromEntries(verdicts.cache.mismatchCodes);
    verdicts.cache.mismatchCodes.clear();
    logger.log(`[auth] session-verdicts ${JSON.stringify({ mode, entries: verdicts.cache.size, triggers, ...counters,
      ...(Object.keys(codes).length ? { mismatchCodes: codes } : {}) })}`);
  }, 60_000);
  report.unref();
  // The listener retries on its own; until it is proven and the triggers are checked, every check is live.
  void listener.start().catch(() => {});
  const runtime: SessionVerdictRuntime = { verdicts, healthy,
    stop: async () => { running.delete(listenerPool); clearInterval(report); verdicts.cache.flush(); await listener.stop(); } };
  running.set(listenerPool, runtime);
  return runtime;
}
