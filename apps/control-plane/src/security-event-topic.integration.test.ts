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
    onMessage?: (message: Message, all: Message[], own: pg.Pool) => void; replays?: Parameters<typeof createSecurityEventTopic>[2]["replays"];
    quietRenewal?: boolean } = {}) => {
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
      ...(options.delivery ? { delivery: true } : {}), ...(options.quietRenewal ? { quietRenewal: true } : {}),
      replays: { spreadMs: 50, startMs: 500, ...options.replays } });
    const answer = await topic.open({ topic: "security", ...(afterOffset === undefined ? {} : { afterOffset }) }, sink);
    cleanups.push(async () => { if ("stop" in answer) answer.stop(); await new Promise(resolve => setTimeout(resolve, 50)); await own.end(); });
    return { answer, messages, ends, events: () => messages.filter(message => message.offset !== undefined),
      heartbeats: () => messages.filter(message => message.event === "heartbeat"), reads: () => connects.mock.calls.length, replays: topic.replays,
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
  /** No read is running or waiting for its turn. A topic's first one runs already when it opens. */
  const idle = (topic: { replays(): object }) => vi.waitFor(() => expect(topic.replays()).toMatchObject({ active: 0, waiting: 0 }), { timeout: 5_000 });
  /** Settled: its first read is done and it waits for a wake. Only for a topic that doesn't reread by itself meanwhile. */
  const settled = (topic: { reads(): number; replays(): object }) => vi.waitFor(async () => {
    await idle(topic);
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

  it("is not served by a broker that is not listening, and ends signals_unhealthy once it will not listen again", { timeout: 20_000 }, async () => {
    const stopped = await start();
    await stopped.stop();
    expect((await subscribe(user, 0)).answer).toEqual({ ended: "signals_unhealthy" });

    await listener.end();
    listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-security-topic" });
    listener.on("acquire", client => sessions.push(client));
    const running = await start({ proofMs: 300 });
    const topic = await subscribe(user, 0);
    await settled(topic);
    await running.stop();
    await vi.waitFor(() => expect(topic.ends).toEqual(["signals_unhealthy"]), { timeout: 5_000 });
  });

  it("starts a lost LISTEN session again in place, and delivers what committed meanwhile on the same subscription", { timeout: 20_000 }, async () => {
    await start({ proofMs: 300 });
    const topic = await subscribe(user, 0);
    await settled(topic);
    await pool.query("SELECT pg_terminate_backend($1)", [(sessions.at(-1) as unknown as { processID: number }).processID]);
    await accountEvent();
    await vi.waitFor(() => expect(topic.events()).toHaveLength(1), { timeout: 8_000 });
    await vi.waitFor(() => expect(broker!.healthy()).toBe(true), { timeout: 5_000 });
    expect(topic.ends).toEqual([]);
  });

  it("says a deaf broker lost its proof, and still delivers a revocation on the same subscription", { timeout: 20_000 }, async () => {
    await start({ proofMs: 300 });
    const topic = await subscribe(user, 0, { delivery: true });
    expect(topic.answer).toMatchObject({ ready: { delivery: "proven" } });
    await accountEvent();
    await vi.waitFor(() => expect(topic.events()).toHaveLength(1));
    await settled(topic);
    await sessions.at(-1)!.query("UNLISTEN *");
    await vi.waitFor(() => expect(topic.heartbeats().map(message => message.data)).toContainEqual({ delivery: "polled" }), { timeout: 5_000 });
    await pool.query("INSERT INTO security_events(kind,user_id,provider_session_id) VALUES('session.revoked',$1,$2)", [user.id, user.authentication.sessionId]);
    await vi.waitFor(() => expect(topic.events().map(message => message.event)).toEqual(["account.authorization_changed", "session.revoked"]), { timeout: 8_000 });
    expect(topic.ends).toEqual([]);
  });

  it("ends unavailable when its replay keeps failing for a reason other than a busy pool", { timeout: 20_000 }, async () => {
    await start();
    const broken = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL!.replace(/\/[^/]+$/, "/no_such_database"), max: 1 });
    cleanups.push(() => broken.end());
    const topic = createSecurityEventTopic(broken, broker!, { replays: { retryFirstMs: 10, retryMaxMs: 20 } });
    const ends: string[] = [];
    const answer = await topic.open({ topic: "security", afterOffset: 0 }, { user: () => user, message: () => {}, end: code => { ends.push(code); } });
    cleanups.push(() => { if ("stop" in answer) answer.stop(); });
    await vi.waitFor(() => expect(ends).toEqual(["unavailable"]), { timeout: 5_000 });
  });

  it("stops replaying once the socket ends the topic during a message", { timeout: 20_000 }, async () => {
    await start();
    for (let index = 0; index < 3; index++) await accountEvent();
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    cleanups.push(() => own.end());
    const connects = vi.spyOn(own, "connect");
    const topic = createSecurityEventTopic(own, broker!, { streamTiming: { heartbeatMs: 100, safetyMs: 600_000 } });
    const messages: string[] = [];
    let answer: Awaited<ReturnType<typeof topic.open>> | undefined;
    const stop = () => { if (answer && "stop" in answer) answer.stop(); };
    answer = await topic.open({ topic: "security", afterOffset: 0 }, { user: () => user, end: () => {},
      // As the socket does when it could not take a frame: the topic is stopped from inside its own message.
      message: event => { messages.push(event); stop(); } });
    await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0));
    const reads = connects.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(messages).toEqual(["account.authorization_changed"]);
    expect(connects.mock.calls.length).toBe(reads);
  });

  it("treats an expired token judged by a database clock ahead of this one as its end, not a revocation", { timeout: 20_000 }, async () => {
    await start();
    const real = Date.now.bind(Date);
    // This clock runs 6 s behind the database's: the token's end is 7 s away here and 1 s away there.
    vi.spyOn(Date, "now").mockImplementation(() => real() - 6_000);
    const short = await person(7);
    const topic = await subscribe(short, 0);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    // A reread after the database judged the token expired, well before this clock's margin.
    await accountEvent(short);
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(topic.messages.some(message => message.event === "session.revoked")).toBe(false);
    expect(topic.ends).toEqual([]);
    vi.mocked(Date.now).mockRestore();
    topic.renew({ ...short, authentication: { ...short.authentication, tokenExpiresAt: Math.floor(real() / 1000) + 3_600 } });
    await vi.waitFor(() => expect(topic.events()).toHaveLength(1), { timeout: 3_000 });
    expect(topic.messages.some(message => message.event === "session.revoked")).toBe(false);
    expect(topic.ends).toEqual([]);
  });

  it("waits for a connection while the pool is busy rather than ending, however many deadlines pass", { timeout: 20_000 }, async () => {
    await start();
    await accountEvent();
    // The API pool's deadline turns a busy pool into DatabaseAcquireTimeoutError, as in production.
    const busy = createPool(process.env.TEST_DATABASE_URL!, { workload: "api", maxConnections: 1 });
    cleanups.push(() => busy.end());
    const held = await busy.connect();
    const topic = createSecurityEventTopic(busy, broker!, { replays: { retryFirstMs: 10, retryMaxMs: 20 } });
    const events: number[] = [], ends: string[] = [];
    const answer = await topic.open({ topic: "security", afterOffset: 0 }, { user: () => user, end: code => { ends.push(code); },
      message: (_event, _data, offset) => { if (offset !== undefined) events.push(offset); } });
    cleanups.push(() => { if ("stop" in answer) answer.stop(); });
    // Past three of its 1 s acquire deadlines, which would end a replay that counted them as failures.
    await new Promise(resolve => setTimeout(resolve, 3_500));
    expect(ends).toEqual([]);
    held.release();
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 5_000 });
    expect(ends).toEqual([]);
  });

  it("spreads the rereads of a wake for every topic over the replica's spread", { timeout: 20_000 }, async () => {
    await start();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.99);
    // A heartbeat without proven delivery rereads, and could bring the event before its wake does.
    const topic = await subscribe(user, 0, { heartbeatMs: 60_000, replays: { spreadMs: 1_500 } });
    await settled(topic);
    const woke = Date.now();
    await accountEvent();
    await vi.waitFor(() => expect(topic.events()).toHaveLength(1), { timeout: 5_000 });
    // An account event with no organization wakes every stream: this one waits its share of the spread first.
    expect(Date.now() - woke).toBeGreaterThanOrEqual(1_200);
    random.mockRestore();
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

  it("bounds a replica's replays when many topics subscribe and wake at once: no topic ends, other reads still run", { timeout: 60_000 }, async () => {
    await start({ proofMs: 300 });
    // A small pool with a short acquire deadline: an unbounded burst of replays exhausts it and times out.
    const shared = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 3, connectionTimeoutMillis: 150, statement_timeout: 10_000 });
    cleanups.push(() => shared.end());
    const topic = createSecurityEventTopic(shared, broker!, { streamTiming: { heartbeatMs: 60_000, safetyMs: 600_000 }, replays: { spreadMs: 500 } });
    const topics = Array.from({ length: 300 }, () => ({ events: [] as number[], ends: [] as string[] }));
    const answers = await Promise.all(topics.map(seen => topic.open({ topic: "security", afterOffset: 0 }, {
      user: () => user, message: (_event, _data, offset) => { if (offset !== undefined) seen.events.push(offset); }, end: code => { seen.ends.push(code); } })));
    cleanups.push(() => { for (const answer of answers) if ("stop" in answer) answer.stop(); });
    await vi.waitFor(() => expect(topic.replays()).toMatchObject({ active: 0, waiting: 0 }), { timeout: 30_000 });
    // An unscoped account event wakes every topic of the replica at once.
    await accountEvent();
    const probes: number[] = [];
    for (let index = 0; index < 5; index++) {
      const started = Date.now(); await shared.query("SELECT 1"); probes.push(Date.now() - started);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await vi.waitFor(() => expect(topics.filter(seen => seen.events.length === 1)).toHaveLength(300), { timeout: 30_000 });
    expect(topics.flatMap(seen => seen.ends)).toEqual([]);
    expect(topic.replays().peak).toBeLessThanOrEqual(2);
    expect(Math.max(...probes)).toBeLessThan(150);
  });

  describe("quiet renewal (AUTH_EVENTS_TOPIC_QUIET_RENEWAL)", () => {
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    /** The socket's reauthentication: the same person and session with a later token. */
    const renewed = (who: AuthedUser): AuthedUser => ({ ...who, authentication: { ...who.authentication, tokenExpiresAt: Math.floor(Date.now() / 1000) + 3_600 } });
    /** A proven topic whose token ends (less its margin) about 2 s from now, settled after its first read. */
    const proven = async (quietRenewal = true, heartbeatMs = 150) => {
      await start({ proofMs: 300 });
      const short = await person(4), topic = await subscribe(short, 0, { quietRenewal, heartbeatMs });
      await settled(topic);
      return { short, topic, reads: topic.reads() };
    };

    // A reread is one transaction: the publication of anything pending and the read.
    it.each([[true, 0], [false, 1]])("with the flag %s, runs %i transactions at a token change the socket verified with nothing woken", async (on, extra) => {
      const { short, topic, reads } = await proven(on);
      topic.renew(renewed(short));
      await sleep(3_000);
      expect(topic.reads() - reads).toBe(extra);
      expect(topic.ends).toEqual([]);
      // It still waits from where it read: the next event arrives on its wake.
      await accountEvent(short);
      await vi.waitFor(() => expect(topic.events()).toHaveLength(1), { timeout: 3_000 });
    }, 20_000);

    it("carries on through a renewal that came after the token's end, and through the next token's end", async () => {
      const { short, topic, reads } = await proven();
      await sleep(3_000);
      const next = { ...short, authentication: { ...short.authentication, tokenExpiresAt: Math.floor(Date.now() / 1000) + 4 } };
      topic.renew(next);
      await sleep(1_500);
      topic.renew(renewed(next));
      await sleep(3_000);
      expect(topic.reads()).toBe(reads);
      expect(topic.ends).toEqual([]);
    }, 20_000);

    it("delivers a revocation committed while the token changes", async () => {
      const { short, topic } = await proven();
      await sleep(3_000);
      // As account-sessions.ts signs a session out: the session and its event in one transaction.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("UPDATE auth_sessions SET status='revoked',revoked_at=now(),revocation_reason='test' WHERE provider_session_id=$1", [short.authentication.sessionId]);
        await client.query("INSERT INTO security_events(kind,user_id,provider_session_id) VALUES('session.revoked',$1,$2)", [short.id, short.authentication.sessionId]);
        await client.query("COMMIT");
      } finally { client.release(); }
      topic.renew(renewed(short));
      await vi.waitFor(() => expect(topic.ends).toEqual(["revoked"]), { timeout: 5_000 });
      expect(topic.events().map(message => message.event)).toEqual(["session.revoked"]);
    }, 20_000);

    it("reads again when anything woke it while the token changed", async () => {
      const { short, topic, reads } = await proven();
      await sleep(3_000);
      // Another person's event: an unscoped broker wakes every stream, and this one cannot tell it is not its own.
      await accountEvent(await person());
      await sleep(300);
      topic.renew(renewed(short));
      await vi.waitFor(() => expect(topic.reads()).toBeGreaterThan(reads), { timeout: 3_000 });
      expect(topic.events()).toEqual([]);
    }, 20_000);

    it("reads again at once when delivery is not proven at the token change, not a heartbeat later", async () => {
      const { short, topic, reads } = await proven(true, 30_000);
      await sleep(3_000);
      await sessions.at(-1)!.query("UNLISTEN *");
      await vi.waitFor(() => expect(broker!.delivering()).toBe(false), { timeout: 5_000 });
      topic.renew(renewed(short));
      await vi.waitFor(() => expect(topic.reads()).toBeGreaterThan(reads), { timeout: 3_000 });
    }, 20_000);

    it("sends every event of a read the token's end interrupted, after the renewal", async () => {
      await start({ proofMs: 300 });
      const short = await person(30), real = Date.now.bind(Date);
      let shift = 0;
      vi.spyOn(Date, "now").mockImplementation(() => real() + shift);
      const topic: Awaited<ReturnType<typeof subscribe>> = await subscribe(short, 0, { quietRenewal: true, onMessage: (message, all) => {
        if (message.offset === undefined || all.filter(value => value.offset !== undefined).length !== 1) return;
        // The socket reauthenticates, and the old token's end passes while the read is still being sent.
        topic.renew(renewed(short)); shift = 40_000;
      } });
      await settled(topic);
      await pool.query(`INSERT INTO security_events(kind,user_id,account_revision,payload)
        SELECT 'account.authorization_changed',$1,1,'{"reason":"test"}'::jsonb FROM generate_series(1,3)`, [short.id]);
      await vi.waitFor(() => expect(topic.events()).toHaveLength(3), { timeout: 5_000 });
      expect(topic.ends).toEqual([]);
    }, 20_000);

    it("keeps the safety read's deadline across a quiet renewal", async () => {
      await start({ proofMs: 300 });
      const short = await person(5), topic = await subscribe(short, 0, { quietRenewal: true, safetyMs: 6_000 });
      await settled(topic);
      const reads = topic.reads();
      // Renewed before its first token's end (about 3 s in): a quiet renewal, then the safety read 6 s after the first read.
      topic.renew({ ...short, authentication: { ...short.authentication, tokenExpiresAt: Math.floor(Date.now() / 1000) + 60 } });
      await sleep(7_000);
      expect(topic.reads() - reads).toBe(1);
      expect(topic.ends).toEqual([]);
    }, 20_000);

    it("keeps the provider session's deadline across a quiet renewal, so its end is still read", async () => {
      await start({ proofMs: 300 });
      const short = await person(5);
      await pool.query("UPDATE auth_sessions SET provider_session_expires_at=clock_timestamp()+interval '6 seconds' WHERE provider_session_id=$1",
        [short.authentication.sessionId]);
      const topic = await subscribe(short, 0, { quietRenewal: true });
      await settled(topic);
      topic.renew({ ...short, authentication: { ...short.authentication, tokenExpiresAt: Math.floor(Date.now() / 1000) + 60 } });
      await vi.waitFor(() => expect(topic.ends).toEqual(["revoked"]), { timeout: 9_000 });
    }, 20_000);

    it("reads again for another person, which a socket's reauthentication never hands it", async () => {
      const { short, topic, reads } = await proven();
      await sleep(3_000);
      topic.renew({ ...renewed(short), id: user.id });
      await vi.waitFor(() => expect(topic.reads()).toBeGreaterThan(reads), { timeout: 3_000 });
    }, 20_000);

    it("reads again at a token change on a broker never proven to deliver", async () => {
      await start();
      const short = await person(4), topic = await subscribe(short, 0, { quietRenewal: true, heartbeatMs: 30_000 });
      await settled(topic);
      const reads = topic.reads();
      await sleep(3_000);
      topic.renew(renewed(short));
      await vi.waitFor(() => expect(topic.reads()).toBeGreaterThan(reads), { timeout: 3_000 });
    }, 20_000);

    it("reads again for another session, which a socket's reauthentication never hands it", async () => {
      const { short, topic, reads } = await proven();
      await sleep(3_000);
      topic.renew({ ...renewed(short), authentication: { ...renewed(short).authentication, sessionId: `session_${randomUUID()}` } });
      await vi.waitFor(() => expect(topic.reads()).toBeGreaterThan(reads), { timeout: 3_000 });
    }, 20_000);
  });

  it("pins what a subscribe, a woken reread and a quiet renewal cost", { timeout: 20_000 }, async () => {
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
      await idle(topic);
      await new Promise(resolve => setTimeout(resolve, 500));
    });
    cleanups.push(() => { if (answer && "stop" in answer) answer.stop(); });
    measured["security.wake"] = await counted(async () => {
      await accountEvent();
      await vi.waitFor(() => expect(messages).toContain("account.authorization_changed"), { timeout: 3_000 });
      await new Promise(resolve => setTimeout(resolve, 300));
    });
    // A token change the socket verified, with delivery proven and nothing woken: no read at all.
    const short = await person(4);
    let current = short;
    const quiet = createSecurityEventTopic(own, broker!, { streamTiming: { heartbeatMs: 60_000, safetyMs: 600_000 }, quietRenewal: true });
    const renewing = await quiet.open({ topic: "security", afterOffset: 0 }, { user: () => current, message: () => {}, end: () => {} });
    cleanups.push(() => { if ("stop" in renewing) renewing.stop(); });
    await idle(quiet);
    measured["security.renewal"] = await counted(async () => {
      current = { ...short, authentication: { ...short.authentication, tokenExpiresAt: Math.floor(Date.now() / 1000) + 3_600 } };
      await new Promise(resolve => setTimeout(resolve, 3_000));
    });
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.securityTopic).sort());
    for (const [name, ceiling] of Object.entries(budget.securityTopic)) expect(measured[name], `${name}: ${report}`).toEqual(ceiling);
  });
});
