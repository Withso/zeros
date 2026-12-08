import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { createPool } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { createSecurityEventTopic, PostgresSecurityEventBroker } from "./security-events.js";
import type { AccountStreamTopicSink } from "./cloud/account-stream.js";
import { grantTestPro } from "./test-pro.js";

// AUTH_EVENTS_TOPIC: /v1/auth/events as the account stream's `security` topic, through PostgreSQL with a sink standing in
// for the socket. Short periods stand in for the minute heartbeat and the 10-minute safety read.
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const budget = JSON.parse(readFileSync(new URL("./cloud/db-budget.json", import.meta.url), "utf8")) as
  { securityTopic: Record<string, { transactions: number; statements: number }> };
type Message = { event: string; data: Record<string, unknown>; offset?: number };

database("the account stream's security topic (AUTH_EVENTS_TOPIC)", () => {
  let pool: pg.Pool, proofPool: pg.Pool, listener: pg.Pool, user: AuthedUser, broker: PostgresSecurityEventBroker | undefined;
  const sessions: pg.PoolClient[] = [], cleanups: Array<() => Promise<void> | void> = [];
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, statement_timeout: 10_000 });
    proofPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
  });
  afterAll(async () => { await pool.end(); await proofPool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    user = await person();
    sessions.length = 0;
    listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-security-topic" });
    listener.on("acquire", client => sessions.push(client));
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await broker?.stop(); broker = undefined;
    await listener.end();
    vi.restoreAllMocks();
  });

  const person = async (tokenSeconds = 3_600) => {
    const suffix = randomUUID(), now = Math.floor(Date.now() / 1000);
    const who = await ensureUser(pool, { provider: "workos", providerSubject: `user_topic_${suffix}`, email: `topic-${suffix}@example.test`, displayName: "Topic",
      session: { id: `session_${suffix}`, clientKind: "desktop", authTime: now, tokenExpiresAt: now + tokenSeconds } });
    await pool.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at,provider_session_expires_at)
      VALUES($1,$2,$3,'desktop',now()+interval '1 hour',clock_timestamp()+interval '1 day')`, [who.authentication.sessionId, who.identity.subject, who.id]);
    return who;
  };
  /** A broker on its own LISTEN session; `proofMs` turns on deliveryProof (AUTH_EVENTS_PUSH). */
  const start = async (options: { proofMs?: number; scoped?: boolean } = {}) => {
    broker = new PostgresSecurityEventBroker(listener, { ...(options.scoped ? { securityScopes: true } : {}),
      ...(options.proofMs ? { deliveryProof: { pool: proofPool, intervalMs: options.proofMs } } : {}) });
    await broker.start();
    if (options.proofMs) await vi.waitFor(() => expect(broker!.delivering()).toBe(true), { timeout: 3_000 });
    return broker;
  };
  /** One subscription on its own pool, so the reads it runs are counted alone; the sink records what the socket would send. */
  const subscribe = async (who: AuthedUser, afterOffset?: number, options: { delivery?: boolean; heartbeatMs?: number; safetyMs?: number; max?: number;
    onMessage?: (message: Message, all: Message[], own: pg.Pool) => void } = {}) => {
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: options.max ?? 2, statement_timeout: 10_000 });
    const connects = vi.spyOn(own, "connect");
    let current = who;
    const messages: Message[] = [], ends: string[] = [];
    const sink: AccountStreamTopicSink = {
      user: () => current,
      message: (event, data, offset) => {
        const message = { event, data: data as Record<string, unknown>, ...(offset === undefined ? {} : { offset }) };
        messages.push(message); options.onMessage?.(message, messages, own);
      },
      end: code => { ends.push(code); },
    };
    const topic = createSecurityEventTopic(own, broker!, { streamTiming: { heartbeatMs: options.heartbeatMs ?? 150, safetyMs: options.safetyMs ?? 600_000 },
      ...(options.delivery ? { delivery: true } : {}) });
    const answer = await topic.open({ topic: "security", ...(afterOffset === undefined ? {} : { afterOffset }) }, sink);
    cleanups.push(async () => { if ("stop" in answer) answer.stop(); await new Promise(resolve => setTimeout(resolve, 50)); await own.end(); });
    return { answer, messages, ends, events: () => messages.filter(message => message.offset !== undefined),
      heartbeats: () => messages.filter(message => message.event === "heartbeat"), reads: () => connects.mock.calls.length,
      renew: (next: AuthedUser) => { current = next; } };
  };
  const accountEvent = (who: AuthedUser = user) => pool.query(
    "INSERT INTO security_events(kind,user_id,account_revision,payload) VALUES('account.authorization_changed',$1,1,'{\"reason\":\"test\"}'::jsonb)", [who.id]);
  const organization = async (owner: AuthedUser) => {
    const id = randomUUID();
    await grantTestPro(pool, owner.id);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Topic',$3,false,true)", [id, `topic-${id}`, owner.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [id, owner.id]);
    return id;
  };
  /** Settled: its first read is done and it waits for a wake. */
  const settled = (topic: { reads(): number }) => vi.waitFor(async () => {
    const seen = topic.reads(); await new Promise(resolve => setTimeout(resolve, 200)); expect(topic.reads()).toBe(seen);
  }, { timeout: 5_000 });

  it("answers with the route's ready and resumes after the offset it is given, each event at its sequence", async () => {
    await start();
    for (let index = 0; index < 3; index++) await accountEvent();
    const all = await subscribe(user, 0);
    expect(all.answer).toMatchObject({ ready: { cursor: 0, features: ["catalog-events-v1"] } });
    await vi.waitFor(() => expect(all.events()).toHaveLength(3));
    const offsets = all.events().map(message => message.offset!);
    expect(all.events().every(message => message.event === "account.authorization_changed" && message.data.sequence === message.offset)).toBe(true);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);

    const resumed = await subscribe(user, offsets[1]);
    expect(resumed.answer).toMatchObject({ ready: { cursor: offsets[1] } });
    await vi.waitFor(() => expect(resumed.events().map(message => message.offset)).toEqual([offsets[2]]));
    await accountEvent();
    await vi.waitFor(() => expect(resumed.events()).toHaveLength(2));
    expect(resumed.ends).toEqual([]);
  });

  it("checks the session with every page of a backlog: a revocation between pages stops it after that page", { timeout: 20_000 }, async () => {
    await start();
    await pool.query(`INSERT INTO security_events(kind,user_id,account_revision,payload)
      SELECT 'account.authorization_changed',$1,1,'{"reason":"backlog"}'::jsonb FROM generate_series(1,250)`, [user.id]);
    // One connection: the revocation the 100th message starts runs before the next page's read.
    const topic = await subscribe(user, 0, { max: 1, onMessage: (_message, all, own) => {
      if (all.length === 100) void own.query("UPDATE auth_sessions SET status='revoked', revoked_at=now(), revocation_reason='test' WHERE provider_session_id=$1",
        [user.authentication.sessionId]);
    } });
    await vi.waitFor(() => expect(topic.ends).toEqual(["revoked"]), { timeout: 10_000 });
    expect(topic.messages.filter(message => message.event === "account.authorization_changed")).toHaveLength(100);
    expect(topic.messages.at(-1)).toMatchObject({ event: "session.revoked" });
  });

  it("waits at its token's end for the socket's newer verification, then replays on from where it was with no gap", { timeout: 20_000 }, async () => {
    await start();
    const short = await person(4);
    const topic = await subscribe(short, 0);
    await accountEvent(short);
    await vi.waitFor(() => expect(topic.events()).toHaveLength(1));
    // Past the token's end (less its margin): nothing is read with a token the database would judge expired.
    await new Promise(resolve => setTimeout(resolve, 3_500));
    const reads = topic.reads();
    await accountEvent(short); await accountEvent(short);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(topic.reads()).toBe(reads);
    expect(topic.events()).toHaveLength(1);
    topic.renew({ ...short, authentication: { ...short.authentication, tokenExpiresAt: Math.floor(Date.now() / 1000) + 3_600 } });
    await vi.waitFor(() => expect(topic.events()).toHaveLength(3), { timeout: 3_000 });
    const offsets = topic.events().map(message => message.offset!);
    expect(new Set(offsets).size).toBe(3);
    expect(topic.messages.some(message => message.event === "session.revoked")).toBe(false);
    expect(topic.ends).toEqual([]);
  });

  it("is not served by a broker that is not listening, and ends signals_unhealthy when its LISTEN session is lost", { timeout: 20_000 }, async () => {
    const stopped = await start();
    await stopped.stop();
    expect((await subscribe(user, 0)).answer).toEqual({ ended: "signals_unhealthy" });

    await listener.end();
    listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-security-topic" });
    listener.on("acquire", client => sessions.push(client));
    await start({ proofMs: 300 });
    const topic = await subscribe(user, 0);
    await settled(topic);
    await pool.query("SELECT pg_terminate_backend($1)", [(sessions.at(-1) as unknown as { processID: number }).processID]);
    await vi.waitFor(() => expect(topic.ends).toEqual(["signals_unhealthy"]), { timeout: 5_000 });
  });

  it("says a deaf broker lost its proof, ends signals_unhealthy, and a resubscribe from its offset misses nothing", { timeout: 20_000 }, async () => {
    await start({ proofMs: 300 });
    const topic = await subscribe(user, 0, { delivery: true });
    expect(topic.answer).toMatchObject({ ready: { delivery: "proven" } });
    await accountEvent();
    await vi.waitFor(() => expect(topic.events()).toHaveLength(1));
    await settled(topic);
    await sessions.at(-1)!.query("UNLISTEN *");
    await vi.waitFor(() => expect(topic.heartbeats().at(-1)?.data).toEqual({ delivery: "polled" }), { timeout: 5_000 });
    await vi.waitFor(() => expect(topic.ends).toEqual(["signals_unhealthy"]), { timeout: 5_000 });
    // What committed while it was deaf is replayed after the offset the client holds.
    await pool.query("INSERT INTO security_events(kind,user_id,provider_session_id) VALUES('session.revoked',$1,$2)", [user.id, user.authentication.sessionId]);
    const again = await subscribe(user, topic.events().at(-1)!.offset);
    expect(again.answer).toHaveProperty("ready");
    await vi.waitFor(() => expect(again.events().map(message => message.event)).toEqual(["session.revoked"]), { timeout: 3_000 });
    expect(again.ends).toEqual([]);
  });

  it("wakes only for its person's organizations with scoped wakes, as the route does", { timeout: 20_000 }, async () => {
    await start({ proofMs: 300, scoped: true });
    const other = await person();
    const mine = await organization(user), theirs = await organization(other);
    const topic = await subscribe(user, 0, { heartbeatMs: 60_000 });
    await settled(topic);
    const before = topic.reads();
    await pool.query("INSERT INTO security_events(kind,org_id,authorization_revision) VALUES('organization.authorization_changed',$1,1)", [theirs]);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(topic.reads()).toBe(before);
    await pool.query("INSERT INTO security_events(kind,org_id,authorization_revision) VALUES('organization.authorization_changed',$1,1)", [mine]);
    await vi.waitFor(() => expect(topic.events().map(message => message.data.organizationId)).toContain(mine), { timeout: 3_000 });
  });

  it("pins what a subscribe and a woken reread cost", { timeout: 20_000 }, async () => {
    await start({ proofMs: 300 });
    const apiClients = new Set<pg.Client>();
    const counted = async (run: () => Promise<unknown>) => {
      const query = pg.Client.prototype.query, seen = { transactions: 0, statements: 0 };
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        if (apiClients.has(this)) {
          const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
          if (/^BEGIN\b/i.test(text)) seen.transactions += 1;
          else if (!/^(COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(text)) seen.statements += 1;
        }
        return (query as (...values: unknown[]) => unknown).apply(this, args);
      } as never);
      try { await run(); } finally { spy.mockRestore(); }
      return seen;
    };
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    own.on("connect", client => apiClients.add(client as pg.Client));
    cleanups.push(() => own.end());
    const messages: string[] = [];
    const topic = createSecurityEventTopic(own, broker!, { streamTiming: { heartbeatMs: 60_000, safetyMs: 600_000 } });
    const sink: AccountStreamTopicSink = { user: () => user, message: event => { messages.push(event); }, end: () => {} };
    const measured: Record<string, { transactions: number; statements: number }> = {};
    let answer: Awaited<ReturnType<typeof topic.open>> | undefined;
    measured["security.subscribe"] = await counted(async () => {
      answer = await topic.open({ topic: "security", afterOffset: 0 }, sink);
      await new Promise(resolve => setTimeout(resolve, 500));
    });
    cleanups.push(() => { if (answer && "stop" in answer) answer.stop(); });
    measured["security.wake"] = await counted(async () => {
      await accountEvent();
      await vi.waitFor(() => expect(messages).toContain("account.authorization_changed"), { timeout: 3_000 });
      await new Promise(resolve => setTimeout(resolve, 300));
    });
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.securityTopic).sort());
    for (const [name, ceiling] of Object.entries(budget.securityTopic)) expect(measured[name], `${name}: ${report}`).toEqual(ceiling);
  });
});
