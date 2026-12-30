import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudV2PromptPullReplySchema } from "@zeros/protocol/cloud-v2-prompts";
import * as capabilities from "../runtime-capabilities.js";
import { revokeStaleBackgroundTurns } from "./background-turn.js";
import { hashCloudV2Token } from "../tokens.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("begin-time actors through the real desktop and worker routes", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => { f = await executionFixture(pool); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  it.each([false, true])("targets retained background work unless another message is waiting (newer %s)", async newer => {
    await f.login(); await f.activate();
    const features = f.features+",begin-lease-v1,shared-turn-follow-ups-v1";
    expect((await f.hello(features)).status).toBe(200);
    const first = await f.dispatch();
    expect((await f.worker("turn-lease", first.lease)).status).toBe(200);
    expect((await f.worker("prompts/outcome", { userMessageId: first.input.userMessageId, dispatchId: first.begin.dispatchId,
      state: "completed" }, { features })).status).toBe(200);
    const state = async () => (await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE id=$1", [first.begun.contextId])).rows[0].state;
    expect(await state()).toBe("active");
    if (newer) expect((await f.send()).status).toBe(201);
    const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts/stop`, "POST",
      { chatId: "chat", throughEpoch: "0", expectedSequence: "1", expectedUserMessageId: first.input.userMessageId }, f.creator,
      { "X-Zeros-Team-Sharing": "1", "X-Zeros-Client-Features": "prompt-stop-target-v1" });
    expect(await response.json()).toMatchObject(newer ? { result: "newer_turn", epoch: "0" } : { result: "stopped", epoch: "1" });
    expect(await state()).toBe(newer ? "active" : "revoked");
  });

  it("keeps an active turn and the other sender's queued message when a Stop targets the earlier sequence", async () => {
    await f.login(f.creator); await f.login(f.viewer); await f.activate();
    expect((await f.hello()).status).toBe(200);
    const first = await f.dispatch();
    expect((await f.send(f.prompt(), f.viewer)).status).toBe(201);
    const path = `/v1/cloud-v2/workspaces/${f.workspace.id}/prompts`, headers = { "X-Zeros-Team-Sharing": "1", "X-Zeros-Client-Features": "prompt-stop-target-v1" };
    const response = await f.call(`${path}/stop`, "POST", { chatId: "chat", throughEpoch: "0", expectedSequence: "1", expectedUserMessageId: first.input.userMessageId }, f.creator, headers);
    expect(await response.json()).toEqual({ chatId: "chat", epoch: "0", result: "newer_turn" });
    const page = await (await f.call(`${path}?chatId=chat`, "GET", undefined, f.creator, headers)).json();
    expect(page.items).toMatchObject([{ state: "dispatching", cancelRequested: false }, { state: "queued", cancelRequested: false }]);
    expect((await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE workspace_id=$1 AND kind='turn'", [f.workspace.id])).rows)
      .toEqual([{ state: "active" }]);
  });

  it("lets only the writer withdraw a shared follow-up and keeps the running turn", async () => {
    await f.login(f.creator); await f.login(f.viewer); await f.activate();
    expect((await f.hello()).status).toBe(200);
    await f.dispatch();
    const next = f.prompt();
    expect((await f.send(next, f.viewer)).status).toBe(201);
    const path = `/v1/cloud-v2/workspaces/${f.workspace.id}/prompts`;
    const headers = { "X-Zeros-Team-Sharing": "1", "X-Zeros-Client-Features": "prompt-take-back-v1" };
    const page = async (person: typeof f.creator) => (await f.call(`${path}?chatId=chat`, "GET", undefined, person, headers)).json();
    const body = { chatId: next.chatId, userMessageId: next.userMessageId };
    expect((await page(f.creator)).items[1].takeBack).toBeUndefined();
    expect((await page(f.viewer)).items[1].takeBack).toBe("available");
    expect((await f.call(`${path}/take-back`, "POST", body, f.creator, headers)).status).toBe(404);
    expect(await (await f.call(`${path}/take-back`, "POST", body, f.viewer, headers)).json()).toEqual({ takenBack: true });
    expect((await page(f.creator)).items).toMatchObject([{ state: "dispatching", cancelRequested: false }, { takeBack: "withdrawn" }]);
    expect((await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE workspace_id=$1 AND kind='turn'", [f.workspace.id])).rows)
      .toEqual([{ state: "active" }]);
  });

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

  it("names an activated message's sender only to a worker that tells its agent", async () => {
    await f.login(f.creator); await f.login(f.viewer);
    await pool.query("UPDATE users SET display_name=$2 WHERE id=$1", [f.viewer.id, "  Sam Rivera "]);
    await pool.query("UPDATE users SET display_name=NULL WHERE id=$1", [f.creator.id]);
    const capable = `${f.features},prompt-sender-name-v1`;
    const offered = async (features: string) => {
      const pull = await f.worker("prompts/pull", { waitMs: 0, held: [] }, { features }); expect(pull.status).toBe(200);
      return Object.fromEntries((await pull.json()).prompts.map((item: { payload: { userMessageId: string } }) => [item.payload.userMessageId, item]));
    };
    expect((await f.hello(capable)).status).toBe(200);
    // One chat each: an older pending message holds back a newer one in its chat.
    const legacy = f.prompt(undefined, { chatId: "legacy" });
    expect((await f.send(legacy)).status).toBe(201);
    expect((await offered(capable))[legacy.userMessageId]).not.toHaveProperty("senderName");
    await f.activate();
    const viewer = f.prompt(), creator = f.prompt(undefined, { chatId: "creator" });
    expect((await f.send(viewer, f.viewer)).status).toBe(201);
    expect((await f.send(creator)).status).toBe(201);
    const named = await offered(capable);
    expect(named[viewer.userMessageId]).toMatchObject({ senderUserId: f.viewer.id, senderName: "Sam Rivera" });
    expect(named[creator.userMessageId]).toMatchObject({ senderUserId: f.creator.id, senderName: f.creator.id });
    const older = await offered(f.features);
    expect(older[viewer.userMessageId]).toMatchObject({ senderUserId: f.viewer.id });
    expect(older[viewer.userMessageId]).not.toHaveProperty("senderName");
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

  it.each(["same", "same batched", "steer", "failed", "cancelled", "different", "speed", "legacy"] as const)("fences retained background leases for a %s follow-up", async placement => {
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

    const input = f.prompt(undefined, placement === "steer" ? { mode: "steer" } : {});
    if (placement === "speed") vi.spyOn(capabilities, "readRuntimeCapabilities").mockResolvedValue({
      version: 1, sha256: "b".repeat(64), sourceSha256: "c".repeat(64), commit: "a".repeat(40), features: ["prompt-speed-v1"],
    });
    const sent = placement === "speed" ? await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts`, "POST",
      { ...input, speed: "fast" }, f.creator, { "X-Zeros-Client-Features": "prompt-speed-v1" }) :
      await f.send(input, placement === "different" ? f.viewer : f.creator);
    expect(sent.status).toBe(201);
    const { prompts } = await (await f.worker("prompts/pull", { waitMs: 0 }, { features: `${features},prompt-speed-v1` })).json();
    const deliveryId = prompts[0].deliveryId;
    expect((await f.worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId })).status).toBe(200);
    const begin = { userMessageId: input.userMessageId, deliveryId, dispatchId: randomUUID() };
    const withReuse = { features, reuseContextId: first.begun.contextId };
    expect((await f.worker("prompts/begin", begin)).status).toBe(409);
    const attempted = await f.worker("prompts/begin", begin, withReuse);

    const followsUp = placement !== "different" && placement !== "speed" && placement !== "legacy";
    if (followsUp) {
      expect(attempted.status, attempted.ok ? undefined : (await attempted.clone().json()).error?.code).toBe(200);
      const reused = await attempted.json();
      expect(reused).toMatchObject({ mode: "follow-up", contextId: first.begun.contextId, parentContextId: first.begun.contextId,
        actingUser: { userId: f.creator.id, generation: first.begun.actingUser.generation, userMessageId: input.userMessageId } });
      expect(reused).not.toHaveProperty("lease");
      const begunAt = async () => (await pool.query("SELECT begun_at FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2",
        [f.workspace.id, input.userMessageId])).rows[0].begun_at as Date | null;
      const begun = await begunAt();
      expect(begun).toBeInstanceOf(Date);
      expect(await (await f.worker("prompts/begin", begin, withReuse)).json()).toEqual(reused);
      expect(await begunAt()).toEqual(begun);
      expect((await f.worker("turn-lease", { ...first.lease, userMessageId: begin.userMessageId, dispatchId: begin.dispatchId }, { features })).status).toBe(409);
      const state = placement === "failed" || placement === "cancelled" ? placement : "completed";
      expect((await f.worker("prompts/outcome", { userMessageId: input.userMessageId, dispatchId: begin.dispatchId, state }, { features })).status).toBe(200);
      expect(await context()).toEqual({ state: "active", has_material: true });
      const renewed = await f.worker("execution-leases/renew", { contextIds: [first.begun.contextId] }, { features });
      expect((await renewed.json()).leases).toEqual([{ contextId: first.begun.contextId, expiresAt: expect.any(Number) }]);
    } else {
      expect(attempted.status).toBe(409);
      const refusal = await attempted.json();
      expect(refusal).toMatchObject({ error: { code: "actor_busy" } });
      expect(refusal).not.toHaveProperty("lease");
    }

    if (placement === "different") {
      const renewed = await f.worker("execution-leases/renew", { contextIds: [first.begun.contextId] }, { features });
      expect((await renewed.json()).leases).toEqual([{ contextId: first.begun.contextId, refused: "actor_changed" }]);
      const premature = await f.worker(`execution-leases/${first.begun.contextId}/retired`,
        { retirementId: randomUUID(), reason: "outcome", processes: 1 });
      expect(premature.status).toBe(409);
      expect((await f.worker("prompts/begin", begin, withReuse)).status).toBe(409);
    }
    const retirement = { retirementId: randomUUID(), reason: "outcome", processes: 0 };
    expect((await f.worker(`execution-leases/${first.begun.contextId}/retired`, retirement)).status).toBe(200);
    expect(await context()).toEqual({ state: "retired", has_material: false });
    if (followsUp) return;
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

  it.each([
    { reason: "model", options: { model: "other-model" } },
    { reason: "effort", options: { effort: "high" } },
    { reason: "permission mode", options: { permissionMode: "plan" } },
    { reason: "incompatible steer", options: { mode: "steer", effort: "high" } },
    { reason: "plan review", options: { planReview: { id: randomUUID(), decision: "approve" } } },
    { reason: "sender binding", changeBinding: true },
    { reason: "idle cap", cap: true },
    { reason: "different sender on an authority-pull boot", authorityPull: true },
    { reason: "idle cap on an authority-pull boot", authorityPull: true, cap: true },
  ])("revokes a completed context at the next authority check ($reason)", async ({ options, changeBinding, cap, authorityPull }) => {
    await f.login();
    await f.activate();
    const features = `${f.features},shared-turn-follow-ups-v1${authorityPull ? ",message-authority-v1" : ""}`;
    expect((await f.hello(features)).status).toBe(200);
    const first = await f.dispatch(f.prompt());
    const contextId = first.begun.contextId;
    expect((await f.worker("turn-lease", first.lease, { features })).status).toBe(200);
    expect((await f.worker("prompts/outcome", { userMessageId: first.input.userMessageId, dispatchId: first.begin.dispatchId, state: "completed" }, { features })).status).toBe(200);
    if (authorityPull) await f.cp.authorityBarrier.tick();
    const check = async () => authorityPull
      ? (await (await f.worker("execution-leases/authority", { acked: "0", contextIds: [contextId], check: true }, { features })).json()).ended
      : (await (await f.worker("execution-leases/renew", { contextIds: [contextId] }, { features })).json()).leases;
    expect(await check()).toEqual(authorityPull ? [] : [{ contextId, expiresAt: expect.any(Number) }]);

    if (cap) {
      await pool.query("UPDATE cloud_v2_prompt_outbox SET terminal_at=clock_timestamp()-interval '2 hours' WHERE workspace_id=$1 AND user_message_id=$2",
        [f.workspace.id, first.input.userMessageId]);
    } else {
      const waiting = f.prompt(undefined, options);
      const sent = await f.send(waiting, authorityPull ? f.viewer : f.creator);
      expect(sent.status, sent.ok ? undefined : await sent.text()).toBe(201);
      if (changeBinding) await pool.query(`UPDATE cloud_v2_prompt_outbox SET sender_device_id=$3,sender_registration_id=$4,sender_binding_generation=1
        WHERE workspace_id=$1 AND user_message_id=$2`, [f.workspace.id, waiting.userMessageId, randomUUID(), randomUUID()]);
    }
    expect(await check()).toEqual([authorityPull ? { contextId, reason: "actor_changed" } : { contextId, refused: "actor_changed" }]);
    expect((await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE id=$1", [contextId])).rows[0].state).toBe("revoked");
  });

  it("waits for a fresh turn when the other sender becomes visible just before the reuse lock", async () => {
    await f.login(); await f.activate();
    const features = `${f.features},shared-turn-follow-ups-v1`;
    expect((await f.hello(features)).status).toBe(200);
    const first = await f.dispatch(), contextId = first.begun.contextId;
    expect((await f.worker("turn-lease", first.lease, { features })).status).toBe(200);
    expect((await f.worker("prompts/outcome", { userMessageId: first.begin.userMessageId, dispatchId: first.begin.dispatchId, state: "completed" }, { features })).status).toBe(200);
    const follow = f.prompt();
    expect((await f.send(follow)).status).toBe(201);
    const { prompts } = await (await f.worker("prompts/pull", { waitMs: 0 })).json();
    const deliveryId = prompts[0].deliveryId, userMessageId = follow.userMessageId;
    expect((await f.worker("prompts/ack", { userMessageId, deliveryId })).status).toBe(200);
    const begin = { userMessageId, deliveryId, dispatchId: randomUUID() };
    const original = f.cp.execution.context.bind(f.cp.execution);
    // Stage the competing sender becoming eligible in a second transaction.
    // A full enqueue serializes on the chat. Changing the receipt's epoch lets
    // us control precisely when begin can see it and its context invalidation.
    const teammate = f.prompt();
    expect((await f.send(teammate, f.viewer)).status).toBe(201);
    const binds = [f.workspace.id, teammate.userMessageId];
    await pool.query("UPDATE cloud_v2_prompt_outbox SET epoch=epoch+1 WHERE workspace_id=$1 AND user_message_id=$2", binds);
    const checker = await pool.connect();
    let committed = false;
    let waiting: Response;
    try {
      await checker.query("BEGIN");
      await checker.query("UPDATE cloud_v2_prompt_outbox SET epoch=epoch-1 WHERE workspace_id=$1 AND user_message_id=$2", binds);
      vi.spyOn(f.cp.execution, "context").mockImplementation(async (tx, id, workspace, lock) => {
        if (lock && id === contextId && !committed) {
          await revokeStaleBackgroundTurns(checker, hashCloudV2Token(f.token), f.boot, [contextId], true);
          await checker.query("COMMIT");
          committed = true;
        }
        return original(tx, id, workspace, lock);
      });
      waiting = await f.worker("prompts/begin", begin, { features, reuseContextId: contextId });
      expect(committed).toBe(true);
    } finally {
      if (!committed) await checker.query("ROLLBACK");
      checker.release();
    }
    expect(await waiting.json()).toMatchObject({ error: { code: "actor_busy" } });
    expect((await f.worker(`execution-leases/${contextId}/retired`, { retirementId: randomUUID(), reason: "revoked", processes: 0 })).status).toBe(200);
    const fresh = await (await f.worker("prompts/begin", begin, { features })).json();
    expect(fresh).toMatchObject({ dispatch: true, mode: "prompt" });
    expect(fresh.contextId).not.toBe(contextId);
    expect(await (await f.worker("prompts/begin", begin, { features })).json()).toEqual(fresh);
    const lease = await f.worker("turn-lease", { ...first.lease, userMessageId, dispatchId: begin.dispatchId, contextId: fresh.contextId,
      generation: fresh.actingUser.generation }, { features });
    expect(lease.status).toBe(200);
  });

  it.each([
    { authority: "renewal", waits: true }, { authority: "poll", waits: true },
    { authority: "renewal", waits: false }, { authority: "poll", waits: false },
    { authority: "poll", waits: false, stuck: true }, { authority: "renewal", waits: true, stuck: true },
  ])("keeps a running follow-up through $authority (another sender waits: $waits, stuck: $stuck)", async ({ authority, waits, stuck }) => {
    await f.login();
    await f.activate();
    const poll = authority === "poll";
    const features = `${f.features},shared-turn-follow-ups-v1${poll ? ",message-authority-v1" : ""}`;
    expect((await f.hello(features)).status).toBe(200);
    const first = await f.dispatch();
    const contextId = first.begun.contextId;
    const outcome = async (begin: typeof first.begin, state: "accepted" | "completed") => {
      expect((await f.worker("prompts/outcome", { userMessageId: begin.userMessageId, dispatchId: begin.dispatchId, state }, { features })).status).toBe(200);
    };
    const claim = async (userMessageId: string) => {
      const { prompts } = CloudV2PromptPullReplySchema.parse(await (await f.worker("prompts/pull", { waitMs: 0 })).json());
      const deliveryId = prompts.find(prompt => prompt.payload.userMessageId === userMessageId)?.deliveryId;
      if (!deliveryId) throw new Error("Expected the worker to be offered the queued prompt");
      expect((await f.worker("prompts/ack", { userMessageId, deliveryId })).status).toBe(200);
      return { userMessageId, deliveryId, dispatchId: randomUUID() };
    };
    const check = async () => poll
      ? (await (await f.worker("execution-leases/authority", { acked: "0", contextIds: [contextId], check: true }, { features })).json()).ended
      : (await (await f.worker("execution-leases/renew", { contextIds: [contextId] }, { features })).json()).leases;
    const live = poll ? [] : [{ contextId, expiresAt: expect.any(Number) }];
    const revoked = [poll ? { contextId, reason: "actor_changed" } : { contextId, refused: "actor_changed" }];
    const age = (userMessageId: string) => pool.query(`UPDATE cloud_v2_prompt_outbox SET terminal_at=clock_timestamp()-interval '2 hours'
      WHERE workspace_id=$1 AND user_message_id=$2`, [f.workspace.id, userMessageId]);
    expect((await f.worker("turn-lease", first.lease, { features })).status).toBe(200);
    await outcome(first.begin, "completed");
    if (poll) await f.cp.authorityBarrier.tick();
    const followUp = f.prompt();
    expect((await f.send(followUp)).status).toBe(201);
    const followUpBegin = await claim(followUp.userMessageId);
    const reused = await f.worker("prompts/begin", followUpBegin, { features, reuseContextId: contextId });
    expect(await reused.json()).toMatchObject({ mode: "follow-up", contextId });

    const waiting = f.prompt();
    if (waits) expect((await f.send(waiting, f.viewer)).status).toBe(201);
    else await age(first.input.userMessageId);
    expect(await check()).toEqual(live); // dispatching
    await outcome(followUpBegin, "accepted");
    expect(await check()).toEqual(live); // accepted
    if (stuck) {
      await pool.query("UPDATE cloud_v2_prompt_outbox SET updated_at=clock_timestamp()-interval '25 hours' WHERE workspace_id=$1 AND user_message_id=$2",
        [f.workspace.id, followUp.userMessageId]);
      await outcome(followUpBegin, "accepted"); // A replay cannot restart the turn's clock.
      expect(await check()).toEqual([poll ? { contextId, reason: "expired" } : { contextId, refused: "expired" }]);
      if (waits) {
        expect((await f.worker(`execution-leases/${contextId}/retired`, { retirementId: randomUUID(), reason: "expired", processes: 0 }, { features })).status).toBe(200);
        const next = await f.worker("prompts/begin", await claim(waiting.userMessageId), { features });
        expect(await next.json()).toMatchObject({ mode: "prompt", actingUser: { userId: f.viewer.id } });
      }
      return;
    }
    await outcome(followUpBegin, "completed");
    if (!waits) {
      expect(await check()).toEqual(live);
      await age(followUp.userMessageId);
    }
    expect(await check()).toEqual(revoked);
    if (waits) {
      expect((await f.worker(`execution-leases/${contextId}/retired`, { retirementId: randomUUID(), reason: "revoked", processes: 0 }, { features })).status).toBe(200);
      const begin = await claim(waiting.userMessageId);
      const next = await f.worker("prompts/begin", begin, { features });
      expect(await next.json()).toMatchObject({ mode: "prompt", actingUser: { userId: f.viewer.id } });
    }
  });
});
