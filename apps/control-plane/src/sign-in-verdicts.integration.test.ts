import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequestAuthenticator, type RequestAuthentication } from "./auth.js";
import { AUTH_CLAIM_NAMESPACE } from "./auth-token-contract.js";
import { ExecutionAuthorizationCache } from "./cloud/execution/authorization-cache.js";
import type { Config } from "./config.js";
import { withSystemTx } from "./db.js";
import { SIGN_IN_VERDICT_INPUTS, SIGN_IN_VERDICT_TRIGGER_CHECK, SIGN_IN_VERDICT_TRIGGERS, startSignInVerdicts, type SignInVerdictRuntime } from "./sign-in-verdicts.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ISSUER = "https://identity.example.test/user_management/client_desktop", AUDIENCE = "https://api.example.test";

database("in-memory sign-in verdicts", () => {
  let pool: pg.Pool, listenerPool: pg.Pool, server: Server, privateKey: KeyLike, config: Config;
  let runtime: SignInVerdictRuntime | undefined;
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
  const token = (who: { sub: string; sid: string }, lifetime = 300) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sid: who.sid, client_id: "client_desktop", [`${AUTH_CLAIM_NAMESPACE}email`]: `${who.sub}@example.test`,
      [`${AUTH_CLAIM_NAMESPACE}email_verified`]: true })
      .setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(ISSUER).setAudience(AUDIENCE).setSubject(who.sub)
      .setJti(randomUUID()).setIssuedAt(now).setExpirationTime(now + lifetime).sign(privateKey);
  };
  const started = async () => {
    runtime = startSignInVerdicts("on", listenerPool, { log: () => {}, error: () => {} }, { pool, intervalMs: 300 });
    await vi.waitFor(() => expect(runtime!.healthy()).toBe(true), { timeout: 5_000 });
    return runtime!;
  };
  const signIn = (verdicts?: ExecutionAuthorizationCache<never> | SignInVerdictRuntime["verdicts"]) => {
    const authenticate = createRequestAuthenticator(config, pool, verdicts as SignInVerdictRuntime["verdicts"] | undefined);
    return async (bearer: string, path = "/v1/me") => {
      const result: RequestAuthentication = await authenticate({ authorization: `Bearer ${bearer}`, method: "GET", path });
      if ("status" in result) throw Object.assign(new Error("refused"), result.body.error, { status: result.status });
      return result.user;
    };
  };
  it("announces an existing account's new desktop sign-in on its first request to the sessions route", async () => {
    const check = createRequestAuthenticator({ ...config, signInNotices: true }, pool);
    const who = person();
    const visit = async () => check({ authorization: "Bearer " + await token(who), method: "GET", path: "/v1/auth/sessions" });
    await visit();
    expect((await pool.query("SELECT id FROM security_notification_outbox")).rowCount).toBe(0);
    who.sid = person().sid;
    await visit();
    expect((await pool.query("SELECT template FROM security_notification_outbox")).rows).toEqual([{ template: "signed_in" }]);
  });

  /** Transactions the work opens on any connection. */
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

  it("refuses a session revoked while the LISTEN session is deaf with its socket up, within the proof window", async () => {
    // A pool of its own: a replaced deaf session backs off the next replacement on the same listener.
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      runtime = startSignInVerdicts("on", own, { log: () => {}, error: () => {} }, { pool, intervalMs: 300 });
      await vi.waitFor(() => expect(runtime!.healthy()).toBe(true), { timeout: 5_000 });
      const check = signIn(runtime.verdicts), who = person(), bearer = await token(who);
      await check(bearer);
      await expect.poll(() => transactions(() => check(bearer)), { timeout: 5_000 }).toBe(0);
      await sessions.at(-1)!.query("UNLISTEN *");
      // Its zeros_sign_in hint is lost; the verdict lapses with proof (three beats), not at its 300 s maximum age.
      await withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test'
        WHERE provider='workos' AND provider_session_id=$1`, [who.sid]));
      expect(await refusedWithin(() => check(bearer), 1_500)).toMatchObject({ status: 401, code: "session_revoked" });
    } finally { await runtime?.stop(); runtime = undefined; await own.end(); }
  });

  it("counts all seven 0293 triggers, one table each of the check's inputs", async () => {
    expect((await pool.query(SIGN_IN_VERDICT_TRIGGER_CHECK.text)).rows[0].count).toBe(7);
    expect(new Set(SIGN_IN_VERDICT_TRIGGERS.map(([table]) => table))).toEqual(new Set(SIGN_IN_VERDICT_INPUTS));
  });

  it.each(SIGN_IN_VERDICT_TRIGGERS.map(([table, name]) => [table, name]))("keeps nothing while %s's %s is disabled", async (table, name) => {
    const errors: string[] = [];
    await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${name}`);
    try {
      expect((await pool.query(SIGN_IN_VERDICT_TRIGGER_CHECK.text)).rows[0].count).toBe(6);
      runtime = startSignInVerdicts("on", listenerPool, { log: () => {}, error: line => errors.push(line) }, { pool, intervalMs: 300 });
      await vi.waitFor(() => expect(errors.join()).toContain("6 of 7"), { timeout: 5_000 });
      expect(runtime.healthy()).toBe(false);
      const check = signIn(runtime.verdicts), bearer = await token(person());
      await check(bearer);
      expect(await transactions(() => check(bearer))).toBeGreaterThan(0);
      expect(runtime.verdicts.size).toBe(0);
    } finally { await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER ${name}`); }
    await vi.waitFor(() => expect(runtime!.healthy()).toBe(true), { timeout: 5_000 });
  });

  it("checks the database once per token, then refuses as soon as the session is revoked", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), who = person(), bearer = await token(who);
    // A first sign-in creates the account; its own writes drop the verdict it produced, once.
    const user = await check(bearer);
    await expect.poll(() => transactions(() => check(bearer)), { timeout: 5_000 }).toBe(0);
    verdicts.counters.hits = 0;
    expect(await transactions(async () => { for (let i = 0; i < 5; i++) expect((await check(bearer)).id).toBe(user.id); })).toBe(0);
    expect(verdicts.counters.hits).toBe(5);
    await withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test'
      WHERE provider='workos' AND provider_session_id=$1`, [who.sid]));
    expect(await refusedWithin(() => check(bearer), 2_000)).toMatchObject({ status: 401, code: "session_revoked" });
  });

  it("refuses a suspended account and a removed identity as soon as either commits", async () => {
    const { verdicts } = await started(), check = signIn(verdicts);
    const suspended = person(), suspendedToken = await token(suspended), suspendedUser = await check(suspendedToken);
    const removed = person(), removedToken = await token(removed);
    await check(removedToken); await check(suspendedToken); await check(removedToken);
    await withSystemTx(pool, tx => tx.query(`UPDATE users SET auth_status='suspended' WHERE id=$1`, [suspendedUser.id]));
    expect(await refusedWithin(() => check(suspendedToken), 2_000)).toMatchObject({ status: 401, code: "account_suspended" });
    await withSystemTx(pool, tx => tx.query(`UPDATE user_identities SET status='superseded' WHERE provider='workos' AND provider_sub=$1`, [removed.sub]));
    expect(await refusedWithin(() => check(removedToken), 2_000)).toMatchObject({ status: 401, code: "identity_superseded" });
  });

  it("checks a new token live, keeps verdicts across bookkeeping writes and never keeps a refusal", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), who = person();
    const first = await token(who), user = await check(first);
    await check(first);
    const second = await token(who);
    expect(await transactions(() => check(second))).toBe(1);
    // A renewal's bookkeeping (last_token_expires_at, last_seen_at) and a no-op profile write do not notify.
    await withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET last_seen_at=now()-interval '1 hour' WHERE provider_session_id=$1`, [who.sid]));
    await withSystemTx(pool, tx => tx.query(`UPDATE users SET email=email WHERE id=$1`, [user.id]));
    // Notifications arrive in commit order: once this later one is handled, a hint from the writes above would have been.
    const handled = verdicts.counters.invalidations;
    await withSystemTx(pool, tx => tx.query(`SELECT pg_notify('zeros_sign_in', $1)`, [`u:${randomUUID()}`]));
    await expect.poll(() => verdicts.counters.invalidations, { timeout: 5_000 }).toBe(handled + 1);
    expect(await transactions(async () => { await check(first); await check(second); })).toBe(0);
    await withSystemTx(pool, tx => tx.query(`UPDATE users SET auth_status='suspended' WHERE id=$1`, [user.id]));
    await refusedWithin(() => check(second), 2_000);
    await withSystemTx(pool, tx => tx.query(`UPDATE users SET auth_status='active' WHERE id=$1`, [user.id]));
    expect((await check(second)).id).toBe(user.id);
  });

  it("reads deletion recovery live, and every check while the listener is down", async () => {
    const { verdicts } = await started(), check = signIn(verdicts), who = person(), bearer = await token(who);
    await check(bearer); await check(bearer);
    expect(await transactions(() => check(bearer, "/v1/account/deletion"))).toBeGreaterThan(0);
    const down = new ExecutionAuthorizationCache<never>({ mode: "on", healthy: () => false });
    const live = signIn(down);
    await live(bearer);
    expect(await transactions(async () => { await live(bearer); await live(bearer); })).toBe(2);
    expect(down.size).toBe(0);
  });

  it("serves the live verdict in shadow mode and counts a refusal a kept verdict would have hidden", async () => {
    // No listener: nothing drops the kept verdict, which is exactly what shadow mode measures.
    const shadow = new ExecutionAuthorizationCache<never>({ mode: "shadow", healthy: () => true, maxAgeMs: 300_000 });
    const check = signIn(shadow), who = person(), bearer = await token(who);
    await check(bearer);
    expect(await transactions(() => check(bearer))).toBe(1);
    await withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test'
      WHERE provider_session_id=$1`, [who.sid]));
    await expect(check(bearer)).rejects.toMatchObject({ status: 401, code: "session_revoked" });
    expect(shadow.counters.mismatches).toBe(1);
    expect(shadow.mismatchCodes.get("session_revoked")).toBe(1);
  });

  it("knows every table the sign-in check reads, and each one notifies its person", async () => {
    const who = person(), check = signIn(), bearer = await token(who);
    const user = await check(bearer);
    // The view lists what a backend read since its last statistics flush: only a fresh connection running nothing
    // else gives the check's own reads.
    const fresh = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    const measured = createRequestAuthenticator(config, fresh);
    const measure = async (bearer: string) => { await measured({ authorization: `Bearer ${bearer}`, method: "GET", path: "/v1/me" }); };
    // Collect what each transaction read, just before it commits.
    const read = new Set<string>(), query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (args[0] === "COMMIT") {
        return (query as (...values: unknown[]) => Promise<pg.QueryResult<{ relname: string }>>).call(this,
          "SELECT relname FROM pg_stat_xact_user_tables WHERE coalesce(seq_scan,0)+coalesce(idx_scan,0)>0")
          .then(result => { for (const row of result.rows) read.add(row.relname); return (query as (...values: unknown[]) => unknown).apply(this, args); });
      }
      return (query as (...values: unknown[]) => unknown).apply(this, args);
    } as never);
    try { await measure(bearer); await measure(await token(who)); } finally { spy.mockRestore(); await fresh.end(); }
    expect(read.has("auth_sessions")).toBe(true);
    expect([...read].filter(table => !(SIGN_IN_VERDICT_INPUTS as readonly string[]).includes(table)).sort()).toEqual([]);
    const triggers = (await pool.query<{ relname: string }>(`SELECT DISTINCT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      JOIN pg_proc p ON p.oid=t.tgfoid WHERE NOT t.tgisinternal AND p.proname='notify_sign_in_verdict'`)).rows.map(row => row.relname);
    expect([...triggers].sort()).toEqual([...SIGN_IN_VERDICT_INPUTS].sort());

    const listener = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await listener.connect();
    const heard: string[] = [];
    listener.on("notification", notice => { if (notice.channel === "zeros_sign_in") heard.push(notice.payload ?? ""); });
    await listener.query("LISTEN zeros_sign_in");
    // A barrier notified after the write arrives after anything the write notified (commit order).
    const after = async (sql: string, values: unknown[]) => {
      heard.length = 0; await withSystemTx(pool, tx => tx.query(sql, values));
      await withSystemTx(pool, tx => tx.query(`SELECT pg_notify('zeros_sign_in', 'barrier')`));
      await expect.poll(() => heard.includes("barrier"), { timeout: 5_000 }).toBe(true);
      return [...new Set(heard)].filter(payload => payload !== "barrier");
    };
    const mine = `u:${user.id}`;
    try {
      expect(await after(`UPDATE auth_sessions SET last_seen_at=now(), last_token_expires_at=now()+interval '1 hour' WHERE provider_session_id=$1`, [who.sid])).toEqual([]);
      expect(await after(`UPDATE auth_sessions SET user_id=COALESCE(user_id,$2), client_kind=client_kind WHERE provider_session_id=$1`, [who.sid, user.id])).toEqual([]);
      expect(await after(`UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test' WHERE provider_session_id=$1`, [who.sid])).toEqual([mine]);
      expect(await after(`DELETE FROM auth_sessions WHERE provider_session_id=$1`, [who.sid])).toEqual([mine]);
      expect(await after(`UPDATE users SET display_name=display_name WHERE id=$1`, [user.id])).toEqual([]);
      expect(await after(`UPDATE users SET display_name='Renamed' WHERE id=$1`, [user.id])).toEqual([mine]);
      expect(await after(`UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1`, [user.id])).toEqual([mine]);
      expect(await after(`UPDATE user_identities SET status='revoked' WHERE provider_sub=$1`, [who.sub])).toEqual([mine]);
      const credential = Buffer.alloc(32, 7);
      expect(await after(`INSERT INTO workos_browser_sessions (credential_hash,kind,sealed_session,provider_session_id,provider_sub,email,
        access_token_expires_at,expires_at,revision) VALUES ($1,'session','sealed',$2,$3,$4,now()+interval '5 minutes',now()+interval '1 hour',1)`,
        [credential, who.sid, who.sub, `${who.sub}@example.test`])).toEqual([""]);
      expect(await after(`UPDATE workos_browser_sessions SET account_user_id=$2, account_revision=1 WHERE credential_hash=$1`, [credential, user.id])).toEqual(["", mine]);
      expect(await after(`UPDATE workos_browser_sessions SET updated_at=now(), revision=revision+1 WHERE credential_hash=$1`, [credential])).toEqual([]);
    } finally { await listener.end(); }
  });
});
