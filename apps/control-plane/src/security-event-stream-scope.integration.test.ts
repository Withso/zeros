import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { createSecurityEventRoutes, PostgresSecurityEventBroker, publishPendingSecurityEvents, SECURITY_STREAM_SCOPE_CHANNEL } from "./security-events.js";
import { CloudV2Store } from "./cloud/store.js";
import { grantTestPro } from "./test-pro.js";

// Catalog notices wake only the streams of their organization; authority notices, deadlines and membership still wake
// the right stream at the right time.
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("security event streams scoped by organization", () => {
  let pool: pg.Pool, broker: PostgresSecurityEventBroker, waiting = 0;
  const closers: Array<() => Promise<void>> = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, statement_timeout: 10_000 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    broker = new PostgresSecurityEventBroker(pool);
    waiting = 0;
    const subscribe = broker.subscribe.bind(broker);
    vi.spyOn(broker, "subscribe").mockImplementation((...args) => {
      const unsubscribe = subscribe(...args); waiting += 1;
      return () => { waiting -= 1; return unsubscribe(); };
    });
  });
  afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); await broker.stop(); vi.restoreAllMocks(); });

  const person = async (sessionEnds = "1 day") => {
    const suffix = randomUUID(), now = Math.floor(Date.now() / 1000);
    const user = await ensureUser(pool, { provider: "workos", providerSubject: `user_scope_${suffix}`, email: `scope-${suffix}@example.test`, displayName: "Scope",
      session: { id: `session_${suffix}`, clientKind: "desktop", authTime: now, tokenExpiresAt: now + 300 } });
    await pool.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at,provider_session_expires_at)
      VALUES($1,$2,$3,'desktop',now()+interval '5 minutes',clock_timestamp()+$4::interval)`, [user.authentication.sessionId, user.identity.subject, user.id, sessionEnds]);
    return user;
  };
  const organization = async (owner: AuthedUser) => {
    const id = randomUUID();
    await grantTestPro(pool, owner.id);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Scope',$3,false,true)", [id, `scope-${id}`, owner.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [id, owner.id]);
    const workspace = await new CloudV2Store(pool).createWorkspace({ id: randomUUID(), organizationId: id,
      creatorUserId: owner.id, repository: "fixture/project", branch: "topic", baseBranch: "main", name: "Scope", computerBuildId: null });
    return { id, workspace };
  };
  /** A stream on its own pool, so the transactions it runs are counted alone. */
  const open = async (user: AuthedUser) => {
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    const connects = vi.spyOn(own, "connect");
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", user); await next(); });
    app.route("/", createSecurityEventRoutes(own, broker));
    const cursor = (await (await app.request("/v1/auth/snapshot")).json()).cursor;
    const controller = new AbortController(), before = waiting;
    const response = await app.request(`/v1/auth/events?after=${cursor}`, { signal: controller.signal });
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    // Drained continuously: an unread stream would block its own writes and stall its loop.
    let text = "";
    const pump = (async () => { for (;;) { const chunk = await reader.read(); if (chunk.done) return; text += decoder.decode(chunk.value); } })().catch(() => {});
    const until = (needle: string, ms: number) => vi.waitFor(() => expect(text).toContain(needle), { timeout: ms, interval: 20 });
    closers.push(async () => { controller.abort(); await reader.cancel().catch(() => {}); await pump; await own.end(); });
    await vi.waitFor(() => expect(waiting).toBe(before + 1));
    return { until, transactions: () => connects.mock.calls.length, text: () => text, pool: own };
  };
  const idle = (count: number) => vi.waitFor(() => expect(waiting).toBe(count));

  it("a rename in organization A wakes A's stream and runs no transaction for B's", async () => {
    const alice = await person(), bob = await person();
    const a = await organization(alice); await organization(bob);
    const streamA = await open(alice), streamB = await open(bob);
    const before = streamB.transactions();
    await pool.query("UPDATE cloud_v2_workspaces SET title='Renamed' WHERE id=$1", [a.workspace.id]);
    await streamA.until('"change":"document"', 3_000);
    await idle(2);
    expect(streamB.transactions()).toBe(before);
  });

  it("a catalog notice without an organization (an older trigger) wakes every stream", async () => {
    const alice = await person(), bob = await person();
    await organization(alice); await organization(bob);
    await open(alice); const streamB = await open(bob);
    const before = streamB.transactions();
    await pool.query("SELECT pg_notify('zeros_cloud_v2_catalog','1')");
    await vi.waitFor(() => expect(streamB.transactions()).toBeGreaterThan(before));
  });

  it("reports the provider session's end at its deadline", async () => {
    const alice = await person("2 seconds");
    const stream = await open(alice), started = Date.now();
    await stream.until("session.revoked", 5_000);
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 10_000);

  it("waits for the provider session's end by the database clock, not the app's", async () => {
    const alice = await person("3 seconds");
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + 10_000);
    const stream = await open(alice), before = stream.transactions();
    await stream.until("session.revoked", 8_000);
    // One publish and one list at the deadline; an app clock ahead of the database must not make the stream poll.
    expect(stream.transactions() - before).toBeLessThanOrEqual(2);
  }, 15_000);

  it("a shortened provider session wakes its stream", async () => {
    const alice = await person();
    const stream = await open(alice);
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=clock_timestamp()+interval '1 second' WHERE provider_session_id=$1", [alice.authentication.sessionId]);
    await stream.until("session.revoked", 4_000);
  });

  it("a person added to an organization receives its next catalog notice", async () => {
    const alice = await person(), bob = await person();
    const a = await organization(alice);
    const streamB = await open(bob), before = streamB.transactions();
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [a.id, bob.id]);
    await vi.waitFor(() => expect(streamB.transactions()).toBeGreaterThan(before));
    await idle(1);
    await pool.query("UPDATE cloud_v2_workspaces SET title='For Bob' WHERE id=$1", [a.workspace.id]);
    await streamB.until('"change":"document"', 3_000);
  });

  it("a stream woken during a publication that selected its batch earlier still receives the change, with no further notice", async () => {
    const alice = await person();
    const a = await organization(alice);
    const stream = await open(alice);
    const query = pg.Client.prototype.query;
    let release!: () => void, selected!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), assigned = new Promise<void>(resolve => { selected = resolve; });
    let hold = true;
    vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const first = args[0] as string | { text?: string } | undefined, text = typeof first === "string" ? first : first?.text ?? "";
      const result = (query as (...values: unknown[]) => unknown).apply(this, args);
      if (hold && text.includes("SET delivery_sequence")) {
        hold = false;
        return (result as Promise<unknown>).then(async value => { selected(); await held; return value; });
      }
      return result;
    } as never);
    // A publication on the stream's pool has assigned its batch and has not committed.
    const inflight = publishPendingSecurityEvents(stream.pool);
    await assigned;
    const revision = broker.revision();
    await pool.query("UPDATE cloud_v2_workspaces SET title='During' WHERE id=$1", [a.workspace.id]);
    // The stream wakes and joins the publication in flight.
    await vi.waitFor(() => expect(broker.revision()).toBeGreaterThan(revision));
    await idle(0);
    release();
    await inflight;
    await stream.until('"change":"document"', 3_000);
  });

  it("membership and shortened-session hints use their own channel and wake only that person's stream", async () => {
    const security: string[] = [], scope: string[] = [];
    const listener = await pool.connect();
    listener.on("notification", notice => { (notice.channel === SECURITY_STREAM_SCOPE_CHANNEL ? scope : security).push(notice.payload ?? ""); });
    await listener.query(`LISTEN zeros_security_event; LISTEN ${SECURITY_STREAM_SCOPE_CHANNEL}`);
    try {
      const alice = await person(), bob = await person();
      const a = await organization(alice);
      const streamA = await open(alice), streamB = await open(bob);
      const settle = async () => { await listener.query("SELECT 1"); await new Promise(resolve => setTimeout(resolve, 100)); };
      await settle(); security.length = 0; scope.length = 0;
      // A personal account's first membership (a sign-up) and a shortened provider session.
      const carol = await person();
      await pool.query("UPDATE auth_sessions SET provider_session_expires_at=clock_timestamp()+interval '1 hour' WHERE provider_session_id=$1", [carol.authentication.sessionId]);
      await settle();
      expect(security).toEqual([]);
      const beforeA = streamA.transactions(), beforeB = streamB.transactions();
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [a.id, bob.id]);
      await vi.waitFor(() => expect(streamB.transactions()).toBeGreaterThan(beforeB));
      await idle(2);
      expect(streamA.transactions()).toBe(beforeA);
      await settle();
      expect(security).toEqual([]);
      expect(scope).toContain(bob.id);
      const afterB = streamB.transactions();
      await pool.query("UPDATE auth_sessions SET provider_session_expires_at=clock_timestamp()+interval '1 second' WHERE provider_session_id=$1", [alice.authentication.sessionId]);
      await streamA.until("session.revoked", 4_000);
      expect(streamB.transactions()).toBe(afterB);
    } finally { await listener.query(`UNLISTEN *`).catch(() => {}); listener.release(); }
  }, 15_000);
});
