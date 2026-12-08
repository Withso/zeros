import { createHash } from "node:crypto";
import type pg from "pg";
import type { AuthedUser, AuthenticatedIdentityInput } from "./auth.js";
import { ExecutionAuthorizationCache, type ExecutionAuthorizationMode } from "./cloud/execution/authorization-cache.js";
import { postgresNotificationSubscription, type DeliveryProof } from "./postgres-notifications.js";
import { SIGN_IN_HINT_CHANNEL, signInHint } from "./sign-in-verdicts.js";

// AUTH_SESSION_VERDICTS: a desktop renews its WorkOS access token about every four minutes, and each new token costs one
// database sign-in check (with its advisory locks) on every process it reaches. The check's result depends on the
// token's claims, not the token: with this on, a verified token whose claims other than its expiry equal an earlier
// token's reuses that check's verdict. The new token's signature, expiry and claims are still verified on every
// request; only the database half is skipped, for at most SESSION_VERDICT_MAX_AGE_MS from the check that produced it
// (no longer than one access token lives) and only while this process's LISTEN session is proven to hear
// (deliveryProof). Every write that could change the verdict notifies zeros_sign_in in its own transaction (0293:
// account status and revision, identities, a session's status or binding, browser bindings), which drops that person's
// verdicts. A lost proof, a disconnect or an unrecognized hint drops all of them. Refusals and deletion recovery are
// never kept. A skipped check also skips its bookkeeping (auth_sessions.last_token_expires_at and last_seen_at), which
// then lags by at most the same bound.

/** No longer than one WorkOS access token lives. */
export const SESSION_VERDICT_MAX_AGE_MS = 300_000;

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

export type SessionVerdicts = {
  readonly mode: ExecutionAuthorizationMode;
  /** The verdict for this verified identity: kept (on), or `live` (off, shadow, a miss, or a lapsed listener). */
  resolve(identity: AuthenticatedIdentityInput, live: () => Promise<AuthedUser>): Promise<AuthedUser>;
  readonly cache: ExecutionAuthorizationCache<AuthedUser>;
  readonly counters: { sessionMismatches: number; valueMismatches: number };
};

export function createSessionVerdicts(options: { mode: ExecutionAuthorizationMode; healthy: () => boolean;
  monotonic?: () => number; wall?: () => number }): SessionVerdicts {
  const cache = new ExecutionAuthorizationCache<AuthedUser>({ mode: options.mode, healthy: options.healthy, maxAgeMs: SESSION_VERDICT_MAX_AGE_MS,
    ...(options.monotonic ? { monotonic: options.monotonic } : {}), ...(options.wall ? { wall: options.wall } : {}) });
  const counters = { sessionMismatches: 0, valueMismatches: 0 };
  const load = (live: () => Promise<AuthedUser>) => async () => {
    const value = await live();
    return { value, scopes: { userIds: [value.id] }, expiresAt: Number.POSITIVE_INFINITY };
  };
  return {
    mode: options.mode, cache, counters,
    async resolve(identity, live) {
      const key = options.mode === "off" ? null : sessionVerdictKey(identity);
      if (!key) return live();
      if (options.mode === "shadow") {
        const kept = cache.peek(key), value = await cache.get(key, load(live));
        if (kept && !sameVerdict(kept, value)) {
          counters.valueMismatches += 1;
          cache.mismatchCodes.set("verdict_changed", (cache.mismatchCodes.get("verdict_changed") ?? 0) + 1);
        }
        return value;
      }
      const value = await cache.get(key, load(live));
      // The key already binds these; a kept verdict that disagrees with the verified token is never served.
      if (value.identity.subject !== identity.providerSubject || value.authentication.sessionId !== identity.session!.id
        || value.authentication.clientKind !== identity.session!.clientKind) {
        counters.sessionMismatches += 1;
        cache.flush();
        return live();
      }
      return value;
    },
  };
}

export type SessionVerdictRuntime = { verdicts: SessionVerdicts; healthy: () => boolean; stop: () => Promise<void> };

/** Undefined when off. `proof` is required: without a proven LISTEN session nothing is kept. */
export function startSessionVerdicts(mode: ExecutionAuthorizationMode | undefined, listenerPool: pg.Pool, proof: DeliveryProof,
  logger: Pick<Console, "log"> = console): SessionVerdictRuntime | undefined {
  if (!mode || mode === "off") return undefined;
  // The listener is assigned below; healthy() is first called on a request, after both exist.
  const verdicts = createSessionVerdicts({ mode, healthy: () => listener.healthy() });
  const listener = postgresNotificationSubscription(listenerPool, {
    channels: [SIGN_IN_HINT_CHANNEL],
    deliveryProof: proof,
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
    logger.log(`[auth] session-verdicts ${JSON.stringify({ mode, entries: verdicts.cache.size, ...counters,
      ...(Object.keys(codes).length ? { mismatchCodes: codes } : {}) })}`);
  }, 60_000);
  report.unref();
  // The listener retries on its own; until it is proven every check is live.
  void listener.start().catch(() => {});
  return { verdicts, healthy: () => listener.healthy(),
    stop: async () => { clearInterval(report); verdicts.cache.flush(); await listener.stop(); } };
}
