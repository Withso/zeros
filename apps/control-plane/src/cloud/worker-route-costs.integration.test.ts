import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { observeTransactionTiming } from "../request-timing.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

// Database transactions per worker request. A change that adds one must change these numbers on purpose.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("worker route transaction costs", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const features = () => `${f.features},history-replace-v1,history-digest-v1,chat-edit-v1,history-batch-v1,turn-events-v1,message-authority-v1,push-signals-v1,workspace-environment-reload-v1`;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    await f.login(f.creator, "codex"); await f.activate();
    expect((await f.hello(features())).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); });

  const cost = async (run: () => Promise<Response>) => {
    let transactions = -1;
    const response = await observeTransactionTiming(run, summary => { transactions = summary.transactions; });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return { transactions, response };
  };
  const pull = () => f.worker("prompts/pull", { waitMs: 0, held: [] }, { features: features() });

  it("pulls in one transaction, a boot's first pull included", async () => {
    expect((await cost(pull)).transactions).toBe(1);
    expect((await cost(pull)).transactions).toBe(1);
    expect((await cost(pull)).transactions).toBe(1);
  });

  it("acks, begins and writes a history batch in one transaction each", async () => {
    const input = f.prompt(randomUUID(), { agentId: "codex" });
    expect((await f.send(input)).status).toBeLessThan(300);
    const delivery = (await (await pull()).json()).prompts[0];
    expect((await cost(() => f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId }, { features: features() }))).transactions).toBe(1);
    const begin = { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId, dispatchId: randomUUID() };
    expect((await cost(() => f.worker("prompts/begin", begin, { features: features() }))).transactions).toBe(1);
    const row = { msgId: "answer", kind: "text", payload: JSON.stringify({ text: "answer" }), createdAt: 1 };
    expect((await cost(() => f.worker("history/batch", { bootId: f.boot, sequence: 1, frames: [{ chats: [{ id: "chat" }] }, { messages: { chatId: "chat", rows: [row] } }], events: [] },
      { features: features() }))).transactions).toBe(1);
  });

  it("reports activity in two transactions in active mode and answers an environment reload in one", async () => {
    // The session read and active mark share one; the login refresh stays its own serializable transaction.
    expect((await cost(() => f.worker("activity", { idle: true }, { features: features() }))).transactions).toBe(2);
    expect((await cost(() => f.worker("environment-reload", { known: [], waitMs: 0 }, { features: features() }))).transactions).toBe(1);
  });
});

suite("worker route transaction costs (legacy workspace)", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const features = () => `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},workspace-environment-reload-v1`;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    expect((await f.hello(features())).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); });

  it("reads an environment reload in one transaction", async () => {
    const reload = async () => {
      let transactions = -1;
      const response = await observeTransactionTiming(() => f.worker("environment-reload", { known: [], waitMs: 0 }, { features: features() }),
        summary => { transactions = summary.transactions; });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toEqual({ updates: [] });
      return transactions;
    };
    expect(await reload()).toBe(1);
    expect(await reload()).toBe(1);
  });
});

