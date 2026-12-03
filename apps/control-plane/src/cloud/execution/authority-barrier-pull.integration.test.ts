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
    pull = new AuthorityPull(pool, barrier);
    scans = vi.spyOn(barrier, "tick");
  });
  afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await barrier?.close(); await f?.close(); });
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

  it("an unknown boot runs no scan and at most one credentials check per 5 s", async () => {
    const check = checks(), stranger = randomUUID();
    expect(await ask(stranger)).toBeNull();
    clock += 1_000; expect(await ask(stranger)).toBeNull();
    clock += AUTHORITY_BARRIER_MS; expect(await ask(stranger)).toBeNull();
    expect(scans).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("a boot bound after a scan is fresh at its first pull", async () => {
    expect(await ask()).not.toBeNull();
    const other = randomUUID();
    expect((await f.worker("hello", { protocol: 2, bootId: other, runtimeSha256: "b".repeat(64) }, { features: r2(), boot: other })).status).toBe(200);
    // Within 5 s of the instance's last credential check it is not yet known; the next pull after that is fresh.
    clock += 1_000;
    expect(await ask(other)).toBeNull();
    clock += AUTHORITY_BARRIER_MS;
    expect(await ask(other)).toMatchObject({ fresh: true, ageMs: 0 });
  });

  it("a valid boot's first pull after an instance restart is fresh in that reply", async () => {
    expect(await ask()).toMatchObject({ fresh: true, ageMs: 0 });
    expect(scans).toHaveBeenCalledTimes(1);
  });

  it("a replaced boot pulling every 5 s for 10 minutes runs no scan and at most one credentials check", async () => {
    const check = checks(), next = randomUUID();
    expect((await f.worker("hello", { protocol: 2, bootId: next, runtimeSha256: "b".repeat(64) }, { features: r2(), boot: next })).status).toBe(200);
    for (let pulls = 0; pulls < 120; pulls++) { expect(await ask()).toBeNull(); clock += AUTHORITY_BARRIER_MS; }
    expect(scans).not.toHaveBeenCalled();
    expect(check.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("an invalid bearer flood runs no scan and at most one credentials check per 5 s", async () => {
    const check = checks();
    for (let second = 0; second < 20; second++) {
      const replies = await Promise.all(Array.from({ length: 5 }, () => pull.reply(`invalid-${randomUUID()}`, randomUUID(), { acked: "0", contextIds: [] })));
      expect(replies.every(reply => reply === null)).toBe(true);
      clock += 1_000;
    }
    expect(scans).not.toHaveBeenCalled();
    expect(check.mock.calls.length).toBeLessThanOrEqual(4);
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
