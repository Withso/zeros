import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { createPool } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { createSecurityEventTopic, PostgresSecurityEventBroker, readSecurityEventBatch, SecurityEventPublisher } from "./security-events.js";
import type { AccountStreamTopicSink } from "./cloud/account-stream.js";
import { grantTestPro } from "./test-pro.js";
import { startWorkerNotifications } from "./worker-notifications.js";
import { WorkerWakeSource } from "./worker-scheduler.js";

// One combined control-plane process, as Alpha runs it: the background publisher and a person's account-stream security
// topic share the cloud pool, the broker and the worker notifications each hold a LISTEN session with delivery proven.
// Run 11 measured about five transactions for each catalog hint an agent's commit or push produced (the publisher's
// deadline read, its publication, a trailing empty publication and a second deadline read, then the stream's read).
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database("security event publication cost in a combined process", () => {
  let pool: pg.Pool, writer: pg.Pool, proofPool: pg.Pool;
  const listeners: pg.Pool[] = [], stops: Array<() => Promise<void> | void> = [];
  beforeAll(() => {
    writer = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, statement_timeout: 10_000 });
    proofPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
  });
  afterAll(async () => { await writer.end(); await proofPool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(writer);
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, statement_timeout: 10_000 });
  });
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
    for (const listener of listeners.splice(0)) await listener.end();
    await pool.end();
    vi.restoreAllMocks();
  });

  const person = async () => {
    const suffix = randomUUID(), now = Math.floor(Date.now() / 1000);
    const who = await ensureUser(writer, { provider: "workos", providerSubject: `user_cost_${suffix}`, email: `cost-${suffix}@example.test`, displayName: "Cost",
      session: { id: `session_${suffix}`, clientKind: "desktop", authTime: now, tokenExpiresAt: now + 3_600 } });
    await writer.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at,provider_session_expires_at)
      VALUES($1,$2,$3,'desktop',now()+interval '1 hour',clock_timestamp()+interval '1 day')`, [who.authentication.sessionId, who.identity.subject, who.id]);
    const organization = randomUUID();
    await grantTestPro(writer, who.id);
    await writer.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Cost',$3,false,true)",
      [organization, `cost-${organization}`, who.id]);
    await writer.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organization, who.id]);
    return { who, organization };
  };
  const listener = (name: string) => {
    const created = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: name });
    listeners.push(created);
    return created;
  };

  /** The process: publisher and topic on `pool` (the topic on `readerPool` when given), each LISTEN session on its own
   * pool, every proof beat on `proofPool`. */
  const combined = async (who: AuthedUser, readerPool = pool) => {
    const broker = new PostgresSecurityEventBroker(listener("zeros-cost-broker"), { securityScopes: true, deliveryProof: { pool: proofPool, intervalMs: 300 } });
    stops.push(() => broker.stop());
    await broker.start();
    await vi.waitFor(() => expect(broker.delivering()).toBe(true), { timeout: 3_000 });
    const wakes = new WorkerWakeSource();
    const publisher = new SecurityEventPublisher(pool, { error: vi.fn() }, { wakes });
    stops.push(startWorkerNotifications(listener("zeros-cost-workers"), { security: () => publisher.notify() }, { warn: vi.fn() }, wakes,
      { pool: proofPool, intervalMs: 300 }));
    stops.push(publisher.start());
    await vi.waitFor(() => expect(wakes.healthy()).toBe(true), { timeout: 3_000 });
    const messages: Array<{ event: string; data: Record<string, unknown> }> = [], ends: string[] = [];
    const sink: AccountStreamTopicSink = { user: () => who, message: (event, data) => { messages.push({ event, data: data as Record<string, unknown> }); },
      end: code => { ends.push(code); } };
    const topic = createSecurityEventTopic(readerPool, broker, { streamTiming: { heartbeatMs: 60_000, safetyMs: 600_000 }, delivery: true, catalogScope: true });
    const answer = await topic.open({ topic: "security", afterOffset: 0 }, sink);
    stops.push(() => { if ("stop" in answer) answer.stop(); });
    return { messages, ends };
  };

  /** Transactions (explicit or single-statement) the process's pools run while `run` and the settling after it last. */
  const counted = async (run: () => Promise<unknown>, settleMs: number, pools = [pool]) => {
    const clients = new Set<pg.Client>();
    for (const counting of pools) {
      counting.on("connect", client => clients.add(client as pg.Client));
      for (const client of (counting as unknown as { _clients: pg.Client[] })._clients) clients.add(client);
    }
    const query = pg.Client.prototype.query, sites: string[] = [];
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
      if (clients.has(this) && /^BEGIN\b/i.test(text.trimStart())) {
        const frame = new Error().stack?.split("\n").find(line => /security-events\.ts|worker-scheduler\.ts/.test(line)) ?? "unknown";
        sites.push(frame.trim().replace(/^at (async )?/, "").replace(/\(?\/.*\/src\//, "").replace(/\)$/, ""));
      }
      return (query as (...values: unknown[]) => unknown).apply(this, args);
    } as never);
    try { await run(); await new Promise(resolve => setTimeout(resolve, settleMs)); } finally { spy.mockRestore(); }
    return sites;
  };

  it("delivers a catalog hint to a member's stream for one transaction, publisher included", { timeout: 30_000 }, async () => {
    const { who, organization } = await person();
    const { messages } = await combined(who);
    // Opening and the publisher's start settle before counting.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    const hint = { resource: "cloud_workspace", workspaceId: randomUUID(), change: "pull_request" };
    const sites = await counted(async () => {
      await writer.query("INSERT INTO security_events(kind,org_id,payload) VALUES('organization.data_changed',$1,$2)", [organization, hint]);
      await vi.waitFor(() => expect(messages.map(message => message.event)).toContain("organization.data_changed"), { timeout: 3_000 });
    }, 3_000);
    expect(sites, JSON.stringify(sites)).toHaveLength(1);
    expect(messages.filter(message => message.event === "organization.data_changed").map(message => message.data.payload)).toEqual([hint]);
  });

  // Alpha's combined process reads a person's events on more than one pool: the account-stream topic on the worker pool,
  // and `/v1/auth/events` on the API pool. Both are separate pools with the same connection string, so a read on either
  // still covers the publisher.
  it("still costs one transaction when the stream reads on another pool with the same connection string", { timeout: 30_000 }, async () => {
    const { who, organization } = await person();
    const apiPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, statement_timeout: 10_000 });
    stops.push(() => apiPool.end());
    const { messages } = await combined(who, apiPool);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    const hint = { resource: "cloud_workspace", workspaceId: randomUUID(), change: "pull_request" };
    const sites = await counted(async () => {
      await writer.query("INSERT INTO security_events(kind,org_id,payload) VALUES('organization.data_changed',$1,$2)", [organization, hint]);
      await vi.waitFor(() => expect(messages.map(message => message.event)).toContain("organization.data_changed"), { timeout: 3_000 });
    }, 3_000, [pool, apiPool]);
    expect(sites, JSON.stringify(sites)).toHaveLength(1);
    expect(messages.filter(message => message.event === "organization.data_changed").map(message => message.data.payload)).toEqual([hint]);
  });

  // Committed publications must form a prefix of the delivery order, or a reader advances past a cursor that commits
  // later. Without the publication lock this fails in nearly every run.
  it("keeps every reader gap-free while writers, readers and an eager publisher race", { timeout: 60_000 }, async () => {
    const { who } = await person();
    const wakes = new WorkerWakeSource();
    const publisherPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, statement_timeout: 10_000 });
    stops.push(() => publisherPool.end());
    const publisher = new SecurityEventPublisher(publisherPool, { error: vi.fn() }, { wakes, readerGraceMs: 0 });
    stops.push(startWorkerNotifications(listener("zeros-race-workers"), { security: () => publisher.notify() }, { warn: vi.fn() }, wakes));
    stops.push(publisher.start());
    const total = 160, readers = [0, 1, 2, 3, 4].map(() => ({ pool: new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, statement_timeout: 10_000 }),
      seen: [] as number[] }));
    for (const reader of readers) stops.push(() => reader.pool.end());
    let reading = true;
    const loops = readers.map(async reader => {
      while (reading) {
        const batch = await readSecurityEventBatch(reader.pool, who, reader.seen.at(-1) ?? 0, { catalogScope: true });
        if ("events" in batch) reader.seen.push(...batch.events.map(event => event.sequence));
        await new Promise(resolve => setTimeout(resolve, Math.random() * 15));
      }
    });
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let i = 0; i < total / 8; i++) {
        await writer.query("INSERT INTO security_events(kind,user_id,account_revision,payload) VALUES('account.authorization_changed',$1,1,'{}'::jsonb)", [who.id]);
        await new Promise(resolve => setTimeout(resolve, Math.random() * 10));
      }
    }));
    await vi.waitFor(() => { for (const reader of readers) expect(reader.seen).toHaveLength(total); }, { timeout: 20_000 });
    reading = false; await Promise.all(loops);
    const all = (await writer.query<{ cursor: string }>("SELECT delivery_sequence AS cursor FROM security_events WHERE user_id=$1 ORDER BY delivery_sequence", [who.id]))
      .rows.map(row => Number(row.cursor));
    for (const reader of readers) expect(reader.seen).toEqual(all);
  });

  it("still ends a revoked session's stream at once: the publisher's grace never delays a reader", { timeout: 30_000 }, async () => {
    const { who } = await person();
    const { messages, ends } = await combined(who);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    const started = performance.now();
    const client = await writer.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE auth_sessions SET status='revoked',revoked_at=now(),revocation_reason='test' WHERE provider_session_id=$1", [who.authentication.sessionId]);
      await client.query("INSERT INTO security_events(kind,user_id,provider_session_id) VALUES('session.revoked',$1,$2)", [who.id, who.authentication.sessionId]);
      await client.query("COMMIT");
    } finally { client.release(); }
    await vi.waitFor(() => expect(ends).toEqual(["revoked"]), { timeout: 3_000 });
    // Run 11 saw a dashboard revocation reach the Mac in 0.58 s end to end; the stream's part stays well inside it.
    expect(performance.now() - started).toBeLessThan(500);
    expect(messages.at(-1)).toMatchObject({ event: "session.revoked" });
  });
});
