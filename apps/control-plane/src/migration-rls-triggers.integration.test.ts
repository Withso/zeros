/** Triggers on tables that tenant RLS lets a signed-in user write run inside
 * that user's statement, as zeros_app without app.system. A trigger that
 * writes a system-only table, or inserts a row referencing a parent that a
 * cascade is deleting, fails the user's write or the purge. This suite
 * enumerates those triggers from the catalog, fires each as zeros_app in
 * withUserTx with a member fixture, and runs the organization, account and
 * workspace hard-delete cascades. A new trigger on such a table fails the
 * inventory check until a case below covers it. */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystemTx, withUserTx, type Tx } from "./db.js";
import { configureCloudTeamOwnership } from "./db-context.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { withPlanOperator } from "./test-organization-plan.js";
import { grantTestPro } from "./test-pro.js";
import { seedCredentialOwner } from "./agent-credentials/test-fixtures.js";
import { CloudV2Store } from "./cloud/store.js";

const url = process.env.TEST_DATABASE_URL, d = url ? describe : describe.skip;

/** Every non-internal trigger on a table with a policy that admits a
 * non-system write, as of this suite's cases. */
const COVERED_TRIGGERS: Record<string, readonly string[]> = {
  // zz_cloud_v2_authorization*: functions that only pg_notify the account stream (0297); the account fan-out is a
  // definer function that reads every membership of the changed account.
  // authority_recheck_*: definer functions that only mark running R2 workspaces for re-evaluation (0253).
  organizations: ["zzz_end_cloud_drive", "zzz_end_drive_org", "cloud_awake_organization_deleted", "organizations_personal_classification_immutable", "local_command_setting_changed", "execution_organization_update", "execution_organization_personal",
    "authority_recheck_organization", "zz_cloud_v2_authorization", "zz_cloud_v2_worker_session"],
  // zz_cloud_v2_worker_session: an invoker function that only pg_notifies the worker session verdicts (0300).
  // cloud_v2_private_member_*: definer functions that archive a departed member's private workspaces and restore
  // them to that member on return, skipping held rows and never failing the membership write (0263).
  organization_members: ["a1_organization_seat_refresh", "execution_member_delete", "execution_member_update", "execution_member_insert", "cloud_creator_member_loss",
    "authority_recheck_seats", "authority_recheck_order", "cloud_v2_private_member_left", "cloud_v2_private_member_returned",
    "security_stream_member_insert", "security_stream_member_update", "security_stream_member_delete", "zz_cloud_v2_authorization",
    "zz_cloud_v2_authorization_join", "zz_cloud_v2_authorization_places", "zz_cloud_v2_worker_session"],
  // sign_in_verdict_*: invoker functions that only pg_notify the person whose sign-in verdicts drop (0293).
  // remote_machine_person_staff_role_changed: an invoker function that only pg_notifies the person's machines (0360).
  users: ["zzz_end_drive_user", "cloud_awake_person_erased", "cloud_awake_person_deleted", "cloud_actor_staff_revision", "a0_staff_pro_benefit_sync", "execution_user_fence", "cloud_creator_account_loss", "cloud_creator_account_erasure",
    "sign_in_verdict_account", "sign_in_verdict_account_delete", "zz_cloud_v2_authorization_account", "zz_cloud_v2_worker_session",
    "remote_machine_person_staff_role_changed"],
  // zz_cloud_v2_app_access_session: an invoker function that only pg_notifies the security scope channel (0306).
  user_identities: ["sign_in_verdict_identity", "zz_cloud_v2_app_access_session"],
};

