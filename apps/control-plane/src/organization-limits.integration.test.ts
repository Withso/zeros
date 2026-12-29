import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudUsage } from "./cloud-usage.js";
import { withSystemTx } from "./db.js";
import { OrganizationLimits } from "./organization-limits.js";
import type { PlanId } from "./plan-ids.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { withPlanOperator } from "./test-organization-plan.js";
import { grantTestPro } from "./test-pro.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const MONTH = "date_trunc('month',now(),'UTC')";

database("organization limits", () => {
  let pool: pg.Pool, owner: string, org: string, other: string;
  const warn = vi.fn<(line: string) => void>();
  /** A busy test computer isn't a slow database: only the test of the time limit keeps the real one. */
  function server(database = pool, askTimeoutMs = 60_000) {
    const limits = new OrganizationLimits(database, { warn });
    limits.askTimeoutMs = askTimeoutMs;
    return limits;
  }

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    warn.mockClear();
    [owner, org, other] = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query("INSERT INTO users(id,email) VALUES($1,'owner@example.test')", [owner]);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,cloud_workspaces_allowed)
      VALUES($1,'shared','Shared',$3,true),($2,'other','Other',$3,true)`, [org, other, owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [org, other, owner]);
  });

  async function workspace(state = "stopped", organization = org) {
    const id = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,created_at,running_at)
      VALUES($1,$2,$3,'Demo','demo/project',$4,'main',$5,${MONTH},CASE WHEN $5='running' THEN ${MONTH} END)`, [id, organization, owner, id, state]);
    await pool.query(`INSERT INTO cloud_first_uses(workspace_id,org_id,first_message_at) VALUES($1,$2,${MONTH}-interval '1 day')`, [id, organization]);
    return id;
  }
  /** A stored number: `minutes` used, counted `age` ago. */
  const usage = (minutes: number, age = "0 seconds", organization = org, period = MONTH) => pool.query(
    `INSERT INTO organization_cloud_usage(org_id,period_start,seconds_by_size,cloud_minutes,counted_at)
     VALUES($1,${period},'{}',$2,now()-$3::interval) ON CONFLICT(org_id,period_start) DO UPDATE SET cloud_minutes=excluded.cloud_minutes,counted_at=excluded.counted_at`,
    [organization, minutes, age]);
  const give = (plan: PlanId) => withPlanOperator(pool, owner, client => client.query(
    "INSERT INTO organization_plans(org_id,plan) VALUES($1,$2) ON CONFLICT(org_id) DO UPDATE SET plan=excluded.plan", [org, plan]));
  const stored = async (organization = org) => (await pool.query(`SELECT cloud_minutes::float8 AS minutes,seconds_by_size AS sizes,counted_at::text AS counted
    FROM organization_cloud_usage WHERE org_id=$1 AND period_start=${MONTH}`, [organization])).rows;
  const notes = async () => (await pool.query(`SELECT org_id,limit_name,moment,plan,given,answer,times::int,day=(now() AT TIME ZONE 'UTC')::date AS today
    FROM organization_limit_notes ORDER BY moment,plan`)).rows;
  /** Asks once and says what the server would write. */
  async function noted(limits = server()) {
    await withSystemTx(pool, tx => limits.ask(tx, org, "send"));
    await limits.writeNotes();
    return (await notes()).map(({ plan, given }) => ({ plan, given }));
  }

  it("counts exactly what the usage report says for the same moment", async () => {
    const cases = [
      // cpus, start, end, last seen, stopped at Boat, first use (seconds after the month began)
      [2, 0.5, 60.25, null, null, 0], [4, 10, 90, 40, null, 0], [8, 10, 90, null, 30, 0], [16, 10, 90, 80, 5, 20],
      [4, -3_600, 45.125, null, null, -7_200], [8, 5, null, 50, null, 0],
    ] as const;
    for (const [cpus, start, end, seen, boat, first] of cases) {
      const id = await workspace();
      const time = (seconds: number | null) => seconds === null ? "NULL" : `${MONTH}+interval '${seconds} seconds'`;
      await pool.query(`UPDATE cloud_first_uses SET first_message_at=${time(first)} WHERE workspace_id=$1`, [id]);
      await pool.query(`INSERT INTO cloud_awake_periods(workspace_id,org_id,user_id,cpus,started_at,ended_at,end_reason,last_seen_at,boat_stopped_at)
        VALUES($1,$2,$3,$4,${time(start)},${time(end)},$5,${time(seen)},${time(boat)})`, [id, org, owner, cpus, end === null ? null : "stopping"]);
    }
    await workspace("running");
    await pool.query("DELETE FROM cloud_awake_periods WHERE ended_at IS NULL AND last_seen_at IS NULL"); // Its start was missed.
    await workspace("running", other);
    await withSystemTx(pool, async tx => {
      const { rows: [row] } = await tx.query<{ from: Date; until: Date; minutes: number; sizes: Record<string, number> }>(
        `SELECT period_start AS from,counted_at AS until,cloud_minutes::float8 AS minutes,seconds_by_size AS sizes
         FROM organization_cloud_count($1,'{"2":1,"4":2,"8":4,"16":12}')`, [org]);
      const report = await cloudUsage(tx, org, { from: row!.from, until: new Date(8.64e15) });
      // The report is one statement later in the same transaction: only the running machine moved on.
      expect(report.cloudMinutes).toBeGreaterThan(0);
      expect(Object.keys(row!.sizes).map(Number).sort()).toEqual([...report.bySize.keys()].sort());
      for (const size of [2, 8, 16]) expect(row!.sizes[size]).toBeCloseTo(report.bySize.get(size)!.seconds, 6);
      expect(report.bySize.get(4)!.seconds - row!.sizes[4]!).toBeGreaterThanOrEqual(0);
      expect(report.bySize.get(4)!.seconds - row!.sizes[4]!).toBeLessThan(5);
    });
    const now = await withSystemTx(pool, tx => tx.query<{ equal: boolean }>(`SELECT c.cloud_minutes=(SELECT sum(p.seconds*
        CASE p.cpus WHEN 2 THEN 1 WHEN 4 THEN 2 WHEN 8 THEN 4 ELSE 12 END)/60 FROM cloud_usage_periods($1,c.period_start,c.counted_at) p) AS equal
      FROM organization_cloud_count($1,'{"2":1,"4":2,"8":4,"16":12}') c`, [org]));
    expect(now.rows).toEqual([{ equal: true }]);
  });

  it("allows without a number, below the limit however old, and for a plan without a limit", async () => {
    expect(await noted()).toEqual([]);
    await usage(5_000_000, "0 seconds", org, `${MONTH}-interval '1 month'`);
    await usage(5_000_000, "0 seconds", other);
    expect(await noted()).toEqual([]);
    await give("lite");
    await usage(16_999.99, "20 days");
    expect(await noted()).toEqual([]);
    await give("internal");
    await usage(5_000_000);
    expect(await noted()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("notes a given plan, and a trial plan without one", async () => {
    await usage(60_000);
    expect(await noted()).toEqual([{ plan: "free", given: false }]);
    await pool.query("DELETE FROM organization_limit_notes");
    await grantTestPro(pool, owner);
    expect(await noted()).toEqual([{ plan: "pro", given: false }]);
    await pool.query("DELETE FROM organization_limit_notes");
    await give("lite");
    expect(await noted()).toEqual([{ plan: "lite", given: true }]);
  });

  it("counts an old number that says used up again, and answers from the fresh one", async () => {
    await give("lite");
    const limits = server();
    await usage(17_000, "59 seconds");
    await withSystemTx(pool, tx => limits.ask(tx, org, "send"));
    await limits.writeCounts();
    expect(await stored()).toMatchObject([{ minutes: 17_000 }]);
    await usage(17_000, "61 seconds");
    await withSystemTx(pool, tx => limits.ask(tx, org, "open"));
    // Only the server writes the number, after the answer.
    expect(await stored()).toMatchObject([{ minutes: 17_000 }]);
    await limits.writeCounts();
    expect(await stored()).toMatchObject([{ minutes: 0, sizes: {} }]);
    await limits.writeNotes();
    expect(await notes()).toMatchObject([{ moment: "send" }]);
  });

  it("doesn't compare each period with each workspace", async () => {
    const workspaces = 200, periods = workspaces * 20;
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      SELECT gen_random_uuid(),$1,$2,'Demo','demo/project','b'||n,'main','stopped' FROM generate_series(1,$3::int) n`, [org, owner, workspaces]);
    await pool.query(`INSERT INTO cloud_first_uses(workspace_id,org_id,first_message_at) SELECT id,org_id,'2025-01-01' FROM cloud_v2_workspaces`);
    await pool.query(`INSERT INTO cloud_awake_periods(workspace_id,org_id,user_id,started_at,ended_at,end_reason)
      SELECT w.id,w.org_id,$1,'2025-03-01'::timestamptz+n*interval '1 hour','2025-03-01'::timestamptz+n*interval '1 hour'+interval '1 minute','stopping'
      FROM cloud_v2_workspaces w,generate_series(1,20) n`, [owner]);
    await pool.query("ANALYZE cloud_v2_workspaces,cloud_awake_periods,cloud_first_uses");
    interface Plan { "Actual Rows": number; "Actual Loops": number; "Rows Removed by Join Filter"?: number; Plans?: Plan[] }
    const plan = await withSystemTx(pool, async tx => {
      // The function's own statement and settings, planned as the application with row security, as a call plans it.
      const { rows: [counted] } = await tx.query<{ body: string; settings: string[] }>(
        "SELECT prosrc AS body,proconfig AS settings FROM pg_proc WHERE oid='cloud_usage_periods'::regproc");
      for (const setting of [...counted!.settings, "plan_cache_mode=force_generic_plan"]) {
        const at = setting.indexOf("=");
        await tx.query("SELECT set_config($1,$2,true)", [setting.slice(0, at), setting.slice(at + 1)]);
      }
      const names = ["target_org_id", "from_time", "until_time", "signal_margin", "message_only"];
      const body = names.reduce((text, name, index) => text.replaceAll(name, `$${index + 1}`), counted!.body);
      await tx.query(`PREPARE counted(uuid,timestamptz,timestamptz,interval,boolean) AS ${body}`);
      try {
        const { rows } = await tx.query<{ "QUERY PLAN": { Plan: Plan }[] }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE counted('${org}','2025-03-01Z','2025-04-01Z','0',false)`);
        return rows[0]!["QUERY PLAN"][0]!.Plan;
      } finally { await tx.query("DEALLOCATE counted"); }
    });
    const compared = (node: Plan): number => (node["Rows Removed by Join Filter"] ?? 0) * node["Actual Loops"]
      + (node.Plans ?? []).reduce((sum, child) => sum + compared(child), 0);
    expect(plan["Actual Rows"]).toBe(periods);
    expect(compared(plan)).toBeLessThanOrEqual(2 * periods);
  });

  it("only reads in the database and has no answer that refuses", async () => {
    const { rows } = await pool.query<{ name: string; kind: string; source: string }>(`SELECT proname AS name,provolatile AS kind,prosrc AS source FROM pg_proc
      WHERE proname IN ('organization_work_check','organization_cloud_count','organization_cloud_counts','cloud_usage_periods') ORDER BY 1`);
    // PostgreSQL rejects a write inside a STABLE function.
    expect(rows.map(row => row.kind)).toEqual(["s", "s", "s", "s"]);
    for (const { source } of rows) expect(source.replace(/--.*/g, "")).not.toMatch(/refuse|FOR UPDATE|FOR SHARE|FOR NO KEY|FOR KEY|LOCK|advisory/i);
  });

  describe("when the reading fails", () => {
    /** The person's own work in the same transaction has to survive, and keep its own time limit. */
    async function survives(code: string, askTimeoutMs?: number) {
      await give("lite");
      // A connection that never ran the check has everything still to look up; the next question finds it prepared.
      const fresh = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
      try {
        const limits = server(fresh, askTimeoutMs);
        for (const name of ["First", "Second"]) {
          const started = performance.now();
          await withSystemTx(fresh, async tx => {
            await tx.query("SET LOCAL statement_timeout='7s'; SET LOCAL lock_timeout='4s'; SET LOCAL app.statement_timeout='original'");
            const settings = "SELECT current_setting('statement_timeout'),current_setting('lock_timeout') AS lock_timeout," +
              "current_setting('app.statement_timeout') AS marker,current_setting('app.system') AS system";
            const before = (await tx.query(settings)).rows;
            await tx.query("UPDATE organizations SET name=$2 WHERE id=$1", [other, name]);
            await limits.ask(tx, org, "send");
            expect((await tx.query(settings)).rows).toEqual(before);
          });
          expect(performance.now() - started).toBeLessThan(3_000);
          expect((await pool.query("SELECT name FROM organizations WHERE id=$1", [other])).rows).toEqual([{ name }]);
        }
        await limits.writeNotes();
        expect(warn.mock.calls).toEqual([[`[limits] checks_unavailable ${code}=2`]]);
        expect(await notes()).toEqual([]);
      } finally { await fresh.end(); }
    }

    it("keeps a send intact if the check cannot be called at all", async () => {
      await pool.query("ALTER FUNCTION organization_work_check(uuid,jsonb,jsonb) RENAME TO unavailable_check");
      try { await survives("42883"); }
      finally { await pool.query("ALTER FUNCTION unavailable_check(uuid,jsonb,jsonb) RENAME TO organization_work_check"); }
    });

    it("restores the transaction even after cancellation outside the function's handler", async () => {
      const { rows: [original] } = await pool.query("SELECT pg_get_functiondef('organization_work_check'::regproc) AS text");
      await pool.query(original.text.replace(/AS \$function\$[\s\S]*\$function\$/, () =>
        "AS $$ BEGIN PERFORM pg_sleep(5); RETURN NULL; END; $$"));
      try { await survives("57014", 100); } finally { await pool.query(original.text); }
    });

    it("propagates a broken connection without trying to continue on it", async () => {
      const lost = Object.assign(new Error("connection lost"), { code: "ECONNRESET" });
      await expect(withSystemTx(pool, async tx => {
        const query = vi.spyOn(tx, "query").mockRejectedValueOnce(lost);
        try { await server().ask(tx, org, "send"); }
        finally {
          const calls = query.mock.calls.length;
          query.mockRestore();
          expect(calls).toBe(1);
        }
      })).rejects.toBe(lost);
    });

    it("lets everything through without its table", async () => {
      await pool.query("ALTER TABLE organization_cloud_usage RENAME TO broken");
      try { await survives("42P01"); } finally { await pool.query("ALTER TABLE broken RENAME TO organization_cloud_usage"); }
    });

    it("lets everything through when the count meets a machine size it does not know", async () => {
      await usage(90_000, "2 minutes");
      const id = await workspace();
      await pool.query(`INSERT INTO cloud_awake_periods(workspace_id,org_id,cpus,started_at,ended_at,end_reason) VALUES($1,$2,3,${MONTH},now(),'stopping')`, [id, org]);
      await survives("P0001");
    });

    it("lets everything through when a table stays locked", async () => {
      await usage(90_000);
      const blocker = await pool.connect();
      try {
        await blocker.query("BEGIN; LOCK TABLE organization_cloud_usage IN ACCESS EXCLUSIVE MODE");
        await survives("55P03");
      } finally { await blocker.query("ROLLBACK"); blocker.release(); }
    });

    it("lets everything through when the count takes too long", async () => {
      await usage(90_000, "2 minutes");
      const { rows: [original] } = await pool.query<{ text: string }>("SELECT pg_get_functiondef('cloud_usage_periods'::regproc) AS text");
      await pool.query(original!.text.replace(/AS \$function\$[\s\S]*\$function\$/, () => "AS $$ SELECT NULL::uuid,NULL::uuid,2,1::numeric FROM pg_sleep(5) $$"));
      try { await survives("57014", new OrganizationLimits(pool, { warn }).askTimeoutMs); } finally { await pool.query(original!.text); }
    });
  });

  describe("two servers", () => {
    it("write one row, and the newer count wins in either order of writing", async () => {
      await give("lite");
      const [first, second] = [server(), server()];
      const id = await workspace();
      await usage(90_000, "2 minutes");
      await withSystemTx(pool, tx => first.ask(tx, org, "send"));
      await pool.query(`INSERT INTO cloud_awake_periods(workspace_id,org_id,cpus,started_at,ended_at,end_reason)
        VALUES($1,$2,16,${MONTH}-interval '1 hour',now(),'stopping')`, [id, org]);
      await withSystemTx(pool, tx => second.ask(tx, org, "send"));
      await second.writeCounts();
      const newer = await stored();
      expect(newer[0].minutes).toBeGreaterThan(0);
      await first.writeCounts();
      expect(await stored()).toEqual(newer);
    });

    it("or one server's two answers, whichever arrives last", async () => {
      await give("lite");
      const id = await workspace(), limits = server();
      await usage(90_000, "2 minutes");
      let release!: () => void, counted!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; }), first = new Promise<void>(resolve => { counted = resolve; });
      // The older count reaches the server after the newer one.
      const older = withSystemTx(pool, tx => limits.ask({ query: async (text: string) => {
        const reply = await tx.query(text);
        counted();
        await held;
        return reply;
      } } as never, org, "send"));
      await first;
      await pool.query(`INSERT INTO cloud_awake_periods(workspace_id,org_id,cpus,started_at,ended_at,end_reason)
        VALUES($1,$2,16,${MONTH}-interval '1 hour',now(),'stopping')`, [id, org]);
      await withSystemTx(pool, tx => limits.ask(tx, org, "send"));
      release();
      await older;
      await limits.writeCounts();
      expect((await stored())[0].minutes).toBeGreaterThan(0);
    });

    it("count the same organizations at the same time without a second row", async () => {
      await workspace("running"); await workspace("running"); await workspace("running", other);
      await Promise.all([server().countAwake(), server().countAwake(), server().countAwake()]);
      expect((await pool.query("SELECT org_id FROM organization_cloud_usage")).rows.map(row => row.org_id).sort()).toEqual([org, other].sort());
    });

    it("add their notes up, with nobody and no workspace in them", async () => {
      await give("lite"); await usage(17_000);
      const servers = [server(), server()];
      for (const limits of servers) for (const moment of ["send", "send", "open"] as const) await withSystemTx(pool, tx => limits.ask(tx, org, moment));
      expect(await notes()).toEqual([]);
      await Promise.all(servers.map(limits => limits.writeNotes()));
      await Promise.all(servers.map(limits => limits.writeNotes()));
      const row = { org_id: org, limit_name: "cloud_minutes", plan: "lite", given: true, answer: "noted", today: true };
      expect(await notes()).toEqual([{ ...row, moment: "open", times: 2 }, { ...row, moment: "send", times: 4 }]);
      expect((await pool.query(`SELECT column_name AS name FROM information_schema.columns WHERE table_name='organization_limit_notes' ORDER BY 1`)).rows
        .map(column => column.name)).toEqual(["answer", "day", "given", "limit_name", "moment", "org_id", "plan", "times"]);
    });
  });

  it("keeps notes that could not be written and says so once", async () => {
    await usage(1);
    const limits = server();
    await withSystemTx(pool, tx => limits.ask(tx, org, "send"));
    await pool.query("ALTER TABLE organization_limit_notes RENAME TO broken");
    await limits.writeNotes();
    await pool.query("ALTER TABLE broken RENAME TO organization_limit_notes");
    expect(warn.mock.calls).toEqual([[expect.stringContaining("42P01")]]);
    await withSystemTx(pool, tx => limits.ask(tx, org, "send"));
    await limits.writeNotes();
    expect(await notes()).toMatchObject([{ moment: "send", times: 2 }]);
  });

  it("notes a waking message once a minute for each organization", async () => {
    await usage(1); await usage(1, "0 seconds", other);
    const limits = server();
    // The sweep holds the lock of every waiting workspace, so a note of this minute saves its question too.
    const sweep = async () => {
      let questions = 0;
      await withSystemTx(pool, tx => limits.askWaking({ query: (text: string) => { questions++; return tx.query(text); } } as never, [org, org, other]));
      return questions;
    };
    expect(await sweep()).toBe(2);
    expect(await sweep()).toBe(0);
    await limits.writeNotes();
    expect((await notes()).map(note => note.times)).toEqual([1, 1]);
    expect(await sweep()).toBe(2);
    await limits.writeNotes();
    expect((await notes()).map(note => note.times)).toEqual([2, 2]);
    // One question that fails is the last of its sweep, not of the next.
    await pool.query("ALTER TABLE organization_cloud_usage RENAME TO broken");
    try { expect([await sweep(), await sweep()]).toEqual([1, 1]); }
    finally { await pool.query("ALTER TABLE broken RENAME TO organization_cloud_usage"); }
    expect(await sweep()).toBe(2);
  });

  describe("the number", () => {
    it("is brought up to date while a machine is awake and once more after it slept", async () => {
      const id = await workspace("running");
      const limits = server();
      await limits.countAwake();
      const [first] = await stored();
      expect(await stored(other)).toEqual([]);
      // Another server's count within the last minute is enough.
      await server().countAwake();
      expect(await stored()).toEqual([first]);
      const age = () => pool.query("UPDATE organization_cloud_usage SET counted_at=counted_at-interval '1 minute'");
      await age();
      await pool.query("UPDATE cloud_v2_workspaces SET state='stopped',stopped_at=clock_timestamp() WHERE id=$1", [id]);
      await limits.countAwake();
      const [last] = await stored();
      expect(last.minutes).toBeGreaterThan(first.minutes);
      await age();
      const [aged] = await stored();
      // Counted after the machine stopped, so nothing is left to count.
      await pool.query("UPDATE cloud_awake_periods SET ended_at=ended_at-interval '1 day',started_at=started_at-interval '1 day'");
      await limits.countAwake();
      expect(await stored()).toEqual([aged]);
    });

    it("of one organization that can't be counted doesn't stop the others", async () => {
      const broken = await workspace("running");
      await workspace("running", other);
      await pool.query("UPDATE cloud_awake_periods SET cpus=3 WHERE workspace_id=$1", [broken]);
      await server().countAwake();
      expect(await stored()).toEqual([]);
      expect(await stored(other)).toHaveLength(1);
    });

    it("goes with its organization, and a late write doesn't bring it back", async () => {
      await usage(1, "2 minutes");
      const limits = server();
      await withSystemTx(pool, tx => limits.ask(tx, org, "send"));
      await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
      await limits.writeCounts(); await limits.writeNotes();
      expect(await stored()).toEqual([]);
      expect(await notes()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("starts, writes by itself and writes the last notes when it stops", async () => {
    await usage(1, "2 minutes"); await workspace("running", other);
    const limits = server(), stop = limits.start({ count: true });
    await withSystemTx(pool, tx => limits.ask(tx, org, "send"));
    await vi.waitFor(async () => expect((await stored())[0].minutes).toBe(0), { timeout: 20_000 });
    expect(await notes()).toEqual([]);
    await stop();
    expect(await notes()).toMatchObject([{ moment: "send", times: 1 }]);
    expect(warn).not.toHaveBeenCalled();
  }, 30_000);
});
