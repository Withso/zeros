import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CloudV2Store } from "./store.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("progress on a live agent turn", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  async function running(enabled = true, poll = false) {
    f = await executionFixture(pool, { agentProgress: enabled });
    await f.login();
    await f.activate();
    const features = poll ? f.features + ",message-authority-v1,shared-turn-follow-ups-v1" : f.features;
    const hello = await f.hello(features);
    expect((await hello.json()).agentProgress).toBe(enabled ? true : undefined);
    const turn = await f.dispatch();
    expect((await f.worker("turn-lease", turn.lease, { features })).status).toBe(200);
    const { userMessageId, deliveryId, dispatchId } = turn.begin;
    expect((await f.worker("prompts/outcome", { userMessageId, dispatchId, state: "accepted" }, { features })).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET running_at=now()-interval '13 hours',machine_person_activity_at=NULL WHERE id=$1", [f.workspace.id]);
    const report = { deliveryId };
    return { ...turn, features, report, mark: (body = report) => f.worker("agent-progress", body),
      renew: async () => (await (await f.worker("execution-leases/renew", { contextIds: [turn.begun.contextId] })).json()).leases };
  }
  const marks = async () => (await pool.query("SELECT progress_at, xmin FROM cloud_v2_agent_progress")).rows;
  const state = async () => (await pool.query("SELECT state,machine_person_activity_at FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
  const before = () => new Date(Date.now() - 900_000);

  it("keeps a progressing turn through both deadlines and a server restart, without touching the person's clock", async () => {
    const turn = await running();
    const id = f.workspace.id;
    const store = f.cp.store;
    expect((await store.idleSince(before())).some(row => row.id === id)).toBe(true);
    expect((await turn.mark()).status).toBe(200);
    const rows = await marks();
    expect(rows).toHaveLength(1);
    await turn.mark();
    await turn.mark({ ...turn.report, deliveryId: randomUUID() });
    expect(await marks()).toEqual(rows);
    const restarted = new CloudV2Store(pool, undefined, undefined, undefined, true);
    expect((await restarted.idleSince(before())).some(row => row.id === id)).toBe(false);
    await restarted.stopIdle(id, before());
    expect(await state()).toEqual({ state: "running", machine_person_activity_at: null });
    await pool.query("UPDATE cloud_v2_workspaces SET running_at=now()-interval '25 hours' WHERE id=$1", [id]);
    await pool.query("UPDATE cloud_v2_prompt_outbox SET updated_at=now()-interval '25 hours' WHERE workspace_id=$1", [id]);
    await pool.query("UPDATE cloud_v2_agent_progress SET progress_at=now()-interval '29 minutes'");
    await restarted.stopIdle(id, before());
    expect((await state()).state).toBe("running");
    expect(await turn.renew()).toEqual([{ contextId: turn.begun.contextId, expiresAt: expect.any(Number) }]);
    await pool.query("UPDATE cloud_v2_agent_progress SET progress_at=now()-interval '31 minutes'");
    expect((await turn.renew())[0].refused).toBeTruthy();
    await restarted.stopIdle(id, before());
    expect((await state()).state).toBe("stopping");
  });

  it("also checks progress on the authority poll, and switching off ignores stored marks", async () => {
    const turn = await running(true, true);
    await turn.mark();
    await f.cp.authorityBarrier.tick();
    const contextId = turn.begun.contextId;
    await pool.query("UPDATE cloud_v2_prompt_outbox SET updated_at=now()-interval '25 hours' WHERE workspace_id=$1", [f.workspace.id]);
    const poll = async () => (await (await f.worker("execution-leases/authority",
      { acked: "0", contextIds: [contextId], check: true }, { features: turn.features })).json()).ended;
    expect(await poll()).toEqual([]);
    expect((await new CloudV2Store(pool).idleSince(before())).some(row => row.id === f.workspace.id)).toBe(true);
    await pool.query("UPDATE cloud_v2_agent_progress SET worker_boot_id=gen_random_uuid()");
    expect((await poll())[0]).toMatchObject({ contextId });
  });

  it.each([10, -40])("protects a turn with a machine clock %i minutes off", async minutes => {
    const turn = await running();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + minutes * 60_000);
    try { expect((await turn.mark()).status).toBe(200); } finally { clock.mockRestore(); }
    const [{ progress_at: recorded }] = await marks();
    expect(Math.abs(Date.now() - recorded.getTime())).toBeLessThan(5000);
    await f.cp.store.stopIdle(f.workspace.id, before());
    expect((await state()).state).toBe("running");
  });

  it("ignores old boots and close repeats, accepts a slightly early sample and drops it with the turn", async () => {
    const turn = await running();
    expect((await f.worker("agent-progress", turn.report, { boot: randomUUID() })).ok).toBe(false);
    expect(await marks()).toEqual([]);
    await turn.mark();
    const first = await marks();
    expect(first).toHaveLength(1);
    await turn.mark();
    expect(await marks()).toEqual(first);
    await pool.query("UPDATE cloud_v2_agent_progress SET progress_at=now()-interval '48 seconds'");
    const early = await marks();
    await turn.mark();
    expect(await marks()).not.toEqual(early);
    await pool.query("DELETE FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [f.workspace.id]);
    expect(await marks()).toEqual([]);
  });

  it("leaves a silent turn subject to the 12-hour cap", async () => {
    await running();
    await new CloudV2Store(pool, undefined, undefined, undefined, true).stopIdle(f.workspace.id, before());
    expect((await state()).state).toBe("stopping");
  });

  it("disabling progress skips writes and restores the cap", async () => {
    const turn = await running(false);
    await turn.mark();
    expect(await marks()).toEqual([]);
    await new CloudV2Store(pool).stopIdle(f.workspace.id, before());
    expect((await state()).state).toBe("stopping");
  });

  it("cannot prolong a turn after its sender loses access", async () => {
    const turn = await running();
    await turn.mark();
    await pool.query("DELETE FROM organization_members WHERE user_id=$1", [f.creator.id]);
    const response = await f.worker("execution-leases/renew", { contextIds: [turn.begun.contextId] });
    if (response.ok) expect((await response.json()).leases[0].refused).toBeTruthy();
    else expect([401, 403, 409]).toContain(response.status);
  });
});
