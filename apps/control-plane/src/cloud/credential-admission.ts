import type { Context, MiddlewareHandler } from "hono";
import { isIP } from "node:net";
import { HttpError } from "../authz.js";
import { clientAddress } from "../client-address.js";
import { BoundedWindows, createPrivateRateLimitKey } from "../ratelimit.js";
import { zerosProxyFailureCode } from "./execution/proxy.js";

/** Unproven requests (credentials without a recent verification) whose credential read is in progress, per process;
 * more answer 429 at once. This, not the client address, bounds their database cost: many VMs share one provider egress
 * address. A slot is held until the route reports the credential verified (credentialVerified) or the request ends. */
export const UNPROVEN_REQUESTS_IN_FLIGHT = 16;
export const UNPROVEN_RETRY_AFTER_S = 1;
/** A backstop for one external source only: far above what stale workers behind one shared egress address refuse
 * (about two each per minute, with the refusal cache). Past it the address still gets one unproven request a second. */
export const CREDENTIAL_FAILURES_PER_ADDRESS = 1_200;
export const CREDENTIAL_FAILURE_WINDOW_MS = 60_000;
export const OVER_BUDGET_INTERVAL_MS = 1_000;
/** How long the same refused request is answered 429 without a lookup. Short: a credential that becomes valid later
 * (a recovery cutover) waits at most this long, and the worker retries a 429 with its own backoff. */
export const REFUSED_CREDENTIAL_MS = 30_000;
/** A verified credential skips every admission limit and cached refusal this long after its last verification. */
export const PROVEN_CREDENTIAL_MS = 10 * 60_000;
export const CREDENTIAL_ADMISSION_MAX_KEYS = 20_000;

/** The process-wide slots for unproven requests, shared by every admission that reads credentials from the database. */
export class UnprovenRequests {
  active = 0;
  constructor(readonly max = UNPROVEN_REQUESTS_IN_FLIGHT) {}
  /** A release function, or null when every slot is taken. */
  take(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active++;
    let held = true;
    return () => { if (held) { held = false; this.active--; } };
  }
}

const verifiers = new WeakMap<Context, () => void>();
/** A route calls this once the request's credential has been verified against the database (or a verdict cache that
 * stands for it), before any held wait: the request's slot is freed and its credential proven. */
export function credentialVerified(c: Context): void {
  verifiers.get(c)?.();
}

export type CredentialAdmissionOptions = {
  /** A closed label for the window's log line. */
  name: string;
  /** The presented credential, or "" without one. */
  credential(c: Context): string;
  /** Request parts besides the credential that a refusal may depend on; a refusal is cached for this exact request.
   * null: the request names its identity only where the route reads it, so its refusal is not cached. */
  attempt?(c: Context): string | null;
  /** Whether this reply refused the credential. */
  refused(response: Response): boolean;
  slots: UnprovenRequests;
  now?(): number;
};