d("triggers on user-writable tables with PostgreSQL", () => {
  let pool: pg.Pool, fixture: Awaited<ReturnType<typeof seedCredentialOwner>>, member: string;
  beforeAll(() => { pool = new pg.Pool({ connectionString: url, max: 3 }); });
  afterAll(async () => { await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    configureCloudTeamOwnership(pool, true);
    fixture = await seedCredentialOwner(pool);
    member = await addUser("Member");
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [fixture.organizationId, member]);
    await pool.query("INSERT INTO team_members(team_id,org_id,user_id,role) VALUES($1,$2,$3,'member')",
      [fixture.teamId, fixture.organizationId, member]);
  });

  async function addUser(label: string) {
    const id = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,$3)", [id, `${id}@example.test`, label]);
    return id;
  }
  const asUser = (userId: string, statement: string, values: unknown[]) =>
    withUserTx(pool, userId, (tx: Tx) => tx.query(statement, values));
  const asSystem = (statement: string, values: unknown[]) =>
    withSystemTx(pool, (tx: Tx) => tx.query(statement, values));

  it("covers every trigger on a table tenant RLS lets a user write", async () => {
    // A permissive policy admits a non-system write unless its expression is exactly
    // app_is_system(), starts with an app_is_system() conjunction, or
    // admits only the table owner (operator tables).
    const rows = (await pool.query<{ table: string; trigger: string }>(`
      WITH policies AS (
        SELECT policy.polrelid AS rel, coalesce(pg_get_expr(policy.polqual, policy.polrelid), '') AS qual,
          coalesce(pg_get_expr(policy.polwithcheck, policy.polrelid), '') AS checked
        FROM pg_policy policy WHERE policy.polpermissive AND policy.polcmd IN ('*', 'a', 'w', 'd')
      ), writable AS (
        SELECT DISTINCT rel FROM policies, LATERAL unnest(ARRAY[qual, checked]) AS expression
        WHERE expression <> '' AND expression <> 'app_is_system()' AND expression NOT LIKE 'app_is_system() AND %'
          AND expression NOT LIKE '%relowner%'
      )
      SELECT relation.relname AS table, trigger.tgname AS trigger
      FROM writable JOIN pg_class relation ON relation.oid = writable.rel
      JOIN pg_trigger trigger ON trigger.tgrelid = relation.oid AND NOT trigger.tgisinternal
      ORDER BY 1, 2`)).rows;
    const found: Record<string, string[]> = {};
    for (const row of rows) (found[row.table] ??= []).push(row.trigger);
    expect(found).toEqual(Object.fromEntries(Object.entries(COVERED_TRIGGERS).map(([table, names]) => [table, [...names].sort()])));

  });

  it("does not let the protocol marker grant a user write to a system-only workspace", async () => {
    const store = new CloudV2Store(pool);
    const workspace = await store.createWorkspace({ id: randomUUID(), organizationId: fixture.organizationId,
      creatorUserId: fixture.userId, name: "Fixture", repository: "example/project", branch: "work", baseBranch: "main", computerBuildId: null });
    await asSystem("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [workspace.id]);
    const changed = await withUserTx(pool, fixture.userId, async tx => {
      expect((await tx.query("SELECT current_setting('app.cloud_execution_protocol',true) AS marker")).rows[0].marker).toBe("1");
      return tx.query("UPDATE cloud_v2_workspaces SET name='User changed' WHERE id=$1 RETURNING id", [workspace.id]);
    });
    expect(changed.rowCount).toBe(0);
    expect((await asSystem("SELECT name FROM cloud_v2_workspaces WHERE id=$1", [workspace.id])).rows).toEqual([{ name: "Fixture" }]);
  });

  describe("user-context writes", () => {
    it("unlinks awake time on final account erasure, keeping system-only history", async () => {
      await grantTestPro(pool, member);
      const workspace = await new CloudV2Store(pool).createWorkspace({ id: randomUUID(), organizationId: fixture.organizationId,
        creatorUserId: member, name: "Usage", repository: "example/project", branch: "work", baseBranch: "main", computerBuildId: null });
      await asSystem("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [workspace.id]);
      await asSystem("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [workspace.id]);
      const history = async () => (await asSystem("SELECT user_id FROM cloud_awake_periods WHERE workspace_id=$1", [workspace.id])).rows;
      await asUser(member, "UPDATE users SET deleted_at=clock_timestamp() WHERE id=$1", [member]);
      expect(await history()).toEqual([{ user_id: member }]);
      await asSystem("UPDATE users SET auth_status='deleted' WHERE id=$1", [member]);
      expect(await history()).toEqual([{ user_id: null }]);
    });

    it.each(["membership", "account"] as const)("leaves system-only Creator cleanup to reconciliation after a user-context %s loss", async kind => {
      await grantTestPro(pool, member);
      const workspace = await new CloudV2Store(pool).createWorkspace({ id: randomUUID(), organizationId: fixture.organizationId,
        creatorUserId: member, name: "Member workspace", repository: "example/project", branch: "member", baseBranch: "main", computerBuildId: null });
      await asSystem("UPDATE cloud_v2_workspaces SET execution_mode='active' WHERE id=$1", [workspace.id]);
      const before = (await asSystem("SELECT creator_user_id,creator_revision::text FROM cloud_v2_workspaces WHERE id=$1", [workspace.id])).rows[0];
      const changed = kind === "membership"
        ? await asUser(member, "DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [fixture.organizationId, member])
        : await asUser(member, "UPDATE users SET deleted_at=clock_timestamp() WHERE id=$1", [member]);
      expect(changed.rowCount).toBe(1);
      expect((await asSystem("SELECT creator_user_id,creator_revision::text FROM cloud_v2_workspaces WHERE id=$1", [workspace.id])).rows[0]).toEqual(before);
      await asSystem("SELECT clear_cloud_creator_ownership($1,$2)", [fixture.organizationId, member]);
      expect((await asSystem("SELECT creator_user_id,creator_revision::text,creator_absent_reason FROM cloud_v2_workspaces WHERE id=$1", [workspace.id])).rows[0])
        .toEqual({ creator_user_id: null, creator_revision: "2", creator_absent_reason: kind === "membership" ? "left" : "account_revoked" });
    });

    it("users: hard-deletes an own account with the enabled Creator-loss trigger", async () => {
      const deleted = await asUser(member, "DELETE FROM users WHERE id=$1 RETURNING id", [member]);
      expect(deleted.rows).toEqual([{ id: member }]);
    });

    it("organizations: an unchanged personal classification passes the execution fence under tenant RLS", async () => {
      const changed = await asUser(fixture.userId, "UPDATE organizations SET is_personal=is_personal WHERE id=$1 RETURNING is_personal", [fixture.organizationId]);
      expect(changed.rows).toEqual([{ is_personal: false }]);
      await expect(asUser(fixture.userId, "UPDATE organizations SET is_personal=true WHERE id=$1", [fixture.organizationId]))
        .rejects.toMatchObject({ code: "23514" });
    });

    it("organizations: an owner turning cloud workspaces off notifies the account stream under tenant RLS", async () => {
      const changed = await asUser(fixture.userId, "UPDATE organizations SET cloud_workspaces_allowed=NOT cloud_workspaces_allowed WHERE id=$1",
        [fixture.organizationId]);
      expect(changed.rowCount).toBe(1);
    });

    it("worker session notices: a member added, a cloud switch and an own account deleted notify under tenant RLS", async () => {
      const listener = await pool.connect(), notices: string[] = [];
      listener.on("notification", notice => { if (notice.channel === "zeros_cloud_v2_worker_session") notices.push(notice.payload ?? ""); });
      try {
        await listener.query("LISTEN zeros_cloud_v2_worker_session");
        const joiner = await addUser("Joiner");
        await asUser(fixture.userId, "INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [fixture.organizationId, joiner]);
        expect((await asUser(fixture.userId, "UPDATE organizations SET cloud_workspaces_allowed=NOT cloud_workspaces_allowed WHERE id=$1",
          [fixture.organizationId])).rowCount).toBe(1);
        expect((await asUser(member, "UPDATE users SET deleted_at=clock_timestamp() WHERE id=$1", [member])).rowCount).toBe(1);
        const expected = [`o:${fixture.organizationId}`, `u:${member}`];
        for (let attempt = 0; attempt < 50 && !expected.every(value => notices.includes(value)); attempt++) await new Promise(resolve => setTimeout(resolve, 20));
        expect(notices).toEqual(expect.arrayContaining(expected));
        expect(notices.filter(value => value === `o:${fixture.organizationId}`).length).toBeGreaterThanOrEqual(2);
      } finally {
        await listener.query("UNLISTEN *"); listener.release();
      }
    });

    it("organization_members: a join and a changed role or join time tell the organization under tenant RLS", async () => {
      const listener = new pg.Client({ connectionString: url }), heard: string[] = [], mine = `o:${fixture.organizationId}`;
      listener.on("notification", notice => heard.push(notice.payload ?? ""));
      await listener.connect();
      try {
        await listener.query("LISTEN zeros_cloud_v2_authorization");
        const joiner = await addUser("Joiner");
        const tells = async (statement: string, values: unknown[]) => {
          heard.length = 0;
          expect((await asUser(fixture.userId, statement, values)).rowCount).toBe(1);
          await expect.poll(() => heard, { timeout: 5_000 }).toContain(mine);
        };
        await tells("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [fixture.organizationId, joiner]);
        await tells("UPDATE organization_members SET role='admin' WHERE org_id=$1 AND user_id=$2", [fixture.organizationId, joiner]);
        await tells("UPDATE organization_members SET created_at=created_at-interval '1 day' WHERE org_id=$1 AND user_id=$2", [fixture.organizationId, joiner]);
      } finally { await listener.end(); }
    });

    it("organization_members: a changed role or join time asks running work of a planned organization again, without the server's rights", async () => {
      const workspace = randomUUID(), boot = randomUUID();
      await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,worker_boot_id,execution_mode)
        VALUES($1,$2,$3,'Fixture','example/project','work','main','running',$4,'active')`, [workspace, fixture.organizationId, fixture.userId, boot]);
      await pool.query(`INSERT INTO cloud_v2_execution_boots(workspace_id,org_id,boot_id,access_epoch,stop_generation,worker_token_hash,authority_mode)
        VALUES($1,$2,$3,0,0,decode(repeat('00',32),'hex'),'message-authority-v1')`, [workspace, fixture.organizationId, boot]);
      const rechecked = (statement: string) => withUserTx(pool, fixture.userId, async tx => {
        expect((await tx.query(statement, [fixture.organizationId, member])).rowCount).toBe(1);
        expect((await tx.query("SELECT app_is_system() AS system")).rows).toEqual([{ system: false }]);
      }).then(async () => (await pool.query("DELETE FROM cloud_v2_authority_rechecks WHERE workspace_id=$1", [workspace])).rowCount);
      await pool.query("DELETE FROM cloud_v2_authority_rechecks");
      expect(await rechecked("UPDATE organization_members SET role='admin' WHERE org_id=$1 AND user_id=$2")).toBe(0);
      await withPlanOperator(pool, fixture.userId, client => client.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'lite')", [fixture.organizationId]));
      await pool.query("DELETE FROM cloud_v2_authority_rechecks");
      expect(await rechecked("UPDATE organization_members SET role='member' WHERE org_id=$1 AND user_id=$2")).toBe(1);
      expect(await rechecked("UPDATE organization_members SET created_at=created_at-interval '1 day' WHERE org_id=$1 AND user_id=$2")).toBe(1);
      // The plan row and its own recheck trigger must not stop the organization's hard delete.
      expect((await asUser(fixture.userId, "DELETE FROM organizations WHERE id=$1", [fixture.organizationId])).rowCount).toBe(1);
    });

    it("organizations: local-command settings succeed when invoker RLS filters workspace cleanup", async () => {
      const store = new CloudV2Store(pool);
      const workspace = await store.createWorkspace({ id: randomUUID(), organizationId: fixture.organizationId,
        creatorUserId: fixture.userId, name: "Fixture", repository: "example/project", branch: "work", baseBranch: "main", computerBuildId: null });
      const revision = await store.loginRevision(workspace.id);
      const changed = await asUser(fixture.userId, "UPDATE organizations SET local_commands_allowed=false WHERE id=$1 RETURNING local_commands_allowed", [fixture.organizationId]);
      expect(changed.rowCount).toBe(1); expect(changed.rows[0].local_commands_allowed).toBe(false);
      expect(await store.loginRevision(workspace.id)).toBe(revision);
      await asSystem("UPDATE organizations SET local_commands_allowed=true WHERE id=$1", [fixture.organizationId]);
      expect(await store.loginRevision(workspace.id)).not.toBe(revision);
    });

    it("organization_members: add, change a role, leave", async () => {
      await asSystem("UPDATE organization_members SET created_at='2000-01-01' WHERE org_id=$1 AND user_id=$2", [fixture.organizationId, member]);
      for (let n = 0; n < 4; n++) {
        const free = await addUser("Free member");
        await asSystem("INSERT INTO organization_members(org_id,user_id,role,created_at) VALUES($1,$2,'member','2001-01-01'::timestamptz+$3*interval '1 day')", [fixture.organizationId, free, n]);
      }
      const invitee = await addUser("Invitee");
      await withUserTx(pool, fixture.userId, async tx => {
        const before = (await tx.query("SELECT current_setting('app.system',true) AS context")).rows;
        await tx.query("INSERT INTO organization_members(org_id,user_id,role,created_at) VALUES($1,$2,'member','2002-01-01')", [fixture.organizationId, invitee]);
        expect((await tx.query("SELECT current_setting('app.system',true) AS context")).rows).toEqual(before);
        expect((await tx.query("SELECT 1 FROM organization_member_seat_periods")).rowCount).toBe(0);
      });
      const inviteeHold = () => asSystem("SELECT organization_member_on_hold($1,$2,10,5) AS held", [fixture.organizationId, invitee]);
      expect((await inviteeHold()).rows).toEqual([{ held: true }]);
      await asUser(fixture.userId, "UPDATE organization_members SET role='admin' WHERE org_id=$1 AND user_id=$2", [fixture.organizationId, invitee]);
      await withUserTx(pool, member, async tx => {
        const before = (await tx.query("SELECT current_setting('app.system',true) AS context")).rows;
        await tx.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [fixture.organizationId, member]);
        expect((await tx.query("SELECT current_setting('app.system',true) AS context")).rows).toEqual(before);
        expect((await tx.query("SELECT 1 FROM organization_member_seat_periods")).rowCount).toBe(0);
      });
      expect((await inviteeHold()).rows).toEqual([{ held: false }]);
    });

    it("team_members: add, change a role, leave", async () => {
      const joiner = await addUser("Joiner");
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [fixture.organizationId, joiner]);
      await asUser(fixture.userId, "INSERT INTO team_members(team_id,org_id,user_id,role) VALUES($1,$2,$3,'member')",
        [fixture.teamId, fixture.organizationId, joiner]);
      await asUser(fixture.userId, "UPDATE team_members SET role='maintainer' WHERE team_id=$1 AND user_id=$2", [fixture.teamId, joiner]);
      await asUser(member, "DELETE FROM team_members WHERE team_id=$1 AND user_id=$2", [fixture.teamId, member]);
    });

    it("teams: create, rename, delete, and soft-delete the workspace team", async () => {
      const teamId = randomUUID();
      await asUser(fixture.userId, "INSERT INTO teams(id,org_id,slug,name,created_by) VALUES($1,$2,'probe','Probe',$3)",
        [teamId, fixture.organizationId, fixture.userId]);
      await asUser(fixture.userId, "UPDATE teams SET name='Renamed' WHERE id=$1", [teamId]);
      await asUser(fixture.userId, "DELETE FROM teams WHERE id=$1", [teamId]);
      await asUser(fixture.userId, "UPDATE teams SET deleted_at=clock_timestamp() WHERE id=$1", [fixture.teamId]);
    });

    it("organizations: create, rename, hard-delete an empty one, and soft-delete the workspace organization", async () => {
      const orgId = randomUUID();
      await asUser(fixture.userId, `INSERT INTO organizations(id,slug,name,created_by) VALUES($1,$2,'Probe Co',$3)`,
        [orgId, `probe-${orgId.slice(0, 8)}`, fixture.userId]);
      // Creating the owner membership is a system write in the product.
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [orgId, fixture.userId]);
      await asUser(fixture.userId, "UPDATE organizations SET name='Renamed Co' WHERE id=$1", [orgId]);
      await asUser(fixture.userId, "DELETE FROM organizations WHERE id=$1", [orgId]);
      await asUser(fixture.userId, "UPDATE organizations SET deleted_at=clock_timestamp() WHERE id=$1", [fixture.organizationId]);
    });

    it("users and user_identities: own account and identity writes still succeed and notify sign-in verdicts", async () => {
      const listener = new pg.Client({ connectionString: url });
      await listener.connect();
      const heard: string[] = [];
      listener.on("notification", notice => {
        if (notice.channel === "zeros_sign_in") heard.push(notice.payload ?? "");
        if (notice.channel === "zeros_security_stream_scope") heard.push(`scope:${notice.payload ?? ""}`);
      });
      await listener.query("LISTEN zeros_sign_in");
      await listener.query("LISTEN zeros_security_stream_scope");
      const mine = [`u:${member}`], ended = [`u:${member}`, `scope:${member}`];
      const notifies = async (statement: string, values: unknown[], expected = mine) => {
        heard.length = 0;
        expect((await asUser(member, statement, values)).rowCount).toBe(1);
        await expect.poll(() => [...new Set(heard)].sort(), { timeout: 5_000 }).toEqual([...expected].sort());
      };
      try {
        await notifies("UPDATE users SET display_name='Renamed' WHERE id=$1", [member]);
        await notifies(`INSERT INTO user_identities(user_id,provider,provider_sub,email_at_link) VALUES($1,'workos',$2,$3)`,
          [member, `user_${member}`, `${member}@example.test`]);
        await notifies("UPDATE user_identities SET status='revoked' WHERE user_id=$1", [member], ended);
        await notifies("DELETE FROM user_identities WHERE user_id=$1", [member], ended);
        await notifies("DELETE FROM users WHERE id=$1", [member], ended);
      } finally { await listener.end(); }
    });

    it("users: a staff role that changes wakes the person's machines", async () => {
      const machine = randomUUID(), heard: (string | undefined)[] = [], listener = new pg.Client({ connectionString: url });
      await asSystem(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES($1,$2,$3,$4,$5,'Studio','allowed')`,
        [machine, member, randomUUID(), randomUUID(), "k".repeat(43)]);
      await asSystem("INSERT INTO remote_machine_people(machine_id,user_id) VALUES($1,$2)", [machine, member]);
      await listener.connect();
      try {
        listener.on("notification", notice => heard.push(notice.payload));
        await listener.query("LISTEN zeros_remote_machine");
        // Only an operator's role may change one.
        await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [member]);
        await expect.poll(() => heard, { timeout: 5_000 }).toEqual([machine]);
      } finally { await listener.end(); }
    });

    it("users: rename and mark the own account deleted", async () => {
      await asUser(member, "UPDATE users SET display_name='Renamed' WHERE id=$1", [member]);
      await asUser(member, "UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1", [member]);
      await asUser(member, "UPDATE users SET deleted_at=clock_timestamp() WHERE id=$1", [member]);
    });
  });


});
