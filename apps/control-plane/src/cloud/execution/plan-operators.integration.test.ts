import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { configureCloudTeamOwnership, configuredDatabaseContext, SYSTEM_DATABASE_CONTEXT } from "../../db-context.js";
import { createMigrationPool, withSystemTx } from "../../db.js";
import { manageAccountPro } from "../../manage-account-pro.js";
import { manageStaffRole, validateStaffRoleRequest } from "../../manage-staff.js";
import { withPlanOperator } from "../../test-organization-plan.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("organization access during account changes", () => {
  const databaseUrl = process.env.TEST_DATABASE_URL!;
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: databaseUrl, max: 8 }); });
  afterEach(async () => { await f?.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(() => pool.end());

  async function setup(staff: boolean, own: boolean) {
    f = await executionFixture(pool, { teamOwnership: true });
    const org = f.organizationId;
    await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1", [f.outsider.id]);
    const subject = own ? f.creator : f.viewer;
    await pool.query("DELETE FROM account_entitlements WHERE user_id=ANY($1::uuid[]) AND user_id IS DISTINCT FROM $2",
      [[f.creator.id, f.viewer.id, f.admin.id], staff ? null : subject.id]);
    if (staff) {
      subject.accountRevision = Number((await pool.query(
        "UPDATE users SET staff_role='developer' WHERE id=$1 RETURNING auth_revision", [subject.id])).rows[0].auth_revision);
      subject.staffRole = "developer";
    }
    // Five earlier members use up the old free allowance. Both test subjects come after them.
    await pool.query("UPDATE organization_members SET created_at=now()-interval '2 days' WHERE org_id=$1 AND user_id=$2", [org, f.admin.id]);
    await pool.query(`WITH extra AS (INSERT INTO users(email) SELECT gen_random_uuid()::text||'@example.test' FROM generate_series(1,4) RETURNING id)
      INSERT INTO organization_members(org_id,user_id,role,created_at) SELECT $1,id,'member',now()-interval '1 day' FROM extra`, [org]);
    const accounts = await withSystemTx(pool, tx => tx.query(
      "SELECT user_id FROM organization_members WHERE org_id=$1 AND account_pro_active(user_id)", [org]));
    expect(accounts.rows).toEqual([{ user_id: subject.id }]);
    await withPlanOperator(pool, f.outsider.id, client => client.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'pro')", [org]));
    await f.login();
    await f.activate();
    expect((await f.hello()).status).toBe(200);
    const turn = await f.dispatch();
    expect((await f.worker("turn-lease", turn.lease)).status).toBe(200);
    const queued = f.prompt(randomUUID(), { chatId: "next" });
    expect((await f.send(queued)).status).toBe(201);
    return async () => (await pool.query(`SELECT w.creator_user_id AS creator,c.state AS turn,p.state AS prompt,p.cancel_requested AS cancelled
      FROM cloud_v2_workspaces w JOIN cloud_v2_execution_contexts c ON c.workspace_id=w.id
      JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id WHERE c.id=$1 AND p.user_message_id=$2`,
      [turn.lease.contextId, queued.userMessageId])).rows[0];
  }

  async function endBenefit(operator: pg.Pool, staff: boolean, subject: ExecutionFixture["creator"]) {
    const request = { channel: "development", subjectUserId: subject.id, expectedEmail: subject.email,
      actorUserId: f.outsider.id, reason: "Local fixture ending a personal benefit" };
    if (staff) {
      const change = { ...request, databaseUrl, nextRole: "none" };
      const plan = await manageStaffRole(operator, validateStaffRoleRequest({ ...change, execute: false }));
      await manageStaffRole(operator, validateStaffRoleRequest({ ...change, execute: true, approval: plan.approval! }));
    } else {
      const change = { ...request, operationId: randomUUID(), enabled: false, validFrom: new Date(Date.now() - 60_000).toISOString(), validUntil: null };
      const options = { databaseUrl, channel: request.channel };
      const plan = await manageAccountPro(operator, change, options);
      await manageAccountPro(operator, change, { ...options, execute: true, approval: plan.planSha256 });
    }
  }

  for (const kind of ["account", "staff"]) {
    it.each([true, false])(
      `ends ${kind} Pro on the operator pool, workspace belongs to the subject %s`, async own => {
        const read = await setup(kind === "staff", own);
        const before = await read();
        expect(before).toEqual({ creator: f.creator.id, turn: "active", prompt: "queued", cancelled: false });
        vi.stubEnv("ORGANIZATION_PLANS_ENABLED", undefined);
        vi.stubEnv("ZEROS_CLOUD_TEAM_OWNERSHIP", "1");
        const operator = createMigrationPool(databaseUrl);
        configureCloudTeamOwnership(operator, true);
        const subject = own ? f.creator : f.viewer;
        try { await endBenefit(operator, kind === "staff", subject); } finally { await operator.end(); }
        const state = await withSystemTx(pool, async tx => (await tx.query(`SELECT auth_revision,account_pro_active(id) AS pro,
          organization_member_on_hold($1,id,10,5) AS held FROM users WHERE id=$2`, [f.organizationId, subject.id])).rows[0]);
        expect(state).toMatchObject({ pro: false, held: false });
        const expected = own ? { creator: f.creator.id, turn: "revoked" } : before;
        expect(await read()).toMatchObject(expected);
        await f.cp.execution.maintenance.workspace(f.workspace.id);
        expect(await read()).toMatchObject(expected);
        if (own) {
          // The old account revision is revoked even though the organization still covers this person.
          f.creator.accountRevision = Number(state.auth_revision);
          f.creator.staffRole = null;
          const next = await f.dispatch(f.prompt(randomUUID(), { chatId: "again" }));
          expect((await f.worker("turn-lease", next.lease)).status).toBe(200);
        }
      });
  }

  // The real commands, with only the variables they are documented to need. Their own pool has to carry the server's rights.
  async function command(staff: boolean, subject: ExecutionFixture["creator"], switches: Record<string, string>) {
    const run = async (file: string, values: Record<string, string>, args: string[] = []) =>
      (await promisify(execFile)(process.execPath, ["--import", "tsx", `src/${file}.ts`, ...args],
        { env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl, ...values, ...switches } })).stdout;
    const reason = "Local fixture ending a personal benefit";
    if (staff) {
      const values = { CONTROL_PLANE_STAFF_CHANNEL: "development", CONTROL_PLANE_STAFF_SUBJECT_USER_ID: subject.id,
        CONTROL_PLANE_STAFF_EXPECTED_EMAIL: subject.email, CONTROL_PLANE_STAFF_ACTOR_USER_ID: f.outsider.id,
        CONTROL_PLANE_STAFF_ROLE: "none", CONTROL_PLANE_STAFF_REASON: reason };
      const approval = /approval=(\S+)/.exec(await run("manage-staff", values))![1]!;
      expect(await run("manage-staff", { ...values, CONTROL_PLANE_STAFF_APPROVAL: approval }, ["--execute"])).toContain("state=changed");
      return;
    }
    const directory = await mkdtemp(join(tmpdir(), "account-pro-"));
    try {
      const file = join(directory, "change.json");
      await writeFile(file, JSON.stringify({ operationId: randomUUID(), channel: "development", subjectUserId: subject.id,
        expectedEmail: subject.email, actorUserId: f.outsider.id, enabled: false, reason,
        validFrom: new Date(Date.now() - 60_000).toISOString(), validUntil: null }), { mode: 0o600 });
      const values = { ACCOUNT_PRO_CHANGE_FILE: file, CONTROL_PLANE_ACCOUNT_PRO_CHANNEL: "development" };
      const { planSha256 } = JSON.parse(await run("manage-account-pro", values));
      expect(JSON.parse(await run("manage-account-pro", { ...values, ACCOUNT_PRO_PLAN_SHA256: planSha256 }, ["--execute"])).state).toBe("changed");
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  const old = { ZEROS_CLOUD_TEAM_OWNERSHIP: "0", CLOUD_V2_PERSONAL_CLOUD_ENABLED: "false" };
  const broken = { ZEROS_CLOUD_TEAM_OWNERSHIP: "obsolete", CLOUD_V2_PERSONAL_CLOUD_ENABLED: "obsolete" };
  it.each([["account", "no switch", {}], ["account", "old switches", old], ["account", "broken switches", broken],
    ["staff", "no switch", {}], ["staff", "old switches", old], ["staff", "broken switches", broken]] as const)(
    "the %s command with %s takes a held creator off the workspace, as the server does", async (kind, _name, switches) => {
      const read = await setup(kind === "staff", true);
      // Without a plan the sixth free member is on hold, and only Pro kept this creator's seat.
      await withPlanOperator(pool, f.outsider.id, client => client.query("DELETE FROM organization_plans WHERE org_id=$1", [f.organizationId]));
      expect((await read()).creator).toBe(f.creator.id);
      await command(kind === "staff", f.creator, switches);
      const { rows } = await pool.query(`SELECT creator_user_id AS creator,creator_absent_reason AS reason
        FROM cloud_v2_workspaces WHERE id=$1`, [f.workspace.id]);
      expect(rows).toEqual([{ creator: null, reason: "hold" }]);
    }, 30_000);

  it("keeps the creator, turn and queued prompt when the server ends only the account benefit", async () => {
    const read = await setup(false, true);
    const before = await read();
    expect(before).toEqual({ creator: f.creator.id, turn: "active", prompt: "queued", cancelled: false });
    // Only the owner may write entitlements. Use the server pool's transaction settings for the trigger.
    await withPlanOperator(pool, f.outsider.id, async tx => {
      await tx.query(configuredDatabaseContext(pool, SYSTEM_DATABASE_CONTEXT));
      await tx.query("UPDATE account_entitlements SET status='cancelled',cloud_workspaces_allowed=false WHERE user_id=$1", [f.creator.id]);
    });
    expect(await read()).toEqual(before);
    await f.cp.execution.maintenance.workspace(f.workspace.id);
    expect(await read()).toEqual(before);
  });
});
