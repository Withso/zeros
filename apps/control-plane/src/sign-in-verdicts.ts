import { createHash } from "node:crypto";
import type pg from "pg";
import type { AuthedUser } from "./auth.js";
import { ExecutionAuthorizationCache, type ExecutionAuthorizationMode } from "./cloud/execution/authorization-cache.js";
import { postgresNotificationSubscription, type DeliveryProof } from "./postgres-notifications.js";
import { sql, SqlFragment } from "./sql-fragment.js";

// A verified WorkOS access token is already a short signed sign-in token (about five minutes). With AUTH_SIGN_IN_CACHE
// on, the database half of a request's sign-in check runs once per token per process instead of once per request:
// a successful check is kept in memory, keyed by the token's hash, until the token expires or SIGN_IN_VERDICT_MAX_AGE_MS
// passes, and only while this process's LISTEN session is proven to hear (deliveryProof). Every write that could change the verdict notifies
// `zeros_sign_in` in its own transaction (migration 0293), which drops that person's verdicts; a disconnect or an
// unrecognized payload drops all of them. Refusals are never kept. The signature, expiry and claims are still verified
// on every request.

export const SIGN_IN_HINT_CHANNEL = "zeros_sign_in";
export const SIGN_IN_VERDICT_MAX_AGE_MS = 300_000;

/** Every table the cached (exact-identity) sign-in check reads. A guard test (sign-in-verdicts.integration.test.ts)
 * measures the tables it reads and fails on any not listed here; each one carries a 0293 trigger. */
export const SIGN_IN_VERDICT_INPUTS = ["users", "user_identities", "auth_sessions", "workos_browser_sessions"] as const;

/** The 0293 triggers (migration 0293_sign_in_verdict_hints.sql) and the events each fires on (pg_trigger.tgtype bits:
 * 4 insert, 8 delete, 16 update). */
export const SIGN_IN_VERDICT_TRIGGERS = [
  ["users", "sign_in_verdict_account", 16], ["users", "sign_in_verdict_account_delete", 8],
  ["user_identities", "sign_in_verdict_identity", 28],
  ["auth_sessions", "sign_in_verdict_session", 16], ["auth_sessions", "sign_in_verdict_session_delete", 8],
  ["workos_browser_sessions", "sign_in_verdict_browser", 4], ["workos_browser_sessions", "sign_in_verdict_browser_update", 16],
] as const;
/** How many SIGN_IN_VERDICT_TRIGGERS are present, enabled, row-level, AFTER, on their table and events, and call the
 * 0293 function. Run once per proof window on the listener's shared beat. */
export const SIGN_IN_VERDICT_TRIGGER_CHECK = sql`SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
  JOIN pg_proc p ON p.oid=t.tgfoid
  WHERE p.proname='notify_sign_in_verdict' AND p.pronamespace='public'::regnamespace AND NOT t.tgisinternal
    AND t.tgenabled IN ('O','A') AND (t.tgtype & 1)=1 AND (t.tgtype & 66)=0 AND c.relnamespace='public'::regnamespace
    AND (c.relname::text, t.tgname::text, (t.tgtype & 28)::int) IN (VALUES ${SqlFragment.list(SIGN_IN_VERDICT_TRIGGERS.map(([table, name, events]) =>
      sql`(${SqlFragment.text(table, /^[a-z_]+$/)},${SqlFragment.text(name, /^[a-z_]+$/)},${SqlFragment.integer(events, 0, 28)})`))})`;

export type SignInVerdicts = ExecutionAuthorizationCache<AuthedUser>;

/** The cache key. The token itself is never kept or logged. */
export function signInVerdictKey(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/** `u:<user id>` drops that person's verdicts; anything else drops every verdict. */
export function signInHint(payload: string | undefined): { userId: string } | "flush" {
  const match = /^u:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(payload ?? "");
  return match ? { userId: match[1]! } : "flush";
}

export type SignInVerdictRuntime = { verdicts: SignInVerdicts; healthy: () => boolean; stop: () => Promise<void> };
const running = new WeakMap<pg.Pool, SignInVerdictRuntime>();

/** One cache and one subscription per listener pool, shared by the API middleware and the account stream. Undefined
 * when off: every request then runs the database check exactly as before. `proof`: the listener's deliveryProof query
 * pool; a deaf session then lapses within the proof window instead of serving a revoked sign-in until max age. Each
 * proof window also counts the 0293 triggers; until all are found, and whenever one is missing or the check fails,
 * nothing is kept (a write made without its trigger sends no hint). */
export function startSignInVerdicts(mode: ExecutionAuthorizationMode | undefined, listenerPool: pg.Pool,
  logger: Pick<Console, "log" | "error">, proof: DeliveryProof): SignInVerdictRuntime | undefined {
  if (!mode || mode === "off") return undefined;
  const existing = running.get(listenerPool);
  if (existing) return existing;
  /** Undefined until the first check, so its result is logged either way. */
  let triggers: boolean | undefined;
  // The listener is assigned below; healthy() is first called on a request, after both exist.
  const healthy = () => triggers === true && listener.healthy();
  const cache: SignInVerdicts = new ExecutionAuthorizationCache<AuthedUser>({ mode, healthy, maxAgeMs: SIGN_IN_VERDICT_MAX_AGE_MS });
  const checked = (complete: boolean, found?: unknown) => {
    if (complete === triggers) return;
    cache.flush();
    triggers = complete;
    if (complete) logger.log("[auth] sign-in-verdicts triggers verified");
    else logger.error(`[auth] sign-in-verdicts disabled: ${found === undefined ? "trigger check failed" :
      `${Number(found)} of ${SIGN_IN_VERDICT_TRIGGERS.length} sign-in triggers are present and enabled`}; every check reads`);
  };
  const listener = postgresNotificationSubscription(listenerPool, {
    channels: [SIGN_IN_HINT_CHANNEL],
    deliveryProof: { ...proof, check: { query: SIGN_IN_VERDICT_TRIGGER_CHECK,
      result: value => checked(value === SIGN_IN_VERDICT_TRIGGERS.length, value), failed: () => checked(false) } },
    // Proof arriving or lost: a hint may have been missed, so no verdict survives.
    onReady: () => cache.flush(),
    onDisconnect: () => cache.flush(),
    onNotification: notice => {
      const hint = signInHint(notice.payload);
      if (hint === "flush") cache.flush(); else cache.invalidate(hint);
    },
  });
  const report = setInterval(() => {
    const counters = { ...cache.counters };
    if (!Object.values(counters).some(Boolean)) return;
    for (const key of Object.keys(cache.counters) as (keyof typeof counters)[]) cache.counters[key] = 0;
    const mismatches = Object.fromEntries(cache.mismatchCodes);
    cache.mismatchCodes.clear();
    logger.log(`[auth] sign-in-verdicts ${JSON.stringify({ mode, entries: cache.size, triggers, ...counters, ...(counters.mismatches ? { mismatchCodes: mismatches } : {}) })}`);
  }, 60_000);
  report.unref();
  // The shared listener retries on its own; until it is proven and the triggers are checked, every check is live.
  void listener.start().catch(() => {});
  const handle: SignInVerdictRuntime = { verdicts: cache, healthy, stop: async () => { clearInterval(report); running.delete(listenerPool); cache.flush(); await listener.stop(); } };
  running.set(listenerPool, handle);
  return handle;
}
