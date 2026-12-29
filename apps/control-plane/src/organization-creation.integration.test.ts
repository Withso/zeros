import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import { configureOrganizationPlans } from "./db-context.js";
import { withSystemTx } from "./db.js";
import { organizationCreationRights } from "./organization-seats.js";
import { createRoutes } from "./routes.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { withPlanOperator } from "./test-organization-plan.js";
import { grantTestPro } from "./test-pro.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("creating an organization through Internal", () => {
  const org = randomUUID(), owner = randomUUID();
  const app = new Hono();
  let pool: pg.Pool, actor: AuthedUser;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    app.use("*", async (c, next) => { c.set("user", actor); await next(); });
    app.onError((error, c) => {
      if (error instanceof HttpError) return c.json({ code: error.code }, error.status);
      throw error;
    });
    app.route("/", createRoutes(pool));
  });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    configureOrganizationPlans(pool, true);
    actor = await ensureUser(pool, { provider: "workos", providerSubject: randomUUID(), email: "member@example.test", displayName: "Member" });
    await pool.query("INSERT INTO users(id,email,staff_role) VALUES($1,'owner@example.test','developer')", [owner]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,'shared','Shared',$2)", [org,owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [org,owner,actor.id]);
  });

  const give = (plan: string, from = "-1 day", until: string | null = null) =>
    withPlanOperator(pool, owner, tx => tx.query(`INSERT INTO organization_plans(org_id,plan,valid_from,valid_until)
      VALUES($1,$2,now()+$3::interval,now()+$4::interval)`, [org,plan,from,until]));

  async function check(allowed: boolean, pro = false) {
    const me = await app.request("/v1/me");
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ capabilities: { createOrganization: allowed, pro } });
    for (const root of ["/v1/organizations","/v1/teams"]) {
      const available = await app.request(root + "/id-availability?id=example-studio");
      expect(available.status, root).toBe(allowed ? 200 : 403);
      const result = await app.request(root, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: root.endsWith("teams") ? "Second studio" : "First studio" }) });
      expect(result.status, root).toBe(allowed ? 201 : 403);
      if (!allowed) expect(await result.json()).toMatchObject({ code: "pro_required" });
    }
  }

  it.each(["member","admin","owner"])("allows the %s with no account Pro, only with the switch on", async role => {
    await give("internal");
    await pool.query("UPDATE organization_members SET role=$3 WHERE org_id=$1 AND user_id=$2", [org,actor.id,role]);
    configureOrganizationPlans(pool, false);
    await check(false);
    configureOrganizationPlans(pool, true);
    await check(true);
    expect((await pool.query("SELECT org_id FROM organization_plans")).rows).toEqual([{ org_id: org }]);
  });

  it.each(["free","lite","pro","max","ultra"])("does not treat %s as Internal", async plan => {
    await give(plan);
    await check(false);
  });

  it.each(["future","expired","left","deleted"])("does not count an inactive membership or plan (%s)", async why => {
    await give("internal",why === "future" ? "1 hour" : "-1 day",why === "expired" ? "-1 hour" : null);
    if (why === "left") await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org,actor.id]);
    if (why === "deleted") await pool.query("UPDATE organizations SET deleted_at=now() WHERE id=$1", [org]);
    await check(false);
  });

  it("excludes a held member even if Internal ever has a member limit", async () => {
    await give("internal");
    await withSystemTx(pool, async tx => {
      // Internal has unlimited places today. Exercise the real seat order with one place in this transaction only.
      await tx.query(`SELECT set_config('app.organization_plans',
        jsonb_set(current_setting('app.organization_plans')::jsonb,'{internal,members}','1')::text,true)`);
      const { rows } = await tx.query("SELECT organization_member_on_hold($1,$2,10,5) AS held", [org,actor.id]);
      expect(rows[0].held).toBe(true);
      expect(await organizationCreationRights(tx, actor.id)).toEqual({ pro: false, internal: false });
    });
  });

  it.each([true,false])("keeps personal Pro sufficient without Internal (plans %s)", async enabled => {
    configureOrganizationPlans(pool, enabled);
    await grantTestPro(pool,actor.id);
    await check(true,true);
  });
});
