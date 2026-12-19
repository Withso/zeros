import { createLocalJWKSet, createRemoteJWKSet, errors, type JWTVerifyGetKey } from "jose";

/** The signing keys could not be fetched and no recently fetched keys may stand in: retry, don't sign out. */
export class KeySetUnavailable extends Error {
  constructor(readonly reason: string, readonly retryAfterSeconds: number) {
    super("Signing keys are temporarily unavailable");
  }
}

export type ResilientKeySetOptions = {
  /** Names the key set in logs. */
  label: string;
  /** How long fetched keys are current. After that a request starts a refetch and verifies with them meanwhile. */
  cacheMaxAgeMs?: number;
  /** After a failed fetch, how long requests use the last keys (or fail fast) before fetching again. */
  failureCooldownMs?: number;
  /** How long after their fetch the last keys may verify while fetching fails. */
  staleWindowMs?: number;
  /** The shortest gap between refetches for a key id the current keys don't hold. */
  unknownKeyCooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

const failureCode = (error: unknown) =>
  error instanceof errors.JOSEError ? error.code : error instanceof TypeError ? "FETCH_FAILED" : "UNKNOWN";

/**
 * A remote JWKS that survives its endpoint failing. jose's remote set throws
 * whenever a refetch fails, although it still holds the last good keys, which
 * would turn every request into a 401 during an outage. Here only the fetch
 * goes through jose's remote set; keys are selected from a local copy of the
 * last successful fetch, so a fetch failure is always KeySetUnavailable and
 * never confused with a signature, claim or key-id failure.
 */
export function createResilientJWKSet(url: URL, options: ResilientKeySetOptions): JWTVerifyGetKey {
  const {
    label, cacheMaxAgeMs = 10 * 60_000, failureCooldownMs = 30_000, staleWindowMs = 24 * 60 * 60_000,
    unknownKeyCooldownMs = 30_000, timeoutMs = 5_000, now = () => Date.now(), log = (line: string) => console.warn(line),
  } = options;
  const remote = createRemoteJWKSet(url, { timeoutDuration: timeoutMs });
  let keys: { select: JWTVerifyGetKey; fetchedAt: number } | undefined;
  let failure: { at: number; code: string } | undefined;
  let state: "current" | "stale" | "unavailable" = "current";
  let refreshing: Promise<boolean> | undefined;

  // One line per state change, with error codes only: never a token or key.
  const enter = (next: typeof state) => {
    if (next === state) return;
    state = next;
    if (next === "current") log(`[${label}] signing key fetch recovered`);
    else if (next === "stale") log(`[${label}] signing key fetch failed [${failure?.code}]; verifying with the keys fetched before`);
    else log(`[${label}] signing key fetch failed [${failure?.code}]; no recent keys, refusing as unavailable`);
  };
  const usable = (at: number) => (keys && at - keys.fetchedAt < staleWindowMs ? keys : undefined);
  const coolingDown = (at: number) => failure !== undefined && at - failure.at < failureCooldownMs;
  const unavailable = () => {
    enter("unavailable");
    const wait = failure ? failure.at + failureCooldownMs - now() : failureCooldownMs;
    return new KeySetUnavailable(failure?.code ?? "UNKNOWN", Math.max(1, Math.ceil(wait / 1000)));
  };

  const refresh = () => refreshing ??= (async () => {
    try {
      await remote.reload();
      const fetched = remote.jwks();
      if (!fetched) throw new errors.JWKSInvalid();
      keys = { select: createLocalJWKSet(fetched), fetchedAt: now() };
      failure = undefined;
      enter("current");
      return true;
    } catch (error) {
      failure = { at: now(), code: failureCode(error) };
      enter(usable(now()) ? "stale" : "unavailable");
      return false;
    }
  })().finally(() => { refreshing = undefined; });

  return async (header, token) => {
    const at = now();
    // While usable keys exist, no request waits on the endpoint; refresh() records its own failure.
    if (!(keys && at - keys.fetchedAt < cacheMaxAgeMs) && !coolingDown(at)) {
      if (usable(at)) void refresh();
      else await refresh();
    }
    const current = usable(now());
    if (!current) throw unavailable();
    try {
      return await current.select(header, token);
    } catch (error) {
      if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
      // A key id the last keys lack may be a rotation: only a successful refetch can call it unknown.
      if (coolingDown(now())) throw unavailable();
      if (now() - current.fetchedAt < unknownKeyCooldownMs) throw error;
      if (!await refresh()) throw unavailable();
      return keys!.select(header, token);
    }
  };
}
