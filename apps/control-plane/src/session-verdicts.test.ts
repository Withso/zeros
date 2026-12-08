import type pg from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthedUser, AuthenticatedIdentityInput } from "./auth.js";

const subscription = vi.hoisted(() => ({ options: undefined as undefined | Record<string, any>, healthy: true }));
vi.mock("./postgres-notifications.js", () => ({
  postgresNotificationSubscription: (_pool: unknown, options: Record<string, any>) => {
    subscription.options = options;
    return { healthy: () => subscription.healthy, start: async () => {}, stop: async () => {} };
  },
}));
const { createSessionVerdicts, sessionVerdictKey, startSessionVerdicts } = await import("./session-verdicts.js");
const { SIGN_IN_VERDICT_TRIGGERS } = await import("./sign-in-verdicts.js");

const identity = (overrides: Partial<AuthenticatedIdentityInput> = {}, session: Partial<NonNullable<AuthenticatedIdentityInput["session"]>> = {}) => ({
  provider: "workos", providerSubject: "user_1", email: "a@example.test", displayName: "A", avatarUrl: null, ...overrides,
  session: { id: "session_1", clientKind: "desktop", authTime: 1_000, tokenExpiresAt: 2_000, ...session },
}) as AuthenticatedIdentityInput;
const PERSON = "0b5f8d0e-8a43-4c1e-9d2f-3a1b2c3d4e5f", OTHER = "1c6f8d0e-8a43-4c1e-9d2f-3a1b2c3d4e5f";
const verdict = (input: AuthenticatedIdentityInput, overrides: Partial<AuthedUser> = {}): AuthedUser => ({
  id: PERSON, identity: { provider: "workos", subject: input.providerSubject, verifiedEmail: input.email },
  email: input.email, displayName: input.displayName, avatarUrl: null, staffRole: null, accountRevision: 1, accountStatus: "active",
  authentication: { sessionId: input.session!.id, clientKind: input.session!.clientKind, authTime: input.session!.authTime,
    tokenExpiresAt: input.session!.tokenExpiresAt }, ...overrides,
});
/** A WorkOS access token's lifetime (exp - iat). */
const TOKEN_LIFE = 300_000;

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
    return { monotonic: () => now, wall: () => now, now: () => now, advance: (ms: number) => { now += ms; } };
  };

  it("reuses a verdict for the next token of the session for 300 s from its check, and says until when", async () => {
    const time = clock(), sessions = createSessionVerdicts({ mode: "on", healthy: () => true, ...time });
    const first = identity(), live = vi.fn(async () => verdict(first));
    expect((await sessions.resolve(first, live, TOKEN_LIFE)).until).toBe(time.now() + 300_000);
    time.advance(299_999);
    const kept = await sessions.resolve(identity({}, { tokenExpiresAt: 2_300 }), live, TOKEN_LIFE);
    expect([kept.user.id, kept.until, live.mock.calls.length]).toEqual([PERSON, time.now() + 1, 1]);
    time.advance(1);
    await sessions.resolve(identity({}, { tokenExpiresAt: 2_600 }), live, TOKEN_LIFE);
    expect(live).toHaveBeenCalledTimes(2);
  });

  it("caps a verdict at the checked token's own lifetime, never above 300 s, and keeps none for a zero lifetime", async () => {
    const time = clock(), sessions = createSessionVerdicts({ mode: "on", healthy: () => true, ...time }), live = vi.fn(async () => verdict(identity()));
    expect((await sessions.resolve(identity(), live, 120_000)).until).toBe(time.now() + 120_000);
    time.advance(120_000);
    await sessions.resolve(identity(), live, 3_600_000);
    expect(live).toHaveBeenCalledTimes(2);
    time.advance(300_000);
    expect((await sessions.resolve(identity(), live, 3_600_000)).until).toBe(time.now() + 300_000);
    const none = createSessionVerdicts({ mode: "on", healthy: () => true, ...time });
    await none.resolve(identity(), live, 0); await none.resolve(identity(), live, 0);
    expect(live).toHaveBeenCalledTimes(5);
  });

  it("checks live for another session, and while the listener is not proven", async () => {
    let healthy = true;
    const sessions = createSessionVerdicts({ mode: "on", healthy: () => healthy }), live = vi.fn(async (input: AuthenticatedIdentityInput) => verdict(input));
    await sessions.resolve(identity(), () => live(identity()), TOKEN_LIFE);
    const other = identity({}, { id: "session_2" });
    await sessions.resolve(other, () => live(other), TOKEN_LIFE);
    expect(live).toHaveBeenCalledTimes(2);
    healthy = false;
    await sessions.resolve(identity(), () => live(identity()), TOKEN_LIFE);
    expect(live).toHaveBeenCalledTimes(3);
  });

  it("never serves a kept verdict whose session, subject or client disagrees with the verified token", async () => {
    for (const forged of [{ authentication: { sessionId: "session_9", clientKind: "desktop", authTime: 1_000, tokenExpiresAt: 2_000 } },
      { identity: { provider: "workos", subject: "user_9" } }, { authentication: { sessionId: "session_1", clientKind: "web", authTime: 1_000, tokenExpiresAt: 2_000 } }] as Partial<AuthedUser>[]) {
      const sessions = createSessionVerdicts({ mode: "on", healthy: () => true }), input = identity();
      await sessions.cache.get(sessionVerdictKey(input)!, async () => ({ value: { user: verdict(input, forged), until: Infinity },
        scopes: { userIds: ["u"] }, expiresAt: Infinity }));
      const live = vi.fn(async () => verdict(input));
      expect((await sessions.resolve(input, live, TOKEN_LIFE)).user).toEqual(verdict(input));
      expect(live).toHaveBeenCalledOnce();
      expect(sessions.counters.sessionMismatches).toBe(1);
    }
  });

  it("in shadow serves every check live and counts a kept verdict that differs from it", async () => {
    const sessions = createSessionVerdicts({ mode: "shadow", healthy: () => true }), input = identity();
    const live = vi.fn(async () => verdict(input));
    await sessions.resolve(input, live, TOKEN_LIFE);
    await sessions.resolve(input, live, TOKEN_LIFE);
    expect(live).toHaveBeenCalledTimes(2);
    expect(sessions.counters.valueMismatches).toBe(0);
    live.mockResolvedValueOnce(verdict(input, { accountRevision: 2 }));
    expect((await sessions.resolve(input, live, TOKEN_LIFE)).user.accountRevision).toBe(2);
    expect(sessions.counters.valueMismatches).toBe(1);
    live.mockRejectedValueOnce(Object.assign(new Error("revoked"), { status: 401, code: "session_revoked" }));
    await expect(sessions.resolve(input, live, TOKEN_LIFE)).rejects.toMatchObject({ code: "session_revoked" });
    expect(sessions.cache.counters.mismatches).toBe(1);
  });

  it("does nothing when off", async () => {
    const sessions = createSessionVerdicts({ mode: "off", healthy: () => true }), live = vi.fn(async () => verdict(identity()));
    await sessions.resolve(identity(), live, TOKEN_LIFE); await sessions.resolve(identity(), live, TOKEN_LIFE);
    expect(live).toHaveBeenCalledTimes(2);
  });
});

