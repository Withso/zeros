import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { observeTransactionTiming } from "../request-timing.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CLOUD_V2_PROMPT_RECEIPTS_CHANNEL } from "./prompt-receipts.js";

// begin-inbox-v1: a worker that persisted a delivery may begin it without a separate ack.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("begin-inbox-v1", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  afterEach(async () => { await f?.close(); });

  for (const active of [true, false]) describe(active ? "active workspace" : "legacy workspace", () => {
    const features = (inbox: boolean) => `${active ? f.features : f.features.split(",").filter(value => value !== "acting-user-v1").join(",")}${inbox ? ",begin-inbox-v1" : ""}`;
    const delivered = async (inbox: boolean) => {
      f = await executionFixture(pool, { teamOwnership: true });
      await f.login(); if (active) await f.activate();
      expect((await f.hello(features(inbox))).status).toBe(200);
      const input = f.prompt();
      expect((await f.send(input)).status).toBeLessThan(300);
      const pulled = await (await f.worker("prompts/pull", { waitMs: 0, held: [] }, { features: features(inbox) })).json();
      return { input, deliveryId: pulled.prompts[0].deliveryId as string };
    };
    const state = async (userMessageId: string) => (await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2",
      [f.workspace.id, userMessageId])).rows[0].state;

    const counted = async (run: () => Promise<Response>) => {
      let transactions = -1;
      const response = await observeTransactionTiming(run, summary => { transactions = summary.transactions; });
      expect(response.status, await response.clone().text()).toBe(200);
      return transactions;
    };
    // At main, a legacy begin tries the execution path first: two transactions.
    const beginCost = active ? 1 : 2;

    it("begins a delivered, unacknowledged message with one transaction fewer than ack and begin", async () => {
      const listener = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL }); await listener.connect();
      const notices: Record<string, unknown>[] = [];
      listener.on("notification", notice => notices.push(JSON.parse(notice.payload!)));
      try {
        const { input, deliveryId } = await delivered(true);
        await listener.query(`LISTEN ${CLOUD_V2_PROMPT_RECEIPTS_CHANNEL}`);
        expect(await counted(() => f.worker("prompts/begin", { userMessageId: input.userMessageId, deliveryId, dispatchId: randomUUID() },
          { features: features(true) }))).toBe(beginCost);
        expect(await state(input.userMessageId)).toBe("dispatching");
        // The receipt notice for queued → dispatching carries the same fields as inboxed → dispatching.
        await expect.poll(() => notices.find(notice => notice.state === "dispatching")).toMatchObject({
          workspaceId: f.workspace.id, chatId: input.chatId, userMessageId: input.userMessageId, sequence: "1", state: "dispatching", cancelRequested: false });
      } finally { await listener.end(); }
    });

    it("costs ack plus begin for the same message without the feature", async () => {
      const { input, deliveryId } = await delivered(false);
      const ack = await counted(() => f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId }, { features: features(false) }));
      const begin = await counted(() => f.worker("prompts/begin", { userMessageId: input.userMessageId, deliveryId, dispatchId: randomUUID() }, { features: features(false) }));
      expect(ack + begin).toBe(beginCost + 1);
    });

    it("refuses a begin carrying the delivery a re-offer replaced", async () => {
      const { input, deliveryId } = await delivered(true);
      await pool.query("UPDATE cloud_v2_prompt_outbox SET delivery_id=gen_random_uuid() WHERE workspace_id=$1 AND user_message_id=$2", [f.workspace.id, input.userMessageId]);
      const response = await f.worker("prompts/begin", { userMessageId: input.userMessageId, deliveryId, dispatchId: randomUUID() }, { features: features(true) });
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("prompt_conflict");
      expect(await state(input.userMessageId)).toBe("queued");
    });

    it("offers beginInbox in the configuration only to a worker that advertised it", async () => {
      f = await executionFixture(pool, { teamOwnership: true });
      await f.login(); if (active) await f.activate();
      expect((await (await f.hello(features(true))).json()).config.beginInbox).toBe(1);
      expect((await (await f.hello(features(false))).json()).config).not.toHaveProperty("beginInbox");
    });

    it("still requires the ack from a worker without the feature", async () => {
      const { input, deliveryId } = await delivered(false);
      const response = await f.worker("prompts/begin", { userMessageId: input.userMessageId, deliveryId, dispatchId: randomUUID() }, { features: features(false) });
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("prompt_inbox_required");
      expect(await state(input.userMessageId)).toBe("queued");
    });

    it("refuses another delivery's begin even with the feature", async () => {
      const { input } = await delivered(true);
      const response = await f.worker("prompts/begin", { userMessageId: input.userMessageId, deliveryId: randomUUID(), dispatchId: randomUUID() }, { features: features(true) });
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("prompt_conflict");
      expect(await state(input.userMessageId)).toBe("queued");
    });
  });
});
