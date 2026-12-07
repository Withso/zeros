import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPool, withSystemTx } from "../../db.js";
import { startWorkerNotifications } from "../../worker-notifications.js";
import { WorkerWakeSource } from "../../worker-scheduler.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

// With event scheduling (WORKER_EVENT_SCHEDULING) an idle lifecycle reads execution deadlines every 10 minutes, so a
// deadline written sooner than that must arrive as a hint (0302), or an R2 boot's barrier stalls at its recheck.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("execution maintenance deadline hints", () => {
  let pool: pg.Pool, listener: pg.Pool, f: ExecutionFixture, session: pg.PoolClient;
  const hints: number[] = [];
  const stops: (() => Promise<void>)[] = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool); await f.activate();
    session = await pool.connect();
    session.on("notification", notice => { if (notice.channel === "zeros_cloud_v2_execution_due") hints.push(Number(notice.payload)); });
    await session.query("LISTEN zeros_cloud_v2_execution_due");
  });
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
    await session.query("UNLISTEN *"); session.release();
    hints.length = 0;
    await listener?.end(); await f?.close();
  });

  const context = async () => {
    const hello = await f.hello(); expect(hello.status).toBe(200);
    return (await hello.json()).config.bootstrapContextId as string;
  };
  const expiry = async (id: string, interval: string) => Number((await pool.query<{ at: string }>(
    `UPDATE cloud_v2_execution_contexts SET expires_at=clock_timestamp()+$2::interval WHERE id=$1
      RETURNING floor(extract(epoch FROM expires_at)*1000)::bigint::text AS at`, [id, interval])).rows[0]!.at);
  const recheck = async (interval: string) => Number((await withSystemTx(pool, tx => tx.query<{ at: string }>(
    `INSERT INTO cloud_v2_authority_rechecks(workspace_id,at) VALUES ($1,clock_timestamp()+$2::interval)
      RETURNING floor(extract(epoch FROM at)*1000)::bigint::text AS at`, [f.workspace.id, interval]))).rows[0]!.at);
  /** Every hint sent so far has arrived: a marker sent after them comes back last. */
  const settle = async () => {
    const marker = randomUUID();
    const seen = new Promise<void>(resolve => {
      const on = (notice: pg.Notification) => { if (notice.payload === marker) { session.off("notification", on); resolve(); } };
      session.on("notification", on);
    });
    await session.query("LISTEN zeros_due_hint_marker");
    await pool.query("SELECT pg_notify('zeros_due_hint_marker',$1)", [marker]);
    await seen;
  };

  it("hints a recheck or a context expiry sooner than the safety read, and nothing later or extended", async () => {
    const id = await context();
    await expiry(id, "1 hour"); await settle(); hints.length = 0;
    // Extended (a renewal), or brought forward but still beyond 10 minutes: the safety read finds it in time.
    await expiry(id, "2 hours");
    await expiry(id, "30 minutes");
    await recheck("20 minutes");
    await settle(); expect(hints).toEqual([]);
    const sooner = await expiry(id, "30 seconds");
    const due = await recheck("1 minute");
    await settle(); expect(hints).toEqual([sooner, due]);
    // A context that is no longer live is not a deadline.
    await pool.query("UPDATE cloud_v2_execution_contexts SET state='revoked',reason='cancelled',revoked_at=clock_timestamp() WHERE id=$1", [id]);
    hints.length = 0; await expiry(id, "10 seconds"); await settle(); expect(hints).toEqual([]);
  });

  it("hints a new live context's expiry", async () => {
    const id = await context();
    await settle();
    const at = Number((await pool.query<{ at: string }>(`SELECT floor(extract(epoch FROM expires_at)*1000)::bigint::text AS at
      FROM cloud_v2_execution_contexts WHERE id=$1`, [id])).rows[0]!.at);
    expect(at - Date.now()).toBeLessThan(10 * 60_000);
    expect(hints).toContain(at);
  });

  it("expires a context at its hinted deadline, between the idle reads", async () => {
    const wakes = new WorkerWakeSource();
    listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-due-hints" });
    const published: Array<{ contextId: string; reason: string }> = [];
    const maintenance = f.cp.execution.maintenance;
    stops.push(maintenance.start((_id, frames) => { published.push(...frames); }, { error: () => {} }, wakes));
    stops.push(startWorkerNotifications(listener, { executionDue: at => maintenance.dueAt(at) }, { warn: vi.fn() }, wakes));
    await vi.waitFor(() => expect(wakes.healthy()).toBe(true));
    const id = await context();
    await expiry(id, "1 second");
    await expect.poll(() => published, { timeout: 5_000, interval: 50 }).toContainEqual(expect.objectContaining({ contextId: id, reason: "expired" }));
  }, 15_000);
});
