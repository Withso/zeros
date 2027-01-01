import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ensureUser } from "./auth.js";
import { executionFixture } from "./cloud/execution/test-fixture.js";
import { readStaffSnapshot, runComparison, summary } from "./compare-staff-pro.js";
import { configureCloudPersonal } from "./db-context.js";
import { withSystemTx } from "./db.js";
import { organizationCreationRights, organizationMemberSeats } from "./organization-seats.js";
import { compareStaffPro } from "./staff-pro-comparison.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { withPlanOperator } from "./test-organization-plan.js";
import { grantTestPro } from "./test-pro.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("read-only staff Pro comparison", () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const env = { DATABASE_URL: process.env.TEST_DATABASE_URL!, CLOUD_V2_PERSONAL_CLOUD_ENABLED: "true" };
  beforeEach(async () => {
    configureCloudPersonal(pool, true);
    await resetMigratedTestDatabase(pool);
  });
  afterAll(() => pool.end());

  async function person(staff = false) {
    const subject = randomUUID();
    const { id } = await ensureUser(pool, { provider: "workos", providerSubject: subject,
      email: subject + "@example.test", displayName: "Private Name" });
    if (staff) await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [id]);
    return id;
  }

  async function shared(users: string[]) {
    const id = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,cloud_workspaces_allowed) VALUES($1,$2,'Shared',$3,true)",
      [id, "org-" + id, users[0]]);
    await pool.query(`INSERT INTO organization_members(org_id,user_id,role,created_at)
      SELECT $1,id,CASE n WHEN 1 THEN 'owner' ELSE 'member' END::organization_role,now()-interval '1 day'+n*interval '1 minute'
      FROM unnest($2::uuid[]) WITH ORDINALITY AS u(id,n)`, [id, users]);
    return id;
  }

  const snapshot = (ids: string[] = []) => readStaffSnapshot(pool, ids, true, true);

  it("predicts the real seats, creator loss, Personal Cloud and creation gates after only the benefit ends", async () => {
    const userId = await person(true);
    const orgId = await shared([userId, ...await Promise.all(Array.from({ length: 5 }, () => person()))]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,execution_mode)
      SELECT gen_random_uuid(),$1,$2,'Existing','example/repo',state,'main',state,'active'
      FROM unnest(ARRAY['running','stopped','deleting','deleted']) state`, [orgId, userId]);
    const data = await snapshot();
    const personal = data.members.find(m => m.personal)!.orgId;
    const { together } = compareStaffPro(data);
    expect(together.losses).toContainEqual({ userId, right: "createOrganization" });
    expect(together.losses).toContainEqual({ userId, orgId, right: "seat" });
    expect(together.losses).toContainEqual({ userId, orgId: personal, right: "openWorkspace" });
    expect(together.workspaces).toHaveLength(2);
    expect(compareStaffPro(await readStaffSnapshot(pool, [], true, false)).together.workspaces).toEqual([]);
    const gates = () => withSystemTx(pool, async tx => ({
      ...await organizationCreationRights(tx, userId),
      seats: [...await organizationMemberSeats(tx, orgId)],
      cloud: (await tx.query("SELECT cloud_organization_enabled(o) AS cloud FROM organizations o WHERE id=$1", [personal])).rows[0].cloud,
    }));
    const before = await gates();
    expect(before).toMatchObject({ pro: true, internal: false, cloud: true });
    expect(new Map(before.seats).get(userId)).toBe("pro");
    const client = await pool.connect();
    try {
      await client.query("BEGIN; SET LOCAL app.system='on'; SET LOCAL app.cloud_team_ownership='1'");
      await client.query("UPDATE staff_pro_benefits SET revoked_at=now() WHERE user_id=$1", [userId]);
      await client.query("COMMIT");
    } finally { client.release(); }
    const after = await gates();
    expect(after).toMatchObject({ pro: false, internal: false, cloud: false });
    expect(new Map(after.seats).get(userId)).toBe("hold");
    expect(after.seats.filter(([, seat]) => seat === "hold")).toHaveLength(1);
    expect((await pool.query("SELECT id FROM cloud_v2_workspaces WHERE id=ANY($1) AND creator_user_id IS NULL",
      [together.workspaces])).rowCount).toBe(2);
  });

  it("finds a real running turn and excludes it when Internal keeps the creator admitted", async () => {
    const f = await executionFixture(pool, { teamOwnership: true });
    try {
      const userId = f.creator.id;
      f.creator.accountRevision = Number((await pool.query(
        "UPDATE users SET staff_role='developer' WHERE id=$1 RETURNING auth_revision", [userId])).rows[0].auth_revision);
      f.creator.staffRole = "developer";
      await pool.query("DELETE FROM account_entitlements WHERE user_id=$1", [userId]);
      await pool.query(`WITH extra AS (INSERT INTO users(email) SELECT gen_random_uuid()::text||'@example.test'
        FROM generate_series(1,5) RETURNING id)
        INSERT INTO organization_members(org_id,user_id,role,created_at) SELECT $1,id,'member',now()-interval '1 day' FROM extra`,
      [f.organizationId]);
      await f.login();
      await f.activate();
      expect((await f.hello()).status).toBe(200);
      const turn = await f.dispatch();
      expect((await f.worker("turn-lease", turn.lease)).status).toBe(200);
      const rows = await snapshot([f.organizationId]);
      expect(compareStaffPro(rows).together.turns).toEqual([turn.lease.contextId]);
      expect(compareStaffPro(rows, [f.organizationId]).together.turns).toEqual([]);
    } finally { await f.close(); }
  });

  it("uses Internal in memory and agrees with a real assignment", async () => {
    const userId = await person(true);
    const org = await shared([userId]);
    const privateId = (await snapshot()).members.find(m => m.personal)!.orgId;
    const ids = [org, privateId];
    const proposed = compareStaffPro(await snapshot(ids), ids);
    expect(proposed.together.losses).toEqual([]);
    expect((await pool.query("SELECT * FROM organization_plans")).rowCount).toBe(0);
    await withPlanOperator(pool, userId, tx => tx.query("INSERT INTO organization_plans(org_id,plan) SELECT unnest($1::uuid[]),'internal'", [ids]));
    expect(compareStaffPro(await snapshot())).toEqual(proposed);
    await grantTestPro(pool, userId);
    expect(summary(compareStaffPro(await snapshot()))).toMatchObject({ benefits: 1, result: "nobody loses anything" });
  });

  it("uses the actual free-seat order when two benefits end together", async () => {
    const staff = [await person(true), await person(true)].sort();
    const org = await shared([...staff, ...await Promise.all(Array.from({ length: 4 }, () => person()))]);
    const result = compareStaffPro(await snapshot());
    for (const person of result.individually) expect(person.losses.some(l => l.right === "seat")).toBe(false);
    const held = result.together.losses.filter(l => l.orgId === org && l.right === "seat");
    await pool.query("UPDATE staff_pro_benefits SET revoked_at=now() WHERE user_id=ANY($1)", [staff]);
    const seats = await withSystemTx(pool, tx => organizationMemberSeats(tx, org));
    const actual = [...seats].filter(([, seat]) => seat === "hold").map(([id]) => id);
    expect(actual).toEqual([staff[1]]);
    expect(held.map(l => l.userId)).toEqual(actual);
  });

  it("refuses unknown and ineligible overrides", async () => {
    await expect(snapshot([randomUUID()])).rejects.toThrow("Invalid Internal");
    await expect(snapshot([await shared([await person()])])).rejects.toThrow("Invalid Internal");
  });

  it("never echoes an argument or a database error from the command", () => {
    const secretId = randomUUID();
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/compare-staff-pro.ts", "--internal", secretId],
      { env: { DATABASE_URL: secretId }, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Staff comparison failed");
    expect(result.stderr).not.toContain(secretId);
  });

  it.each([["no switch", {}], ["old switches", { ZEROS_CLOUD_TEAM_OWNERSHIP: "0", CLOUD_V2_PERSONAL_CLOUD_ENABLED: "false" }],
    ["broken switches", { ZEROS_CLOUD_TEAM_OWNERSHIP: "obsolete", CLOUD_V2_PERSONAL_CLOUD_ENABLED: "obsolete" }]])(
    "reports the server's Personal Cloud and team ownership with %s", async (_name, switches) => {
      const userId = await person(true);
      const org = await shared([userId, ...await Promise.all(Array.from({ length: 5 }, () => person()))]);
      await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,execution_mode)
        VALUES(gen_random_uuid(),$1,$2,'Existing','example/repo','work','main','stopped','active')`, [org, userId]);
      const result = await runComparison([], { DATABASE_URL: env.DATABASE_URL, ...switches });
      expect(result).toEqual(summary(compareStaffPro(await snapshot())));
      // The shared and the Personal organization. Without either value only one place, or no workspace, would show.
      expect(result.together).toMatchObject({ workspaces: 1, rights: { openWorkspace: 2 } });
    });

  it("returns counts only and puts IDs only in a new local private file", async () => {
    const userId = await person(true);
    const org = await shared([userId]);
    const personal = (await snapshot()).members.find(m => m.personal)!.orgId;
    const args = ["--internal", org, "--internal", personal];
    const directory = await mkdtemp(join(tmpdir(), "comparison-"));
    const path = join(directory, "details.json");
    try {
      const details = [...args, "--details", path];
      await expect(runComparison(details, { ...env, GITHUB_ACTIONS: "true" })).rejects.toThrow("Invalid comparison");
      await expect(runComparison(details, { ...env, CI: "true" })).rejects.toThrow("Invalid comparison");
      const result = await runComparison(details, env);
      expect(result).toEqual({ plansEnabled: true, benefits: 1, individualChangesWithLosses: 0,
        together: { people: 0, rights: {}, workspaces: 0, turns: 0 },
        result: "nobody loses anything" });
      expect(await runComparison(args, { ...env, ORGANIZATION_PLANS_ENABLED: "false" })).toEqual(result);
      expect(await runComparison(args, { ...env, ORGANIZATION_PLANS_ENABLED: "obsolete" })).toEqual(result);
      const report = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        expect((await report.stat()).mode & 0o777).toBe(0o600);
        const file = await report.readFile("utf8");
        expect(JSON.parse(file).plansEnabled).toBe(true);
        expect(file).toContain(userId);
        expect(file).not.toMatch(/Private Name|@example/);
      } finally { await report.close(); }
      await expect(runComparison(details, env)).rejects.toMatchObject({ code: "EEXIST" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
