import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

// A worker that saved its dispatch intent and then stopped before its begin committed: the row was never begun, so the
// new boot's outcome must name the current delivery as well as the dispatch, or the row stays pending and holds the chat.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("an interrupted outcome for a delivery that was never begun", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  const features = () => f.features.split(",").filter(value => value !== "acting-user-v1").join(",");
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true });
    expect((await f.hello(features())).status).toBe(200);
  });
  afterEach(async () => { await f?.close(); });

  const pull = async (boot: string) => {
    const response = await f.worker("prompts/pull", { waitMs: 0, held: [] }, { boot, features: features() });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()).prompts as Array<{ deliveryId: string; payload: { userMessageId: string } }>;
  };
  const outcome = (boot: string, body: Record<string, unknown>) => f.worker("prompts/outcome", body, { boot, features: features() });
  const state = async (id: string) => (await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [id])).rows[0].state;

  it("settles it interrupted with the dispatch and the current delivery, and then delivers the chat's next message", async () => {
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
    expect((await outcome(boot, { userMessageId: first.userMessageId, dispatchId, state: "interrupted" })).status).toBe(409);
    // A delivery from the previous boot is not this boot's to settle.
    expect((await outcome(boot, { userMessageId: first.userMessageId, dispatchId, deliveryId: old!.deliveryId, state: "interrupted" })).status).toBe(409);
    expect(await state(first.userMessageId)).toBe("inboxed");
    expect(await pull(boot)).toEqual([expect.objectContaining({ payload: expect.objectContaining({ userMessageId: first.userMessageId }) })]);

    const settled = await outcome(boot, { userMessageId: first.userMessageId, dispatchId, deliveryId: current, state: "interrupted" });
    expect(settled.status, await settled.clone().text()).toBe(200);
    expect(await state(first.userMessageId)).toBe("interrupted");
    expect((await pull(boot)).map(item => item.payload.userMessageId)).toEqual([next.userMessageId]);
  });
});
