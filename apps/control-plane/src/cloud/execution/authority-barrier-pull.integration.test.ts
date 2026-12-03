import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../../db.js";
import { AUTHORITY_BARRIER_MS, AuthorityBarrier } from "./authority-barrier.js";
import { AuthorityPull } from "./authority-pull.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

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
    pull = new AuthorityPull(pool, barrier, () => clock);
    scans = vi.spyOn(barrier, "tick");
  });
  afterEach(async () => { vi.useRealTimers(); await barrier?.close(); await f?.close(); });
  afterAll(() => pool.end());

  const ask = (boot = f.boot, contextIds: string[] = []) => pull.reply(f.token, boot, { acked: "0", contextIds });
  const head = async () => (await withSystemTx(pool, tx => tx.query("SELECT coalesce(max(id),0)::text AS n FROM cloud_v2_authority_events WHERE workspace_id=$1", [f.workspace.id]))).rows[0].n as string;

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

  it("an unknown boot causes at most one scan per 5 s", async () => {
    const stranger = randomUUID();
    expect(await ask(stranger)).toBeNull();
    clock += 1_000; expect(await ask(stranger)).toBeNull();
    clock += AUTHORITY_BARRIER_MS - 1_001; expect(await ask(stranger)).toBeNull();
    expect(scans).toHaveBeenCalledTimes(1);
    clock += 1; expect(await ask(stranger)).toBeNull();
    expect(scans).toHaveBeenCalledTimes(2);
  });

  it("a boot that appears after a scan is found by the first scan 5 s later", async () => {
    expect(await ask()).not.toBeNull();
    const other = randomUUID();
    expect((await f.worker("hello", { protocol: 2, bootId: other, runtimeSha256: "b".repeat(64) }, { features: `${f.features},message-authority-v1`, boot: other })).status).toBe(200);
    expect(await ask(other)).toBeNull();
    clock += AUTHORITY_BARRIER_MS;
    expect(await ask(other)).toMatchObject({ fresh: true, ageMs: 0 });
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
