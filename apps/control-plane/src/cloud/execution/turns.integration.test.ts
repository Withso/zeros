import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("begin-time actors through the real desktop and worker routes", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => { f = await executionFixture(pool); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  it("delivers no Creator-wide credentials on an activated boot", async () => {
    await f.login(); await f.activate();
    const response = await f.hello(); expect(response.status).toBe(200);
    const { config } = await response.json();
    expect(config).toMatchObject({ actingUser: 1, agents: {}, gitIdentity: null });
    expect(config.bootstrapContextId).toEqual(expect.any(String));
    for (const field of ["api", "environment", "mcpServers", "codeReview"]) expect(config).not.toHaveProperty(field);
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_tokens WHERE workspace_id=$1 AND kind IN ('api','proxy')", [f.workspace.id])).rows[0].n).toBe(0);
  });

  it("refuses a missing Creator login before queuing or waking, even when the sender has a login", async () => {
    await f.login(f.viewer); await f.activate();
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]);
    const response = await f.send(f.prompt(), f.viewer);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "agent_login_required", agent: "claude" } });
    expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].state).toBe("stopped");
    expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [f.workspace.id])).rowCount).toBe(0);
  });

  it("selects at begin and retains A's lease while B queues in the same chat", async () => {
    const a = await f.login(f.creator), b = await f.login(f.viewer);
    await f.activate(); expect((await f.hello()).status).toBe(200);
    const first = f.prompt(), second = f.prompt();
    expect((await f.send(first)).status).toBe(201);
    expect((await pool.query("SELECT acting_user_id FROM cloud_v2_prompt_chats WHERE workspace_id=$1", [f.workspace.id])).rows[0].acting_user_id).toBeNull();
    const pull = await f.worker("prompts/pull", { waitMs: 0 }); expect(pull.status).toBe(200);
    const delivery = (await pull.json()).prompts[0];
    expect(delivery.senderUserId).toBe(f.creator.id);
    expect((await f.worker("prompts/ack", { userMessageId: first.userMessageId, deliveryId: delivery.deliveryId })).status).toBe(200);
    const input = { userMessageId: first.userMessageId, deliveryId: delivery.deliveryId, dispatchId: randomUUID() };
    const begin = await f.worker("prompts/begin", input); expect(begin.status).toBe(200);
    const begun = await begin.json();
    expect(begun).toMatchObject({ dispatch: true, mode: "prompt", actingUser: { userId: f.creator.id, generation: "1", userMessageId: first.userMessageId } });
    expect(await (await f.worker("prompts/begin", input)).json()).toEqual(begun);
    const leaseInput = { chatId: "chat", userMessageId: first.userMessageId, dispatchId: input.dispatchId, generation: "1", contextId: begun.contextId };
    const response = await f.worker("turn-lease", leaseInput); expect(response.status).toBe(200);
    const lease = await response.json(); expect(lease.agents).toEqual({ claude: { apiKey: a.secret } });
    expect((await f.send(second, f.viewer)).status).toBe(201);
    expect((await (await f.worker("turn-lease", leaseInput)).json()).agents).toEqual(lease.agents);
    expect(JSON.stringify(lease)).not.toContain(b.secret);
    const actor = (await pool.query("SELECT acting_user_id,acting_generation::text FROM cloud_v2_prompt_chats WHERE workspace_id=$1", [f.workspace.id])).rows[0];
    expect(actor).toEqual({ acting_user_id: f.creator.id, acting_generation: "1" });
  });

  it.each(["same", "same batched", "different", "legacy"] as const)("fences retained background leases for a %s follow-up", async placement => {
    const creator = await f.login(f.creator), viewer = await f.login(f.viewer);
    await f.activate();
    const features = placement === "legacy" ? f.features : `${f.features},begin-lease-v1,shared-turn-follow-ups-v1${placement === "same batched" ? ",history-batch-v1,turn-events-v1" : ""}`;
    expect((await f.hello(features)).status).toBe(200);
    const first = await f.dispatch(f.prompt());
    expect((await f.worker("turn-lease", first.lease)).status).toBe(200);
    const outcome = { userMessageId: first.input.userMessageId, dispatchId: first.begin.dispatchId, state: "completed" };
    if (placement === "same batched") {
      const response = await f.worker("history/batch", { bootId: f.boot, sequence: 1, frames: [], events: [{ t: "outcome", outcome }] }, { features });
      expect(response.status).toBe(200);
      expect((await response.json()).events).toEqual([{ ok: true, value: { state: "completed" } }]);
    } else expect((await f.worker("prompts/outcome", outcome, { features })).status).toBe(200);
    const context = async () => (await pool.query("SELECT state, material IS NOT NULL AS has_material FROM cloud_v2_execution_contexts WHERE id=$1",
      [first.begun.contextId])).rows[0];
    expect(await context()).toEqual({ state: placement === "legacy" ? "revoked" : "active", has_material: placement !== "legacy" });
    if (placement !== "legacy") {
      const renewed = await f.worker("execution-leases/renew", { contextIds: [first.begun.contextId] }, { features });
      expect(renewed.status).toBe(200);
      expect((await renewed.json()).leases).toEqual([{ contextId: first.begun.contextId, expiresAt: expect.any(Number) }]);
    }

    const input = f.prompt();
    expect((await f.send(input, placement === "different" ? f.viewer : f.creator)).status).toBe(201);
    const { prompts } = await (await f.worker("prompts/pull", { waitMs: 0 })).json();
    const deliveryId = prompts[0].deliveryId;
    expect((await f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId })).status).toBe(200);
    const begin = { userMessageId: input.userMessageId, deliveryId, dispatchId: randomUUID() };
    const withReuse = { features, reuseContextId: first.begun.contextId };
    expect((await f.worker("prompts/begin", begin)).status).toBe(409);
    const attempted = await f.worker("prompts/begin", begin, withReuse);

    if (placement === "same" || placement === "same batched") {
      expect(attempted.status, attempted.ok ? undefined : (await attempted.clone().json()).error?.code).toBe(200);
      const reused = await attempted.json();
      expect(reused).toMatchObject({ mode: "follow-up", contextId: first.begun.contextId, parentContextId: first.begun.contextId,
        actingUser: { userId: f.creator.id, generation: first.begun.actingUser.generation, userMessageId: input.userMessageId } });
      expect(reused).not.toHaveProperty("lease");
      expect(await (await f.worker("prompts/begin", begin, withReuse)).json()).toEqual(reused);
      expect((await f.worker("turn-lease", { ...first.lease, userMessageId: begin.userMessageId, dispatchId: begin.dispatchId }, { features })).status).toBe(409);
      expect((await f.worker("prompts/outcome", { userMessageId: input.userMessageId, dispatchId: begin.dispatchId, state: "completed" }, { features })).status).toBe(200);
      expect(await context()).toEqual({ state: "active", has_material: true });
    } else {
      expect(attempted.status).toBe(409);
      const refusal = await attempted.json();
      expect(refusal).toMatchObject({ error: { code: "actor_busy" } });
      expect(refusal).not.toHaveProperty("lease");
    }

    if (placement === "different") {
      const premature = await f.worker(`execution-leases/${first.begun.contextId}/retired`,
        { retirementId: randomUUID(), reason: "outcome", processes: 1 });
      expect(premature.status).toBe(409);
      expect((await f.worker("prompts/begin", begin, withReuse)).status).toBe(409);
    }
    const retirement = { retirementId: randomUUID(), reason: "outcome", processes: 0 };
    expect((await f.worker(`execution-leases/${first.begun.contextId}/retired`, retirement)).status).toBe(200);
    expect(await context()).toEqual({ state: "retired", has_material: false });
    if (placement === "same" || placement === "same batched") return;
    if (placement === "different") expect((await f.worker("prompts/begin", begin, withReuse)).status).toBe(409);
    const fresh = await f.worker("prompts/begin", begin, { features });
    expect(fresh.status).toBe(200);
    const assigned = await fresh.json();
    expect(assigned.contextId).not.toBe(first.begun.contextId);
    if (placement === "different") expect(assigned.actingUser.generation).not.toBe(first.begun.actingUser.generation);
    const leased = await (await f.worker("turn-lease", { chatId: input.chatId, userMessageId: input.userMessageId, dispatchId: begin.dispatchId,
      contextId: assigned.contextId, generation: assigned.actingUser.generation })).json();
    expect(leased.userId).toBe(placement === "different" ? f.viewer.id : f.creator.id);
    // In organization workspaces the Creator pays for the provider login; each actor still has a separate lease.
    expect(leased.agents.claude.apiKey === creator.secret).toBe(true);
    expect(leased.agents.claude.apiKey === viewer.secret).toBe(false);
  });
});