describe("the session verdict runtime", () => {
  const logger = { log: vi.fn(), error: vi.fn() };
  let pool: pg.Pool;
  beforeEach(() => { subscription.options = undefined; subscription.healthy = true; pool = {} as pg.Pool; });
  const started = async () => {
    const runtime = startSessionVerdicts("on", pool, { pool: {} as pg.Pool }, logger)!;
    const options = subscription.options!;
    options.deliveryProof.check.result(SIGN_IN_VERDICT_TRIGGERS.length);
    const keep = async (who = identity(), user = verdict(who)) => runtime.verdicts.resolve(who, async () => user, TOKEN_LIFE);
    return { runtime, options, keep, size: () => runtime.verdicts.cache.size };
  };

  it("keeps nothing until the trigger check finds all seven 0293 triggers, and drops everything when one goes missing", async () => {
    const runtime = startSessionVerdicts("on", pool, { pool: {} as pg.Pool }, logger)!, check = subscription.options!.deliveryProof.check;
    expect(SIGN_IN_VERDICT_TRIGGERS).toHaveLength(7);
    expect(runtime.healthy()).toBe(false);
    check.result(7);
    expect(runtime.healthy()).toBe(true);
    await runtime.verdicts.resolve(identity(), async () => verdict(identity()), TOKEN_LIFE);
    expect(runtime.verdicts.cache.size).toBe(1);
    check.result(6);
    expect([runtime.healthy(), runtime.verdicts.cache.size]).toEqual([false, 0]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("6 of 7"));
    check.result(7);
    expect(runtime.healthy()).toBe(true);
    check.failed();
    expect(runtime.healthy()).toBe(false);
    await runtime.stop();
  });

  it("drops every verdict when proof arrives, and when it is lost, each on its own", async () => {
    for (const event of ["onReady", "onDisconnect"]) {
      const { runtime, options, keep, size } = await started();
      await keep();
      expect(size()).toBe(1);
      options[event]();
      expect(size()).toBe(0);
      await runtime.stop();
    }
  });

  it("drops one person's verdicts for their hint, and everyone's for an empty or unknown one", async () => {
    for (const [payload, left] of [[`u:${OTHER}`, 1], [`u:${PERSON}`, 0], ["", 0], ["garbage", 0], [undefined, 0]] as const) {
      const { runtime, options, keep, size } = await started();
      await keep();
      options.onNotification({ channel: "zeros_sign_in", payload });
      expect(size(), String(payload)).toBe(left);
      await runtime.stop();
    }
  });

  it("is one runtime per listener pool until stopped", async () => {
    const first = startSessionVerdicts("on", pool, { pool: {} as pg.Pool }, logger)!;
    expect(startSessionVerdicts("on", pool, { pool: {} as pg.Pool }, logger)).toBe(first);
    expect(startSessionVerdicts("off", pool, { pool: {} as pg.Pool }, logger)).toBeUndefined();
    await first.stop();
    expect(startSessionVerdicts("on", pool, { pool: {} as pg.Pool }, logger)).not.toBe(first);
  });
});
