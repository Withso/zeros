import type { AuthedUser, AuthenticatedIdentityInput } from "./auth.js";

/** How long one verified token's resolved account is reused without reading the database. */
export const AUTHENTICATED_USER_TTL_MS = 30_000;
const MAX_ENTRIES = 10_000;

/** What the cache needs from the process's security listener (PostgresSecurityEventBroker). */
export interface AuthenticationChangeSource {
  subscribe(wake: () => void, scope: "authentication"): () => void;
  healthy(): boolean;
}

/** Reuses the account a verified token resolved to for a few seconds, so a burst of requests on one session reads
 * the account, identity and session once. Every change to those rows notifies this process (migration 0279), and
 * any notification, security event or loss of the listener empties the cache; while the listener is unhealthy
 * nothing is cached. An entry never outlives its token. A request on the deletion-recovery path always reads. */
export class AuthenticatedUserCache {
  private readonly entries = new Map<string, { user: AuthedUser; expiresAt: number }>();
  /** Bumped on every wake: a resolution that started before one is not stored. */
  private generation = 0;
  private readonly stop: () => void;

  constructor(private readonly source: AuthenticationChangeSource, private readonly now: () => number = Date.now) {
    this.stop = source.subscribe(() => { this.generation++; this.entries.clear(); }, "authentication");
  }

  dispose(): void { this.stop(); this.entries.clear(); }

  /** The cache key: every input the resolved account depends on. */
  static key(input: AuthenticatedIdentityInput): string {
    const session = input.session;
    return JSON.stringify([input.provider, input.providerSubject, input.email, input.displayName, input.avatarUrl ?? null,
      session ? [session.id, session.clientKind, session.authTime, session.tokenExpiresAt] : null]);
  }

  get(key: string): AuthedUser | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (!this.source.healthy() || entry.expiresAt <= this.now()) { this.entries.delete(key); return undefined; }
    // Each request gets its own copy; no handler can change what the next one sees.
    return structuredClone(entry.user);
  }

  /** Resolves through `read` and keeps the result, unless a change was announced while it was read. */
  async resolve(key: string, input: AuthenticatedIdentityInput, read: () => Promise<AuthedUser>): Promise<AuthedUser> {
    const cached = this.get(key);
    if (cached) return cached;
    const generation = this.generation;
    const user = await read();
    const tokenEnd = input.session ? input.session.tokenExpiresAt * 1000 : Number.POSITIVE_INFINITY;
    const expiresAt = Math.min(this.now() + AUTHENTICATED_USER_TTL_MS, tokenEnd);
    if (generation === this.generation && this.source.healthy() && expiresAt > this.now()) {
      if (this.entries.size >= MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
      this.entries.set(key, { user: structuredClone(user), expiresAt });
    }
    return user;
  }
}
