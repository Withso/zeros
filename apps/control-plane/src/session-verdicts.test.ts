import { describe, expect, it, vi } from "vitest";
import type { AuthedUser, AuthenticatedIdentityInput } from "./auth.js";
import { createSessionVerdicts, SESSION_VERDICT_MAX_AGE_MS, sessionVerdictKey } from "./session-verdicts.js";

const identity = (overrides: Partial<AuthenticatedIdentityInput> = {}, session: Partial<NonNullable<AuthenticatedIdentityInput["session"]>> = {}) => ({
  provider: "workos", providerSubject: "user_1", email: "a@example.test", displayName: "A", avatarUrl: null, ...overrides,
  session: { id: "session_1", clientKind: "desktop", authTime: 1_000, tokenExpiresAt: 2_000, ...session },
}) as AuthenticatedIdentityInput;
const verdict = (input: AuthenticatedIdentityInput, overrides: Partial<AuthedUser> = {}): AuthedUser => ({
  id: "0b5f8d0e-8a43-4c1e-9d2f-3a1b2c3d4e5f", identity: { provider: "workos", subject: input.providerSubject, verifiedEmail: input.email },
  email: input.email, displayName: input.displayName, avatarUrl: null, staffRole: null, accountRevision: 1, accountStatus: "active",
  authentication: { sessionId: input.session!.id, clientKind: input.session!.clientKind, authTime: input.session!.authTime,
    tokenExpiresAt: input.session!.tokenExpiresAt }, ...overrides,
});

describe("session verdict keys", () => {
  it("bind every claim the database check reads except the expiry, and no token material", () => {
    const base = sessionVerdictKey(identity())!;
    expect(base).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sessionVerdictKey(identity({}, { tokenExpiresAt: 9_999 }))).toBe(base);
    for (const changed of [identity({ providerSubject: "user_2" }), identity({ email: "b@example.test" }), identity({ displayName: "B" }),
      identity({ avatarUrl: "https://example.test/a.png" }), identity({}, { id: "session_2" }), identity({}, { clientKind: "web" as never }),
      identity({}, { authTime: 1_001 })])
      expect(sessionVerdictKey(changed)).not.toBe(base);
    expect(sessionVerdictKey({ ...identity(), session: undefined })).toBeNull();
  });
});

describe("session verdicts", () => {
  const clock = () => {
    let now = 1_000_000;
    return { monotonic: () => now, wall: () => now, advance: (ms: number) => { now += ms; } };
  };

  it("reuses a verdict for the next token of the session until the hard age bound, measured from the check", async () => {
    const time = clock(), sessions = createSessionVerdicts({ mode: "on", healthy: () => true, ...time });
    const first = identity(), live = vi.fn(async () => verdict(first));
    await sessions.resolve(first, live);
    time.advance(SESSION_VERDICT_MAX_AGE_MS - 1);
    expect((await sessions.resolve(identity({}, { tokenExpiresAt: 2_300 }), live)).id).toBe(verdict(first).id);
    expect(live).toHaveBeenCalledTimes(1);
    time.advance(1);
    await sessions.resolve(identity({}, { tokenExpiresAt: 2_600 }), live);
    expect(live).toHaveBeenCalledTimes(2);
  });

  it("checks live for another session, and while the listener is not proven", async () => {
    let healthy = true;
    const sessions = createSessionVerdicts({ mode: "on", healthy: () => healthy }), live = vi.fn(async (input: AuthenticatedIdentityInput) => verdict(input));
    await sessions.resolve(identity(), () => live(identity()));
    const other = identity({}, { id: "session_2" });
    await sessions.resolve(other, () => live(other));
    expect(live).toHaveBeenCalledTimes(2);
    healthy = false;
    await sessions.resolve(identity(), () => live(identity()));
    expect(live).toHaveBeenCalledTimes(3);
  });

  it("never serves a kept verdict whose session, subject or client disagrees with the verified token", async () => {
    for (const forged of [{ authentication: { sessionId: "session_9", clientKind: "desktop", authTime: 1_000, tokenExpiresAt: 2_000 } },
      { identity: { provider: "workos", subject: "user_9" } }, { authentication: { sessionId: "session_1", clientKind: "web", authTime: 1_000, tokenExpiresAt: 2_000 } }] as Partial<AuthedUser>[]) {
      const sessions = createSessionVerdicts({ mode: "on", healthy: () => true }), input = identity();
      await sessions.cache.get(sessionVerdictKey(input)!, async () => ({ value: verdict(input, forged), scopes: { userIds: ["u"] }, expiresAt: Infinity }));
      const live = vi.fn(async () => verdict(input));
      expect(await sessions.resolve(input, live)).toEqual(verdict(input));
      expect(live).toHaveBeenCalledOnce();
      expect(sessions.counters.sessionMismatches).toBe(1);
    }
  });

  it("in shadow serves every check live and counts a kept verdict that differs from it", async () => {
    const sessions = createSessionVerdicts({ mode: "shadow", healthy: () => true }), input = identity();
    const live = vi.fn(async () => verdict(input));
    await sessions.resolve(input, live);
    await sessions.resolve(input, live);
    expect(live).toHaveBeenCalledTimes(2);
    expect(sessions.counters.valueMismatches).toBe(0);
    live.mockResolvedValueOnce(verdict(input, { accountRevision: 2 }));
    expect((await sessions.resolve(input, live)).accountRevision).toBe(2);
    expect(sessions.counters.valueMismatches).toBe(1);
    live.mockRejectedValueOnce(Object.assign(new Error("revoked"), { status: 401, code: "session_revoked" }));
    await expect(sessions.resolve(input, live)).rejects.toMatchObject({ code: "session_revoked" });
    expect(sessions.cache.counters.mismatches).toBe(1);
  });

  it("does nothing when off", async () => {
    const sessions = createSessionVerdicts({ mode: "off", healthy: () => true }), live = vi.fn(async () => verdict(identity()));
    await sessions.resolve(identity(), live); await sessions.resolve(identity(), live);
    expect(live).toHaveBeenCalledTimes(2);
  });
});
