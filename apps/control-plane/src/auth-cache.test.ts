import { describe, expect, it, vi } from "vitest";
import { AUTHENTICATED_USER_TTL_MS, AuthenticatedUserCache } from "./auth-cache.js";
import type { AuthedUser, AuthenticatedIdentityInput } from "./auth.js";

function source() {
  let wake = () => {};
  const state = { healthy: true };
  return { state, notify: () => wake(),
    source: { subscribe: (next: () => void) => { wake = next; return () => { wake = () => {}; }; }, healthy: () => state.healthy } };
}
const input = (overrides: Partial<AuthenticatedIdentityInput> = {}, expiresAt = 2_000_000): AuthenticatedIdentityInput => ({
  provider: "workos", providerSubject: "user_1", email: "a@example.com", displayName: "A",
  session: { id: "session_1", clientKind: "desktop", authTime: 1, tokenExpiresAt: expiresAt }, ...overrides });
const user = (staffRole: AuthedUser["staffRole"] = null): AuthedUser => ({ id: "0b7e4f3a-9c2d-4e1f-8a6b-5d4c3b2a1f0e",
  identity: { provider: "workos", subject: "user_1" }, email: "a@example.com", displayName: "A", avatarUrl: null,
  accountRevision: 1, accountStatus: "active", staffRole,
  authentication: { sessionId: "session_1", clientKind: "desktop", authTime: 1, tokenExpiresAt: 2_000_000 } });

describe("authenticated user cache", () => {
  it("reads the database once for a burst on one token, then again after the TTL", async () => {
    let now = 1_000_000;
    const { source: changes } = source(), cache = new AuthenticatedUserCache(changes, () => now), read = vi.fn(async () => user());
    const key = AuthenticatedUserCache.key(input());
    for (let index = 0; index < 5; index++) expect(await cache.resolve(key, input(), read)).toEqual(user());
    expect(read).toHaveBeenCalledOnce();
    now += AUTHENTICATED_USER_TTL_MS;
    await cache.resolve(key, input(), read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("forgets everything on an account, identity or session change, and keeps nothing read across one", async () => {
    const { source: changes, notify } = source(), cache = new AuthenticatedUserCache(changes, () => 1_000_000);
    const key = AuthenticatedUserCache.key(input());
    await cache.resolve(key, input(), async () => user());
    notify();
    // Staff access revoked: the next request reads it.
    expect(await cache.resolve(key, input(), async () => user("admin"))).toMatchObject({ staffRole: "admin" });
    // A read that started before a change is used once but not kept.
    const stale = cache.resolve(key, input(), async () => { notify(); return user(); });
    notify();
    await stale;
    const read = vi.fn(async () => user());
    await cache.resolve(key, input(), read);
    expect(read).toHaveBeenCalledOnce();
  });

  it("caches nothing while the change listener is unhealthy, and never past the token's expiry", async () => {
    const { source: changes, state } = source(), now = 1_000_000;
    const cache = new AuthenticatedUserCache(changes, () => now), read = vi.fn(async () => user());
    const key = AuthenticatedUserCache.key(input());
    await cache.resolve(key, input(), read);
    state.healthy = false;
    await cache.resolve(key, input(), read);
    await cache.resolve(key, input(), read);
    expect(read).toHaveBeenCalledTimes(3);
    state.healthy = true;
    // A token expiring within the TTL is not reused after it expires.
    const expiring = input({}, (now + 5_000) / 1000);
    await cache.resolve(AuthenticatedUserCache.key(expiring), expiring, read);
    expect(cache.get(AuthenticatedUserCache.key(expiring))).toBeDefined();
    const later = new AuthenticatedUserCache(changes, () => now + 5_000);
    expect(later.get(AuthenticatedUserCache.key(expiring))).toBeUndefined();
  });

  it("keys by every claim the account depends on and hands each request its own copy", async () => {
    const { source: changes } = source(), cache = new AuthenticatedUserCache(changes, () => 1_000_000);
    expect(AuthenticatedUserCache.key(input())).not.toBe(AuthenticatedUserCache.key(input({ email: "b@example.com" })));
    expect(AuthenticatedUserCache.key(input())).not.toBe(AuthenticatedUserCache.key(input({}, 2_000_001)));
    expect(AuthenticatedUserCache.key(input())).not.toBe(AuthenticatedUserCache.key(input({ session: { ...input().session!, id: "session_2" } })));
    const key = AuthenticatedUserCache.key(input());
    const first = await cache.resolve(key, input(), async () => user());
    first.email = "changed@example.com";
    expect(cache.get(key)!.email).toBe("a@example.com");
  });
});
