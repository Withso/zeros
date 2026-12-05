import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

// The read before each maintenance tick: 0 exactly when the sweep has work, and the next tick then does it.
const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("execution maintenance read before the sweep", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => { f = await executionFixture(pool, { teamOwnership: true }); });
  afterEach(async () => { await f?.close(); });

  const maintenance = () => f.cp.execution.maintenance;
  const reassignment = (expires: string) => pool.query(`INSERT INTO cloud_v2_reassignments (workspace_id, org_id, caller_user_id, request_id, request_hash,
      to_user_id, creator_revision, expires_at) VALUES ($1, $2, $3, $4, $5, $3, 1, clock_timestamp() + $6::interval)`,
    [f.workspace.id, f.organizationId, f.creator.id, randomUUID(), "a".repeat(64), expires]);
  const reassignments = async () => Number((await pool.query("SELECT count(*) FROM cloud_v2_reassignments")).rows[0].count);

  it("finds nothing at rest, and an expired reassignment is due now and removed by the sweep", async () => {
    expect(await maintenance().nextDelayMs()).toBeNull();
    await reassignment("10 minutes");
    // A future expiry is a deadline the scheduler waits for, not work now.
    expect(await maintenance().nextDelayMs()).toBeGreaterThan(9 * 60_000);
    await reassignment("-1 second");
    expect(await maintenance().nextDelayMs()).toBe(0);
    // After a sweep the read asks about deadlines only.
    expect(await maintenance().nextDelayMs(false)).toBeNull();
    await maintenance().sweep(() => {});
    expect(await reassignments()).toBe(1);
    expect(await maintenance().nextDelayMs()).toBeGreaterThan(0);
  });

  it("is due for a lost Creator, which the sweep publishes", async () => {
    expect(await maintenance().nextDelayMs()).toBeNull();
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [f.workspace.id]);
    expect(await maintenance().nextDelayMs()).toBeNull();
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]);
    expect(await maintenance().nextDelayMs()).toBe(0);
    expect(await maintenance().due()).toContain(f.workspace.id);
  });
});

suite("execution maintenance when the read before the sweep fails", () => {
  let pool: pg.Pool, holder: pg.Pool, f: ExecutionFixture;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, statement_timeout: 1000 });
    holder = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
  });
  afterAll(async () => { await pool.end(); await holder.end(); });
  beforeEach(async () => { f = await executionFixture(pool); await f.activate(); });
  afterEach(async () => { await f?.close(); });

  it("publishes an expired context in that tick while reassignments are locked", async () => {
    const hello = await f.hello(); expect(hello.status).toBe(200);
    const context = (await hello.json()).config.bootstrapContextId as string;
    await pool.query("UPDATE cloud_v2_execution_contexts SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [context]);
    const lock = await holder.connect();
    const published: Array<{ contextId: string; reason: string }> = [];
    let stop: (() => Promise<void>) | undefined;
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE cloud_v2_reassignments IN ACCESS EXCLUSIVE MODE");
      stop = f.cp.execution.maintenance.start((_id, frames) => { published.push(...frames); }, { error: () => {} });
      await expect.poll(() => published, { timeout: 4_000, interval: 50 }).toContainEqual(expect.objectContaining({ contextId: context, reason: "expired" }));
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
      await stop?.();
    }
  }, 15_000);
});
