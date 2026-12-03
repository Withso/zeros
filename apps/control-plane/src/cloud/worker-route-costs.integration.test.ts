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

  it("pulls in one transaction once this process knows the boot", async () => {
    expect((await cost(pull)).transactions).toBe(2);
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

  it("reads an environment reload in one transaction once this process knows the boot", async () => {
    const reload = async () => {
      let transactions = -1;
      const response = await observeTransactionTiming(() => f.worker("environment-reload", { known: [], waitMs: 0 }, { features: features() }),
        summary => { transactions = summary.transactions; });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toEqual({ updates: [] });
      return transactions;
    };
    expect(await reload()).toBe(2);
    expect(await reload()).toBe(1);
  });
});

suite("a refused boot and the poll cache", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => { f = await executionFixture(pool, { teamOwnership: true }); await f.login(); await f.activate(); expect((await f.hello()).status).toBe(200); });
  afterEach(async () => { await f?.close(); });

  it("refuses a boot whose session ended, then reads its session first again", async () => {
    const pull = () => f.worker("prompts/pull", { waitMs: 0, held: [] });
    expect((await pull()).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, randomUUID()]);
    expect((await pull()).status).toBe(401);
    let transactions = -1;
    const again = await observeTransactionTiming(pull, summary => { transactions = summary.transactions; });
    expect(again.status).toBe(401);
    expect(transactions).toBe(1);
  });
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