/** The edge's client address (client-address.ts), with IPv6 grouped by its /64: one host can hold a whole /64. */
export function admissionAddress(c: Context): string {
  const value = clientAddress(name => c.req.header(name));
  if (isIP(value) !== 6) return value;
  const address = value.toLowerCase().split("%")[0]!;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (mapped) return mapped[1]!;
  const [head = "", tail] = address.split("::");
  const groups = (part: string) => part ? part.split(":").flatMap(group => group.includes(".") ? ["0", "0"] : [group]) : [];
  const first = groups(head), last = tail === undefined ? [] : groups(tail);
  const all = [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last];
  return `${all.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

/** Pre-authentication admission for bearer-token APIs whose every unknown token costs a database lookup. Limits are
 * per process: each replica keeps its own slots, budgets and caches. A credential verified recently skips them all.
 * Neither cache nor a limit ever answers 401, so a worker never stops because of them: each refusal is a retryable
 * 429. Keys are HMACs under a per-process key, never the credential or its stored hash. */
export function credentialAdmission(options: CredentialAdmissionOptions, logger: Pick<Console, "warn"> = console): MiddlewareHandler {
  const now = options.now ?? Date.now;
  const key = createPrivateRateLimitKey();
  const failures = new BoundedWindows<{ count: number; nextAt: number; resetAt: number }>(CREDENTIAL_ADMISSION_MAX_KEYS);
  const refused = new BoundedWindows<{ resetAt: number }>(CREDENTIAL_ADMISSION_MAX_KEYS);
  const proven = new BoundedWindows<{ resetAt: number }>(CREDENTIAL_ADMISSION_MAX_KEYS);
  const prove = (token: string) => { const at = now(); proven.set(token, { resetAt: at + PROVEN_CREDENTIAL_MS }, at); };
  const turnedAway = { busy: 0, budget: 0, loggedAt: 0 };
  const tooMany = (c: Context, seconds: number, reason?: "busy" | "budget") => {
    if (reason) {
      turnedAway[reason]++;
      const at = now();
      if (at - turnedAway.loggedAt >= CREDENTIAL_FAILURE_WINDOW_MS) {
        logger.warn(`[cloud-v2] ${options.name} admission turned away busy=${turnedAway.busy} budget=${turnedAway.budget}`);
        turnedAway.busy = turnedAway.budget = 0; turnedAway.loggedAt = at;
      }
    }
    c.header("Retry-After", String(Math.max(1, Math.ceil(seconds))));
    return new HttpError(429, "rate_limited", "Too many requests — slow down");
  };
  return async (c, next) => {
    const at = now(), credential = options.credential(c);
    const token = credential ? key(credential) : "";
    if (token && proven.get(token, at)) {
      verifiers.set(c, () => prove(token));
      try { await next(); } finally { verifiers.delete(c); }
      return;
    }
    const identity = !credential ? null : options.attempt ? options.attempt(c) : "";
    const attempt = identity === null ? "" : key(`${credential}\n${identity}`);
    const cached = attempt ? refused.get(attempt, at) : undefined;
    if (cached) throw tooMany(c, (cached.resetAt - at) / 1000);
    const address = admissionAddress(c), window = failures.get(address, at);
    if (window && window.count >= CREDENTIAL_FAILURES_PER_ADDRESS) {
      if (at < window.nextAt) throw tooMany(c, (window.nextAt - at) / 1000, "budget");
    }
    let release = options.slots.take(), verified = false;
    if (!release) throw tooMany(c, UNPROVEN_RETRY_AFTER_S, "busy");
    // The address's allowance is spent only by a request that got a lookup.
    if (window && window.count >= CREDENTIAL_FAILURES_PER_ADDRESS) window.nextAt = at + OVER_BUDGET_INTERVAL_MS;
    verifiers.set(c, () => {
      verified = true; release?.(); release = null;
      if (token) prove(token);
    });
    try {
      await next();
      if (!verified && options.refused(c.res)) {
        const done = now(), current = failures.get(address, done);
        if (current) current.count += 1;
        else failures.set(address, { count: 1, nextAt: 0, resetAt: done + CREDENTIAL_FAILURE_WINDOW_MS }, done);
        if (attempt) refused.set(attempt, { resetAt: done + REFUSED_CREDENTIAL_MS }, done);
      }
    } finally { release?.(); verifiers.delete(c); }
  };
}

/** Every worker refusal is the same 401, and some depend on the boot, the runtime handoff or the route as well as the
 * token: a refusal is cached for that exact request, so one stale boot never holds back another boot of its token. A
 * hello without the boot header names its boot only in its body, so its refusal is not cached. */
export function workerCredentialAdmission(slots: UnprovenRequests, logger?: Pick<Console, "warn">): MiddlewareHandler {
  return credentialAdmission({
    name: "worker", slots,
    credential: c => c.req.header("authorization") ?? "",
    attempt: c => {
      const bootId = c.req.header("x-zeros-worker-boot");
      return bootId ? [bootId, c.req.header("x-zeros-runtime-handoff") ?? "", c.req.method, c.req.path].join("\n") : null;
    },
    refused: response => response.status === 401,
  }, logger);
}

/** Only proxy_token_invalid refuses the credential itself: other 401s (a missing Codex login) follow a verified token.
 * Classified by the reply's identity, so an upstream body is never read here. */
export function proxyCredentialAdmission(slots: UnprovenRequests, logger?: Pick<Console, "warn">): MiddlewareHandler {
  return credentialAdmission({
    name: "proxy", slots,
    credential: c => c.req.header("authorization") ?? c.req.header("x-api-key") ?? "",
    refused: response => response.status === 401 && zerosProxyFailureCode(response) === "proxy_token_invalid",
  }, logger);
}
