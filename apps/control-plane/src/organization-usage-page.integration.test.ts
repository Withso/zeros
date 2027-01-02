import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HttpError } from "./authz.js";
import { withSystemTx } from "./db.js";
import { configureOrganizationPlans } from "./db-context.js";
import { ORGANIZATION_PLANS } from "./plans.js";
import { createRoutes } from "./routes.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { withPlanOperator } from "./test-organization-plan.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("organization usage page", () => {
  const org = randomUUID(), personal = randomUUID(), owner = randomUUID(), admin = randomUUID();
  const member = randomUUID(), former = randomUUID(), workspace = randomUUID();
  let pool: pg.Pool;
  const app = new Hono();
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, statement_timeout: 4000 });
    app.use("*", async (c, next) => {
      c.set("user", { id: c.req.header("x-test-user") });
      await next();
    });
    app.onError((error, c) => {
      if (error instanceof HttpError) return c.json({ code: error.code, message: error.message }, error.status);
      throw error;
    });
    app.route("/", createRoutes(pool));
  });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    configureOrganizationPlans(pool, true);
    await pool.query(`INSERT INTO users(id,email,display_name)
      SELECT id,id::text||'@example.test',name FROM unnest($1::uuid[],$2::text[]) u(id,name)`,
      [[owner,admin,member,former], ["Owner","Admin","Member","Former"]]);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
      VALUES($1,'shared','Shared',$3,false,true),($2,'personal','Personal',$3,true,false)`, [org,personal,owner]);
    await pool.query(`INSERT INTO organization_members(org_id,user_id,role)
      VALUES($1,$3,'owner'),($1,$4,'admin'),($1,$5,'member'),($2,$3,'owner')`, [org,personal,owner,admin,member]);
  });

  const read = (id: string, target = org) => app.request(`/v1/organizations/${target}/usage`, { headers: { "x-test-user": id } });
  async function page(id: string, target = org) {
    const result = await read(id, target);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toContain("no-store");
    return (await result.json()).usage;
  }
  const give = (target = org) => withPlanOperator(pool, owner, tx => tx.query(
    "INSERT INTO organization_plans(org_id,plan,valid_until) VALUES($1,'lite',now()+interval '1 day') RETURNING valid_until", [target]));
  async function minutes() {
    const { rows: [period] } = await pool.query(`INSERT INTO cloud_awake_periods(workspace_id,org_id,user_id,cpus,started_at,ended_at,end_reason)
      SELECT id,$1,person,size,date_trunc('month',now(),'UTC'),
        least(date_trunc('month',now(),'UTC') + interval '30 seconds',now()),'stopped'
      FROM unnest($2::uuid[],$3::uuid[],$4::integer[]) p(id,person,size) RETURNING extract(epoch FROM ended_at-started_at)::float8 AS seconds`,
      [org, [workspace,randomUUID(),randomUUID(),randomUUID()], [owner,member,former,null], [2,4,8,16]]);
    await pool.query(`INSERT INTO cloud_first_uses(workspace_id,org_id,first_person_activity_at)
      SELECT workspace_id,org_id,started_at FROM cloud_awake_periods WHERE org_id=$1`, [org]);
    return period.seconds / 60;
  }

  it("uses the same last-seen margin as the limits count for an ended period", async () => {
    await give();
    const { rows: [period] } = await pool.query(`INSERT INTO cloud_awake_periods
      (workspace_id,org_id,user_id,cpus,started_at,last_seen_at,ended_at,end_reason)
      SELECT $1,$2,$3,2,start,start,least(start+interval '23 minutes',now()),'stopped'
      FROM (SELECT date_trunc('month',now(),'UTC') AS start) month_start
      RETURNING least(10,extract(epoch FROM ended_at-started_at)/60)::float8 AS minutes`, [workspace,org,owner]);
    await pool.query(`INSERT INTO cloud_first_uses(workspace_id,org_id,first_message_at)
      SELECT workspace_id,org_id,started_at FROM cloud_awake_periods WHERE workspace_id=$1`, [workspace]);
    const count = await withSystemTx(pool, tx => tx.query(
      `SELECT cloud_minutes::float8 AS minutes FROM organization_cloud_count($1,'{"2":1}')`, [org]));
    const result = await page(owner);
    expect(result.cloudMinutes).toBeCloseTo(period.minutes, 6);
    expect(result.cloudMinutes).toBeCloseTo(count.rows[0].minutes, 6);
  });

  it("shows the effective plan, the UTC month and the actual start of counting", async () => {
    const until = (await give()).rows[0].valid_until;
    const result = await page(owner);
    const { rows: [dates] } = await pool.query(`SELECT date_trunc('month',now(),'UTC') AS start,
      applied_at FROM schema_migrations WHERE name='0385_cloud_awake_periods.sql'`);
    const end = new Date(dates.start);
    end.setUTCMonth(end.getUTCMonth()+1);
    expect(result).toMatchObject({
      plansEnabled: true, plan: "lite", validUntil: until.toISOString(), limits: { ...ORGANIZATION_PLANS.lite, largestMachineMemoryGb: 8 },
      from: dates.start.toISOString(), until: end.toISOString(), countedSince: dates.applied_at.toISOString(),
      cloudMinutes: 0, memberCount: 3,
    });
  });

  it("gives a member only their own line, with the same whole sum, and no workspace detail", async () => {
    const unit = await minutes();
    const result = await page(member);
    expect(result).toMatchObject({ plan: null, limits: null, memberCount: 3 });
    expect(result.cloudMinutes).toBeCloseTo(unit * 19);
    expect(result.members).toEqual([{ id: member, name: "Member", cloudMinutes: unit * 2 }]);
    expect(result).not.toHaveProperty("formerCloudMinutes");
    expect(result).not.toHaveProperty("includesUnassigned");
    for (const secret of [owner,admin,former,workspace,"Owner","Admin","Former"]) expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("includes zeroes and combines former and missing creators for admins and owners", async () => {
    const unit = await minutes();
    for (const user of [admin,owner]) {
      const result = await page(user);
      expect(result.cloudMinutes).toBeCloseTo(unit * 19);
      expect(result.formerCloudMinutes).toBeCloseTo(unit * 16);
      expect(result.includesUnassigned).toBe(true);
      expect(result.members).toHaveLength(3);
      expect(result.members).toEqual(expect.arrayContaining([
        { id: owner, name: "Owner", cloudMinutes: unit }, { id: member, name: "Member", cloudMinutes: unit * 2 },
        { id: admin, name: "Admin", cloudMinutes: 0 },
      ]));
      for (const secret of [workspace,former,"Former"]) expect(JSON.stringify(result)).not.toContain(secret);
    }
    await pool.query("UPDATE cloud_awake_periods SET user_id=$1 WHERE user_id IS NULL", [former]);
    expect((await page(owner)).includesUnassigned).toBe(false);
    expect((await page(owner, personal)).cloudMinutes).toBe(0);
  });

  it("hides inactive assignments including in Personal, and distinguishes off from unassigned", async () => {
    await give(personal);
    expect(await page(owner, personal)).toMatchObject({ plansEnabled: true, plan: "lite", memberCount: 1 });
    const none = { plan: null, limits: null, validUntil: null };
    configureOrganizationPlans(pool, false);
    expect(await page(owner, personal)).toMatchObject({ plansEnabled: false, ...none });
    configureOrganizationPlans(pool, true);
    await withPlanOperator(pool, owner, tx => tx.query(`UPDATE organization_plans SET valid_from=now()-interval '1 day',valid_until=now() WHERE org_id=$1`, [personal]));
    expect(await page(owner, personal)).toMatchObject({ plansEnabled: true, ...none });
  });

  it("times out a blocked count and offers a retry instead of reporting zero", async () => {
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN; LOCK cloud_awake_periods IN ACCESS EXCLUSIVE MODE");
      const result = await read(owner);
      expect(result.status).toBe(503);
      expect(await result.json()).toMatchObject({ code: "usage_unavailable", message: expect.stringMatching(/try again/i) });
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    expect((await page(owner)).cloudMinutes).toBe(0);
  }, 15_000);

  it("rechecks membership and role, including after demotion, removal and soft deletion", async () => {
    expect((await page(admin)).members).toHaveLength(3);
    await pool.query("UPDATE organization_members SET role='member' WHERE user_id=$1", [admin]);
    expect((await page(admin)).members).toHaveLength(1);
    await pool.query("DELETE FROM organization_members WHERE user_id=$1", [admin]);
    expect((await read(admin)).status).toBe(404);
    expect((await read(member,personal)).status).toBe(404);
    await pool.query("UPDATE organizations SET deleted_at=now() WHERE id=$1", [org]);
    expect((await read(owner)).status).toBe(404);
  });
});