suite("environment reload long poll cost (legacy workspace)", () => {
  let pool: pg.Pool, listeners: pg.Pool, f: ExecutionFixture;
  const features = () => `${f.features.split(",").filter(feature => feature !== "acting-user-v1").join(",")},workspace-environment-reload-v1`;
  // This suite's LISTEN session is named, so ending it never touches another file's session in the shared database.
  const listenerName = `environment-reload-cost-${randomUUID().slice(0, 8)}`;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    listeners = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: listenerName });
  });
  afterAll(async () => { await pool.end(); await listeners.end(); });
  afterEach(async () => { await f?.close(); });
  /** `proofMs`: the listener's shared deliveryProof beat, set through the worker-session cache in shadow. */
  const setup = async (environmentReloadQuiet: boolean, options: { listenerPool?: pg.Pool; proofMs?: number } = {}) => {
    f = await executionFixture(pool, { teamOwnership: true, environmentReloadQuiet, listenerPool: options.listenerPool ?? listeners,
      ...(options.proofMs ? { workerSessionCache: "shadow" as const, workerSessionHeartbeatMs: options.proofMs } : {}) });
    await f.cp.loginChanges.start();
    expect((await f.hello(features())).status).toBe(200);
    // Quiet only once the session is proven to hear: until then a poll that runs out reads again.
    if (environmentReloadQuiet) await expect.poll(() => held(50), { timeout: 15_000 }).toBe(1);
  };
  /** One held poll's transactions; `during` runs while it waits. */
  const held = async (waitMs: number, during?: () => Promise<void>) => {
    let transactions = -1;
    const response = await observeTransactionTiming(async () => {
      const pending = f.worker("environment-reload", { known: [], waitMs }, { features: features() });
      if (during) { await new Promise(resolve => setTimeout(resolve, 150)); await during(); }
      return pending;
    }, summary => { transactions = summary.transactions; });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({ updates: [] });
    return transactions;
  };
  const notify = () => pool.query("SELECT pg_notify('zeros_cloud_environment_reload',$1)", [f.workspace.id]).then(() => {});

  it("reads twice when a held poll runs out with the flag off (today)", async () => {
    await setup(false);
    expect(await held(400)).toBe(2);
  });

  it("answers a held poll that runs out with no wake in one transaction, under a healthy LISTEN session", async () => {
    await setup(true);
    expect(await held(400)).toBe(1);
    expect(await held(400)).toBe(1);
  });

  it("reads again after a reload notice, which ends the wait early", { timeout: 30_000 }, async () => {
    await setup(true);
    const started = Date.now();
    expect(await held(20_000, notify)).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("reads again when the LISTEN session goes deaf with its socket up, during the wait or before it", { timeout: 30_000 }, async () => {
    // A pool of its own: a replaced deaf session backs off the next replacement on the same listener.
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: `${listenerName}-deaf` });
    const sessions: pg.PoolClient[] = [];
    own.on("acquire", client => sessions.push(client));
    try {
      await setup(true, { listenerPool: own, proofMs: 300 });
      const started = Date.now();
      // Deaf, a notice would be lost; losing proof (three beats) wakes the held poll to read again.
      expect(await held(10_000, async () => { await sessions.at(-1)!.query("UNLISTEN *"); })).toBe(2);
      expect(Date.now() - started).toBeLessThan(3_000);
      // Replaced and proven again: quiet once more.
      await expect.poll(() => held(50), { timeout: 10_000 }).toBe(1);
      expect(sessions.length).toBeGreaterThan(1);
      // Deaf again: the replacement backs off, so the session stays deaf. A poll that starts after proof lapsed is not
      // quiet: it reads again when it runs out.
      await sessions.at(-1)!.query("UNLISTEN *");
      await new Promise(resolve => setTimeout(resolve, 1_500));
      expect(await held(400)).toBe(2);
    } finally { await f.close(); await own.end(); }
  });

  it("reads again when the LISTEN session is lost during the wait, or was not listening", async () => {
    await setup(true);
    // A lost connection, as the database or network would end it: the session's disconnect wakes the held poll.
    const lose = async () => {
      const ended = await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname=current_database() AND application_name=$1 AND query ILIKE '%LISTEN %zeros_cloud_environment_reload%'`, [listenerName]);
      expect(ended.rowCount).toBe(1);
    };
    const started = Date.now();
    expect(await held(20_000, lose)).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
    // Stopped, the session is not listening when the next poll starts.
    await f.cp.loginChanges.stop();
    expect(await held(400)).toBe(2);
  }, 30_000);
});

suite("worker activity cost (legacy workspace)", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => { f = await executionFixture(pool, { teamOwnership: true }); expect((await f.hello(f.features.split(",").filter(value => value !== "acting-user-v1").join(","))).status).toBe(200); });
  afterEach(async () => { await f?.close(); });
  it("reports activity in one transaction", async () => {
    let transactions = -1;
    const response = await observeTransactionTiming(() => f.worker("activity", { idle: false }, { features: f.features.split(",").filter(value => value !== "acting-user-v1").join(",") }),
      summary => { transactions = summary.transactions; });
    expect(response.status).toBe(200);
    expect(transactions).toBe(1);
  });
});

// A wake's registration: hello (bind, configuration, acceptance) and a later configuration read.
suite("worker boot transaction costs", () => {
  let pool: pg.Pool, f: ExecutionFixture | undefined;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  afterEach(async () => { await f?.close(); f = undefined; });
  const cost = async (run: () => Promise<Response>) => {
    let transactions = -1;
    const response = await observeTransactionTiming(run, summary => { transactions = summary.transactions; });
    expect(response.status, await response.clone().text()).toBe(200);
    return transactions;
  };

  it.each([
    { mode: "legacy", hello: 11, config: 8 },
    { mode: "active", hello: 7, config: 3 },
  ])("registers a $mode boot without reading its session twice", async ({ mode, hello, config }) => {
    const fixture = f = await executionFixture(pool, { teamOwnership: true });
    await fixture.login(fixture.creator, "codex");
    if (mode === "active") await fixture.activate();
    const features = mode === "active" ? fixture.features : fixture.features.split(",").filter(feature => feature !== "acting-user-v1").join(",");
    expect(await cost(() => fixture.worker("hello", { protocol: 2, bootId: fixture.boot, runtimeSha256: "b".repeat(64) }, { features }))).toBe(hello);
    if (mode === "active") expect((await fixture.worker("execution-leases/boot-clean", { retirementId: randomUUID(), processes: 0, legacyMaterial: "none" }, { features })).ok).toBe(true);
    expect(await cost(() => fixture.worker("config", undefined, { features, method: "GET" }))).toBe(config);
  });
});
