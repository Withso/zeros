// ──────────────────────────────────────────────────────────
// A small in-memory fixed-window limiter, keyed per user + bucket.
// Deliberately simple:
// one control-plane instance at this scale, no Redis. Abusive spikes on
// the sensitive endpoints (invite send/accept, secret reads) are capped;
// legitimate use never comes close.
//
// NOT a security boundary on its own (authz is) — it's abuse control, so
// an in-memory window that resets on deploy is acceptable. Swap for a
// shared store if the service ever runs multi-instance.
// ──────────────────────────────────────────────────────────

import type { Context, MiddlewareHandler } from "hono";
import { createHmac, randomBytes } from "node:crypto";
import { HttpError } from "./authz.js";

type Bucket = { count: number; resetAt: number };

/** Entries that expire at `resetAt`, held to at most `maxKeys` whatever the key churn. Expired entries are swept on a
 * cadence; a map still full of live entries drops its oldest insertions down to 90% of the cap, so the sweep's cost is
 * spread over the next tenth of inserts. Dropping a live limiter bucket only restarts its window. */
export class BoundedWindows<V extends { resetAt: number }> {
  readonly #entries = new Map<string, V>();
  #sweptAt = 0;
  constructor(readonly maxKeys: number, readonly sweepMs = 60_000) {}
  get size(): number { return this.#entries.size; }
  get(key: string, now: number): V | undefined {
    const value = this.#entries.get(key);
    if (value && value.resetAt <= now) { this.#entries.delete(key); return undefined; }
    return value;
  }
  set(key: string, value: V, now: number): void {
    this.#entries.delete(key);
    if (this.#entries.size >= this.maxKeys || now - this.#sweptAt >= this.sweepMs) this.#prune(now);
    this.#entries.set(key, value);
  }
  #prune(now: number): void {
    this.#sweptAt = now;
    for (const [key, value] of this.#entries) if (value.resetAt <= now) this.#entries.delete(key);
    if (this.#entries.size < this.maxKeys) return;
    const target = Math.floor(this.maxKeys * 0.9);
    for (const key of this.#entries.keys()) {
      if (this.#entries.size <= target) break;
      this.#entries.delete(key);
    }
  }
}

export const RATE_LIMIT_MAX_KEYS = 50_000;
const windows = new BoundedWindows<Bucket>(RATE_LIMIT_MAX_KEYS);
/** Live limiter keys in this process. */
export const rateLimitKeyCount = (): number => windows.size;

/** Equality keys for an in-memory limiter, never stored credential hashes. */
export function createPrivateRateLimitKey(): (credential: string) => string {
  const key = randomBytes(32);
  return credential => createHmac("sha256", key).update(credential).digest("base64url");
}

/** Fixed-window limiter middleware. `bucket` names the operation; callers may
 * provide a pre-auth identity such as a trusted edge client IP. Otherwise the
 * verified acting user id scopes it. Throws 429 on exceed. */
export function rateLimit(
  bucket: string,
  limit: number,
  windowMs: number,
  keyFor?: (context: Context) => string,
  options: { checkOnly?: boolean } = {},
): MiddlewareHandler {
  return async (c, next) => {
    const now = Date.now();
    const identity = keyFor?.(c) || c.get("user")?.id || "anon";
    const until = overLimit(bucket, identity, limit, windowMs, options);
    if (until !== null) {
      c.header("Retry-After", String(Math.ceil((until - now) / 1000)));
      throw limited();
    }
    await next();
  };
}

/** Counts one request for an identity a route proved itself, after its body was read. */
export function countAgainstLimit(bucket: string, identity: string, limit: number, windowMs: number): void {
  if (overLimit(bucket, identity, limit, windowMs) !== null) throw limited();
}

const limited = () => new HttpError(429, "rate_limited", "Too many requests — slow down");

/** When the window ends, once it is spent. */
function overLimit(bucket: string, identity: string, limit: number, windowMs: number, options: { checkOnly?: boolean } = {}): number | null {
  const now = Date.now(), key = `${bucket}:${identity}`, existing = windows.get(key, now);
  if (!existing) {
    if (!options.checkOnly) windows.set(key, { count: 1, resetAt: now + windowMs }, now);
    return null;
  }
  if (!options.checkOnly) existing.count += 1;
  return existing.count > limit || options.checkOnly && existing.count === limit ? existing.resetAt : null;
}
