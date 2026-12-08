import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequestAuthenticator, type AuthedUser, type RequestAuthentication } from "./auth.js";
import { AUTH_CLAIM_NAMESPACE } from "./auth-token-contract.js";
import type { Config } from "./config.js";
import { withSystemTx } from "./db.js";
import { ExecutionAuthorizationCache } from "./cloud/execution/authorization-cache.js";
import { SIGN_IN_VERDICT_MAX_AGE_MS, SIGN_IN_VERDICT_TRIGGER_CHECK, SIGN_IN_VERDICT_TRIGGERS } from "./sign-in-verdicts.js";
import { createSessionVerdicts, startSessionVerdicts, type SessionVerdict,
  type SessionVerdictRuntime } from "./session-verdicts.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ISSUER = "https://identity.example.test/user_management/client_desktop", AUDIENCE = "https://api.example.test";

// AUTH_SESSION_VERDICTS: one database sign-in check per session (not per token) per process, dropped by every change
// the check reads, and never kept without a proven LISTEN session.
database("session verdicts across token renewals", () => {
  let pool: pg.Pool, listenerPool: pg.Pool, server: Server, privateKey: KeyLike, config: Config;
  let runtime: SessionVerdictRuntime | undefined;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 });
    listenerPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    const jwk = { ...await exportJWK(keys.publicKey), kid: "test", alg: "RS256", use: "sig" };
    server = createServer((_, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ keys: [jwk] })); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    config = { auth: { provider: "workos", issuer: ISSUER, jwksUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`,
      audience: AUDIENCE, webClientId: "client_web", desktopClientId: "client_desktop" } } as unknown as Config;
  });
  beforeEach(() => resetMigratedTestDatabase(pool));
  afterEach(async () => { vi.restoreAllMocks(); await runtime?.stop(); runtime = undefined; });
  afterAll(async () => { await new Promise(resolve => server.close(resolve)); await listenerPool.end(); await pool.end(); });

  const person = () => ({ sub: `user_${randomUUID()}`, sid: `session_${randomUUID()}` });
  let renewal = 0;
  /** Each call is a new access token of the session: another jti and a later expiry. */
  const token = (who: { sub: string; sid: string }, claims: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sid: who.sid, client_id: "client_desktop", [`${AUTH_CLAIM_NAMESPACE}email`]: `${who.sub}@example.test`,
      [`${AUTH_CLAIM_NAMESPACE}email_verified`]: true, ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(ISSUER).setAudience(AUDIENCE).setSubject(who.sub)
      .setJti(randomUUID()).setIssuedAt(now).setExpirationTime(now + 300 + ++renewal).sign(privateKey);
  };
  const started = async (pool_ = listenerPool) => {
    runtime = startSessionVerdicts("on", pool_, { pool, intervalMs: 300 }, { log: () => {}, error: () => {} });
    await vi.waitFor(() => expect(runtime!.healthy()).toBe(true), { timeout: 5_000 });
    return runtime!;
  };
  const signIn = (sessions?: SessionVerdictRuntime["verdicts"], tokens?: ExecutionAuthorizationCache<AuthedUser>) => {
    const authenticate = createRequestAuthenticator(config, pool, tokens, sessions);
    return async (bearer: string, path = "/v1/me"): Promise<AuthedUser> => {
      const result: RequestAuthentication = await authenticate({ authorization: `Bearer ${bearer}`, method: "GET", path });
      if ("status" in result) throw Object.assign(new Error("refused"), result.body.error, { status: result.status });
      return result.user;
    };
  };
  const transactions = async (run: () => Promise<unknown>) => {
    const scope = new AsyncLocalStorage<boolean>(), query = pg.Client.prototype.query;
    let count = 0;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (scope.getStore() && typeof args[0] === "string" && /^BEGIN\b/.test(args[0])) count += 1;
      return (query as (...values: unknown[]) => unknown).apply(this, args);
    } as never);
    try { await scope.run(true, run); } finally { spy.mockRestore(); }
    return count;
  };
  const refusedWithin = async (check: () => Promise<unknown>, ms: number) => {
    const begin = performance.now();
    while (performance.now() - begin < ms) {
      try { await check(); } catch (error) { return error as { status: number; code: string }; }
      await delay(10);
    }
    throw new Error(`still allowed after ${ms} ms`);
  };
  /** Signed in, with the account's first-sign-in writes settled: the next renewal is served from the kept verdict. */
  const kept = async (check: (bearer: string) => Promise<AuthedUser>, who: { sub: string; sid: string }) => {
    const user = await check(await token(who));
    await expect.poll(async () => transactions(async () => check(await token(who))), { timeout: 5_000 }).toBe(0);
    return user;
  };

  it("serves a renewed token of the session without the database check, with that token's own expiry", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), who = person();
    const user = await kept(check, who), renewed = await token(who);
    let served!: AuthedUser;
    expect(await transactions(async () => { served = await check(renewed); })).toBe(0);
    expect(served.id).toBe(user.id);
    expect(served.authentication).toMatchObject({ sessionId: who.sid, tokenExpiresAt: decodeJwt(renewed).exp });
    // Changed claims (here the email) are another verdict.
    expect(await transactions(async () => check(await token(who, { [`${AUTH_CLAIM_NAMESPACE}email`]: `other-${who.sub}@example.test` })))).toBeGreaterThan(0);
  });

  it("refuses the next token once the session is revoked in the gap", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), who = person();
    await kept(check, who);
    await withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test'
      WHERE provider='workos' AND provider_session_id=$1`, [who.sid]));
    expect(await refusedWithin(async () => check(await token(who)), 2_000)).toMatchObject({ status: 401, code: "session_revoked" });
  });

  it("refuses the next token once the account is deactivated", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), who = person();
    const user = await kept(check, who);
    await withSystemTx(pool, tx => tx.query(`UPDATE users SET auth_status='suspended' WHERE id=$1`, [user.id]));
    expect(await refusedWithin(async () => check(await token(who)), 2_000)).toMatchObject({ status: 401, code: "account_suspended" });
  });

  it("keeps a verdict across a membership change, which it does not contain, and matches the live check", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), live = signIn(), who = person();
    const user = await kept(check, who), org = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Team',$3,false)", [org, `team-${org}`, user.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, user.id]);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, user.id]);
    const renewed = await token(who);
    const served = await check(renewed);
    expect(served).toEqual(await live(renewed));
    expect(Object.keys(served).sort()).toEqual(["accountRevision", "accountStatus", "authentication", "avatarUrl", "displayName", "email", "id",
      "identity", "staffRole"]);
  });

  it("refuses a session revoked while the LISTEN session is deaf with its socket up, within the proof window", async () => {
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      const { verdicts } = await started(own), check = signIn(verdicts), who = person();
      await kept(check, who);
      await sessions.at(-1)!.query("UNLISTEN *");
      // The zeros_sign_in hint is lost; the verdict lapses with proof (three beats), not at its 300 s maximum age.
      await withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test'
        WHERE provider='workos' AND provider_session_id=$1`, [who.sid]));
      expect(await refusedWithin(async () => check(await token(who)), 1_500)).toMatchObject({ status: 401, code: "session_revoked" });
    } finally { await runtime?.stop(); runtime = undefined; await own.end(); }
  });

  it("refuses after proof returns from a deaf window that no request saw, and reads deletion recovery live", async () => {
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      const { verdicts } = await started(own), check = signIn(verdicts), who = person();
      await kept(check, who);
      expect(await transactions(async () => check(await token(who), "/v1/account/deletion"))).toBeGreaterThan(0);
      await sessions.at(-1)!.query("UNLISTEN *");
      await withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test'
        WHERE provider='workos' AND provider_session_id=$1`, [who.sid]));
      // No request while deaf: only the flush on regained proof drops the verdict the lost hint should have.
      await vi.waitFor(() => expect(runtime!.healthy()).toBe(false), { timeout: 5_000 });
      await vi.waitFor(() => expect(runtime!.healthy()).toBe(true), { timeout: 10_000 });
      await expect(check(await token(who))).rejects.toMatchObject({ status: 401, code: "session_revoked" });
    } finally { await runtime?.stop(); runtime = undefined; await own.end(); }
  }, 20_000);

  it("keeps nothing while its LISTEN session has never been proven", async () => {
    // A listener that cannot connect: every check stays live.
    const unreachable = new pg.Pool({ connectionString: "postgres://postgres@127.0.0.1:1/none", max: 1, connectionTimeoutMillis: 200 });
    unreachable.on("error", () => {});
    try {
      runtime = startSessionVerdicts("on", unreachable, { pool, intervalMs: 300 }, { log: () => {}, error: () => {} });
      const check = signIn(runtime.verdicts), who = person();
      await check(await token(who));
      expect(await transactions(async () => { await check(await token(who)); await check(await token(who)); })).toBe(2);
      expect(runtime.verdicts.cache.size).toBe(0);
    } finally { await runtime?.stop(); runtime = undefined; await unreachable.end(); }
  });

  it("checks live when a kept verdict names another session than the verified token", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), who = person();
    await kept(check, who);
    // A kept verdict that disagrees with its key (corruption, or a key that stopped binding the session) is not served.
    const entries = (verdicts.cache as unknown as { entries: Map<string, { value: SessionVerdict }> }).entries;
    for (const entry of entries.values()) entry.value = { ...entry.value,
      user: { ...entry.value.user, authentication: { ...entry.value.user.authentication, sessionId: "session_forged" } } };
    let served!: AuthedUser;
    expect(await transactions(async () => { served = await check(await token(who)); })).toBeGreaterThan(0);
    expect(served.authentication.sessionId).toBe(who.sid);
    expect(verdicts.counters.sessionMismatches).toBe(1);
  });

  it("checks a token for another session of the same person live, so that session's own revocation holds", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), who = person();
    const user = await kept(check, who), other = { sub: who.sub, sid: `session_${randomUUID()}` };
    // Inserting a session row notifies nothing, so the first session's verdict stays kept.
    await pool.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,status,revoked_at,revocation_reason)
      VALUES($1,$2,$3,'desktop','revoked',now(),'test')`, [other.sid, who.sub, user.id]);
    await expect(check(await token(other))).rejects.toMatchObject({ status: 401, code: "session_revoked" });
    expect(await transactions(async () => check(await token(who)))).toBe(0);
  });

  it("never serves a kept session verdict past its own check's bound through AUTH_SIGN_IN_CACHE's per-token entry", async () => {
    // Both caches on one fake clock, with every hint lost (no listener): only the bounds stand between a revocation and
    // the next request. A token renewed at 238 s is kept per token only until the check at 0 s plus 300 s.
    let now = 10_000_000;
    const clock = { monotonic: () => now, wall: () => now };
    const sessions = createSessionVerdicts({ mode: "on", healthy: () => true, ...clock });
    const tokens = new ExecutionAuthorizationCache<AuthedUser>({ mode: "on", healthy: () => true, maxAgeMs: SIGN_IN_VERDICT_MAX_AGE_MS, ...clock });
    const check = signIn(sessions, tokens), who = person();
    await check(await token(who));
    now += 238_000;
    const renewed = await token(who);
    expect(await transactions(async () => check(renewed))).toBe(0);
    await withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test'
      WHERE provider='workos' AND provider_session_id=$1`, [who.sid]));
    now += 61_999;
    await check(renewed);
    now += 1;
    await expect(check(renewed)).rejects.toMatchObject({ status: 401, code: "session_revoked" });
  });

  it("counts all seven 0293 triggers, and keeps nothing while one is disabled", async () => {
    expect((await pool.query(SIGN_IN_VERDICT_TRIGGER_CHECK.text)).rows[0].count).toBe(SIGN_IN_VERDICT_TRIGGERS.length);
    await pool.query("ALTER TABLE auth_sessions DISABLE TRIGGER sign_in_verdict_session");
    try {
      expect((await pool.query(SIGN_IN_VERDICT_TRIGGER_CHECK.text)).rows[0].count).toBe(SIGN_IN_VERDICT_TRIGGERS.length - 1);
      runtime = startSessionVerdicts("on", listenerPool, { pool, intervalMs: 300 }, { log: () => {}, error: () => {} });
      await delay(1_500);
      expect(runtime!.healthy()).toBe(false);
      const check = signIn(runtime!.verdicts), who = person();
      await check(await token(who));
      expect(await transactions(async () => check(await token(who)))).toBeGreaterThan(0);
      expect(runtime!.verdicts.cache.size).toBe(0);
    } finally { await pool.query("ALTER TABLE auth_sessions ENABLE TRIGGER sign_in_verdict_session"); }
    await vi.waitFor(() => expect(runtime!.healthy()).toBe(true), { timeout: 5_000 });
  });
});
