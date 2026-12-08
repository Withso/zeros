import { createHash } from "node:crypto";
import type pg from "pg";
import type { AuthedUser } from "./auth.js";
import { ExecutionAuthorizationCache, type ExecutionAuthorizationMode } from "./cloud/execution/authorization-cache.js";
import { postgresNotificationSubscription, type DeliveryProof } from "./postgres-notifications.js";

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
 * pool; a deaf session then lapses within the proof window instead of serving a revoked sign-in until max age. */
export function startSignInVerdicts(mode: ExecutionAuthorizationMode | undefined, listenerPool: pg.Pool,
  logger: Pick<Console, "log"> = console, proof?: DeliveryProof): SignInVerdictRuntime | undefined {
  if (!mode || mode === "off") return undefined;
  const existing = running.get(listenerPool);
  if (existing) return existing;
  // The listener is assigned below; healthy() is first called on a request, after both exist.
  const cache: SignInVerdicts = new ExecutionAuthorizationCache<AuthedUser>({ mode, healthy: () => listener.healthy(),
    maxAgeMs: SIGN_IN_VERDICT_MAX_AGE_MS });
  const listener = postgresNotificationSubscription(listenerPool, {
    channels: [SIGN_IN_HINT_CHANNEL],
    ...(proof ? { deliveryProof: proof } : {}),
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
    logger.log(`[auth] sign-in-verdicts ${JSON.stringify({ mode, entries: cache.size, ...counters, ...(counters.mismatches ? { mismatchCodes: mismatches } : {}) })}`);
  }, 60_000);
  report.unref();
  // The shared listener retries on its own; until it is ready every check is live.
  void listener.start().catch(() => {});
  const handle: SignInVerdictRuntime = { verdicts: cache, healthy: () => listener.healthy(), stop: async () => { clearInterval(report); running.delete(listenerPool); cache.flush(); await listener.stop(); } };
  running.set(listenerPool, handle);
  return handle;
}
