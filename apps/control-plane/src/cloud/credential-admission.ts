import type { Context, MiddlewareHandler } from "hono";
import { isIP } from "node:net";
import { HttpError } from "../authz.js";
import { clientAddress } from "../client-address.js";
import { BoundedWindows, createPrivateRateLimitKey } from "../ratelimit.js";

/** Refused credentials (unknown, malformed or missing) one client address may present per window before its
 * unproven requests are refused with 429 ahead of any database lookup. */
export const CREDENTIAL_FAILURES_PER_ADDRESS = 60;
export const CREDENTIAL_FAILURE_WINDOW_MS = 60_000;
/** How long the same refused request is answered 429 without a lookup. Short: a credential that becomes valid later
 * (a recovery cutover) waits at most this long, and the worker retries a 429 with its own backoff. */
export const REFUSED_CREDENTIAL_MS = 30_000;
/** A credential proven by a successful request skips the address budget this long after its last success. */
export const PROVEN_CREDENTIAL_MS = 10 * 60_000;
export const CREDENTIAL_ADMISSION_MAX_KEYS = 20_000;

export type CredentialAdmissionOptions = {
  /** The presented credential, or "" without one. */
  credential(c: Context): string;
  /** Request parts besides the credential that a refusal may depend on; a refusal is cached for this exact request. */
  attempt?(c: Context): string;
  /** Whether this reply refused the credential. */
  refused(response: Response): boolean | Promise<boolean>;
  /** Whether this successful reply proved the credential. */
  proves(c: Context): boolean;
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

type Window = { count: number; resetAt: number; warned?: boolean };

/** Pre-authentication admission for bearer-token APIs whose every unknown token costs a database lookup. Limits are
 * per process: each replica keeps its own budgets and caches.
 * Only refused credentials count against an address, so VMs that share a provider egress address are never limited by
 * each other's successful traffic. An unproven request reserves a slot of its address's budget until it succeeds,
 * which also bounds concurrent lookups. A credential proven recently skips the budget; a new one from an address over
 * budget waits for the window. Neither cache ever answers 401: a cached refusal is a retryable 429. Keys are HMACs
 * under a per-process key, never the credential or its stored hash. */
export function credentialAdmission(options: CredentialAdmissionOptions, logger: Pick<Console, "warn"> = console): MiddlewareHandler {
  const now = options.now ?? Date.now;
  const key = createPrivateRateLimitKey();
  const failures = new BoundedWindows<Window>(CREDENTIAL_ADMISSION_MAX_KEYS);
  const refused = new BoundedWindows<{ resetAt: number }>(CREDENTIAL_ADMISSION_MAX_KEYS);
  const proven = new BoundedWindows<{ resetAt: number }>(CREDENTIAL_ADMISSION_MAX_KEYS);
  const tooMany = (c: Context, at: number, until: number) => {
    c.header("Retry-After", String(Math.max(1, Math.ceil((until - at) / 1000))));
    return new HttpError(429, "rate_limited", "Too many requests — slow down");
  };
  return async (c, next) => {
    const at = now(), address = admissionAddress(c), credential = options.credential(c);
    const token = credential ? key(credential) : "";
    const attempt = credential ? key(`${credential}\n${options.attempt?.(c) ?? ""}`) : "";
    const cached = attempt ? refused.get(attempt, at) : undefined;
    if (cached) throw tooMany(c, at, cached.resetAt);
    let reserved: Window | undefined;
    if (!(token && proven.get(token, at))) {
      reserved = failures.get(address, at);
      if (!reserved) failures.set(address, reserved = { count: 0, resetAt: at + CREDENTIAL_FAILURE_WINDOW_MS }, at);
      if (reserved.count >= CREDENTIAL_FAILURES_PER_ADDRESS) {
        if (!reserved.warned) { reserved.warned = true; logger.warn("[cloud-v2] credential failures over budget for one client address"); }
        throw tooMany(c, at, reserved.resetAt);
      }
      reserved.count += 1;
    }
    let failed = false;
    try {
      await next();
      failed = await options.refused(c.res);
      if (!failed && token && c.res.ok && options.proves(c)) proven.set(token, { resetAt: now() + PROVEN_CREDENTIAL_MS }, now());
    } finally {
      if (!failed) { if (reserved) reserved.count = Math.max(0, reserved.count - 1); }
      else {
        const done = now();
        if (!reserved) {
          const current = failures.get(address, done);
          if (current) current.count += 1;
          else failures.set(address, { count: 1, resetAt: done + CREDENTIAL_FAILURE_WINDOW_MS }, done);
        }
        if (attempt) refused.set(attempt, { resetAt: done + REFUSED_CREDENTIAL_MS }, done);
      }
    }
  };
}

/** Worker routes whose success reads the token and boot in the database. Others may answer 2xx without that proof
 * (execution-leases/authority answers an unknown boot with no freshness). */
const WORKER_PROOF_ROUTES = new Set(["hello", "activity", "config", "prompts/pull"]);
/** Every worker refusal is the same 401, and some depend on the boot, the runtime handoff or the route as well as the
 * token: a refusal is cached for that exact request, so one stale boot never holds back another boot of its token. */
export function workerCredentialAdmission(prefix: string, logger?: Pick<Console, "warn">): MiddlewareHandler {
  return credentialAdmission({
    credential: c => c.req.header("authorization") ?? "",
    attempt: c => [c.req.header("x-zeros-worker-boot") ?? "", c.req.header("x-zeros-runtime-handoff") ?? "", c.req.method, c.req.path].join("\n"),
    refused: response => response.status === 401,
    proves: c => WORKER_PROOF_ROUTES.has(c.req.path.slice(prefix.length + 1)),
  }, logger);
}

/** Only proxy_token_invalid refuses the credential itself: other 401s (a missing Codex login) follow a verified token. */
export function proxyCredentialAdmission(logger?: Pick<Console, "warn">): MiddlewareHandler {
  return credentialAdmission({
    credential: c => c.req.header("authorization") ?? c.req.header("x-api-key") ?? "",
    refused: async response => {
      if (response.status !== 401) return false;
      const body = await response.clone().json().catch(() => null) as { error?: { type?: unknown; code?: unknown } } | null;
      return body?.error?.type === "zeros_proxy_error" && body.error.code === "proxy_token_invalid";
    },
    proves: () => true,
  }, logger);
}
