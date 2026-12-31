import { hostedTestEnv } from "../test-hosted-env.js";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { IOS_PUSH_ELIGIBLE_SESSION } from "./store.js";
import { createApp } from "../app.js";
import { ensureUser } from "../auth.js";
import { Hono } from "hono";
import { PostgresSecurityEventBroker } from "../security-events.js";
import { requestTiming } from "../request-timing.js";
import { loadConfig } from "../config.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { workosTestEnv } from "../test-workos-env.js";
import type { RequestDatabaseCost } from "../request-timing.js";

const database = process.env.TEST_DATABASE_URL;
const prefix = "/v1/ios/push";
const fixtureToken = (name: string) => Buffer.from("fake-test-only-" + name).toString("hex");
const installation = (installationId = randomUUID()) => ({
  installationId, deviceToken: fixtureToken(installationId), apnsEnvironment: "sandbox",
  bundleId: "build.zeros.ios.alpha", appVersion: "1.2.0-alpha.1",
});
const activity = (installationId: string, activityId = "example") => ({
  installationId, activityId, token: fixtureToken("activity"),
});

const liveRegistrations = `SELECT i.user_id,i.installation_id,i.provider,i.provider_session_id,i.bundle_id,
  i.apns_environment,i.device_box,i.push_to_start_box,
  COALESCE((SELECT jsonb_agg(jsonb_build_array(a.activity_id,a.apns_environment,a.token_box))
    FROM ios_push_activities a WHERE (a.user_id,a.installation_id)=(i.user_id,i.installation_id)),'[]'::jsonb) activities
  FROM ios_push_installations i JOIN auth_sessions s USING(user_id,provider,provider_session_id)
  JOIN users u ON u.id=i.user_id JOIN user_identities x ON x.user_id=u.id AND x.provider=s.provider AND x.provider_sub=s.provider_sub
  WHERE i.user_id=$1 AND ${IOS_PUSH_ELIGIBLE_SESSION}
    AND u.auth_status='active' AND u.deleted_at IS NULL AND x.status='active'`;

