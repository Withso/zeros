import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CLOUD_V2_SILENT_WORKER_MS, CloudV2Lifecycle, cloudV2ProviderStopDueTerm, type CloudV2LifecycleDeps } from "./lifecycle.js";
import type { CloudV2Store } from "./store.js";
import { CloudV2SweepProbe } from "./sweep-probe.js";

// A worker that crashed while a message waited (Alpha 2026-12-09): the workspace stayed running and its message queued
// until the 12-hour cap, because the waiting message holds the idle stop open and nothing else acts on a dead worker.
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("a running workspace whose worker went silent with a message waiting", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  beforeEach(async () => { f = await executionFixture(pool); await f.login(f.creator); await f.activate(); expect((await f.hello()).status).toBe(200); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  afterAll(() => pool.end());

  const system = (text: string, values: unknown[] = []) => withSystemTx(pool, tx => tx.query(text, values));
  const minutes = CLOUD_V2_SILENT_WORKER_MS / 60_000 + 1;
  /** The worker last booted, reported and touched any message this many minutes ago. */
  const silentFor = async (age = minutes) => {
    await system(`UPDATE cloud_v2_workspaces SET active_at=clock_timestamp()-$2*interval '1 minute',
      running_at=clock_timestamp()-$2*interval '1 minute',updated_at=clock_timestamp()-$2*interval '1 minute' WHERE id=$1`, [f.workspace.id, age]);
    await system(`UPDATE cloud_v2_prompt_outbox SET updated_at=clock_timestamp()-$2*interval '1 minute' WHERE workspace_id=$1`, [f.workspace.id, age]);
    // The hello's setup bootstrap lapses when no worker renews it.
    await bootstrapUntil("-1 second");
  };
  const bootstrapUntil = (offset: string) => system(`UPDATE cloud_v2_execution_contexts SET expires_at=clock_timestamp()+$2::interval
    WHERE workspace_id=$1 AND kind='bootstrap' AND state='active'`, [f.workspace.id, offset]);
  const state = async () => (await system("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].state as string;
  const outbox = async () => (await system("SELECT state,cancel_requested FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY sequence",
    [f.workspace.id])).rows;
  /** What the conversation shows: its live state and its message receipts. */
  const shown = async () => ({ live: (await system("SELECT state FROM cloud_v2_chat_live WHERE workspace_id=$1", [f.workspace.id])).rows.map(row => row.state),
    messages: await outbox() });
  const before = () => new Date(Date.now() - CLOUD_V2_SILENT_WORKER_MS);
  const found = async () => (await f.cp.store.silentWorkers(before())).map(row => row.id);
  /** Silent with one message waiting, and found: what a test then adds is what spares it. */
  const silent = async () => {
    expect((await f.send(f.prompt())).status).toBe(201);
    await silentFor();
    expect(await found()).toEqual([f.workspace.id]);
  };

  /** The shipped lifecycle on the real store; the claim of the stop that follows is left out (no machine here). */
  function lifecycle(silentWorkerStop: boolean) {
    const warn = vi.fn();
    const real = f.cp.store;
    const store = new Proxy(real, { get(target, key) {
      if (key === "claimPending") return async () => [];
      if (key === "leasesDue") return async () => [];
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    } }) as CloudV2Store;
    const deps = { store, prompts: real.prompts, stopIdle: (id: string, at: Date) => real.stopIdle(id, at), compute: {}, runtime: {}, publicKeys: [],
      sealPortToken: () => null, stopWorker: async () => false, bootEnv: () => ({}), sandboxName: () => "fixture", logger: { warn },
      ...(silentWorkerStop ? { silentWorkerStop: true } : {}) } as unknown as CloudV2LifecycleDeps;
    return { lifecycle: new CloudV2Lifecycle(deps), warn };
  }

  it("stops it as a person's Stop would, ends the waiting message as that Stop does, and logs one line", async () => {
    expect((await f.send(f.prompt())).status).toBe(201);
    await silentFor();
    const { lifecycle: shipped, warn } = lifecycle(true);
    await shipped.tick();
    expect(await state()).toBe("stopping");
    // fence_cloud_v2_prompts: entering stopping from running cancels what never started, as for any Stop.
    expect(await outbox()).toEqual([{ state: "cancelled", cancel_requested: true }]);
    const lines = warn.mock.calls.filter(([line]) => line === "[cloud-v2] silent worker stop");
    expect(lines).toEqual([["[cloud-v2] silent worker stop", { workspaceId: f.workspace.id.slice(0, 8), reason: "worker_silent",
      waitingSeconds: expect.any(Number) }]]);
    expect(lines[0]![1].waitingSeconds).toBeGreaterThanOrEqual(CLOUD_V2_SILENT_WORKER_MS / 1000);
    expect(await shown()).toEqual(STOPPED);
  });

  const STOPPED = { live: ["idle"], messages: [{ state: "cancelled", cancel_requested: true }] };
  it("shows what a person's Stop of the same workspace shows", async () => {
    expect((await f.send(f.prompt())).status).toBe(201);
    await silentFor();
    const stopped = await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/stop`, "POST", undefined, f.creator, { "X-Zeros-Team-Sharing": "1" });
    expect(stopped.status).toBe(202);
    expect(await state()).toBe("stopping");
    expect(await shown()).toEqual(STOPPED);
  });

  it("is wired into the shipped lifecycle only when the deployment turns it on", async () => {
    const deps = (fixture: ExecutionFixture) => (fixture.cp.lifecycle as unknown as { deps: CloudV2LifecycleDeps }).deps;
    for (const on of [true, false]) {
      const shipped = await executionFixture(pool, { lifecycle: true, ...(on ? { silentWorkerStop: true } : {}) });
      try { expect(deps(shipped).silentWorkerStop === true).toBe(on); } finally { await shipped.close(); }
    }
  });

  it("leaves it running with the switch off", async () => {
    expect((await f.send(f.prompt())).status).toBe(201);
    await silentFor();
    await lifecycle(false).lifecycle.tick();
    expect(await state()).toBe("running");
    expect(await outbox()).toEqual([{ state: "queued", cancel_requested: false }]);
  });

  it("finds it only past the deadline, and the sweep probe's provider-stop term covers it", async () => {
    expect((await f.send(f.prompt())).status).toBe(201);
    await silentFor(minutes - 2);
    expect(await found()).toEqual([]);
    await silentFor();
    expect(await found()).toEqual([f.workspace.id]);
    expect((await new CloudV2SweepProbe(pool, { providerStop: cloudV2ProviderStopDueTerm }).due(new Date())).providerStop).toBe(true);
  });

  it("does not stop a live worker: a pull or a busy report since the deadline wins, also against a scan that found it first", async () => {
    expect((await f.send(f.prompt())).status).toBe(201);
    await silentFor();
    expect(await found()).toEqual([f.workspace.id]);
    // A busy report (the worker's activity with work in progress) after discovery.
    await f.cp.store.workerActivity(f.token, f.boot, false);
    expect(await f.cp.store.stopSilentWorker(f.workspace.id, before())).toBe(false);
    expect(await found()).toEqual([]);
    await silentFor();
    expect((await f.worker("prompts/pull", { waitMs: 0, held: [] })).status).toBe(200);
    expect(await found()).toEqual([]);
    expect(await f.cp.store.stopSilentWorker(f.workspace.id, before())).toBe(false);
    expect(await state()).toBe("running");
  });

  it("does not stop a turn that waits, however long, nor the follow-up queued behind it", async () => {
    await f.dispatch(f.prompt());
    expect((await f.send(f.prompt())).status).toBe(201);
    await system("UPDATE cloud_v2_prompt_outbox SET awaiting_input=true WHERE workspace_id=$1 AND state IN ('dispatching','accepted')", [f.workspace.id]);
    await silentFor(12 * 60 - 1);
    expect(await found()).toEqual([]);
  });

  it("does not stop it while its setup bootstrap is still held", async () => {
    await silent();
    await bootstrapUntil("5 minutes");
    expect(await found()).toEqual([]);
  });

  it("does not stop a workspace that started running within the deadline", async () => {
    await silent();
    await system("UPDATE cloud_v2_workspaces SET running_at=clock_timestamp() WHERE id=$1", [f.workspace.id]);
    expect(await found()).toEqual([]);
  });

  it.each(["prepared", "committed", "activating", "rolling_back", "succeeded"])("does not stop it during a %s runtime handoff", async handoff => {
    await silent();
    await system(`INSERT INTO cloud_worker_runtime_handoffs (id, workspace_id, org_id, creator_user_id, repository, instance_id, target_sha256, previous_sha256,
        access_epoch, login_revision, stop_generation, worker_generation, state, expires_at, source_identity, sandbox_id, token_hash,
        old_boot_id, next_boot_id, rollback_boot_id)
      SELECT $2, w.id, w.org_id, w.creator_user_id, w.repository, $3, $4, $5, w.access_epoch, 1, w.stop_generation, 1, $6,
        clock_timestamp() + interval '1 hour', '[]', w.boat_sandbox_id, sha256('t'::bytea), w.worker_boot_id, $7, $8
      FROM cloud_v2_workspaces w WHERE w.id=$1`,
    [f.workspace.id, randomUUID(), randomUUID(), "c".repeat(64), "b".repeat(64), handoff, randomUUID(), randomUUID()]);
    expect(await found()).toEqual([]);
    await system("UPDATE cloud_worker_runtime_handoffs SET state='succeeded',completed_at=clock_timestamp() WHERE workspace_id=$1", [f.workspace.id]);
    expect(await found()).toEqual([f.workspace.id]);
  });

  it.each([["a recovery", "recovery_attempt_id=gen_random_uuid()"], ["an execution transition", "execution_transition_id=gen_random_uuid()"],
    ["a maintenance wake", "maintenance_attempt=gen_random_uuid(),maintenance_phase='waking',maintenance_started_at=clock_timestamp()"]])(
    "does not stop it during %s", async (_name, marker) => {
      await silent();
      // Only the marker matters here; its own row and guards are other suites' (replica: no foreign keys or triggers).
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL session_replication_role = replica");
        await client.query("SELECT set_config('app.system','on',true), set_config('app.cloud_execution_protocol','1',true)");
        await client.query(`UPDATE cloud_v2_workspaces SET ${marker} WHERE id=$1`, [f.workspace.id]);
        await client.query("COMMIT");
      } finally { client.release(); }
      expect(await found()).toEqual([]);
      expect(await f.cp.store.stopSilentWorker(f.workspace.id, before())).toBe(false);
    });

  it("does not stop an archived workspace or one with nothing waiting", async () => {
    await silentFor();
    expect(await found()).toEqual([]);
    await silent();
    await system("UPDATE cloud_v2_workspaces SET archived_at=clock_timestamp() WHERE id=$1", [f.workspace.id]);
    expect(await found()).toEqual([]);
  });
});
