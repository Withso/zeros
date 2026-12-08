import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, describe, vi } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { createPool } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { createSecurityEventRoutes, PostgresSecurityEventBroker } from "./security-events.js";

/** AUTH_EVENTS_PUSH: an idle /v1/auth/events stream whose LISTEN session is proven rereads only when woken, when proof
 * is lost or regained, and at the safety read. Short periods stand in for the minute heartbeat and the 10-minute read. */
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("/v1/auth/events with proven delivery (AUTH_EVENTS_PUSH)", () => {
  let pool: pg.Pool, proofPool: pg.Pool, listener: pg.Pool, user: AuthedUser, broker: PostgresSecurityEventBroker | undefined;
  const sessions: pg.PoolClient[] = [], cleanups: Array<() => Promise<void>> = [];
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, statement_timeout: 10_000 });
    proofPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
  });
  afterAll(async () => { await pool.end(); await proofPool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    const suffix = randomUUID(), now = Math.floor(Date.now()/1000);
    user = await ensureUser(pool, { provider: "workos", providerSubject: `user_push_${suffix}`, email: `push-${suffix}@example.test`, displayName: "Push",
      session: { id: `session_${suffix}`, clientKind: "desktop", authTime: now, tokenExpiresAt: now+3_600 } });
    await pool.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at,provider_session_expires_at)
      VALUES($1,$2,$3,'desktop',now()+interval '1 hour',now()+interval '1 day')`, [user.authentication.sessionId, user.identity.subject, user.id]);
    sessions.length = 0;
    listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-auth-events-proof" });
    listener.on("acquire", client => sessions.push(client));
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    await broker?.stop(); broker = undefined;
    await listener.end();
    vi.restoreAllMocks();
  });

  /** A broker on its own LISTEN session; `proofMs` turns on deliveryProof, beating through a pool the stream never uses. */
  const start = async (proofMs?: number) => {
    broker = new PostgresSecurityEventBroker(listener, proofMs ? { deliveryProof: { pool: proofPool, intervalMs: proofMs } } : {});
    await broker.start();
    if (proofMs) await vi.waitFor(() => expect(broker!.delivering()).toBe(true), { timeout: 3_000 });
    return broker;
  };
  const open = async (timing: { heartbeatMs: number; safetyMs: number }, offers: { delivery?: boolean } = {}) => {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", user); await next(); });
    app.route("/", createSecurityEventRoutes(pool, broker!, { streamTiming: timing, ...offers }));
    const controller = new AbortController(), response = await app.request("/v1/auth/events", { signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    let text = "", done = false;
    const pump = (async () => { for (;;) { const chunk = await reader.read(); if (chunk.done) { done = true; return; } text += decoder.decode(chunk.value); } })();
    cleanups.push(async () => { controller.abort(); await reader.cancel().catch(() => {}); await pump.catch(() => {}); });
    await vi.waitFor(() => expect(text).toContain("event: ready"));
    return { text: () => text, done: () => done, heartbeats: () => text.split("event: heartbeat").length - 1 };
  };
  /** Transactions the stream's own pool starts (the proof beat has its own pool). */
  const reads = () => { const spy = vi.spyOn(pool, "connect"); return () => spy.mock.calls.length; };
  const revoke = () => pool.query("INSERT INTO security_events(kind,user_id,provider_session_id) VALUES('session.revoked',$1,$2)",
    [user.id, user.authentication.sessionId]);

  /** Each frame's data, in order, for one event name. */
  const frames = (text: string, name: string) => text.split("\n\n").filter(block => block.includes(`event: ${name}\n`))
    .map(block => JSON.parse(block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("\n")) as Record<string, unknown>);

  it("states catalog delivery on ready and every heartbeat only when offered (AUTH_EVENTS_CATALOG_DELIVERY)", { timeout: 20_000 }, async () => {
    await start(300);
    const plain = await open({ heartbeatMs: 150, safetyMs: 600_000 });
    await vi.waitFor(() => expect(plain.heartbeats()).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
    expect(frames(plain.text(), "ready")[0]).not.toHaveProperty("delivery");
    expect((frames(plain.text(), "ready")[0]!.features as string[])).not.toContain("catalog-delivery-v1");
    expect(frames(plain.text(), "heartbeat").every(data => Object.keys(data).length === 0)).toBe(true);

    const offered = await open({ heartbeatMs: 150, safetyMs: 600_000 }, { delivery: true });
    await vi.waitFor(() => expect(offered.heartbeats()).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
    expect(frames(offered.text(), "ready")[0]).toMatchObject({ delivery: "proven" });
    expect((frames(offered.text(), "ready")[0]!.features as string[])).toContain("catalog-delivery-v1");
    expect(frames(offered.text(), "heartbeat").every(data => data.delivery === "proven")).toBe(true);

    // A deaf LISTEN session loses proof: the stream wakes and its next heartbeat says so at once.
    await sessions.at(-1)!.query("UNLISTEN *");
    const started = Date.now();
    await vi.waitFor(() => expect(frames(offered.text(), "heartbeat").at(-1)).toEqual({ delivery: "polled" }), { timeout: 5_000 });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("states polled delivery when the broker has no delivery proof", async () => {
    await start();
    const stream = await open({ heartbeatMs: 150, safetyMs: 600_000 }, { delivery: true });
    await vi.waitFor(() => expect(stream.heartbeats()).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
    expect(frames(stream.text(), "ready")[0]).toMatchObject({ delivery: "polled" });
    expect(frames(stream.text(), "heartbeat").every(data => data.delivery === "polled")).toBe(true);
  });

  it("rereads at every heartbeat without the flag, as today", async () => {
    await start();
    const stream = await open({ heartbeatMs: 150, safetyMs: 600_000 });
    const count = reads();
    await vi.waitFor(() => expect(stream.heartbeats()).toBeGreaterThanOrEqual(4), { timeout: 3_000 });
    expect(count()).toBeGreaterThanOrEqual(3);
  });

  it("keeps heartbeats with no read while proven, rereads at the safety read, and delivers a revoke at once", async () => {
    await start(300);
    const stream = await open({ heartbeatMs: 150, safetyMs: 2_000 });
    const count = reads();
    await vi.waitFor(() => expect(stream.heartbeats()).toBeGreaterThanOrEqual(5), { timeout: 3_000 });
    expect(count()).toBe(0);
    await vi.waitFor(() => expect(count()).toBeGreaterThan(0), { timeout: 3_000 });
    expect(stream.done()).toBe(false);
    const started = Date.now();
    await revoke();
    await vi.waitFor(() => expect(stream.text()).toContain("event: session.revoked\n"), { timeout: 3_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("delivers a revoke to a live proven stream at once, with no heartbeat or safety read due", async () => {
    await start(300);
    const stream = await open({ heartbeatMs: 60_000, safetyMs: 600_000 });
    await new Promise(resolve => setTimeout(resolve, 300));
    const started = Date.now();
    await revoke();
    await vi.waitFor(() => expect(stream.text()).toContain("event: session.revoked\n"), { timeout: 3_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(stream.heartbeats()).toBeLessThanOrEqual(1);
  });

  it("delivers a revoke through the fallback when the LISTEN session goes deaf, within the proof window", { timeout: 20_000 }, async () => {
    await start(300);
    const stream = await open({ heartbeatMs: 60_000, safetyMs: 600_000 });
    await sessions.at(-1)!.query("UNLISTEN *");
    // Its notice is lost; losing proof wakes the stream to reread, which finds the revocation.
    await revoke();
    const started = Date.now();
    await vi.waitFor(() => expect(stream.text()).toContain("event: session.revoked\n"), { timeout: 5_000 });
    // The window (three beats) and the spread of stream wakes (at most one beat).
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("ends streams cleanly when a deaf session is replaced; a reconnect is proven again and trusts pushes", { timeout: 20_000 }, async () => {
    const b = await start(300);
    const first = await open({ heartbeatMs: 60_000, safetyMs: 600_000 });
    await sessions.at(-1)!.query("UNLISTEN *");
    await vi.waitFor(() => expect(b.delivering()).toBe(false), { timeout: 2_000 });
    // The broker never reconnects on its own (security streams replay from their cursor on a new request).
    await vi.waitFor(() => expect(first.done()).toBe(true), { timeout: 5_000 });
    expect(first.text()).not.toContain("session.revoked");
    const second = await open({ heartbeatMs: 60_000, safetyMs: 600_000 });
    await vi.waitFor(() => expect(b.delivering()).toBe(true), { timeout: 5_000 });
    expect(sessions.length).toBe(2);
    const started = Date.now();
    await revoke();
    await vi.waitFor(() => expect(second.text()).toContain("event: session.revoked\n"), { timeout: 2_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("rereads every subscriber when proof returns after a lapse on the same session", async () => {
    const b = await start(300);
    const stream = await open({ heartbeatMs: 60_000, safetyMs: 600_000 });
    const count = reads();
    // A lapse without a deaf session (the beat itself stalled), then proof again.
    const lapse = vi.spyOn(proofPool, "connect").mockRejectedValue(new Error("down") as never);
    await vi.waitFor(() => expect(b.delivering()).toBe(false), { timeout: 5_000 });
    // Losing proof wakes it too (spread over at most one beat).
    await vi.waitFor(() => expect(count()).toBeGreaterThan(0), { timeout: 2_000 });
    const lapsed = count();
    lapse.mockRestore();
    await vi.waitFor(() => expect(b.delivering()).toBe(true), { timeout: 5_000 });
    await vi.waitFor(() => expect(count()).toBeGreaterThan(lapsed), { timeout: 2_000 });
    expect(stream.done()).toBe(false);
  });

  it("keeps a stream that opens before proof, reading at every heartbeat", async () => {
    const unreachable = new pg.Pool({ connectionString: "postgres://postgres@127.0.0.1:1/none", connectionTimeoutMillis: 100 });
    cleanups.push(() => unreachable.end());
    broker = new PostgresSecurityEventBroker(listener, { deliveryProof: { pool: unreachable, intervalMs: 300 } });
    await broker.start();
    const stream = await open({ heartbeatMs: 150, safetyMs: 600_000 });
    const count = reads();
    await vi.waitFor(() => expect(stream.heartbeats()).toBeGreaterThanOrEqual(4), { timeout: 3_000 });
    expect(broker.delivering()).toBe(false);
    expect(count()).toBeGreaterThanOrEqual(3);
    expect(stream.done()).toBe(false);
  });

  it("still ends at the provider session's end while proven", async () => {
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=clock_timestamp()+interval '1500 milliseconds' WHERE provider_session_id=$1",
      [user.authentication.sessionId]);
    await start(300);
    const stream = await open({ heartbeatMs: 60_000, safetyMs: 600_000 });
    await vi.waitFor(() => expect(stream.text()).toContain("event: session.revoked\n"), { timeout: 4_000 });
  });
});