describe.skipIf(!database)("iOS push registrations", () => {
  let pool: pg.Pool, jwks: Server, privateKey: CryptoKey, jwksUrl: string;
  let broker: PostgresSecurityEventBroker;
  const ring = randomBytes(32).toString("base64url");
  const env = workosTestEnv(), audience = "https://api.example.test";
  const costs: RequestDatabaseCost[] = [];
  function service(options: { enabled?: boolean; keys?: boolean; channel?: string; rotatedKey?: string } = {}) {
    const config = loadConfig({
      ...env, DATABASE_URL: database, NODE_ENV: "test", ...hostedTestEnv(options.channel ?? "alpha"), RAILWAY_ENVIRONMENT_NAME: options.channel ?? "alpha",
      AUTH_JWKS_URL: jwksUrl, AUTH_AUDIENCE: audience,
      AUTH_IOS_CLIENT_ID: options.enabled === false ? "" : "client_phone",
      CLOUD_WORKSPACE_SECRET_KEY_V1: options.keys === false ? undefined : ring,
      ...(options.rotatedKey ? { CLOUD_WORKSPACE_SECRET_KEYS_JSON: JSON.stringify({ 2: options.rotatedKey }),
        CLOUD_WORKSPACE_SECRET_CURRENT_KEY_VERSION: "2" } : {}),
    });
    return createApp(config, pool, { from: null, token: null, apiUrl: "", inviteLinkBase: "" }, {
      securityEventBroker: broker, requestCostObserver: cost => { costs.push(cost); },
    });
  }
  async function person(client = "client_phone", subject = "user_" + randomUUID()) {
    const sid = randomUUID();
    const bearer = await new SignJWT({
      sid, client_id: client, "https://zeros.build/email": subject + "@example.test",
      "https://zeros.build/email_verified": true,
    }).setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuer(env.AUTH_ISSUER!)
      .setAudience(audience).setSubject(subject).setJti(randomUUID()).setIssuedAt().setExpirationTime("1h").sign(privateKey);
    return { subject, sid, bearer };
  }
  type Person = Awaited<ReturnType<typeof person>>;
  let app: ReturnType<typeof service>;
  function call(p: Person, method: string, path: string, body?: unknown, target = app) {
    return target.request(prefix + path, { method, headers: { authorization: "Bearer " + p.bearer, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function ok(response: Promise<Response>) {
    const result = await response;
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: true });
  }

  beforeAll(async () => {
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    const publicKey = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
    jwks = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [publicKey] }));
    });
    await new Promise<void>(done => jwks.listen(0, "127.0.0.1", done));
    const address = jwks.address();
    if (!address || typeof address === "string") throw new Error("Fixture is unavailable");
    jwksUrl = "http://127.0.0.1:" + address.port + "/jwks.json";
    pool = new pg.Pool({ connectionString: database, max: 12 });
    broker = new PostgresSecurityEventBroker(pool);
  });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); app = service(); costs.length = 0; });
  afterAll(async () => { await broker.stop(); await pool.end(); await new Promise(done => jwks.close(done)); });

  it("keeps all routes closed when disabled and admits only a verified phone when enabled", async () => {
    const disabled = service({ enabled: false });
    const p = await person(), row = installation(), child = activity(row.installationId);
    for (const [method, path, body] of [
      ["PUT", "/installations", row], ["PUT", "/activities", child],
      ["DELETE", "/installations/" + row.installationId, undefined],
      ["DELETE", "/installations/" + row.installationId + "/activities/example", undefined],
    ] as const) {
      const unavailable = await disabled.request(prefix + path, { method });
      expect(unavailable.status).toBe(404);
      expect(await unavailable.json()).toEqual({ error: "not_found" });
      for (const client of ["client_desktop", "client_web"]) {
        const denied = await call(await person(client), method, path, body);
        expect(denied.status).toBe(403);
        expect((await denied.json()).error.code).toBe("ios_session_required");
      }
    }
    expect((await app.request(prefix + "/installations", { method: "PUT" })).status).toBe(401);
    await ok(call(p, "PUT", "/installations", row));
  });

  it("preserves both APNs environments on Alpha and validates the deployment bundle", async () => {
    const p = await person(), row = installation();
    for (const environment of ["production", "sandbox"]) {
      await ok(call(p, "PUT", "/installations", { ...row, apnsEnvironment: environment }));
      const old = await pool.query("SELECT 1 FROM ios_push_activities WHERE installation_id=$1", [row.installationId]);
      expect(old.rowCount).toBe(0);
      await ok(call(p, "PUT", "/activities", activity(row.installationId)));
      const found = await pool.query(`SELECT i.apns_environment device,a.apns_environment activity FROM ios_push_installations i
        JOIN ios_push_activities a USING(user_id,installation_id) WHERE i.installation_id=$1`, [row.installationId]);
      expect(found.rows).toEqual([{ device: environment, activity: environment }]);
    }
    expect((await call(p, "PUT", "/installations", { ...row, bundleId: "build.zeros.ios" })).status).toBe(400);
    const production = service({ channel: "production" });
    expect((await call(p, "PUT", "/installations", row, production)).status).toBe(400);
    await ok(call(p, "PUT", "/installations", { ...row, bundleId: "build.zeros.ios" }, production));
  });

  it("allows same-account takeover and keeps another account's matching installation independent", async () => {
    const first = await person(), next = await person("client_phone", first.subject), other = await person();
    const row = installation(), child = activity(row.installationId), path = "/installations/" + row.installationId;
    await ok(call(first, "PUT", "/installations", row));
    await ok(call(first, "PUT", "/activities", child));
    await pool.query("UPDATE ios_push_installations SET push_to_start_box=device_box WHERE installation_id=$1", [row.installationId]);
    await ok(call(other, "PUT", "/installations", { ...row, deviceToken: fixtureToken("other phone") }));
    await ok(call(other, "PUT", "/activities", child));
    await ok(call(next, "PUT", "/installations", row));
    for (const [method, endpoint, body] of [["PUT", "/activities", child], ["DELETE", path + "/activities/example", undefined]] as const) {
      const result = await call(first, method, endpoint, body);
      expect(result.status).toBe(404);
      expect((await result.json()).error.code).toBe("not_found");
    }
    await ok(call(first, "DELETE", path));
    const state = await pool.query(`SELECT i.provider_session_id=$1 current,i.push_to_start_box IS NULL cleared,
      count(a.activity_id)::int activities FROM ios_push_installations i LEFT JOIN ios_push_activities a USING(user_id,installation_id)
      GROUP BY i.user_id,i.installation_id ORDER BY current DESC`, [next.sid]);
    expect(state.rows).toEqual([{ current: true, cleared: true, activities: 0 }, { current: false, cleared: true, activities: 1 }]);
    await ok(call(next, "DELETE", path));
    await ok(call(next, "DELETE", path));
    await ok(call(other, "DELETE", path + "/activities/example"));
    await ok(call(other, "DELETE", path + "/activities/example"));
  });

  it("fails closed for secret storage, keeps deletion available and returns fixed validation errors", async () => {
    const noKeys = service({ keys: false }), p = await person(), row = installation();
    const absent = await call(p, "PUT", "/installations", row, noKeys);
    expect(absent.status).toBe(503);
    expect((await absent.json()).error.code).toBe("push_registration_unavailable");
    await ok(call(p, "DELETE", "/installations/" + row.installationId, undefined, noKeys));
    for (const bad of [{ ...row, appVersion: "01.2.3" }, { ...row, unexpected: true },
      { ...row, deviceToken: "odd" }, { ...row, deviceToken: "aa".repeat(257) }]) {
      const res = await call(p, "PUT", "/installations", bad);
      expect(res.status).toBe(400);
      const output = await res.text();
      expect(JSON.parse(output).error.code).toBe("invalid_request");
      expect(output.includes(bad.deviceToken)).toBe(false);
    }
    const large = await call(p, "PUT", "/installations", { ...row, extra: "x".repeat(4096) });
    expect(large.status).toBe(413);
    expect((await large.json()).error.code).toBe("payload_too_large");
  });

  it("keeps secret material out of replies, diagnostics and request-cost labels", async () => {
    const p = await person(), row = installation(), child = activity(row.installationId);
    const logs = (["log", "info", "warn", "error"] as const).map(method => vi.spyOn(console, method).mockImplementation(() => {}));
    try {
      await ok(call(p, "PUT", "/installations", row));
      const rejected = await call(p, "PUT", "/activities", { ...child, extra: child.token });
      expect(rejected.status).toBe(400);
      const diagnostics = JSON.stringify([await rejected.text(), costs.map(c => [c.operation, c.route]),
        ...logs.map(log => log.mock.calls)]);
      expect([row.deviceToken, child.token, p.bearer].some(value => diagnostics.includes(value))).toBe(false);
    } finally { for (const log of logs) log.mockRestore(); }
  });

  it("offers registration only to eligible phones on the existing ready event", async () => {
    for (const [client, keys, expected] of [
      ["client_phone", true, true], ["client_phone", false, false], ["client_desktop", true, false], ["client_web", true, false],
    ] as const) {
      const p = await person(client), controller = new AbortController();
      const res = await service({ keys }).request("/v1/auth/events", {
        headers: { authorization: "Bearer " + p.bearer }, signal: controller.signal,
      });
      const reader = res.body!.getReader(), decoder = new TextDecoder();
      try {
        let frame = "";
        while (!frame.includes("\n\n")) {
          const part = await reader.read();
          if (part.done) throw new Error("Missing ready frame");
          frame += decoder.decode(part.value, { stream: true });
        }
        const data = frame.split("\n").find(line => line.startsWith("data: "))!;
        expect(JSON.parse(data.slice(6)).features.includes("ios-push-registration-v1")).toBe(expected);
      } finally { controller.abort(); await reader.cancel(); }
    }
  });

  it("serializes concurrent registrations and evicts the oldest installation and activity", async () => {
    const p = await person(), oldest = installation();
    await ok(call(p, "PUT", "/installations", oldest));
    await pool.query("UPDATE ios_push_installations SET updated_at='2000-01-01'");
    const others = Array.from({ length: 20 }, () => installation());
    await Promise.all(others.map(row => ok(call(p, "PUT", "/installations", row))));
    const found = await pool.query("SELECT count(*)::int total, count(*) FILTER (WHERE installation_id=$1)::int oldest FROM ios_push_installations", [oldest.installationId]);
    expect(found.rows[0]).toEqual({ total: 20, oldest: 0 });
    const id = others[0]!.installationId;
    await ok(call(p, "PUT", "/activities", activity(id, "oldest")));
    await pool.query("UPDATE ios_push_activities SET updated_at='2000-01-01'");
    await Promise.all(Array.from({ length: 8 }, (_, i) => ok(call(p, "PUT", "/activities", activity(id, "a-" + i)))));
    expect((await pool.query("SELECT count(*)::int total,count(*) FILTER(WHERE activity_id='oldest')::int oldest FROM ios_push_activities")).rows[0])
      .toEqual({ total: 8, oldest: 0 });
  });

  it("fences expiry and revocation at the eligibility read and clears orphans on a material write", async () => {
    const first = await person(), next = await person("client_phone", first.subject), row = installation(), other = installation();
    await ok(call(first, "PUT", "/installations", row));
    await ok(call(first, "PUT", "/activities", activity(row.installationId)));
    await ok(call(next, "PUT", "/installations", other));
    const { rows: [owner] } = await pool.query("SELECT user_id FROM auth_sessions WHERE provider_session_id=$1", [first.sid]);
    const eligible = async () => (await pool.query(liveRegistrations, [owner.user_id])).rows;
    expect((await eligible()).length).toBe(2);
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=now()-interval '1 minute' WHERE provider_session_id=$1", [first.sid]);
    expect((await eligible()).length).toBe(1);
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=NULL,status='revoked',revoked_at=now() WHERE provider_session_id=$1", [first.sid]);
    expect((await eligible()).length).toBe(1);
    await ok(call(next, "PUT", "/installations", other));
    expect((await pool.query("SELECT count(*)::int n FROM ios_push_installations")).rows[0].n).toBe(2);
    await ok(call(next, "PUT", "/installations", { ...other, deviceToken: fixtureToken("rotated") }));
    expect((await pool.query("SELECT count(*)::int n FROM ios_push_installations")).rows[0].n).toBe(1);
    expect((await pool.query("SELECT count(*)::int n FROM ios_push_activities")).rows[0].n).toBe(0);
  });

  it("requires a recent verified bearer when the provider supplied no expiry", async () => {
    const p = await person(), row = installation();
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,client_kind,status)
      VALUES('workos',$1,$2,'unknown','active')`, [p.sid, p.subject]);
    await ok(call(p, "PUT", "/installations", row));
    const owner = (await pool.query("SELECT user_id FROM auth_sessions WHERE provider_session_id=$1", [p.sid])).rows[0].user_id;
    for (const [days, eligible] of [[29, true], [31, false], [null, false]] as const) {
      await pool.query(`UPDATE auth_sessions SET last_token_expires_at=now()-$2::int*interval '1 day'
        WHERE provider_session_id=$1 AND provider_session_expires_at IS NULL`, [p.sid, days]);
      expect((await pool.query(liveRegistrations, [owner])).rowCount).toBe(eligible ? 1 : 0);
    }
    const next = await person("client_phone", p.subject);
    await ok(call(next, "PUT", "/installations", installation()));
    expect((await pool.query("SELECT 1 FROM ios_push_installations WHERE installation_id=$1", [row.installationId])).rowCount).toBe(0);
  });

  it("transfers a destination to the last verified account and removes its previous activities", async () => {
    const first = await person(), next = await person(), row = installation();
    await ok(call(first, "PUT", "/installations", row));
    await ok(call(first, "PUT", "/activities", activity(row.installationId)));
    await ok(call(next, "PUT", "/installations", { ...row, installationId: randomUUID() }));
    const eligibleCount = async (p: Person) => {
      const owner = (await pool.query("SELECT user_id FROM auth_sessions WHERE provider_session_id=$1", [p.sid])).rows[0].user_id;
      return (await pool.query(liveRegistrations, [owner])).rowCount;
    };
    expect(await eligibleCount(first)).toBe(0);
    expect(await eligibleCount(next)).toBe(1);
    expect((await pool.query("SELECT 1 FROM ios_push_activities")).rowCount).toBe(0);
  });

  it("recognizes shared destinations across retained key versions and separates their APNs environments", async () => {
    const p = await person(), other = await person(), row = installation();
    const rotated = service({ rotatedKey: randomBytes(32).toString("base64url") });
    await ok(call(p, "PUT", "/installations", row));
    await ok(call(other, "PUT", "/installations", { ...row, installationId: randomUUID() }, rotated));
    await ok(call(p, "PUT", "/installations", { ...row, apnsEnvironment: "production" }));
    expect((await pool.query("SELECT 1 FROM ios_push_installations")).rowCount).toBe(2);
    await ok(call(p, "PUT", "/installations", { ...row, installationId: randomUUID() }));
    expect((await pool.query("SELECT 1 FROM ios_push_installations WHERE provider_session_id=$1", [other.sid])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM ios_push_installations")).rowCount).toBe(2);
  });

  it("keeps exactly one destination after concurrent registrations from two accounts", async () => {
    const first = await person(), second = await person(), row = installation();
    await Promise.all([ok(call(first, "PUT", "/installations", row)),
      ok(call(second, "PUT", "/installations", { ...row, installationId: randomUUID() }))]);
    expect((await pool.query("SELECT 1 FROM ios_push_installations")).rowCount).toBe(1);
  });

  it("preserves both destinations when accounts swap them concurrently", async () => {
    const first = await person(), second = await person(), a = installation(), b = installation();
    await ok(call(first, "PUT", "/installations", a));
    await ok(call(second, "PUT", "/installations", b));
    await Promise.all([ok(call(first, "PUT", "/installations", { ...a, deviceToken: b.deviceToken })),
      ok(call(second, "PUT", "/installations", { ...b, deviceToken: a.deviceToken }))]);
    expect((await pool.query("SELECT 1 FROM ios_push_installations")).rowCount).toBe(2);
  });

  it("keeps a concurrent activity registration bound to its original destination owner", async () => {
    const first = await person(), next = await person(), row = installation();
    await ok(call(first, "PUT", "/installations", row));
    const [child] = await Promise.all([call(first, "PUT", "/activities", activity(row.installationId)),
      ok(call(next, "PUT", "/installations", { ...row, installationId: randomUUID() }))]);
    expect([200, 404]).toContain(child.status);
    expect((await pool.query("SELECT 1 FROM ios_push_activities")).rowCount).toBe(0);
  });

  it("moves a destination to a new installation id for the same person", async () => {
    const p = await person(), row = installation();
    await ok(call(p, "PUT", "/installations", row));
    await ok(call(p, "PUT", "/installations", { ...row, installationId: randomUUID() }));
    expect((await pool.query("SELECT 1 FROM ios_push_installations WHERE installation_id=$1", [row.installationId])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM ios_push_installations")).rowCount).toBe(1);
  });

  it("issues one business statement per route and writes no row or WAL on warm replay", async () => {
    const p = await person(), row = installation(), child = activity(row.installationId);
    await ok(call(p, "PUT", "/installations", row));
    await ok(call(p, "PUT", "/activities", child));
    const user = await ensureUser(pool, { provider: "workos", providerSubject: p.subject, email: p.subject + "@example.test", displayName: null,
      session: { id: p.sid, clientKind: "ios", authTime: null, tokenExpiresAt: Math.floor(Date.now() / 1000) + 3600 } });
    const { createIosPushRoutes } = await import("./routes.js");
    // The routes run on one session of their own, so the WAL it counts is theirs. The server's insert position also
    // moves for autovacuum, checkpoints and every other test file sharing the server.
    const routes = new pg.Pool({ connectionString: database, max: 1 });
    onTestFinished(() => routes.end());
    const endpoint = new Hono();
    endpoint.use("*", requestTiming({ slowMs: Infinity, databasePool: routes, costObserver: cost => { costs.push(cost); } }));
    endpoint.use("*", async (c, next) => { c.set("user", user); await next(); });
    endpoint.route("/", createIosPushRoutes(routes, "zeros-ios-alpha", { currentKeyVersion: 1, keys: { 1: ring } }));
    const send = (method: string, path: string, data?: unknown) => endpoint.request(prefix + path, { method,
      headers: { "content-type": "application/json" }, ...(data ? { body: JSON.stringify(data) } : {}) });
    const stamps = async () => (await pool.query(`SELECT 'i' kind,xmin::text,xmax::text,updated_at FROM ios_push_installations
      UNION ALL SELECT 'a',xmin::text,xmax::text,updated_at FROM ios_push_activities ORDER BY kind`)).rows;
    /** WAL records the routes' session has written. A session publishes its statistics when it next goes idle, at once
     * only when forced, so they are read in a later statement of that session. */
    const wal = async () => {
      const client = await routes.connect();
      try {
        await client.query("SELECT pg_stat_force_next_flush()");
        return Number((await client.query("SELECT wal_records FROM pg_stat_get_backend_wal(pg_backend_pid())")).rows[0].wal_records);
      } finally { client.release(); }
    };
    const events = async () => (await pool.query("SELECT count(*)::int n FROM security_events")).rows[0].n;
    const before = await stamps(), notices = await events();
    // The session's first read of rows written above may set their hint bits, which with data checksums logs a page
    // image once. That replay must not write a row either (stamps).
    await ok(send("PUT", "/installations", row));
    await ok(send("PUT", "/activities", child));
    costs.length = 0;
    const start = await wal();
    await ok(send("PUT", "/installations", row));
    await ok(send("PUT", "/activities", child));
    expect(await wal()).toBe(start);
    expect(await stamps()).toEqual(before);
    await ok(send("PUT", "/installations", { ...row, deviceToken: fixtureToken("rotated phone") }));
    await ok(send("PUT", "/activities", { ...child, token: fixtureToken("rotated activity") }));
    expect((await stamps())[0].xmin === before[0].xmin).toBe(false);
    // The same count sees a write.
    expect(await wal()).toBeGreaterThan(start);
    await ok(send("DELETE", "/installations/" + row.installationId + "/activities/" + child.activityId));
    await ok(send("DELETE", "/installations/" + row.installationId));
    expect(await events()).toBe(notices);
    expect(costs).toHaveLength(6);
    for (const cost of costs) expect({ tx: cost.transactions, statements: cost.sqlStatements, calls: cost.queriesCompleted })
      .toEqual({ tx: 1, statements: 5, calls: 3 });
  });
});
