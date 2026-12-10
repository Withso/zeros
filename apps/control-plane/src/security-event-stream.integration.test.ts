import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { withSystemTx } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { createSecurityEventRoutes, PostgresSecurityEventBroker } from "./security-events.js";
import { CloudV2Store } from "./cloud/store.js";
import { grantTestPro } from "./test-pro.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("security event stream token lifetime through the router and PostgreSQL", () => {
  let pool: pg.Pool, app: Hono, user: AuthedUser, broker: PostgresSecurityEventBroker;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, statement_timeout: 10_000 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    const suffix = randomUUID(), now = Math.floor(Date.now()/1000);
    user = await ensureUser(pool, { provider: "workos", providerSubject: `user_stream_${suffix}`, email: `stream-${suffix}@example.test`, displayName: "Stream",
      session: { id: `session_${suffix}`, clientKind: "desktop", authTime: now, tokenExpiresAt: now+300 } });
    await pool.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at,provider_session_expires_at)
      VALUES($1,$2,$3,'desktop',now()+interval '5 minutes',now()+interval '1 day')`, [user.authentication.sessionId, user.identity.subject, user.id]);
    broker = new PostgresSecurityEventBroker(pool);
    app = new Hono();
    app.use("*", async (c, next) => { c.set("user", user); await next(); });
    app.route("/", createSecurityEventRoutes(pool, broker));
  });
  afterEach(async () => { await broker.stop(); vi.restoreAllMocks(); });

  it("announces the account stream and its address only where this deployment offers it", async () => {
    const ready = async (routes: Hono) => {
      const controller = new AbortController(), response = await routes.request("/v1/auth/events", { signal: controller.signal });
      const reader = response.body!.getReader();
      try { return new TextDecoder().decode((await reader.read()).value); } finally { controller.abort(); await reader.cancel().catch(() => {}); }
    };
    expect(await ready(app)).toContain('"features":["catalog-events-v1"]}');
    const offered = new Hono();
    offered.use("*", async (c, next) => { c.set("user", user); await next(); });
    offered.route("/", createSecurityEventRoutes(pool, broker, { accountStreamUrl: "wss://realtime.example.test/v2/cloud/account-stream" }));
    expect(await ready(offered)).toContain('"features":["catalog-events-v1","account-stream-v1"],"accountStreamUrl":"wss://realtime.example.test/v2/cloud/account-stream"}');
  });

  it("names the account stream in the snapshot only with topics-v1 offered, leaving the snapshot otherwise unchanged", async () => {
    const URL = "wss://realtime.example.test/v2/cloud/account-stream";
    const snapshot = async (offers: Parameters<typeof createSecurityEventRoutes>[2]) => {
      const routes = new Hono();
      routes.use("*", async (c, next) => { c.set("user", user); await next(); });
      routes.route("/", createSecurityEventRoutes(pool, broker, offers));
      const response = await routes.request("/v1/auth/snapshot");
      expect(response.status).toBe(200);
      return await response.json() as Record<string, unknown>;
    };
    const plain = await snapshot({ accountStreamUrl: URL });
    expect(plain).not.toHaveProperty("accountStreamUrl");
    expect(plain).not.toHaveProperty("accountStreamFeatures");
    expect(await snapshot({ topics: true })).not.toHaveProperty("accountStreamUrl");
    const offered = await snapshot({ accountStreamUrl: URL, topics: true });
    expect(offered).toMatchObject({ accountStreamUrl: URL, accountStreamFeatures: ["topics-v1"], account: plain.account, cursor: plain.cursor });
    expect(Object.keys(offered).sort()).toEqual([...Object.keys(plain), "accountStreamFeatures", "accountStreamUrl"].sort());
  });

  it("announces security-resume-v1 only with AUTH_EVENTS_RESUME, and a resumed stream replays from its cursor", async () => {
    const read = async (routes: Hono, path = "/v1/auth/events") => {
      const controller = new AbortController(), response = await routes.request(path, { signal: controller.signal });
      const reader = response.body!.getReader();
      try { return new TextDecoder().decode((await reader.read()).value); } finally { controller.abort(); await reader.cancel().catch(() => {}); }
    };
    expect(await read(app)).not.toContain("security-resume-v1");
    const resuming = new Hono();
    resuming.use("*", async (c, next) => { c.set("user", user); await next(); });
    resuming.route("/", createSecurityEventRoutes(pool, broker, { resume: true }));
    expect(await read(resuming)).toContain('"features":["catalog-events-v1","security-resume-v1"]');
    // A resume skips the snapshot: the stream itself replays what committed after the cursor the client already holds.
    const cursor = (await (await resuming.request("/v1/auth/snapshot")).json()).cursor as number;
    await pool.query("INSERT INTO security_events(kind,user_id,provider_session_id) VALUES('session.revoked',$1,$2)",
      [user.id, user.authentication.sessionId]);
    const controller = new AbortController(), response = await resuming.request(`/v1/auth/events?after=${cursor}`, { signal: controller.signal });
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
      let text = "";
      while (!text.includes("event: session.revoked\n")) { const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value); }
      expect(text).toContain(`"cursor":${cursor}`);
      expect(text).toContain("event: session.revoked\n");
    } finally { clearTimeout(timeout); controller.abort(); await reader.cancel().catch(() => {}); }
  });

  it("replays a membership removal committed between a resumed stream's cursor and its open", async () => {
    const org = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Leaving',$3,false)", [org, `leaving-${org}`, user.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, user.id]);
    const resuming = new Hono();
    resuming.use("*", async (c, next) => { c.set("user", user); await next(); });
    resuming.route("/", createSecurityEventRoutes(pool, broker, { resume: true }));
    const cursor = (await (await resuming.request("/v1/auth/snapshot")).json()).cursor as number;
    // As the member-removal route commits it: the membership row and its security event in one transaction.
    await pool.query(`WITH removed AS (DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2 RETURNING org_id)
      INSERT INTO security_events(kind,user_id,org_id,authorization_revision,payload)
      SELECT 'organization.access_revoked',$2,org_id,1,jsonb_build_object('reason','zeros_member_removed') FROM removed`, [org, user.id]);
    const controller = new AbortController(), response = await resuming.request(`/v1/auth/events?after=${cursor}`, { signal: controller.signal });
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
      let text = "";
      while (!text.includes("event: organization.access_revoked\n")) { const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value); }
      expect(text).toContain("event: organization.access_revoked\n");
      expect(text).toContain(`"organizationId":"${org}"`);
    } finally { clearTimeout(timeout); controller.abort(); await reader.cancel().catch(() => {}); }
  });

  it("announces catalog events and replays a committed writer across the snapshot-to-stream gap", async () => {
    const org = randomUUID(), controller = new AbortController();
    await grantTestPro(pool, user.id);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Catalog',$3,false,true)", [org, `catalog-${org}`, user.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, user.id]);
    const snapshot = await (await app.request("/v1/auth/snapshot")).json();
    const workspace = await new CloudV2Store(pool).createWorkspace({ id: randomUUID(), organizationId: org,
      creatorUserId: user.id, repository: "fixture/project", branch: "topic", baseBranch: "main", name: "Catalog", computerBuildId: null });
    const response = await app.request(`/v1/auth/events?after=${snapshot.cursor}`, { signal: controller.signal });
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    const timeout = setTimeout(() => controller.abort(), 2000);
    try {
      let text = decoder.decode((await reader.read()).value);
      expect(text).toContain('"features":["catalog-events-v1"]');
      while (!text.includes('"change":"created"')) {
        const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value);
      }
      expect(text).toContain(`"workspaceId":"${workspace.id}"`);
      expect(text).toContain('"change":"created"');
      await pool.query("UPDATE cloud_v2_workspaces SET title='Next' WHERE id=$1", [workspace.id]);
      while (!text.includes('"change":"document"')) {
        const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value);
      }
      expect(text).toContain('"change":"document"');
    } finally { clearTimeout(timeout); controller.abort(); await reader.cancel(); }
  });

  it("does not call an expired access token a revoked session after a held database await", async () => {
    const holder = await pool.connect(), controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(1936024437,1702258030) /*lock_purpose='security-event-publish'*/");
      // A pending event: the stream's read takes the publication lock only while one awaits delivery.
      await pool.query("INSERT INTO security_events(kind,user_id,account_revision,payload) VALUES('account.authorization_changed',$1,1,'{}'::jsonb)", [user.id]);
      user.authentication.tokenExpiresAt = Math.floor(Date.now()/1000)+4;
      const response = await app.request("/v1/auth/events", { signal: controller.signal });
      expect(response.status).toBe(200);
      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = decoder.decode((await reader.read()).value);
      expect(text).toContain("event: ready\n");
      await vi.waitFor(async () => {
        const blocked = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
          AND query LIKE '%pg_advisory_xact_lock(1936024437, 1702258030)%'`);
        expect(blocked.rowCount).toBe(1);
      });
      await vi.waitFor(async () => {
        expect((await pool.query("SELECT clock_timestamp() >= to_timestamp($1) AS expired", [user.authentication.tokenExpiresAt])).rows[0].expired).toBe(true);
      }, { timeout: 6000 });
      await holder.query("COMMIT");
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value); }
      expect(text).not.toContain("event: session.revoked");
      expect(text).not.toContain("authentication_changed");
      user.authentication.tokenExpiresAt = Math.floor(Date.now()/1000)+300;
      expect((await app.request("/v1/auth/snapshot")).status).toBe(200);
    } finally { controller.abort(); await holder.query("ROLLBACK"); holder.release(); await reader?.cancel(); }
  }, 10_000);

  it("ends an idle stream before token expiry so a fresh-token reconnect succeeds", async () => {
    user.authentication.tokenExpiresAt = Math.floor(Date.now()/1000)+4;
    const controller = new AbortController();
    try {
      const response = await app.request("/v1/auth/events", { signal: controller.signal });
      const text = await response.text();
      expect(text).toContain("event: ready\n");
      expect(text).not.toContain("event: session.revoked");
      expect(Date.now()/1000).toBeLessThan(user.authentication.tokenExpiresAt);
      user.authentication.tokenExpiresAt = Math.floor(Date.now()/1000)+300;
      const reconnected = await app.request("/v1/auth/events", { signal: controller.signal });
      const reader = reconnected.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: ready\n");
      await reader.cancel();
    } finally { controller.abort(); }
  }, 10_000);

  it("still sends the exact durable session revocation and closes before the token expires", async () => {
    const holder = await pool.connect(), controller = new AbortController(), decoder = new TextDecoder();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      await holder.query("BEGIN");
      // Publish after the event commits; an earlier scan may legitimately send the fallback revocation.
      await holder.query("SELECT pg_advisory_xact_lock(1936024437,1702258030) /*lock_purpose='security-event-publish'*/");
      // Pending already, so the stream's first read waits on the publication lock until the revocation has committed.
      await pool.query("INSERT INTO security_events(kind,user_id,account_revision,payload) VALUES('account.authorization_changed',$1,1,'{}'::jsonb)", [user.id]);
      const response = await app.request("/v1/auth/events", { signal: controller.signal });
      reader = response.body!.getReader();
      expect(decoder.decode((await reader.read()).value)).toContain("event: ready\n");
      await withSystemTx(pool, async tx => {
        await tx.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE provider_session_id=$1", [user.authentication.sessionId]);
        await tx.query("INSERT INTO security_events(kind,user_id,provider_session_id) VALUES('session.revoked',$1,$2)", [user.id, user.authentication.sessionId]);
      });
      await holder.query("COMMIT");
      let text = "";
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value); }
      expect(text).toContain("event: session.revoked\n");
      const data = text.split("\n").find(line => line.startsWith("data: ") && line.includes('"kind":"session.revoked"'));
      expect(data).toBeDefined();
      expect(JSON.parse(data!.slice(6))).toMatchObject({ kind: "session.revoked", sequence: expect.any(Number) });
    } finally { controller.abort(); await holder.query("ROLLBACK"); holder.release(); await reader?.cancel(); }
  });
});
