import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sealPortToken } from "../worker-port-token.js";
import { executionFixture, type ExecutionFixture } from "./test-fixture.js";

/** AFTER UPDATE triggers on a table with a BEFORE UPDATE trigger that rewrites columns, other than the fences 0299 made
 * plain, and why each is safe with a column list. A new one must be added here with its reason, or made plain. */
const SAFE_COLUMN_LISTS: Record<string, string> = {
  "cloud_v2_chats.cloud_v2_notification_chat_erasure": "deleted_at; the BEFORE trigger rewrites only history digest columns",
  "cloud_v2_chats.cloud_v2_prompts_chat_erasure": "deleted_at; the BEFORE trigger rewrites only history digest columns",
  "cloud_v2_chats.local_command_mirror_erasure": "deleted_at; the BEFORE trigger rewrites only history digest columns",
  "cloud_v2_computer_builds.zz_cloud_v2_lifecycle_builds": "no BEFORE trigger on builds assigns a column",
  "cloud_v2_connected_macs.execution_sync_connection": "the BEFORE trigger rewrites only sync_wanted",
  "cloud_v2_execution_contexts.execution_context_revoked": "the state rewrite needs an UPDATE naming user_id, which it watches",
  "cloud_v2_execution_contexts.zz_cloud_v2_authorization": "sender_ended_at; no BEFORE trigger assigns it",
  "cloud_v2_execution_contexts.zz_cloud_v2_execution_due_sooner": "expires_at; no BEFORE trigger assigns it, and a state rewrite only ends hints",
  "cloud_v2_prompt_outbox.cloud_v2_small_backup_prompt": "wake_after_stop is untouched by the legacy authority rewrite",
  "cloud_v2_prompt_outbox.zz_cloud_v2_chat_live_update": "the BEFORE trigger rewrites only the legacy authority basis",
  "cloud_v2_prompt_outbox.zz_cloud_v2_lifecycle_prompt_wake": "the BEFORE trigger rewrites only the legacy authority basis",
  "cloud_v2_workspaces.catalog_workspace_project": "project_id; no BEFORE trigger assigns it",
  "cloud_v2_workspaces.cloud_v2_first_repository": "repository and setup columns; no BEFORE trigger assigns them",
  "cloud_v2_workspaces.cloud_v2_small_backup_restart": "no BEFORE trigger assigns restart_stop_generation",
  "cloud_v2_workspaces.cloud_v2_small_backups_on_deletion": "only deleting and deleted retire keys, and the recovery guard can only rewrite state to failed",
  "cloud_v2_workspaces.zz_cloud_v2_authorization": "source, API and acting columns; no BEFORE trigger assigns them",
  "cloud_v2_workspaces.zz_cloud_v2_authorization_access": "org_id and private_owner_user_id; no BEFORE trigger assigns them",
  "cloud_v2_workspaces.zz_cloud_v2_authorization_standing": "the recovery guard only rewrites state to failed, which its WHEN excludes",
  "cloud_v2_workspaces.zz_cloud_v2_lifecycle_state": "the recovery guard only rewrites state to failed, which its WHEN excludes",
  "organizations.execution_organization_personal": "no BEFORE trigger on organizations assigns a column",
  "organizations.execution_organization_update": "no BEFORE trigger on organizations assigns a column",
  "organizations.local_command_setting_changed": "no BEFORE trigger on organizations assigns a column",
  "organizations.zz_cloud_v2_authorization": "no BEFORE trigger on organizations assigns a column",
  "security_notification_outbox.account_security_mail_deadline_changed": "no BEFORE trigger on the outbox assigns a column",
  "users.a0_staff_pro_benefit_sync": "staff_role; account_staff_revision rewrites only auth_revision",
  "users.cloud_awake_person_erased": "auth_status and deleted_at; account_staff_revision rewrites only auth_revision",
  "users.cloud_creator_account_loss": "account_staff_revision rewrites only auth_revision, which it does not watch",
  "users.remote_machine_person_staff_role_changed": "staff_role; account_staff_revision rewrites only auth_revision",
  "users.sign_in_verdict_account": "the auth_revision rewrite needs an UPDATE naming staff_role, which it watches",
  "users.zz_cloud_v2_authorization_account": "account_staff_revision rewrites only auth_revision, which it does not watch",
  "workos_organization_links.account_organization_provisioned": "no BEFORE trigger on the links assigns a column",
};
const PLAIN = ["cloud_v2_workspaces.execution_workspace_fence", "cloud_v2_workspaces.local_command_workspace_fence",
  "cloud_v2_workspaces.cloud_v2_prompts_authority", "users.execution_user_fence", "cloud_v2_execution_contexts.authority_event_revoked"];

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("fences see columns a BEFORE trigger rewrites", () => {
  let pool: pg.Pool, f: ExecutionFixture, contextId: string;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 5000 }); });
  beforeEach(async () => {
    f = await executionFixture(pool); await f.login(); await f.activate();
    expect((await f.hello()).status).toBe(200); await f.cp.loginChanges.stop();
    contextId = (await f.dispatch()).lease.contextId;
    expect(await contextState()).toBe("active");
  });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());
  const contextState = async () => (await pool.query<{ state: string }>("SELECT state FROM cloud_v2_execution_contexts WHERE id=$1", [contextId])).rows[0]?.state;

  it("ends the active context when the recovery guard fails the workspace on an UPDATE that names only attempts", async () => {
    const port = sealPortToken("synthetic-port-token-0001", f.workspace.id, f.keys);
    // A sealed attempt whose deadline has passed: the guard (0250) turns the next guarded UPDATE into state='failed'.
    await pool.query(`WITH attempt AS (INSERT INTO cloud_v2_recovery_attempts(id,workspace_id,org_id,phase,source_sandbox_id,source_boot_id,
        source_token_hash,source_runtime_sha256,source_route_url,source_port_token,access_epoch,stop_generation,initiator_user_id,
        execution_intent_id,authority,worker_generation,sealed_at,created_at,deadline_at)
      SELECT $2,w.id,w.org_id,'sealed','bx_fixture1234',w.worker_boot_id,w.worker_token_hash,repeat('a',64),'https://fixture.example.test',
        $3::jsonb,w.access_epoch,w.stop_generation,w.execution_initiator_user_id,w.execution_intent_id,'{}'::jsonb,1,
        clock_timestamp()-interval '30 minutes',clock_timestamp()-interval '1 hour',clock_timestamp()-interval '1 second'
      FROM cloud_v2_workspaces w WHERE w.id=$1 RETURNING id)
      UPDATE cloud_v2_workspaces SET recovery_attempt_id=(SELECT id FROM attempt) WHERE id=$1`, [f.workspace.id, randomUUID(), JSON.stringify(port)]);
    expect(await contextState()).toBe("active");
    const updated = await pool.query<{ state: string }>("UPDATE cloud_v2_workspaces SET attempts=attempts+1 WHERE id=$1 RETURNING state", [f.workspace.id]);
    expect(updated.rows).toEqual([{ state: "failed" }]);
    expect(await contextState()).toBe("revoked");
  });

  it("ends the account's contexts when a staff role change bumps its revision", async () => {
    await pool.query("UPDATE users SET staff_role='support_admin' WHERE id=$1", [f.creator.id]);
    expect(await contextState()).toBe("revoked");
  });

  it("records an authority event when clearing a context's person revokes it", async () => {
    await pool.query("UPDATE cloud_v2_execution_boots SET authority_mode='message-authority-v1' WHERE workspace_id=$1", [f.workspace.id]);
    const events = async () => Number((await pool.query("SELECT count(*) FROM cloud_v2_authority_events WHERE workspace_id=$1", [f.workspace.id])).rows[0].count);
    const before = await events();
    await pool.query("UPDATE cloud_v2_execution_contexts SET user_id=NULL WHERE id=$1", [contextId]);
    expect(await contextState()).toBe("revoked");
    expect(await events()).toBe(before + 1);
  });

  // Made plain, each workspace fence still fires wherever its column list did: an UPDATE naming state on a workspace that
  // is already stopped sweeps a local command or active context left behind since the stop.
  const stopped = () => pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [f.workspace.id]);

  it("cancels a pending local command on an UPDATE naming an unchanged stopped state", async () => {
    await stopped();
    const requestId = randomUUID(), phase = async () => (await pool.query<{ phase: string; outcome: string | null }>(
      "SELECT phase,outcome FROM local_command_requests WHERE request_id=$1", [requestId])).rows[0];
    await pool.query(`INSERT INTO local_command_requests(workspace_id,request_id,chat_id,sender_user_id,target_device_id,target_registration_id,
        target_instance_id,message_sequence,chat_epoch,binding_generation,access_epoch,stop_generation,worker_boot_id,execution_id,input_hash,
        phase,timeout_ms,delivery_deadline,approval_deadline)
      SELECT w.id,$2,'chat',$3,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),1,1,1,w.access_epoch,w.stop_generation,
        coalesce(w.worker_boot_id,gen_random_uuid()),'execution',$4,'pending',60000,now()+interval '1 minute',now()+interval '2 minutes'
      FROM cloud_v2_workspaces w WHERE w.id=$1`,
    [f.workspace.id, requestId, f.creator.id, Buffer.alloc(32)]);
    expect(await phase()).toEqual({ phase: "pending", outcome: null });
    await stopped();
    expect(await phase()).toEqual({ phase: "terminal", outcome: "cancelled" });
  });

  it("revokes a stray active context on an UPDATE naming an unchanged stopped state", async () => {
    await stopped();
    expect(await contextState()).toBe("revoked");
    await pool.query("UPDATE cloud_v2_execution_contexts SET state='active',reason=NULL,revoked_at=NULL WHERE id=$1", [contextId]);
    expect(await contextState()).toBe("active");
    await stopped();
    expect(await contextState()).toBe("revoked");
  });

  it("leaves no AFTER UPDATE column list unreviewed on a table whose BEFORE triggers rewrite columns", async () => {
    const rows = (await pool.query<{ name: string; columns: number; after: boolean; row: boolean }>(
      `SELECT c.relname || '.' || t.tgname AS name, cardinality(t.tgattr::int2[]) AS columns, (t.tgtype & 2) = 0 AS after, (t.tgtype & 1) = 1 AS row
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace AND (t.tgtype & 2) = 0 AND (t.tgtype & 16) <> 0
         AND EXISTS (SELECT 1 FROM pg_trigger b WHERE b.tgrelid = t.tgrelid AND NOT b.tgisinternal AND (b.tgtype & 2) <> 0
           AND (b.tgtype & 16) <> 0 AND (b.tgtype & 1) = 1)`)).rows;
    for (const name of PLAIN) expect(rows.find(row => row.name === name), name).toMatchObject({ columns: 0, after: true, row: true });
    expect(rows.filter(row => row.columns > 0 && !(row.name in SAFE_COLUMN_LISTS)).map(row => row.name).sort()).toEqual([]);
  });
});
