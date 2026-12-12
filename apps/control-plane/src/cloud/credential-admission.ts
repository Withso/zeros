import type { Context, MiddlewareHandler } from "hono";
import { isIP } from "node:net";
import { HttpError } from "../authz.js";
import { clientAddress } from "../client-address.js";
import { BoundedWindows, createPrivateRateLimitKey } from "../ratelimit.js";

/** Unproven requests (credentials without a recent success) in flight per process; more answer 429 at once. This, not
 * the client address, bounds their database cost: many VMs share one provider egress address. */
export const UNPROVEN_REQUESTS_IN_FLIGHT = 16;
/** An unproven request frees its slot after this long even while still open (a held prompt poll): its credential read
 * is done by then (the pool's connect deadline is 1 s), so the cap also bounds how fast such reads start. */
export const UNPROVEN_SLOT_MS = 2_000;
export const UNPROVEN_RETRY_AFTER_S = 1;
/** A backstop for one external source only: far above what stale workers behind one shared egress address refuse
 * (about two each per minute, with the refusal cache). */
export const CREDENTIAL_FAILURES_PER_ADDRESS = 1_200;
export const CREDENTIAL_FAILURE_WINDOW_MS = 60_000;
/** How long the same refused request is answered 429 without a lookup. Short: a credential that becomes valid later
 * (a recovery cutover) waits at most this long, and the worker retries a 429 with its own backoff. */
export const REFUSED_CREDENTIAL_MS = 30_000;
/** A credential proven by a successful request skips every admission limit this long after its last success. */
export const PROVEN_CREDENTIAL_MS = 10 * 60_000;
export const CREDENTIAL_ADMISSION_MAX_KEYS = 20_000;

/** The process-wide slots for unproven requests, shared by every admission that reads credentials from the database. */
export class UnprovenRequests {
  active = 0;
  constructor(readonly max = UNPROVEN_REQUESTS_IN_FLIGHT, readonly slotMs = UNPROVEN_SLOT_MS) {}
  /** A release function, or null when every slot is taken. */
  take(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active++;
    let held = true;
    const release = () => { if (held) { held = false; this.active--; clearTimeout(timer); } };
    const timer = setTimeout(release, this.slotMs);
    timer.unref?.();
    return release;
  }
}

export type CredentialAdmissionOptions = {
  /** A closed label for the window's log line. */
  name: string;
  /** The presented credential, or "" without one. */
  credential(c: Context): string;
  /** Request parts besides the credential that a refusal may depend on; a refusal is cached for this exact request. */
  attempt?(c: Context): string;
  /** Whether this reply refused the credential. */
  refused(response: Response): boolean | Promise<boolean>;
  /** Whether this successful reply proved the credential. */
  proves(c: Context): boolean;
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
 * per process: each replica keeps its own slots, budgets and caches. A credential proven recently skips them all.
 * Neither cache nor a limit ever answers 401, so a worker never stops because of them: each refusal is a retryable
 * 429. Keys are HMACs under a per-process key, never the credential or its stored hash. */
export function credentialAdmission(options: CredentialAdmissionOptions, logger: Pick<Console, "warn"> = console): MiddlewareHandler {
  const now = options.now ?? Date.now;
  const key = createPrivateRateLimitKey();
  const failures = new BoundedWindows<{ count: number; resetAt: number }>(CREDENTIAL_ADMISSION_MAX_KEYS);
  const refused = new BoundedWindows<{ resetAt: number }>(CREDENTIAL_ADMISSION_MAX_KEYS);
  const proven = new BoundedWindows<{ resetAt: number }>(CREDENTIAL_ADMISSION_MAX_KEYS);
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
    const attempt = credential ? key(`${credential}\n${options.attempt?.(c) ?? ""}`) : "";
    const cached = attempt ? refused.get(attempt, at) : undefined;
    if (cached) throw tooMany(c, (cached.resetAt - at) / 1000);
    let release: (() => void) | null = null, address: string | undefined;
    if (!(token && proven.get(token, at))) {
      address = admissionAddress(c);
      const window = failures.get(address, at);
      if (window && window.count >= CREDENTIAL_FAILURES_PER_ADDRESS) throw tooMany(c, (window.resetAt - at) / 1000, "budget");
      release = options.slots.take();
      if (!release) throw tooMany(c, UNPROVEN_RETRY_AFTER_S, "busy");
    }
    try {
      await next();
      const failed = await options.refused(c.res), done = now();
      if (failed) {
        address ??= admissionAddress(c);
        const window = failures.get(address, done);
        if (window) window.count += 1;
        else failures.set(address, { count: 1, resetAt: done + CREDENTIAL_FAILURE_WINDOW_MS }, done);
        if (attempt) refused.set(attempt, { resetAt: done + REFUSED_CREDENTIAL_MS }, done);
      } else if (token && c.res.ok && options.proves(c)) proven.set(token, { resetAt: done + PROVEN_CREDENTIAL_MS }, done);
    } finally { release?.(); }
  };
}

/** Worker routes whose success reads the token and boot in the database. Others may answer 2xx without that proof
 * (execution-leases/authority answers an unknown boot with no freshness). */
const WORKER_PROOF_ROUTES = new Set(["hello", "activity", "config", "prompts/pull"]);
/** Every worker refusal is the same 401, and some depend on the boot, the runtime handoff or the route as well as the
 * token: a refusal is cached for that exact request, so one stale boot never holds back another boot of its token. */
export function workerCredentialAdmission(prefix: string, slots: UnprovenRequests, logger?: Pick<Console, "warn">): MiddlewareHandler {
  return credentialAdmission({
    name: "worker", slots,
    credential: c => c.req.header("authorization") ?? "",
    attempt: c => [c.req.header("x-zeros-worker-boot") ?? "", c.req.header("x-zeros-runtime-handoff") ?? "", c.req.method, c.req.path].join("\n"),
    refused: response => response.status === 401,
    proves: c => WORKER_PROOF_ROUTES.has(c.req.path.slice(prefix.length + 1)),
  }, logger);
}

/** Only proxy_token_invalid refuses the credential itself: other 401s (a missing Codex login) follow a verified token. */
export function proxyCredentialAdmission(slots: UnprovenRequests, logger?: Pick<Console, "warn">): MiddlewareHandler {
  return credentialAdmission({
    name: "proxy", slots,
    credential: c => c.req.header("authorization") ?? c.req.header("x-api-key") ?? "",
    refused: async response => {
      if (response.status !== 401) return false;
      const body = await response.clone().json().catch(() => null) as { error?: { type?: unknown; code?: unknown } } | null;
      return body?.error?.type === "zeros_proxy_error" && body.error.code === "proxy_token_invalid";
    },
    proves: () => true,
  }, logger);
}
