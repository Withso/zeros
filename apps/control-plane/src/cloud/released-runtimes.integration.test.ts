import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withUserTx } from "../db.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { executionFixture } from "./execution/test-fixture.js";
import { recordReleasedRuntime, startReleasedRuntime } from "./released-runtimes.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const current = "a".repeat(64), next = "b".repeat(64);

d("released runtimes", () => {
  let pool: pg.Pool;
  const warn = vi.fn();
  const rows = async () => (await pool.query(`SELECT sha256,first_current_at,last_current_at,blocked_at
    FROM cloud_v2_released_runtimes ORDER BY sha256`)).rows as { sha256: string; first_current_at: Date; last_current_at: Date; blocked_at: Date | null }[];
  const age = (sha256: string, first: string, last: string) => pool.query(
    "UPDATE cloud_v2_released_runtimes SET first_current_at=now()+$2::interval,last_current_at=now()+$3::interval WHERE sha256=$1", [sha256, first, last]);
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 10, idleTimeoutMillis: 0 }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); warn.mockReset(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("keeps when a version first and last was the current one", async () => {
    await recordReleasedRuntime(pool, current);
    const [written] = await rows();
    expect(written).toMatchObject({ sha256: current, blocked_at: null });
    expect(written!.last_current_at).toEqual(written!.first_current_at);
    expect(Math.abs(Date.now() - written!.first_current_at.getTime())).toBeLessThan(MINUTE);

    await age(current, "-3 days", "-1 hour");
    const [before] = await rows();
    await recordReleasedRuntime(pool, current);
    const [after] = await rows();
    expect(after!.first_current_at).toEqual(before!.first_current_at);
    expect(after!.last_current_at.getTime()).toBeGreaterThan(before!.last_current_at.getTime() + HOUR - MINUTE);
  });

  it("takes many servers at once, of the old and the new version", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => recordReleasedRuntime(pool, index % 2 ? current : next)));
    expect((await rows()).map(row => row.sha256)).toEqual([current, next]);
  });

  it("never moves a version back when a slower server writes later", async () => {
    await recordReleasedRuntime(pool, current);
    await age(current, "-1 hour", "1 hour");
    const before = await rows();
    await recordReleasedRuntime(pool, current);
    expect(await rows()).toEqual(before);
  });

  it("leaves a blocked version blocked when a server with it starts again", async () => {
    await recordReleasedRuntime(pool, current);
    await pool.query("UPDATE cloud_v2_released_runtimes SET blocked_at=now()");
    const [blocked] = await rows();
    await recordReleasedRuntime(pool, current);
    expect((await rows())[0]!.blocked_at).toEqual(blocked!.blocked_at);
  });

  it("refuses anything that isn't a version", async () => {
    await expect(recordReleasedRuntime(pool, "latest")).rejects.toThrow();
    await expect(pool.query("INSERT INTO cloud_v2_released_runtimes(sha256) VALUES('latest')")).rejects.toMatchObject({ code: "23514" });
    expect(await rows()).toEqual([]);
  });

  it("is invisible to a person", async () => {
    await recordReleasedRuntime(pool, current);
    const person = randomUUID();
    await withUserTx(pool, person, async tx => {
      expect((await tx.query("SELECT * FROM cloud_v2_released_runtimes")).rows).toEqual([]);
      expect((await tx.query("UPDATE cloud_v2_released_runtimes SET blocked_at=now()")).rowCount).toBe(0);
    });
    await expect(withUserTx(pool, person, tx => tx.query("INSERT INTO cloud_v2_released_runtimes(sha256) VALUES($1)", [next])))
      .rejects.toMatchObject({ code: "42501" });
    expect(await rows()).toMatchObject([{ sha256: current, blocked_at: null }]);
  });

  it("is written by the server that runs the lifecycle, and only by it", async () => {
    const other = await executionFixture(pool);
    try {
      const stop = other.cp.startLocalCommands();
      await stop();
      expect(await rows()).toEqual([]);
    } finally { await other.close(); }
    const f = await executionFixture(pool, { lifecycle: true });
    try {
      const stop = f.cp.startLocalCommands();
      try { await expect.poll(async () => (await rows()).map(row => row.sha256)).toEqual([next]); }
      finally { await stop(); }
    } finally { await f.close(); }
  });

  it("starts at once while the database hangs, tries again after a minute, then writes once an hour until it stops", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1, idleTimeoutMillis: 0 });
    let refuse!: (error: Error) => void;
    const connect = vi.spyOn(own, "connect").mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }) as never);
    // Neither pool keeps a timer of its own, so the one that waits is the writer's. Polling helpers would move the clock.
    const waiting = async () => { while (vi.getTimerCount() !== 1) await new Promise(resolve => setImmediate(resolve)); };
    try {
      const stop = startReleasedRuntime(own, current, { warn });
      expect(connect).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
      refuse(new Error("postgres://name:word@db.example.test"));
      await waiting();
      expect(warn).toHaveBeenCalledExactlyOnceWith("[cloud-v2] released runtime not recorded");

      vi.advanceTimersByTime(MINUTE - 1);
      expect(connect).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1);
      expect(connect).toHaveBeenCalledTimes(2);
      await waiting();
      expect(await rows()).toMatchObject([{ sha256: current }]);

      await age(current, "-3 days", "-1 day");
      vi.advanceTimersByTime(HOUR - 1);
      expect(connect).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1);
      expect(connect).toHaveBeenCalledTimes(3);
      await waiting();
      expect(Math.abs(Date.now() - (await rows())[0]!.last_current_at.getTime())).toBeLessThan(MINUTE);

      // Stopping lets a write that has begun finish, and nothing follows it.
      await age(current, "-3 days", "-1 day");
      vi.advanceTimersByTime(HOUR);
      await stop();
      expect(connect).toHaveBeenCalledTimes(4);
      expect(vi.getTimerCount()).toBe(0);
      expect(Math.abs(Date.now() - (await rows())[0]!.last_current_at.getTime())).toBeLessThan(MINUTE);
      const stopWaiting = startReleasedRuntime(own, current, { warn });
      await waiting();
      await stopWaiting();
      expect(vi.getTimerCount()).toBe(0);
      expect(warn).toHaveBeenCalledOnce();
    } finally { await own.end(); }
  });
});
