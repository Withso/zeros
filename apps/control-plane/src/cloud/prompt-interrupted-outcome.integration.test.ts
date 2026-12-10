import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

// A worker that saved its dispatch intent and then stopped before its begin committed: the row was never begun, so the
// new boot's outcome must name the current delivery as well as the dispatch, or the row stays pending and holds the chat.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("an interrupted outcome for a delivery that was never begun", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const legacy = () => f.features.split(",").filter(value => value !== "acting-user-v1").join(",");
  // turn-events-v1: the same outcome can ride in the worker's history batch instead of its own route.
  let events = false, sequence = 0;
  const features = () => `${legacy()}${events ? ",history-replace-v1,history-digest-v1,chat-edit-v1,history-batch-v1,turn-events-v1" : ""}`;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true }); events = false; sequence = 0;
    expect((await f.hello(features())).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); });

  const pull = async (boot: string) => {
    const response = await f.worker("prompts/pull", { waitMs: 0, held: [] }, { boot, features: features() });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()).prompts as Array<{ deliveryId: string; payload: { userMessageId: string } }>;
  };
  /** The route's status, or the history batch's own answer for the event. */
  const outcome = async (boot: string, body: Record<string, unknown>) => {
    if (!events) return (await f.worker("prompts/outcome", body, { boot, features: features() })).status;
    const response = await f.worker("history/batch", { bootId: boot, sequence: ++sequence, frames: [], events: [{ t: "outcome", outcome: body }] },
      { boot, features: features() });
    expect(response.status, await response.clone().text()).toBe(200);
    const [result] = (await response.json()).events as Array<{ ok: boolean; status?: number }>;
    return result!.ok ? 200 : result!.status;
  };
  const state = async (id: string) => (await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [id])).rows[0].state;

  it.each([["its own route", false], ["the history batch", true]])("through %s, settles it interrupted with the dispatch and the current delivery, then delivers the chat's next message", async (_route, batched) => {
    events = batched;
    if (batched) expect((await (await f.hello(features())).json()).config).toMatchObject({ historyBatch: 1, turnEvents: 1 });
    const first = f.prompt(randomUUID(), { agentId: "codex" }), next = f.prompt(randomUUID(), { agentId: "codex" });
    expect((await f.send(first)).status).toBeLessThan(300);
    const [old] = await pull(f.boot);
    expect((await f.worker("prompts/ack", { userMessageId: first.userMessageId, deliveryId: old!.deliveryId }, { features: features() })).status).toBe(200);
    // The worker saved a dispatch id and stopped before its begin committed; a new boot takes over.
    const dispatchId = randomUUID(), boot = randomUUID();
    await pool.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, boot]);
    expect((await f.send(next)).status).toBeLessThan(300);
    const redelivered = await pull(boot);
    expect(redelivered.map(item => item.payload.userMessageId)).toEqual([first.userMessageId]);
    const current = redelivered[0]!.deliveryId;
    expect(current).not.toBe(old!.deliveryId);

    // An older worker names only the dispatch: refused as today, and the row stays pending.
    expect(await outcome(boot, { userMessageId: first.userMessageId, dispatchId, state: "interrupted" })).toBe(409);
    // A delivery from the previous boot is not this boot's to settle.
    expect(await outcome(boot, { userMessageId: first.userMessageId, dispatchId, deliveryId: old!.deliveryId, state: "interrupted" })).toBe(409);
    expect(await state(first.userMessageId)).toBe("inboxed");
    expect(await pull(boot)).toEqual([expect.objectContaining({ payload: expect.objectContaining({ userMessageId: first.userMessageId }) })]);

    expect(await outcome(boot, { userMessageId: first.userMessageId, dispatchId, deliveryId: current, state: "interrupted" })).toBe(200);
    expect(await state(first.userMessageId)).toBe("interrupted");
    expect((await pull(boot)).map(item => item.payload.userMessageId)).toEqual([next.userMessageId]);
  });
});
