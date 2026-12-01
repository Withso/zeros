import { randomUUID } from "node:crypto";
import pg from "pg";
import { SHARED_TURN_FOLLOW_UPS_FEATURE } from "@zeros/protocol/cloud-v2-relay";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("execution leases and idle stop", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => { f = await executionFixture(pool); await f.activate(); expect((await f.hello()).status).toBe(200); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  const ageActivity = () => pool.query("UPDATE cloud_v2_workspaces SET active_at=clock_timestamp()-interval '1 hour' WHERE id=$1", [f.workspace.id]);
  const before = () => new Date(Date.now() - 15 * 60_000);
  const idle = async () => (await f.cp.store.idleSince(before())).some(row => row.id === f.workspace.id);
  const setupDone = async () => {
    const id = (await pool.query("SELECT id FROM cloud_v2_execution_contexts WHERE workspace_id=$1 AND kind='bootstrap'", [f.workspace.id])).rows[0].id;
    expect((await f.worker(`execution-leases/${id}/retired`, { retirementId: randomUUID(), reason: "setup_done", processes: 0 })).status).toBe(200);
  };
  const openClient = async () => {
    const response = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/connect`, "POST", { wake: false }, f.viewer, { "X-Zeros-Team-Sharing": "1" });
    expect(response.status).toBe(200);
    const reply = await response.json();
    const grant = await f.cp.store.consumeConnectTicket(reply.protocols[1].slice(7), f.workspace.id);
    const clientId = randomUUID(), handle = await f.cp.execution.clients.open(f.workspace.id, clientId, grant!);
    return { reply, clientId, handle };
  };

  it("keeps a live bootstrap from being stopped during setup", async () => {
    await ageActivity();
    expect(await idle()).toBe(false);
    await f.cp.store.stopIdle(f.workspace.id, before());
    expect((await f.cp.store.get(f.workspace.id, f.creator.id)).state).toBe("running");
    await setupDone();
    expect(await idle()).toBe(true);
  });

  it("stops with an open client, including an outstanding non-agent operation", async () => {
    await setupDone(); await ageActivity();
    expect(await idle()).toBe(true);
    const { clientId, handle } = await openClient();
    await f.cp.execution.clients.forward(f.workspace.id, handle.contextId, { type: "WORKSPACE_REQUEST", id: "write", op: "file.write" });
    const operation = await f.worker("client-lease", { clientId, requestId: "write", operation: "file.write" });
    expect(operation.status).toBe(200);
    expect(await idle()).toBe(true);
    await f.cp.store.stopIdle(f.workspace.id, before());
    expect((await f.cp.store.get(f.workspace.id, f.creator.id)).state).toBe("stopping");
  });

  it("a completed turn lease alone does not hold the VM, but reported background work does", async () => {
    await setupDone();
    await openClient();
    await f.login(f.creator, "codex"); await f.login(f.viewer, "codex");
    const turn = await f.dispatch(f.prompt(randomUUID(), { agentId: "codex" }), f.viewer);
    expect((await f.worker("turn-lease", turn.lease)).status).toBe(200);
    expect((await f.worker("prompts/outcome", { userMessageId: turn.input.userMessageId, dispatchId: turn.begin.dispatchId, state: "completed" }, { features: f.features + "," + SHARED_TURN_FOLLOW_UPS_FEATURE })).status).toBe(200);
    await ageActivity();
    expect((await pool.query("SELECT state FROM cloud_v2_execution_contexts WHERE id=$1", [turn.begun.contextId])).rows[0].state).toBe("active");
    expect(await idle()).toBe(true);
    // Old and new workers use the same aggregate busy report for surviving work.
    expect((await f.worker("activity", { idle: false })).status).toBe(200);
    expect(await idle()).toBe(false);

    // The worker sends one final busy pulse when provider work retires.
    expect((await f.worker("activity", { idle: false })).status).toBe(200);
    expect((await f.worker("activity", { idle: true })).status).toBe(200);
    const { active_at: completed } = (await pool.query("SELECT active_at FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0];
    const idleAt = async (now: number) => (await f.cp.store.idleSince(new Date(now - 15 * 60_000))).some(row => row.id === f.workspace.id);
    expect(await idleAt(+completed + 15 * 60_000 - 1)).toBe(false);
    expect(await idleAt(+completed + 15 * 60_000 + 2)).toBe(true);
  });

  it("rechecks real person input received after idle discovery", async () => {
    await setupDone(); await ageActivity();
    expect(await idle()).toBe(true);
    await f.cp.store.markMachinePersonActivity(f.workspace.id, (await f.cp.store.accessEpoch(f.workspace.id))!);
    await f.cp.store.stopIdle(f.workspace.id, before());
    expect((await f.cp.store.get(f.workspace.id, f.creator.id)).state).toBe("running");
    expect(await idle()).toBe(false);
  });
});
