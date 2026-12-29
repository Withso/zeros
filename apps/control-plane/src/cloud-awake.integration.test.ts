import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BoatApiClient } from "./cloud/boat-client.js";
import { BoatCloudV2Compute } from "./cloud/boat.js";
import { CloudAwakeObservations } from "./cloud/awake-observations.js";
import { CloudMachineSizes } from "./cloud/machine-sizes.js";
import { CloudV2Store } from "./cloud/store.js";
import { withSystemTx, withUserTx } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("Cloud awake periods", () => {
  let pool: pg.Pool;
  const owner = randomUUID(), other = randomUUID(), org = randomUUID(), id = randomUUID();
  const change = (set: string) => pool.query("UPDATE cloud_v2_workspaces SET " + set + " WHERE id=$1", [id]);
  const run = () => change("state='running',worker_boot_id=gen_random_uuid(),boat_sandbox_id='sandbox-one'");
  const periods = async () => (await pool.query("SELECT * FROM cloud_awake_periods WHERE workspace_id=$1 ORDER BY started_at", [id])).rows;
  const first = async () => (await pool.query("SELECT * FROM cloud_first_uses WHERE workspace_id=$1", [id])).rows[0];
  const send = (sequence: number, sender = owner) => pool.query(`INSERT INTO cloud_v2_prompt_outbox
    (workspace_id,chat_id,user_message_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt)
    VALUES($1,'chat',$2,$3,$4,0,0,repeat('a',64),0,'{}') RETURNING created_at`, [id, randomUUID(), sender, sequence]);

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email) SELECT id,id::text||'@example.test' FROM unnest($1::uuid[]) u(id)", [[owner, other]]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,'shared','Shared',$2)", [org, owner]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Shared','demo/project','topic','main','creating')`, [id, org, owner]);
    await pool.query("INSERT INTO cloud_v2_prompt_chats(workspace_id,chat_id) VALUES($1,'chat')", [id]);
  });

  it("restricts observations to the system and to one live boot, with a shared five-minute gate", async () => {
    await run();
    const [period] = await periods();
    const boot = period.worker_boot_id;
    for (const sql of ["cloud_awake_seen($1,$2)", "cloud_awake_stopped($1,'sandbox-one',now())", "cloud_awake_cpus($1,'sandbox-one',8)"]) {
      await expect(withUserTx(pool, owner, tx => tx.query("SELECT " + sql, sql.includes("$2") ? [id, boot] : [id])))
        .rejects.toMatchObject({ code: "42501" });
    }
    const clocks = async () => (await pool.query("SELECT updated_at,active_at,machine_person_activity_at FROM cloud_v2_workspaces WHERE id=$1", [id])).rows;
    const before = await clocks();
    const seen = async (proof: string) => (await withSystemTx(pool, tx => tx.query("SELECT cloud_awake_seen($1,$2) AS ok", [id, proof]))).rows[0].ok;
    expect(await seen(randomUUID())).toBe(false);
    expect((await Promise.all([seen(boot), seen(boot)])).sort()).toEqual([false, true]);
    expect((await periods())[0].last_seen_at).toBeInstanceOf(Date);
    await pool.query("UPDATE cloud_awake_periods SET last_seen_at=now()-interval '5 minutes' WHERE workspace_id=$1", [id]);
    expect(await seen(boot)).toBe(true);
    expect(await clocks()).toEqual(before);
    await change("state='stopping'");
    expect(await seen(boot)).toBe(false);
    await run();
    expect(await seen(boot)).toBe(false);
    expect((await periods())[1].last_seen_at).toBeNull();
  });

  it("limits twenty reports on two servers to one write and leaves the idle and retention clocks alone", async () => {
    await run();
    await change("worker_token_hash=decode(repeat('a',64),'hex'),active_at=now()-interval '2 hours'");
    const clocks = async () => (await pool.query(`SELECT updated_at,active_at,machine_person_activity_at,stopped_at,
      worker_boot_id,access_epoch::text FROM cloud_v2_workspaces WHERE id=$1`, [id])).rows[0];
    const before = await clocks();
    const binding = { workspaceId: id, bootId: before.worker_boot_id, accessEpoch: before.access_epoch, workerTokenHash: "a".repeat(64) };
    const servers = [new CloudAwakeObservations(pool), new CloudAwakeObservations(pool)];
    const connect = vi.spyOn(pool, "connect");
    try {
      for (let i = 0; i < 20; i++) servers[i % 2]!.seen(binding);
      expect(connect).toHaveBeenCalledTimes(2);
    } finally { connect.mockRestore(); }
    await vi.waitFor(async () => expect((await periods())[0].last_seen_at).toBeInstanceOf(Date));
    expect(await clocks()).toEqual(before);

    const idle = await new CloudV2Store(pool).idleSince(new Date(Date.now() - 60 * 60_000));
    expect(idle.map(row => row.id)).toEqual([id]);
    await change("state='stopping'");
    const at = new Date(Date.now() + 1000);
    servers[0]!.stopped(id, "sandbox-one", at);
    await vi.waitFor(async () => expect((await periods())[0].boat_stopped_at).toEqual(at));
    expect((await clocks()).stopped_at).toEqual(before.stopped_at);
  });

  it("ignores a stale worker proof and releases the caller before an observation fails", async () => {
    await run();
    await change("worker_token_hash=decode(repeat('a',64),'hex')");
    const proof = { workspaceId: id, bootId: (await periods())[0].worker_boot_id, accessEpoch: "0", workerTokenHash: "b".repeat(64) };
    const isolated = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    const warn = vi.fn(), observations = new CloudAwakeObservations(isolated, warn);
    observations.seen(proof);
    observations.seen({ ...proof, bootId: randomUUID(), workerTokenHash: "a".repeat(64) });
    await isolated.query("SELECT 1");
    await isolated.end();
    expect((await periods())[0].last_seen_at).toBeNull();
    expect(observations.seen({ ...proof, workerTokenHash: "a".repeat(64) })).toBeUndefined();
    expect(observations.stopped(id, "sandbox-one", new Date())).toBeUndefined();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
  });

  it("confirms only the observed open period and dates just the last stopped disk once", async () => {
    const stopped = async (at: Date | null) => (await withSystemTx(pool, tx =>
      tx.query("SELECT cloud_awake_stopped($1,'sandbox-one',$2) AS ok", [id, at]))).rows[0].ok;
    const confirm = async (period: string, size: number, machine = "sandbox-one") => (await withSystemTx(pool, tx =>
      tx.query("SELECT cloud_awake_cpus($1,$2,$3) AS ok", [period, machine, size]))).rows[0].ok;
    await run();
    const [first] = await periods();
    expect(await confirm(first.id, 8, "other")).toBe(false);
    expect(await confirm(first.id, 3)).toBe(false);
    expect(await confirm(first.id, 4)).toBe(true);
    expect(await confirm(first.id, 8)).toBe(false);
    expect(await stopped(new Date())).toBe(false);
    await change("state='stopped'");
    const old = (await pool.query("SELECT clock_timestamp() AS at")).rows[0].at;
    await run();
    expect(await stopped(old)).toBe(false);
    const second = (await periods())[1];
    expect(await confirm(second.id, 8)).toBe(true);
    await change("state='stopped'");
    expect(await stopped(null)).toBe(false);
    expect(await stopped(old)).toBe(false);
    const at = new Date(Date.now() + 1000);
    expect(await stopped(at)).toBe(true);
    expect(await stopped(new Date(at.getTime() + 1000))).toBe(false);
    await run();
    const third = (await periods())[2];
    await change("state='stopped'");
    expect(await confirm(third.id, 8)).toBe(false);
    expect(await periods()).toMatchObject([
      { cpus: 4, cpus_confirmed: true, boat_stopped_at: null },
      { cpus: 8, cpus_confirmed: true, boat_stopped_at: at },
      { cpus: 4, cpus_confirmed: false, boat_stopped_at: null },
    ]);
  });

  it("accounts for the actual size again on restart and reassignment, then shrinks on removal", async () => {
    const inspect = vi.fn(async () => ({ name: null, state: "running", cpus: 8 }));
    const listed = new CloudMachineSizes(pool, { inspect }, new Set([org]));
    const removed = new CloudMachineSizes(pool, { inspect }, new Set());
    const size = (policy: CloudMachineSizes) => policy.resumeType(id, org, "sandbox-one");
    expect(await size(listed)).toBe("large");
    expect(await size(removed)).toBeUndefined();
    await run();
    await removed.confirm(id);
    expect(inspect).not.toHaveBeenCalled();
    await change("state='stopped'");
    await run();
    await listed.confirm(id);
    await change("worker_boot_id=gen_random_uuid()");
    await listed.confirm();
    await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [id, other]);
    await removed.confirm();
    expect(inspect).toHaveBeenCalledTimes(3);
    await change("state='stopped'");
    expect(await size(removed)).toBe("default");
    expect(await removed.resumeType(id, org, "new-machine")).toBeUndefined();
    inspect.mockResolvedValue({ name: null, state: "running", cpus: 4 });
    await run();
    await removed.confirm(id);
    await change("state='stopped'");
    expect(await size(removed)).toBeUndefined();
    expect((await periods()).map(p => [p.cpus, p.cpus_confirmed])).toEqual([[4,false],[8,true],[8,true],[8,true],[4,true]]);
  });

  it("confirms four on a refused large wake, then eight when the old disk cannot shrink", async () => {
    const fetcher = vi.fn<typeof fetch>(), warn = vi.fn();
    const client = new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher });
    const compute = new BoatCloudV2Compute(client, undefined, undefined, { channel: "alpha", largeMachines: new Set([org]), warn });
    const large = new CloudMachineSizes(pool, compute, new Set([org]));
    const smaller = new CloudMachineSizes(pool, compute, new Set());
    const machine = "bx_source12";
    await change("state='stopped',boat_sandbox_id='bx_source12'");
    const wake = async (sizes: CloudMachineSizes, cpus: number) => {
      fetcher.mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(Response.json({ ok: true, sandbox: { id: machine, state: "running", vcpu: cpus } }));
      await compute.resume(machine, 600, await sizes.resumeType(id, org, machine));
      await change("state='running', worker_boot_id=gen_random_uuid()");
      await sizes.confirm(id);
      await change("state='stopped'");
    };
    fetcher.mockResolvedValueOnce(Response.json({ ok: false, code: "machine_class_plan_required" }, { status: 403 }));
    await wake(large, 4);
    await wake(large, 8);
    fetcher.mockResolvedValueOnce(Response.json({ ok: false, code: "type_too_small" }, { status: 409 }));
    await wake(smaller, 8);
    expect(fetcher.mock.calls.flatMap(([, init]) => init?.body ? [JSON.parse(String(init.body)).type] : []))
      .toEqual(["large", "default", "large", "default", undefined]);
    expect((await periods()).map(p => [p.cpus, p.cpus_confirmed])).toEqual([[4,true],[8,true],[8,true]]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("leaves missing, late and locked observations provisional", async () => {
    const warn = vi.fn();
    const inspect = vi.fn(async (): Promise<{ name: null; state: string; cpus?: number }> => ({ name: null, state: "running" }));
    const sizes = new CloudMachineSizes(pool, { inspect }, new Set([org]), warn);
    await run();
    await sizes.confirm(id);
    expect((await periods())[0].cpus_confirmed).toBe(false);
    inspect.mockImplementationOnce(async () => {
      await change("worker_boot_id=gen_random_uuid()");
      return { name: null, state: "running", cpus: 8 };
    });
    await sizes.confirm(id);
    expect((await periods()).every(row => !row.cpus_confirmed)).toBe(true);
    inspect.mockResolvedValue({ name: null, state: "running", cpus: 4 });
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM cloud_awake_periods WHERE workspace_id=$1 AND ended_at IS NULL FOR UPDATE", [id]);
      await sizes.confirm(id);
      expect(warn).toHaveBeenCalledOnce();
      expect((await periods())[1].cpus_confirmed).toBe(false);
    } finally { await locker.query("ROLLBACK"); locker.release(); }
    await sizes.confirm(id);
    expect((await periods())[1]).toMatchObject({ cpus: 4, cpus_confirmed: true });
  });

  it("opens before first use, keeps both first facts independently and closes on stopping", async () => {
    await run();
    expect(await periods()).toMatchObject([{ org_id: org, user_id: owner, sandbox_id: "sandbox-one", cpus: 4,
      cpus_confirmed: false, ended_at: null, last_seen_at: null, boat_stopped_at: null }]);
    expect(await first()).toBeUndefined();
    await change("machine_person_activity_at=clock_timestamp()");
    const activity = (await first()).first_person_activity_at;
    expect(activity).toBeInstanceOf(Date);
    const message = (await send(1)).rows[0].created_at;
    await send(2);
    await change("machine_person_activity_at=clock_timestamp(),active_at=clock_timestamp(),state='running'");
    expect(await first()).toMatchObject({ org_id: org, first_message_at: message, first_person_activity_at: activity });
    await change("state='stopping'");
    await change("state='stopped'");
    expect(await periods()).toMatchObject([{ end_reason: "stopping", ended_at: expect.any(Date) }]);
  });

  it("records an early send, excludes maintenance and splits recovery, handoff and reassignment", async () => {
    await send(1);
    expect(await first()).toMatchObject({ first_message_at: expect.any(Date), first_person_activity_at: null });
    await change("state='stopped',maintenance_attempt=gen_random_uuid(),maintenance_started_at=now(),maintenance_phase='waking'");
    await change("state='starting',maintenance_phase='adopting'");
    await change("maintenance_attempt=NULL,maintenance_phase=NULL,maintenance_started_at=NULL");
    expect(await periods()).toHaveLength(0);
    await run();
    await change("worker_boot_id=gen_random_uuid()");
    await change("state='starting'");
    await change("state='running',boat_sandbox_id='sandbox-two'");
    await change("boat_sandbox_id='sandbox-three'");
    await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [id, other]);
    await change("execution_mode='active',creator_user_id=NULL,creator_absent_at=now(),creator_absent_reason='hold'");
    await change("archived_at=now()");
    const rows = await periods();
    expect(rows.map(r => r.user_id)).toEqual([owner, owner, owner, owner, other, null]);
    expect(rows.map(r => r.end_reason)).toEqual(["boot", "starting", "sandbox", "creator", "creator", "archive"]);
    expect(rows.every(r => r.ended_at && r.ended_at >= r.started_at)).toBe(true);
    expect(rows[0].worker_boot_id).not.toBe(rows[1].worker_boot_id);
    expect(rows[0].ended_at).toEqual(rows[1].started_at);
    expect(rows[2].sandbox_id).toBe("sandbox-two");
  });

  it("closes on failure and the start of deletion", async () => {
    await run();
    await change("state='failed'");
    await run();
    await change("state='deleting'");
    await change("state='deleted'");
    expect((await periods()).map(r => r.end_reason)).toEqual(["failed", "deleting"]);
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [id]);
  });

  it("closes when another trigger ends the run on an update that doesn't name the state", async () => {
    await run();
    const client = await pool.connect();
    try {
      await client.query(`BEGIN;
        CREATE FUNCTION pg_temp.fail_run() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          NEW.state := 'failed'; NEW.machine_person_activity_at := now(); RETURN NEW; END $$;
        CREATE TRIGGER fail_run BEFORE UPDATE ON cloud_v2_workspaces FOR EACH ROW EXECUTE FUNCTION pg_temp.fail_run()`);
      await client.query("UPDATE cloud_v2_workspaces SET attempts=attempts+1 WHERE id=$1", [id]);
      expect((await client.query("SELECT end_reason FROM cloud_awake_periods WHERE workspace_id=$1", [id])).rows).toEqual([{ end_reason: "failed" }]);
      expect((await client.query("SELECT 1 FROM cloud_first_uses WHERE workspace_id=$1 AND first_person_activity_at IS NOT NULL", [id])).rowCount).toBe(1);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });

  it("runs no function for an update that changes nothing it counts", async () => {
    await run();
    const client = await pool.connect();
    try {
      await client.query("BEGIN; SET LOCAL track_functions='all'");
      const calls = async () => Object.fromEntries((await client.query(`SELECT funcname,calls::int FROM pg_stat_xact_user_functions
        WHERE funcname IN ('record_cloud_awake_edge','record_cloud_first_person_activity')`)).rows.map(r => [r.funcname, r.calls]));
      await client.query(`UPDATE cloud_v2_workspaces SET active_at=now(),updated_at=now(),name='Renamed',attempts=attempts+1,
        state=state,machine_person_activity_at=machine_person_activity_at WHERE id=$1`, [id]);
      expect(await calls()).toEqual({});
      await client.query("UPDATE cloud_v2_workspaces SET machine_person_activity_at=now() WHERE id=$1", [id]);
      await client.query("UPDATE cloud_v2_workspaces SET state='stopping' WHERE id=$1", [id]);
      expect(await calls()).toEqual({ record_cloud_awake_edge: 1, record_cloud_first_person_activity: 1 });
    } finally { await client.query("ROLLBACK"); client.release(true); }
  });

  it("closes on a direct hard delete and retains facts until the organization is erased", async () => {
    await run();
    await change("machine_person_activity_at=now()");
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [id]);
    expect((await periods()).map(r => r.end_reason)).toEqual(["delete"]);
    expect(await first()).toBeDefined();
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    expect(await periods()).toHaveLength(0);
    expect(await first()).toBeUndefined();
  });

  it("unlinks only the erased person on a hard delete", async () => {
    await run();
    await pool.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [id, other]);
    await change("state='stopping'");
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [id]);
    await pool.query("DELETE FROM users WHERE id=$1", [other]);
    expect((await periods()).map(row => row.user_id)).toEqual([owner, null]);
  });

  it("keeps both tables system-readable and denies app writes", async () => {
    await run();
    await send(1);
    for (const table of ["cloud_awake_periods", "cloud_first_uses"]) {
      expect((await withSystemTx(pool, tx => tx.query("SELECT * FROM " + table))).rowCount).toBe(1);
      expect((await withUserTx(pool, owner, tx => tx.query("SELECT * FROM " + table))).rowCount).toBe(0);
      for (const sql of [`DELETE FROM ${table}`, `UPDATE ${table} SET org_id=org_id`, `INSERT INTO ${table} SELECT * FROM ${table}`]) {
        await expect(withSystemTx(pool, tx => tx.query(sql))).rejects.toMatchObject({ code: "42501" });
      }
    }
    await expect(pool.query("INSERT INTO cloud_awake_periods SELECT (jsonb_populate_record(p,jsonb_build_object('id',gen_random_uuid()))).* FROM cloud_awake_periods p"))
      .rejects.toMatchObject({ code: "23505" });
  });

  it.each([false, true])("records a full run with the creator locked and organization lock %s", async lockOrg => {
    // This notification already waits on the organization through security_events, independently of counting.
    if (lockOrg) await pool.query("ALTER TABLE cloud_v2_workspaces DISABLE TRIGGER catalog_workspaces_update");
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      if (lockOrg) await locker.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [org]);
      await locker.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
      await run();
      // The outbox already references its sender. Only the counter might lock the workspace creator.
      await send(1, other);
      await change("machine_person_activity_at=clock_timestamp()");
      await change("state='stopping'");
      expect(await periods()).toMatchObject([{ org_id: org, user_id: owner, end_reason: "stopping", ended_at: expect.any(Date) }]);
      expect(await first()).toMatchObject({ first_message_at: expect.any(Date), first_person_activity_at: expect.any(Date) });
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
      if (lockOrg) await pool.query("ALTER TABLE cloud_v2_workspaces ENABLE TRIGGER catalog_workspaces_update");
    }
  });

  async function missEdge(set: string, values: (string | Date)[] = []) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE cloud_awake_periods RENAME TO unavailable_periods");
      await client.query("UPDATE cloud_v2_workspaces SET " + set + " WHERE id=$1", [id, ...values]);
      await client.query("ALTER TABLE unavailable_periods RENAME TO cloud_awake_periods");
      await client.query("COMMIT");
    } finally { client.release(true); }
  }

  async function referenceRun() {
    const control = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Reference','demo/project','reference','main','running')`, [control, org, owner]);
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [control]);
    return (await pool.query("SELECT * FROM cloud_awake_periods WHERE workspace_id=$1", [control])).rows[0];
  }

  it("recovers a missed stop at the reference stop, excluding the night asleep", async () => {
    const control = await referenceRun();
    const yesterday = (date: Date) => new Date(date.getTime() - 86_400_000);
    await change("created_at=created_at-interval '2 days'");
    await run();
    await pool.query("UPDATE cloud_awake_periods SET started_at=$2 WHERE workspace_id=$1", [id, yesterday(control.started_at)]);
    await missEdge("state='stopped',stopped_at=$2", [yesterday(control.ended_at)]);
    expect((await periods())[0].ended_at).toBeNull();
    await change("state='starting',updated_at=now()");
    await run();
    expect(await periods()).toMatchObject([
      { ended_at: yesterday(control.ended_at), end_reason: "lost_stop", start_recovered: false },
      { ended_at: null, start_recovered: false },
    ]);
  });

  it("recovers a missed failure before starting replaces yesterday's update", async () => {
    const failed = new Date(Date.now() - 86_400_000);
    await change("created_at=created_at-interval '2 days'");
    await run();
    await pool.query("UPDATE cloud_awake_periods SET started_at=$2::timestamptz-interval '1 hour' WHERE workspace_id=$1", [id, failed]);
    await missEdge("state='failed',stopped_at=NULL,updated_at=$2", [failed]);
    expect((await periods())[0].ended_at).toBeNull();
    await change("state='starting',updated_at=now()");
    expect(await periods()).toMatchObject([{ ended_at: failed, end_reason: "lost_stop" }]);
    await run();
    expect(await periods()).toMatchObject([{ ended_at: failed }, { ended_at: null }]);
  });

  it("recovers a missed stopping edge as soon as the workspace stops", async () => {
    await run();
    const stopping = (await pool.query("SELECT clock_timestamp() AS at")).rows[0].at;
    await missEdge("state='stopping',updated_at=$2", [stopping]);
    expect((await periods())[0].ended_at).toBeNull();
    await change("state='stopped',stopped_at=now(),updated_at=now()");
    expect(await periods()).toMatchObject([{ ended_at: stopping, end_reason: "lost_stop" }]);
  });

  it("recovers a missed start at the reference start with the original identity", async () => {
    const control = await referenceRun();
    const boot = randomUUID();
    await missEdge("state='running',running_at=$2,worker_boot_id=$3,boat_sandbox_id='old'", [control.started_at, boot]);
    expect(await periods()).toHaveLength(0);
    await pool.query(`UPDATE cloud_v2_workspaces SET creator_user_id=$2,worker_boot_id=gen_random_uuid(),
      boat_sandbox_id='new' WHERE id=$1`, [id, other]);
    const rows = await periods();
    expect(rows).toMatchObject([
      { started_at: control.started_at, start_recovered: true, user_id: owner, worker_boot_id: boot, sandbox_id: "old", end_reason: "sandbox" },
      { start_recovered: false, user_id: other, sandbox_id: "new", ended_at: null },
    ]);
    expect(rows[0].ended_at).toEqual(rows[1].started_at);
  });

  it("bounds a recovered stale running_at by creation and then by the previous end", async () => {
    const created = (await pool.query("SELECT created_at FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].created_at;
    for (let i = 0; i < 2; i++) {
      await missEdge("state='running',running_at=created_at-interval '1 day'");
      await change("state='stopped'");
    }
    const rows = await periods();
    expect(rows).toMatchObject([{ started_at: created, start_recovered: true }, { start_recovered: true }]);
    expect(rows[1].started_at).toEqual(rows[0].ended_at);
  });

  it("warns and lets a start, send, input and stop commit when counting fails", async () => {
    const client = await pool.connect();
    const messages: string[] = [];
    client.on("notice", n => { if (n.severity === "WARNING") messages.push(n.message!); });
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE cloud_awake_periods RENAME TO unavailable_periods");
      await client.query("ALTER TABLE cloud_first_uses RENAME TO unavailable_uses");
      await client.query("SET LOCAL ROLE zeros_app; SET LOCAL app.system='on'");
      await client.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [id]);
      await client.query("UPDATE cloud_v2_workspaces SET machine_person_activity_at=now() WHERE id=$1", [id]);
      await client.query(`INSERT INTO cloud_v2_prompt_outbox
        (workspace_id,chat_id,user_message_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt)
        VALUES($1,'chat','first',$2,1,0,0,repeat('a',64),0,'{}')`, [id, owner]);
      await client.query("UPDATE cloud_v2_workspaces SET state='stopping' WHERE id=$1", [id]);
      await client.query("RESET ROLE");
      await client.query("ALTER TABLE unavailable_periods RENAME TO cloud_awake_periods");
      await client.query("ALTER TABLE unavailable_uses RENAME TO cloud_first_uses");
      await client.query("COMMIT");
      expect(messages.filter(m => m.includes(id))).toHaveLength(4);
      expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [id])).rows).toEqual([{ state: "stopping" }]);
      expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [id])).rowCount).toBe(1);
    } finally { client.release(true); }
  });
});
