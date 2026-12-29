import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ensureUser } from "./auth.js";
import { withSystemTx } from "./db.js";
import { manageFirstStaff, type FirstStaffRequest } from "./manage-staff.js";
import { createRoutes } from "./routes.js";
import { resetMigratedTestDatabase } from "./test-database.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("first platform owner and developer", () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });
  afterAll(() => pool.end());

  async function account() {
    const tag = randomUUID();
    const user = await ensureUser(pool, {
      provider: "workos", providerSubject: tag, email: tag + "@example.test", displayName: "Test",
      session: { id: "session_" + tag, clientKind: "web", authTime: Math.floor(Date.now() / 1000),
        tokenExpiresAt: Math.floor(Date.now() / 1000) + 3600 },
    });
    await pool.query("DELETE FROM organizations WHERE created_by=$1", [user.id]);
    await pool.query("UPDATE user_identities SET email_verified_at=now() WHERE user_id=$1", [user.id]);
    return user;
  }

  async function pair() {
    const first = await account(), second = await account();
    const grant: FirstStaffRequest = {
      databaseUrl: process.env.TEST_DATABASE_URL!, channel: "production", change: "grant",
      expectedEmail: first.email.toUpperCase(), developerEmail: second.email,
      reason: "Reviewed first staff operation", execute: false,
    };
    return { first, second, grant, remove: { ...grant, change: "remove" } as const };
  }
  const plan = (input: FirstStaffRequest) => manageFirstStaff(pool, input);
  const apply = (input: FirstStaffRequest, approval: string) =>
    manageFirstStaff(pool, { ...input, execute: true, productionConfirmed: "true", approval });
  const run = async (input: FirstStaffRequest) => apply(input, (await plan(input)).approval!);
  const rights = (id: string) => withSystemTx(pool, async tx => (await tx.query(`
    SELECT account_pro_active($1) AS pro,
      EXISTS (SELECT 1 FROM staff_pro_benefits WHERE user_id=$1 AND revoked_at IS NULL) AS benefit,
      EXISTS (SELECT 1 FROM organization_members WHERE user_id=$1) AS member`, [id])).rows[0]);
  const audit = async () => (await pool.query(`SELECT subject_user_id,actor_user_id,previous_role,next_role
    FROM staff_role_changes ORDER BY id`)).rows;

  it("gives both accounts Pro without organizations, admits creation, and ends both benefits on removal", async () => {
    const { first, second, grant, remove } = await pair();
    const planned = await plan(grant);
    expect(planned.state).toBe("planned");
    for (const user of [first, second]) expect(await rights(user.id)).toEqual({ pro: false, benefit: false, member: false });
    await apply(grant, planned.approval!);
    for (const user of [first, second]) {
      expect(await rights(user.id)).toEqual({ pro: true, benefit: true, member: false });
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("user", user); await next(); });
      app.route("/", createRoutes(pool, undefined, { inviteLinkBase: "https://example.test/invite" }));
      expect(await (await app.request("/v1/me")).json()).toMatchObject({
        capabilities: { pro: true, createOrganization: true },
      });
      const created = await app.request("/v1/organizations", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Example Org" }),
      });
      expect(created.status).toBe(201);
    }
    expect(await plan(grant)).toMatchObject({ state: "unchanged", approval: null });
    expect(await audit()).toHaveLength(2);
    await run(remove);
    for (const user of [first, second]) expect(await rights(user.id)).toEqual({ pro: false, benefit: false, member: true });
    expect(await audit()).toEqual([
      { subject_user_id: first.id, actor_user_id: first.id, previous_role: null, next_role: "platform_owner" },
      { subject_user_id: second.id, actor_user_id: first.id, previous_role: null, next_role: "developer" },
      { subject_user_id: first.id, actor_user_id: first.id, previous_role: "platform_owner", next_role: null },
      { subject_user_id: second.id, actor_user_id: first.id, previous_role: "developer", next_role: null },
    ]);
    expect((await pool.query(`SELECT 1 FROM security_events WHERE kind='account.authorization_changed'
      AND payload->>'reason'='staff_role_changed'`)).rowCount).toBe(4);
    expect((await plan(grant)).state).toBe("planned");
  });

  it.each(["first", "second"] as const)("only audits actual changes when the %s account is a developer", async which => {
    const data = await pair();
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [data[which].id]);
    await run(data.grant);
    const changes = await audit();
    expect(changes).toHaveLength(which === "first" ? 2 : 1);
    expect(changes[0]).toMatchObject({ subject_user_id: data.first.id,
      previous_role: which === "first" ? "developer" : null, next_role: "platform_owner" });
    expect((await plan(data.grant)).state).toBe("unchanged");
  });

  it("rechecks the verified sign-in even for a role that would stay as it is", async () => {
    const { second, grant } = await pair();
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [second.id]);
    const planned = await plan(grant);
    await pool.query("UPDATE user_identities SET email_verified_at=NULL WHERE user_id=$1", [second.id]);
    await expect(apply(grant, planned.approval!)).rejects.toThrow(/second account.*sign-in/i);
    expect(await audit()).toHaveLength(0);
  });

  it("fills the missing developer but never demotes a second owner", async () => {
    const { first, second, grant, remove } = await pair();
    await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1", [first.id]);
    await expect(plan(remove)).rejects.toThrow(/exact pair/i);
    await run(grant);
    expect(await audit()).toEqual([{ subject_user_id: second.id, actor_user_id: first.id,
      previous_role: null, next_role: "developer" }]);
    await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1", [second.id]);
    await expect(plan(grant)).rejects.toThrow(/second account.*owner/i);
  });

  it("serializes competing applies for different verified pairs", async () => {
    const a = await pair(), b = await pair();
    const approvals = await Promise.all([plan(a.grant), plan(b.grant)]);
    const results = await Promise.allSettled([apply(a.grant, approvals[0]!.approval!), apply(b.grant, approvals[1]!.approval!)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")?.reason.message).toMatch(/another account/i);
    expect((await pool.query("SELECT 1 FROM users WHERE staff_role='platform_owner'")).rowCount).toBe(1);
    expect(await audit()).toHaveLength(2);
  });

  it.each(["platform_owner", "developer"])("counts even an inactive third %s on grant and removal", async role => {
    const { grant, remove } = await pair(), third = await account();
    await run(grant);
    await pool.query("UPDATE users SET staff_role=$2, auth_status='suspended' WHERE id=$1", [third.id, role]);
    await expect(plan(grant)).rejects.toThrow(/another account/i);
    await expect(plan(remove)).rejects.toThrow(/another account/i);
  });

  it("requires two different addresses and rechecks both before writing", async () => {
    const { first, second, grant } = await pair();
    await expect(plan({ ...grant, developerEmail: first.email })).rejects.toThrow(/different/i);
    await expect(plan({ ...grant, expectedEmail: "absent@example.test" })).rejects.toThrow("No active account fits the first address. Sign in with it once, then try again.");
    const planned = await plan(grant);
    await pool.query("UPDATE user_identities SET email_verified_at=NULL WHERE user_id=$1", [second.id]);
    await expect(apply(grant, planned.approval!)).rejects.toThrow(/second account.*sign-in/i);
    await pool.query("UPDATE user_identities SET email_verified_at=now(),email_at_link='other@example.test' WHERE user_id=$1", [second.id]);
    await expect(plan(grant)).rejects.toThrow(/second account.*sign-in/i);
    await pool.query("UPDATE users SET deleted_at=now(),auth_status='deleted' WHERE id=$1", [second.id]);
    await expect(plan(grant)).rejects.toThrow("No active account fits the second address. Sign in with it once, then try again.");
    expect((await rights(first.id)).pro).toBe(false);
    expect(await audit()).toHaveLength(0);
  });

  it("binds execution to both roles and verified sign-ins and requires confirmation", async () => {
    const { first, second, grant } = await pair();
    const approval = (await plan(grant)).approval!;
    await expect(manageFirstStaff(pool, { ...grant, execute: true, approval })).rejects.toThrow(/confirmation/i);
    await pool.query("UPDATE user_identities SET email_verified_at=now()+interval '1 second' WHERE user_id=$1", [first.id]);
    await expect(apply(grant, approval)).rejects.toThrow(/approval/i);
    const fresh = (await plan(grant)).approval!;
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [second.id]);
    await expect(apply(grant, fresh)).rejects.toThrow(/approval/i);
    expect(await audit()).toHaveLength(0);
  });

  it("rolls the first grant and both audits back when the second write fails", async () => {
    const { first, second, grant } = await pair();
    await pool.query(`CREATE FUNCTION refuse_second_staff() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test rejection'; END $$;
      CREATE TRIGGER refuse_second_staff BEFORE UPDATE OF staff_role ON users FOR EACH ROW
      WHEN (NEW.staff_role='developer') EXECUTE FUNCTION refuse_second_staff()`);
    try {
      await expect(run(grant)).rejects.toThrow("test rejection");
      for (const user of [first, second]) expect((await rights(user.id)).benefit).toBe(false);
      expect(await audit()).toHaveLength(0);
      expect((await pool.query("SELECT 1 FROM security_events WHERE payload->>'reason'='staff_role_changed'")).rowCount).toBe(0);
    } finally {
      await pool.query("DROP TRIGGER refuse_second_staff ON users; DROP FUNCTION refuse_second_staff()");
    }
  });
});
