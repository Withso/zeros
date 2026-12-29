import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { ensureUser, type AuthedUser } from "./auth.js";
import { configureCloudPersonal, configureOrganizationPlans } from "./db-context.js";
import { createRoutes } from "./routes.js";
import { grantTestPro } from "./test-pro.js";
import { withSystemTx, withUserTx, type Tx } from "./db.js";
import { organizationPlan, organizationPlans } from "./organization-plan.js";
import { PLAN_IDS } from "./plan-ids.js";
import { resetMigratedTestDatabase } from "./test-database.js";

it("rejects unknown plan words instead of falling back to account Pro", async () => {
  const org = randomUUID();
  const tx = { query: async () => ({ rows: [{ org_id: org, plan: "other" }] }) } as unknown as Tx;
  await expect(organizationPlan(tx, org)).rejects.toThrow(/unknown organization plan/i);
});

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("organization plans", () => {
  let pool: pg.Pool;
  const member = randomUUID(), actor = randomUUID(), org = randomUUID(), other = randomUUID();
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 3 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email) SELECT id,id::text||'@example.test' FROM unnest($1::uuid[]) u(id)", [[member, actor]]);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by)
      SELECT id,'org-'||id::text,'Example',$1 FROM unnest($2::uuid[]) o(id)`, [member, [org, other]]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, member]);
  });

  async function change(sql: string, values: unknown[]) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.user_id',$1,true), set_config('app.organization_plan_reason','Test assignment',true)", [actor]);
      await client.query(sql, values);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  const assign = (plan: string) => change("INSERT INTO organization_plans(org_id,plan) VALUES($1,$2)", [org, plan]);
  const read = () => withSystemTx(pool, tx => organizationPlan(tx, org));

  it("keeps the account and seat answers on /v1/me without organization plans", async () => {
    const people: AuthedUser[] = [];
    for (let n = 0; n < 7; n++) {
      const id = randomUUID();
      people.push(await ensureUser(pool, {
        provider: "workos", providerSubject: id, displayName: "Member", email: `${id}@example.test`,
      }));
    }
    const owner = people[0]!, shared = randomUUID();
    await grantTestPro(pool, owner.id);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,'shared','Shared',$2)", [shared, owner.id]);
    await pool.query(`INSERT INTO organization_members(org_id,user_id,role,created_at)
      SELECT $1,id,CASE WHEN n=1 THEN 'owner' ELSE 'member' END::organization_role,now()-interval '1 day'+n*interval '1 hour'
      FROM unnest($2::uuid[]) WITH ORDINALITY AS u(id,n)`, [shared, people.map(user => user.id)]);
    expect((await pool.query("SELECT * FROM organization_plans")).rows).toEqual([]);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("user", people.find(person => person.id === c.req.header("x-test-actor"))!);
      await next();
    });
    app.route("/", createRoutes(pool));
    const sharedSeats = ["pro", "free", "free", "free", "free", "free", "hold"];
    configureCloudPersonal(pool, true);
    try {
      for (const [index, user] of people.entries()) {
        const response = await app.request("/v1/me", { headers: { "x-test-actor": user.id } });
        expect(response.status).toBe(200);
        const me = await response.json();
        const pro = index === 0;
        expect(me).toMatchObject({
          user: { id: user.id }, workspaceAccess: "membership", capabilities: { pro, createOrganization: pro },
          organizations: [
            { isPersonal: true, isDefault: true, seat: pro ? "pro" : "free", workspaceCapabilities: { local: true, cloud: true } },
            { id: shared, isPersonal: false, seat: sharedSeats[index], workspaceCapabilities: { local: false, cloud: true } },
          ],
        });
        expect(me.teams).toEqual(me.organizations);
      }
    } finally {
      configureCloudPersonal(pool, false);
    }
  });

  it("uses the transaction setting even for a reused generic plan and leaves an older server unchanged", async () => {
    await assign("free");
    const client = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await client.connect();
    const check = async (settings?: string) => {
      await client.query("BEGIN; SET LOCAL ROLE zeros_app; SET LOCAL app.system='on'; SET LOCAL plan_cache_mode=force_generic_plan");
      try {
        if (settings !== undefined) await client.query("SELECT set_config('app.organization_plans',$1,true)", [settings]);
        return (await client.query({ name: "plan_cloud", text: "SELECT cloud_organization_enabled(o) AS enabled FROM organizations o WHERE id=$1",
          values: [org] })).rows[0].enabled;
      } finally { await client.query("ROLLBACK"); }
    };
    try {
      expect(await check()).toBe(true);
      configureOrganizationPlans(pool, true);
      const settings = await withSystemTx(pool, async tx =>
        (await tx.query("SELECT current_setting('app.organization_plans') AS plans")).rows[0].plans);
      configureOrganizationPlans(pool, false);
      expect(await check(settings)).toBe(false);
      expect(await check("")).toBe(true);
      expect(await check()).toBe(true);
      for (const invalid of ["bad", "{}", '{"free":{"members":1,"cloud":false}}',
        ...[{ cloud: true }, { members: "bad", cloud: true }, { members: null }].map(free =>
          JSON.stringify({ ...JSON.parse(settings), free }))]) {
        await expect(check(invalid)).rejects.toThrow();
      }
    } finally { await client.end(); }
  });

  it("keeps seat words and personal Pro on /v1/me while Internal also allows creation", async () => {
    const id = randomUUID();
    const person = await ensureUser(pool, { provider: "workos", providerSubject: id, displayName: "Member", email: `${id}@example.test` });
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", person); await next(); });
    app.route("/", createRoutes(pool));
    const me = async () => (await app.request("/v1/me")).json();
    const personal = (await me()).organizations[0].id;
    configureCloudPersonal(pool, true);
    configureOrganizationPlans(pool, true);
    try {
      for (const plan of PLAN_IDS) {
        await change(`INSERT INTO organization_plans(org_id,plan) VALUES($1,$2)
          ON CONFLICT(org_id) DO UPDATE SET plan=excluded.plan`, [personal, plan]);
        const result = await me();
        expect(result.capabilities).toMatchObject({ pro: false, createOrganization: plan === "internal" });
        expect(result.organizations).toMatchObject([{ seat: plan === "free" ? "free" : "pro", workspaceCapabilities: { local: true, cloud: true } }]);
        expect(result.teams).toEqual(result.organizations);
      }
      await grantTestPro(pool, person.id);
      await change("UPDATE organization_plans SET plan='free' WHERE org_id=$1", [personal]);
      expect(await me()).toMatchObject({ capabilities: { pro: true, createOrganization: true }, organizations: [{ seat: "free" }] });
      configureCloudPersonal(pool, false);
      expect((await me()).organizations[0]).not.toHaveProperty("seat");
    } finally {
      configureCloudPersonal(pool, false);
      configureOrganizationPlans(pool, false);
    }
  });

  it("uses account Pro without a row and reads every explicit plan", async () => {
    expect(await read()).toEqual({ basis: "account_pro" });
    await expect(assign("other")).rejects.toMatchObject({ code: "22P02" });
    for (const plan of PLAN_IDS) {
      await change(`INSERT INTO organization_plans(org_id,plan) VALUES($1,$2)
        ON CONFLICT(org_id) DO UPDATE SET plan=excluded.plan`, [org, plan]);
      expect(await read()).toEqual({ basis: "given", plan });
    }
    await withSystemTx(pool, async tx => {
      const spy = vi.spyOn(tx, "query");
      try {
        expect(await organizationPlans(tx, [other, org])).toEqual(new Map([
          [other, { basis: "account_pro" }], [org, { basis: "given", plan: "internal" }],
        ]));
        expect(spy).toHaveBeenCalledTimes(1);
      } finally { spy.mockRestore(); }
    });
  });

  it("records each assignment, change and removal once, including the old expiry", async () => {
    await expect(pool.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'pro')", [org])).rejects.toThrow(/actor required/);
    await assign("pro");
    await change("UPDATE organization_plans SET valid_until=now()+interval '1 day' WHERE org_id=$1", [org]);
    expect((await pool.query("SELECT revision::int FROM organization_plans")).rows).toEqual([{ revision: 2 }]);
    await change("DELETE FROM organization_plans WHERE org_id=$1", [org]);
    expect(await read()).toEqual({ basis: "account_pro" });
    expect((await pool.query(`SELECT previous_plan,next_plan,previous_valid_until,next_valid_until
      FROM organization_plan_changes ORDER BY id`)).rows).toEqual([
      { previous_plan: null, next_plan: "pro", previous_valid_until: null, next_valid_until: null },
      { previous_plan: "pro", next_plan: "pro", previous_valid_until: null, next_valid_until: expect.any(Date) },
      { previous_plan: "pro", next_plan: null, previous_valid_until: expect.any(Date), next_valid_until: null },
    ]);
  });

  it("preserves the start and end of each scheduled plan across changes and removal", async () => {
    const first = new Date("2090-02-01T00:00:00Z"), second = new Date("2090-03-01T00:00:00Z");
    const end = new Date("2090-04-01T00:00:00Z");
    await change("INSERT INTO organization_plans(org_id,plan,valid_from,valid_until) VALUES($1,'lite',$2,$3)", [org, first, end]);
    await change("UPDATE organization_plans SET valid_from=$2,valid_until=NULL WHERE org_id=$1", [org, second]);
    await change("DELETE FROM organization_plans WHERE org_id=$1", [org]);
    expect((await pool.query(`SELECT previous_valid_from,next_valid_from,previous_valid_until,next_valid_until
      FROM organization_plan_changes ORDER BY id`)).rows).toEqual([
      { previous_valid_from: null, next_valid_from: first, previous_valid_until: null, next_valid_until: end },
      { previous_valid_from: first, next_valid_from: second, previous_valid_until: end, next_valid_until: null },
      { previous_valid_from: second, next_valid_from: null, previous_valid_until: null, next_valid_until: null },
    ]);
  });

  it("includes valid_from and excludes valid_until", async () => {
    await change(`INSERT INTO organization_plans(org_id,plan,valid_from,valid_until)
      VALUES($1,'lite',now()+interval '1 day',now()+interval '2 days')`, [org]);
    expect(await read()).toEqual({ basis: "account_pro" });
    expect((await pool.query(`SELECT organization_plan_at(org_id,valid_from) AS start,
      organization_plan_at(org_id,valid_until) AS end FROM organization_plans`)).rows).toEqual([{ start: "lite", end: null }]);
    await change(`UPDATE organization_plans SET valid_from=now()-interval '1 day',valid_until=now() WHERE org_id=$1`, [org]);
    expect(await read()).toEqual({ basis: "account_pro" });
  });

  it("exposes only a member's plan and never grants application writes or audit access", async () => {
    await assign("pro");
    expect(await withUserTx(pool, member, tx => organizationPlan(tx, org))).toEqual({ basis: "given", plan: "pro" });
    await expect(withUserTx(pool, member, tx => tx.query("SELECT purge_organization_plan_actor($1)", [actor])))
      .rejects.toMatchObject({ code: "42501" });
    await withUserTx(pool, actor, async tx => {
      expect((await tx.query("SELECT * FROM organization_plans")).rows).toEqual([]);
      expect((await tx.query("SELECT organization_plan_at($1,now()) AS plan", [org])).rows).toEqual([{ plan: null }]);
    });
    for (const table of ["organization_plans", "organization_plan_changes"]) {
      for (const sql of [`INSERT INTO ${table} DEFAULT VALUES`, `UPDATE ${table} SET org_id=org_id`, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
        await expect(withSystemTx(pool, tx => tx.query(sql))).rejects.toMatchObject({ code: "42501" });
      }
    }
    await expect(withSystemTx(pool, tx => tx.query("SELECT * FROM organization_plan_changes"))).rejects.toMatchObject({ code: "42501" });
  });

  it("keeps history append-only except for erasure of its actor and organization", async () => {
    await assign("lite");
    await change("UPDATE organization_plans SET plan='max',valid_until=now()+interval '1 day' WHERE org_id=$1", [org]);
    for (const sql of ["UPDATE organization_plan_changes SET actor_user_id=NULL", "UPDATE organization_plan_changes SET reason='changed'", "DELETE FROM organization_plan_changes", "TRUNCATE organization_plan_changes"]) {
      await expect(pool.query(sql)).rejects.toMatchObject({ code: "55000" });
    }
    await expect(withSystemTx(pool, tx => tx.query("SELECT purge_organization_plan_actor($1)", [actor]))).rejects.toMatchObject({ code: "55000" });
    expect((await pool.query("SELECT DISTINCT actor_user_id FROM organization_plan_changes")).rows).toEqual([{ actor_user_id: actor }]);
    await pool.query("DELETE FROM users WHERE id=$1", [actor]);
    expect((await pool.query(`SELECT actor_user_id,previous_plan,next_plan,previous_valid_until,next_valid_until,reason
      FROM organization_plan_changes ORDER BY id`)).rows).toEqual([
      { actor_user_id: null, previous_plan: null, next_plan: "lite", previous_valid_until: null, next_valid_until: null, reason: "Test assignment" },
      { actor_user_id: null, previous_plan: "lite", next_plan: "max", previous_valid_until: null, next_valid_until: expect.any(Date), reason: "Test assignment" },
    ]);
    await withSystemTx(pool, tx => tx.query("DELETE FROM organizations WHERE id=$1", [org]));
    expect((await pool.query("SELECT * FROM organization_plans")).rows).toEqual([]);
    expect((await pool.query("SELECT * FROM organization_plan_changes")).rows).toEqual([]);
  });
});
