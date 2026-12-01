import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureUser, resolveAuthenticatedUser, type AuthedUser } from "./auth.js";
import { blockPreviewDesktopSessions } from "./preview-workos-revocation.js";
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
      const sid = user.authentication.sessionId!;
      const subject = user.identity.subject;
      const fresh = "session_fresh", unseen = "session_unseen";
      const signIn = (id: string) => resolveAuthenticatedUser(pool, {
        provider: "workos", providerSubject: subject, email: user.email, displayName: "Stream", avatarUrl: null,
        session: { id, clientKind: "desktop", authTime: null, tokenExpiresAt: Math.floor(Date.now() / 1000) + 300 },
      });
      const org = randomUUID();
      await grantTestPro(pool, user.id);
      await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Sign-out',$3,false,true)", [org, `signout-${org}`, user.id]);
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, user.id]);
      const store = new CloudV2Store(pool);
      const workspace = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: user.id,
        repository: "fixture/project", branch: "topic", baseBranch: "main", name: "Sign-out", computerBuildId: null });
      const ticketOptions = { workspaceId: workspace.id, kind: "connect" as const, userId: user.id, authority: user, ttlMs: 30_000 };
      const { token } = await store.issueToken(ticketOptions);
      expect((await store.appAccessSnapshot(workspace.id, [sid]))?.activeSessionIds).toEqual([sid]);
      await holder.query("BEGIN");
      // Publish after the event commits; an earlier scan may legitimately send the fallback revocation.
      await holder.query("SELECT pg_advisory_xact_lock(1936024437,1702258030) /*lock_purpose='security-event-publish'*/");
      const response = await app.request("/v1/auth/events", { signal: controller.signal });
      reader = response.body!.getReader();
      expect(decoder.decode((await reader.read()).value)).toContain("event: ready\n");
      await blockPreviewDesktopSessions(pool, subject, [sid, unseen]);
      await blockPreviewDesktopSessions(pool, subject, [sid, unseen]);
      await holder.query("COMMIT");
      let text = "";
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; text += decoder.decode(chunk.value); }
      expect(text).toContain("event: session.revoked\n");
      const data = text.split("\n").find(line => line.startsWith("data: ") && line.includes('"kind":"session.revoked"'));
      expect(data).toBeDefined();
      expect(JSON.parse(data!.slice(6))).toMatchObject({ kind: "session.revoked", sequence: expect.any(Number) });
      expect(await store.consumeConnectTicket(token, workspace.id)).toBeNull();
      expect((await store.appAccessSnapshot(workspace.id, [sid]))?.activeSessionIds).toEqual([]);
      await expect(store.issueToken(ticketOptions)).rejects.toMatchObject({ code: "session_revoked" });
      await expect(signIn(sid)).rejects.toMatchObject({ code: "session_revoked" });
      await expect(signIn(unseen)).rejects.toMatchObject({ code: "session_revoked" });
      await expect(signIn(fresh)).resolves.toMatchObject({ authentication: { sessionId: fresh } });
      expect((await pool.query("SELECT 1 FROM security_events WHERE provider_session_id=$1 AND kind='session.revoked'", [sid])).rowCount).toBe(1);
    } finally { controller.abort(); await holder.query("ROLLBACK"); holder.release(); await reader?.cancel(); }
  });
});
