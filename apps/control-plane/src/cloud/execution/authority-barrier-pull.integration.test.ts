import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureOrganizationPlans } from "../../db-context.js";
import { crossBoundary, withPlanOperator } from "../../test-organization-plan.js";
import { withSystemTx } from "../../db.js";
import { AUTHORITY_BARRIER_MS, AuthorityBarrier } from "./authority-barrier.js";
import { AuthorityPull } from "./authority-pull.js";
import { CloudV2AuthorityReplySchema } from "../contract.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const repository = new URL("../../../../../", import.meta.url);

// The barrier scans only when a worker pull asks for it, at most once per AUTHORITY_BARRIER_MS.
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("pull-driven authority barrier", () => {
  let pool: pg.Pool, f: ExecutionFixture, clock: number, barrier: AuthorityBarrier, pull: AuthorityPull, scans: ReturnType<typeof vi.spyOn>;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 }); });
  beforeEach(async () => {
    f = await executionFixture(pool, { teamOwnership: true }); await f.login(); await f.activate();
    expect((await f.hello(`${f.features},message-authority-v1`)).status).toBe(200);
    clock = Date.now();
    barrier = new AuthorityBarrier(pool, () => clock);
    pull = new AuthorityPull(pool, barrier);
    scans = vi.spyOn(barrier, "tick");
  });
  afterEach(async () => { configureOrganizationPlans(pool, false); vi.useRealTimers(); vi.restoreAllMocks(); await barrier?.close(); await f?.close(); });
  afterAll(() => pool.end());

  const ask = (boot = f.boot, contextIds: string[] = []) => pull.reply(f.token, boot, { acked: "0", contextIds });
  const checks = () => vi.spyOn(barrier as unknown as { credentialsCurrent(...args: unknown[]): Promise<boolean> }, "credentialsCurrent");
  const r2 = () => `${f.features},message-authority-v1`;
  const turn = async () => {
    const begun = await f.dispatch(f.prompt(), f.viewer);
    expect((await f.worker("turn-lease", begun.lease, { features: r2() })).status).toBe(200);
    return begun.begun.contextId as string;
  };
  /** What the database has persisted for a context: milliseconds left on its row. */
  const persisted = async (contextId: string) => Number((await withSystemTx(pool, tx => tx.query(
    "SELECT extract(epoch FROM (expires_at-clock_timestamp()))*1000 AS ms FROM cloud_v2_execution_contexts WHERE id=$1 AND state='active'", [contextId]))).rows[0]?.ms ?? -1);
  /** Advertised horizon no later than the row: the injected clock stands still, so allow the real time since `sent`. */
  const within = async (untilMs: number, contextId: string, sent: number) =>
    expect(untilMs).toBeLessThanOrEqual(await persisted(contextId) + (Date.now() - sent));
  const head = async () => (await withSystemTx(pool, tx => tx.query("SELECT coalesce(max(id),0)::text AS n FROM cloud_v2_authority_events WHERE workspace_id=$1", [f.workspace.id]))).rows[0].n as string;

  const assign = (plan: string) => withPlanOperator(pool, f.creator.id, client => client.query(
    `INSERT INTO organization_plans(org_id,plan) VALUES($1,$2) ON CONFLICT(org_id) DO UPDATE SET plan=excluded.plan`, [f.organizationId, plan]));
  const recheck = () => f.cp.execution.maintenance.workspace(f.workspace.id);
  const due = async () => (await pool.query(
    "SELECT 1 FROM cloud_v2_authority_rechecks WHERE workspace_id=$1 AND at<=clock_timestamp()", [f.workspace.id])).rowCount;

  it("keeps the single existing join check and adds no ordering checks without an assignment", async () => {
    configureOrganizationPlans(pool, true);
    await recheck();
    expect(await due()).toBe(0);
    await withSystemTx(pool, tx => tx.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [f.organizationId, f.outsider.id]));
    // 0253 already checks a new member. Neither role nor join time should add another check.
    expect(await due()).toBe(1);
    await recheck();
    await withSystemTx(pool, tx => tx.query("UPDATE organization_members SET role='admin',created_at=now() WHERE org_id=$1 AND user_id=$2",
      [f.organizationId, f.outsider.id]));
    expect(await due()).toBe(0);
  });

  it("only adds ordering rechecks with a plan and lets a turn finish through an upgrade and a join", async () => {
    configureOrganizationPlans(pool, true);
    const role = (role: string) => withSystemTx(pool, tx => tx.query(
      "UPDATE organization_members SET role=$3 WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.admin.id, role]));
    await recheck();
    await role("member");
    expect(await due()).toBe(0);
    await assign("pro");
    await recheck();
    await role("admin");
    expect(await due()).toBe(1);
    await recheck();
    const started = await f.dispatch();
    expect((await f.worker("turn-lease", started.lease, { features: r2() })).status).toBe(200);
    const before = await head();
    await assign("max");
    expect(await due()).toBe(1);
    expect(await recheck()).toEqual([]);
    await withSystemTx(pool, tx => tx.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [f.organizationId, f.outsider.id]));
    expect(await due()).toBe(1);
    expect(await recheck()).toEqual([]);
    expect(await head()).toBe(before);
    expect(await persisted(started.lease.contextId)).toBeGreaterThan(0);
    expect((await f.worker("prompts/outcome", { userMessageId: started.input.userMessageId,
      dispatchId: started.begin.dispatchId, state: "completed" }, { features: r2() })).status).toBe(200);
  });

  it("records both plan boundaries at issuance and maintenance, then uses the normal revocation path", async () => {
    configureOrganizationPlans(pool, true);
    const change = (sql: string) => withPlanOperator(pool, f.creator.id, client => client.query(sql, [f.organizationId]));
    await change(`INSERT INTO organization_plans(org_id,plan,valid_from,valid_until)
      VALUES($1,'pro',now()+interval '1 minute',now()+interval '2 minutes')`);
    await recheck();
    const id = await turn();
    const boundary = async (column: "valid_from" | "valid_until") => (await pool.query(
      `SELECT 1 FROM cloud_v2_authority_rechecks r JOIN organization_plans p ON p.org_id=$2
       WHERE r.workspace_id=$1 AND r.at=p.${column}`, [f.workspace.id, f.organizationId])).rowCount;
    expect(await boundary("valid_from")).toBeGreaterThan(0);
    await change("UPDATE organization_plans SET valid_from=now() WHERE org_id=$1");
    expect(await recheck()).toEqual([]);
    expect(await boundary("valid_until")).toBe(1);
    await assign("free");
    expect(await due()).toBe(1);
    expect(await recheck()).toContainEqual(expect.objectContaining({ contextId: id, reason: "access_revoked" }));
  });

  it.each(["downgrade", "expiry"])("ends the creator's own turn through the existing Hold check on %s", async cause => {
    configureOrganizationPlans(pool, true);
    await assign("pro");
    await f.login(f.viewer);
    await withSystemTx(pool, async tx => {
      await tx.query("UPDATE cloud_v2_workspaces SET creator_user_id=$2 WHERE id=$1", [f.workspace.id, f.viewer.id]);
      await tx.query("INSERT INTO organization_members(org_id,user_id,role,created_at) VALUES($1,$2,'member',now()-interval '1 day')",
        [f.organizationId, f.outsider.id]);
      await tx.query("UPDATE organization_members SET created_at=now() WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]);
    });
    const id = await turn();
    if (cause === "downgrade") {
      await assign("lite");
    } else {
      // The underlying account seat is held, but the given plan still covers it until the clock edge.
      await pool.query(`UPDATE organization_member_seat_periods SET pro_periods='{}',
        hold_periods=tstzmultirange(tstzrange(now()-interval '1 day',NULL)) WHERE org_id=$1 AND user_id=$2`, [f.organizationId, f.viewer.id]);
      const { rows: [row] } = await withPlanOperator(pool, f.creator.id, client => client.query(
        "UPDATE organization_plans SET valid_until=now()+interval '4 seconds' WHERE org_id=$1 RETURNING valid_until", [f.organizationId]));
      expect(await recheck()).toEqual([]);
      expect(await due()).toBe(0);
      await crossBoundary(row.valid_until);
    }
    expect(await due()).toBeGreaterThan(0);
    expect(await recheck()).toContainEqual(expect.objectContaining({ contextId: id, reason: "access_revoked" }));
  }, 30_000);

  it("ten minutes with no pull run no scan", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval"] });
    const fleet = vi.spyOn(f.cp.authorityBarrier, "tick");
    const stop = f.cp.startAuthority();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fleet).not.toHaveBeenCalled();
    await stop();
  });

  it("a pull on a snapshot at least 5 s old runs exactly one scan, shared by concurrent pulls", async () => {
    const first = await Promise.all(Array.from({ length: 6 }, () => ask()));
    expect(scans).toHaveBeenCalledTimes(1);
    expect(first.every(reply => reply?.fresh === true && reply.ageMs === 0)).toBe(true);
    clock += AUTHORITY_BARRIER_MS - 1;
    expect(await ask()).toMatchObject({ fresh: true, ageMs: AUTHORITY_BARRIER_MS - 1 });
    expect(scans).toHaveBeenCalledTimes(1);
    clock += 1;
    const second = await Promise.all(Array.from({ length: 6 }, () => ask()));
    expect(scans).toHaveBeenCalledTimes(2);
    expect(second.every(reply => reply?.ageMs === 0)).toBe(true);
  });

  it("rounds a sub-millisecond proof age up to the whole milliseconds the worker accepts", async () => {
    await ask();
    clock += 1234.25;
    const reply = await ask();
    expect(reply).toMatchObject({ fresh: true, ageMs: 1235 });
    expect(CloudV2AuthorityReplySchema.safeParse(reply).success).toBe(true);
    const served = await f.worker("execution-leases/authority", { acked: "0", contextIds: [] }, { features: r2() });
    expect(CloudV2AuthorityReplySchema.safeParse(await served.json()).success).toBe(true);
  });

  it("keeps a fractional age near the worker's 45 s cutoff on the stale side and offers no freshness past the contract", async () => {
    const { ExecutionContexts, AUTHORITY_SILENCE_CUTOFF_MS } = await import(new URL("apps/cloud-worker/src/sharing/execution-contexts.ts", repository).href);
    expect(await ask()).toMatchObject({ fresh: true, ageMs: 0 });
    scans.mockRejectedValue(Object.assign(new Error("down"), { code: "57P01" }));
    const observed = clock, contextId = randomUUID();
    const worker = async (age: number) => {
      clock = observed + age;
      const reply = await ask();
      expect(CloudV2AuthorityReplySchema.safeParse(reply).success).toBe(true);
      const contexts = new ExecutionContexts({ now: () => 1_000_000, post: async () => reply });
      try {
        contexts.setMessageAuthority(true);
        contexts.adopt(contextId, f.viewer.id);
        await contexts.pull();
        return { fresh: reply!.fresh, ageMs: reply!.ageMs, admits: contexts.admits(contextId) };
      } finally { contexts.dispose(); }
    };
    expect(await worker(AUTHORITY_SILENCE_CUTOFF_MS - 1.25)).toEqual({ fresh: true, ageMs: 44_999, admits: true });
    expect(await worker(AUTHORITY_SILENCE_CUTOFF_MS - 0.375)).toEqual({ fresh: true, ageMs: 45_000, admits: true });
    expect(await worker(AUTHORITY_SILENCE_CUTOFF_MS + 0.375)).toEqual({ fresh: true, ageMs: 45_001, admits: false });
    expect(await worker(86_400_000 + 0.5)).toEqual({ fresh: false, ageMs: 86_400_000, admits: false });
  });

  it("a revocation just after a scan is reported by the first pull 5 s later", async () => {
    const turn = await f.dispatch(f.prompt(), f.viewer);
    expect((await f.worker("turn-lease", turn.lease, { features: `${f.features},message-authority-v1` })).status).toBe(200);
    const before = await ask(f.boot, [turn.begun.contextId]);
    expect(before).toMatchObject({ fresh: true, ended: [] });
    await withSystemTx(pool, tx => tx.query("UPDATE cloud_v2_execution_contexts SET state='revoked',reason='access_revoked',revoked_at=clock_timestamp() WHERE id=$1", [turn.begun.contextId]));
    const revoked = await head();
    expect(revoked).not.toBe(before!.sequence);
    clock += AUTHORITY_BARRIER_MS;
    expect(await ask(f.boot, [turn.begun.contextId])).toMatchObject({ sequence: revoked, fresh: false,
      ended: [{ contextId: turn.begun.contextId, reason: "access_revoked" }] });
    expect(scans).toHaveBeenCalledTimes(2);
  });

  it("a re-check row inserted after a scan is honoured by the next pull's scan", async () => {
    expect(await ask()).toMatchObject({ fresh: true });
    await withSystemTx(pool, tx => tx.query("INSERT INTO cloud_v2_authority_rechecks(workspace_id,at) VALUES ($1,clock_timestamp()-interval '1 minute')", [f.workspace.id]));
    clock += AUTHORITY_BARRIER_MS;
    expect(await ask()).toMatchObject({ fresh: false });
  });

  it("an unknown boot runs no scan and one credentials check per 15 s, never extended by its pulls", async () => {
    const check = checks(), stranger = randomUUID();
    for (let pulls = 0; pulls < 4; pulls++) { expect(await ask(stranger)).toBeNull(); clock += AUTHORITY_BARRIER_MS - 1; }
    expect(check).toHaveBeenCalledTimes(1);
    clock += 4;
    expect(await ask(stranger)).toBeNull();
    expect(check).toHaveBeenCalledTimes(2);
    expect(scans).not.toHaveBeenCalled();
  });

  it("a boot bound after a scan is fresh at its first pull", async () => {
    expect(await ask()).not.toBeNull();
    const other = randomUUID();
    expect((await f.worker("hello", { protocol: 2, bootId: other, runtimeSha256: "b".repeat(64) }, { features: r2(), boot: other })).status).toBe(200);
    clock += 1_000;
    expect(await ask(other)).toMatchObject({ fresh: true, ageMs: 0 });
  });

  it("a valid boot's first pull after an instance restart is fresh in that reply", async () => {
    expect(await ask()).toMatchObject({ fresh: true, ageMs: 0 });
    expect(scans).toHaveBeenCalledTimes(1);
  });

  it("a replaced boot pulling every 5 s for 10 minutes runs no scan and at most one credentials check per 15 s", async () => {
    const check = checks(), next = randomUUID();
    expect((await f.worker("hello", { protocol: 2, bootId: next, runtimeSha256: "b".repeat(64) }, { features: r2(), boot: next })).status).toBe(200);
    for (let pulls = 0; pulls < 120; pulls++) { expect(await ask()).toBeNull(); clock += AUTHORITY_BARRIER_MS; }
    expect(scans).not.toHaveBeenCalled();
    expect(check.mock.calls.length).toBeLessThanOrEqual(600_000 / 15_000);
  });

  it("a valid new boot is fresh at its first pull while a replaced boot and an invalid-bearer flood are pulling", async () => {
    const next = randomUUID(), replaced = f.boot;
    const flood = () => Promise.all([ask(replaced), ...Array.from({ length: 10 }, () => pull.reply(`invalid-${randomUUID()}`, randomUUID(), { acked: "0", contextIds: [] }))]);
    await flood();
    expect((await f.worker("hello", { protocol: 2, bootId: next, runtimeSha256: "b".repeat(64) }, { features: r2(), boot: next })).status).toBe(200);
    const [valid] = await Promise.all([ask(next), flood()]);
    expect(valid).toMatchObject({ fresh: true, ageMs: 0 });
  });

  it("a handoff successor refused before the workspace switches to it is fresh within 15 s of the switch", async () => {
    const check = checks(), successor = randomUUID();
    // The successor's R2 boot row exists, but the workspace still names the current boot (as before a handoff promotes it).
    await withSystemTx(pool, tx => tx.query(`INSERT INTO cloud_v2_execution_boots(workspace_id,org_id,boot_id,access_epoch,stop_generation,worker_token_hash,authority_mode,authority_acked_sequence)
      SELECT b.workspace_id,b.org_id,$2,b.access_epoch,b.stop_generation,b.worker_token_hash,'message-authority-v1',b.authority_acked_sequence
      FROM cloud_v2_execution_boots b WHERE b.workspace_id=$1 AND b.boot_id=$3`, [f.workspace.id, successor, f.boot]));
    expect(await ask(successor)).toBeNull();
    expect(check).toHaveBeenCalledTimes(1);
    await withSystemTx(pool, tx => tx.query("UPDATE cloud_v2_workspaces SET worker_boot_id=$2 WHERE id=$1", [f.workspace.id, successor]));
    let fresh: Awaited<ReturnType<typeof ask>> = null, waited = 0;
    while (!fresh && waited <= 15_000) { clock += AUTHORITY_BARRIER_MS; waited += AUTHORITY_BARRIER_MS; fresh = await ask(successor); }
    expect(fresh).toMatchObject({ fresh: true });
    expect(waited).toBeLessThanOrEqual(15_000);
  });

  it("a pull that checks a new turn's context is answered from a scan after it arrived: the row outlives the reply", async () => {
    expect(await ask()).toMatchObject({ fresh: true });
    const context = await turn();
    clock += 1_000;
    const sent = Date.now();
    const reply = await pull.reply(f.token, f.boot, { acked: "0", contextIds: [context], check: true });
    expect(scans).toHaveBeenCalledTimes(2);
    expect(reply).toMatchObject({ fresh: true, ended: [] });
    await within(reply!.untilMs, context, sent);
    const left = await persisted(context);
    // No pull for 35 s after the reply: the row is still live.
    expect(left).toBeGreaterThan(35_000);
  });

  it("never advertises more than the boot's contexts have persisted", async () => {
    const context = await turn();
    const sent = Date.now();
    const first = await pull.reply(f.token, f.boot, { acked: "0", contextIds: [context], check: true });
    await within(first!.untilMs, context, sent);
    // The row stays behind the snapshot, as when the 60 s write threshold skips a rewrite.
    await withSystemTx(pool, tx => tx.query("UPDATE cloud_v2_execution_contexts SET expires_at=clock_timestamp()+interval '560 seconds' WHERE id=$1", [context]));
    for (const step of [AUTHORITY_BARRIER_MS, 1_000, AUTHORITY_BARRIER_MS]) {
      clock += step;
      const sent = Date.now(), reply = await ask(f.boot, [context]);
      expect(reply).toMatchObject({ fresh: true });
      await within(reply!.untilMs, context, sent);
    }
  });

  it("gates scans and ages proofs on a monotonic clock: a wall clock stepped back still scans 5 s later", async () => {
    let monotonic = 1_000_000, wall = Date.now();
    vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    const own = new AuthorityBarrier(pool), ownPull = new AuthorityPull(pool, own), ownScans = vi.spyOn(own, "tick");
    try {
      expect(await ownPull.reply(f.token, f.boot, { acked: "0", contextIds: [] })).toMatchObject({ fresh: true, ageMs: 0 });
      wall -= 30_000; monotonic += AUTHORITY_BARRIER_MS - 1;
      expect(await ownPull.reply(f.token, f.boot, { acked: "0", contextIds: [] })).toMatchObject({ ageMs: AUTHORITY_BARRIER_MS - 1 });
      monotonic += 1;
      expect(await ownPull.reply(f.token, f.boot, { acked: "0", contextIds: [] })).toMatchObject({ fresh: true, ageMs: 0 });
      expect(ownScans).toHaveBeenCalledTimes(2);
    } finally { await own.close(); }
  });

  it("a failed scan answers from the previous snapshot with its true age and the next attempt waits 5 s", async () => {
    expect(await ask()).toMatchObject({ fresh: true, ageMs: 0 });
    const until = (await ask())!.untilMs;
    const connect = vi.spyOn(pool, "connect").mockImplementationOnce(() => Promise.reject(Object.assign(new Error("down"), { code: "57P01" })));
    clock += AUTHORITY_BARRIER_MS;
    expect(await ask()).toMatchObject({ fresh: true, ageMs: AUTHORITY_BARRIER_MS, untilMs: until - AUTHORITY_BARRIER_MS });
    expect(scans).toHaveBeenCalledTimes(2);
    connect.mockRestore();
    clock += AUTHORITY_BARRIER_MS - 1;
    expect(await ask()).toMatchObject({ ageMs: 2 * AUTHORITY_BARRIER_MS - 1 });
    expect(scans).toHaveBeenCalledTimes(2);
    clock += 1;
    expect(await ask()).toMatchObject({ fresh: true, ageMs: 0 });
    expect(scans).toHaveBeenCalledTimes(3);
  });
});
