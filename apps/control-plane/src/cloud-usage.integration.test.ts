import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkCloudUsage, cloudUsage } from "./cloud-usage.js";
import { withSystemTx, withUserTx } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const at = (s: number) => new Date(Date.UTC(2025, 0, 1) + s * 1_000);
const window = { from: at(0), until: at(120), marginSeconds: 10 };

database("Cloud usage", () => {
  let pool: pg.Pool;
  const owner = randomUUID(), org = randomUUID(), other = randomUUID();
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email) VALUES($1,'owner@example.test')", [owner]);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by)
      VALUES($1,'shared','Shared',$3),($2,'other','Other',$3)`, [org, other, owner]);
  });

  async function workspace(state = "stopped", organization = org) {
    const id = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,
      state,created_at,updated_at,running_at) VALUES($1,$2,$3,'Demo','demo/project',$4,'main',$5,$6,$7,$8)`,
    [id, organization, owner, id, state, at(5), at(80), at(20)]);
    await pool.query(`INSERT INTO cloud_first_uses(workspace_id,org_id,first_message_at)
      VALUES($1,$2,$3)`, [id, organization, at(-1)]);
    return id;
  }

  async function period(id: string, start: number, end: number | null, seen: number | null = null) {
    await pool.query(`INSERT INTO cloud_awake_periods(workspace_id,org_id,user_id,started_at,ended_at,end_reason,last_seen_at)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, org, owner, at(start), end === null ? null : at(end),
      end === null ? null : "stopping", seen === null ? null : at(seen)]);
  }

  const read = () => withSystemTx(pool, tx => cloudUsage(tx, org, window), { consistentRead: true });
  const check = () => withSystemTx(pool, checkCloudUsage, { consistentRead: true });

  it("refuses usage outside system context even when no workspace exists", async () => {
    await expect(withUserTx(pool, owner, tx => cloudUsage(tx, org, window))).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses the consistency check outside system context even when no period exists", async () => {
    await expect(withUserTx(pool, owner, checkCloudUsage)).rejects.toMatchObject({ code: "42501" });
  });

  it("uses one system statement, with the organization, first use and margin applied to closed runs too", async () => {
    const id = await workspace();
    await period(id, 10, 100, 40);
    await pool.query("UPDATE cloud_first_uses SET first_message_at=$2,first_person_activity_at=$3 WHERE workspace_id=$1",
      [id, at(20), at(5)]);
    const foreign = await workspace("running", other);
    await pool.query("UPDATE cloud_awake_periods SET started_at=$2 WHERE workspace_id=$1", [foreign, at(5)]);
    const result = await withSystemTx(pool, async tx => {
      const spy = vi.spyOn(tx, "query");
      try {
        const usage = await cloudUsage(tx, org, window);
        expect(spy).toHaveBeenCalledTimes(1);
        return usage;
      } finally { spy.mockRestore(); }
    });
    expect(result.byWorkspace.size).toBe(1);
    expect(result.byWorkspace.get(id)?.seconds).toBe(40);
    expect(result.byMember.get(owner)?.bySize.get(4)?.seconds).toBe(40);
    const comparison = await withSystemTx(pool, tx => cloudUsage(tx, org, { ...window, firstUse: "message" }));
    expect(comparison).toMatchObject({ seconds: 30, cloudMinutes: 1 });
    expect(await check()).toEqual([]);
  });

  it("charges the confirmed size for the whole period, including time before confirmation", async () => {
    const id = await workspace("running");
    const { rows: [period] } = await pool.query(`UPDATE cloud_awake_periods SET started_at=$2,sandbox_id='machine'
      WHERE workspace_id=$1 RETURNING id`, [id, at(0)]);
    const until = (time: number) => withSystemTx(pool, tx => cloudUsage(tx, org, { from: at(0), until: at(time) }));
    expect((await until(6)).cloudMinutes).toBeCloseTo(0.2);
    await withSystemTx(pool, tx => tx.query("SELECT cloud_awake_cpus($1,'machine',8)", [period.id]));
    expect((await until(6)).cloudMinutes).toBeCloseTo(0.4);
    expect((await until(240)).cloudMinutes).toBe(16);
  });

  it("counts a vanished workspace only to its last observation, with no margin", async () => {
    const seen = await workspace(), unknown = await workspace();
    await pool.query("DELETE FROM cloud_v2_workspaces");
    await period(seen, 10, null, 30);
    await period(unknown, 10, null);
    const result = await read();
    expect(result.seconds).toBe(20);
    expect(result.byWorkspace.has(unknown)).toBe(false);
    expect(await check()).toEqual([{ issue: "gone_workspace", count: 2, workspaceIds: [seen, unknown].sort() }]);
  });

  it("reads the same bounds before and after the next edge, without repairing the stored facts", async () => {
    const stopped = await workspace(), archived = await workspace(), boat = await workspace();
    const fallback = await workspace(), early = await workspace();
    const running = await workspace("running"), stale = await workspace("running"), created = await workspace("running");
    await pool.query("DELETE FROM cloud_awake_periods");
    await pool.query("UPDATE cloud_v2_workspaces SET stopped_at=$1 WHERE id IN ($2,$3,$4)", [at(60), stopped, archived, boat]);
    await pool.query("UPDATE cloud_v2_workspaces SET archived_at=$1 WHERE id=$2", [at(50), archived]);
    await pool.query("UPDATE cloud_v2_workspaces SET stopped_at=$1 WHERE id=$2", [at(5), fallback]);
    await pool.query("UPDATE cloud_v2_workspaces SET updated_at=$1 WHERE id=$2", [at(5), early]);
    await pool.query("UPDATE cloud_v2_workspaces SET running_at=$1 WHERE id IN ($2,$3)", [at(0), stale, created]);
    await period(stale, 10, 40);
    for (const id of [stopped, archived, boat, fallback, early]) await period(id, 10, null);
    await pool.query("UPDATE cloud_awake_periods SET boat_stopped_at=$1 WHERE workspace_id=$2", [at(45), boat]);

    const before = await read();
    for (const [id, seconds] of [[stopped, 50], [archived, 40], [boat, 35], [fallback, 70],
      [running, 100], [stale, 110], [created, 115]] as const) {
      expect(before.byWorkspace.get(id)?.seconds).toBe(seconds);
    }
    expect(before.byWorkspace.has(early)).toBe(false);
    expect(await check()).toEqual([
      { issue: "awake_without_open", count: 3, workspaceIds: [running, stale, created].sort() },
      { issue: "open_without_awake", count: 5, workspaceIds: [stopped, archived, boat, fallback, early].sort() },
    ]);
    await pool.query(`UPDATE cloud_v2_workspaces SET state=CASE WHEN state='running' THEN 'stopped' ELSE 'starting' END,
      updated_at=now() WHERE archived_at IS NULL`);
    await pool.query("UPDATE cloud_v2_workspaces SET archived_at=NULL WHERE id=$1", [archived]);
    expect(await read()).toEqual(before);
    expect(await check()).toEqual([
      { issue: "lost_stop", count: 5, workspaceIds: [stopped, archived, boat, fallback, early].sort() },
      { issue: "recovered_start", count: 3, workspaceIds: [running, stale, created].sort() },
    ]);
  });

  describe("counts of a closed or open period", () => {
    interface Facts { start?: number; end?: number | null; seen?: number; boat?: number; message?: number | null; activity?: number | null }
    async function seconds(all: Facts[], bounds: Partial<Parameters<typeof cloudUsage>[2]> = {}) {
      await pool.query("DELETE FROM cloud_awake_periods"); await pool.query("DELETE FROM cloud_first_uses");
      const time = (s: number | null | undefined) => typeof s === "number" ? at(s) : null;
      for (const { start = 0, end = 120, seen, boat, message = -60, activity = null } of all) {
        const id = await workspace("stopped");
        await pool.query("UPDATE cloud_first_uses SET first_message_at=$2,first_person_activity_at=$3 WHERE workspace_id=$1",
          [id, time(message), time(activity)]);
        // An open period needs a machine that is awake, or its end is recovered.
        if (end === null) await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [id]);
        if (end === null) await pool.query("DELETE FROM cloud_awake_periods WHERE workspace_id=$1", [id]);
        await pool.query(`INSERT INTO cloud_awake_periods(workspace_id,org_id,user_id,cpus,started_at,ended_at,end_reason,last_seen_at,boat_stopped_at)
          VALUES($1,$2,$3,2,$4,$5,$6,$7,$8)`, [id, org, owner, at(start), time(end), end === null ? null : "stopping", time(seen), time(boat)]);
      }
      return (await withSystemTx(pool, tx => cloudUsage(tx, org, { from: at(0), until: at(120), ...bounds }))).seconds;
    }

    it("clips to the half-open window, including fractions across month boundaries", async () => {
      const rows = [{ start: -60, end: -30 }, { start: 120, end: 240 }, { start: -30, end: 0.125 }, { start: 119.5, end: 150 }];
      expect(await seconds(rows)).toBe(0.625);
      expect(await seconds(rows, { from: at(-30), until: at(0) })).toBe(30);
      expect(await seconds(rows, { until: at(0) })).toBe(0);
    });

    it("starts at the earlier message or person activity and can compare message only", async () => {
      const rows = [{ message: null, activity: 30 }, { message: 90, activity: 60 }, { message: 200 }, { message: 60, activity: 90 }];
      expect(await seconds(rows)).toBe(210);
      expect(await seconds(rows, { firstUse: "message" })).toBe(90);
    });

    it.each([
      { end: null, seen: 0, until: 4, expected: 4 },
      { end: 23, seen: 20, until: 90, expected: 23 },
      { end: 90, seen: 20, until: 90, expected: 30 },
      { end: 90, seen: undefined, until: 90, expected: 90 },
      { end: 90, seen: 20, boat: 24, until: 90, expected: 24 },
    ])("counts $expected minutes with last signal $seen, end $end and reading at $until",
      async ({ end, seen, until, expected, boat }) => {
        const facts = { end: end === null ? null : end * 60, seen: seen === undefined ? undefined : seen * 60,
          boat: boat === undefined ? undefined : boat * 60 };
        expect(await seconds([facts], { until: at(until * 60) })).toBe(expected * 60);
      });

    it("caps live time at observation and respects earlier Boat evidence", async () => {
      expect(await seconds([{ end: null }])).toBe(120);
      expect(await seconds([{ end: null, seen: 40 }], { marginSeconds: 0 })).toBe(40);
      expect(await seconds([{ end: null, boat: 30 }])).toBe(30);
      expect(await seconds([{ end: 70, boat: 80 }])).toBe(70);
      expect(await seconds([{ end: 70, boat: 40 }])).toBe(40);
      expect(await seconds([{ end: 70, seen: 10 }], { marginSeconds: 0 })).toBe(10);
      expect(await seconds([{ end: 70, boat: -1 }])).toBe(70);
      for (const end of [null, 100]) expect(await seconds([{ end, seen: 10 }], { marginSeconds: 20 })).toBe(30);
      const live = await seconds([{ start: Date.now() / 1_000 - at(0).getTime() / 1_000 - 60, end: null }], { until: new Date(Date.now() + 3_600_000) });
      expect(live).toBeGreaterThanOrEqual(60);
      expect(live).toBeLessThan(70);
    });

    it("rejects inverted windows and invalid dates", async () => {
      await expect(seconds([], { marginSeconds: -1 })).rejects.toThrow(RangeError);
      await expect(seconds([], { until: at(-1) })).rejects.toThrow(RangeError);
      await expect(seconds([], { until: new Date(NaN) })).rejects.toThrow(RangeError);
    });
  });

  it("reports nested overlaps and pre-creation periods, ignoring touching or empty intervals", async () => {
    const id = await workspace();
    for (const [start, end] of [[0, 5], [5, 90], [10, 15], [20, 30], [40, 40], [90, 100]] as const) {
      await period(id, start, end);
    }
    expect(await check()).toEqual([
      { issue: "before_creation", count: 1, workspaceIds: [id] },
      { issue: "overlap", count: 2, workspaceIds: [id] },
    ]);
  });
});
