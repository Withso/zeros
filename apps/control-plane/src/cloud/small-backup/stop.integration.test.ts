import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystemTx } from "../../db.js";
import { resetMigratedTestDatabase } from "../../test-database.js";
import { grantTestPro } from "../../test-pro.js";
import { scheduleCloudDeletion } from "../deletion.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("small saves on the stopping machine", () => {
  let pool: pg.Pool;
  const id = randomUUID(), org = randomUUID(), user = randomUUID(), boot = randomUUID();
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email,display_name) VALUES ($1,$2,'Fixture')", [user, user + "@example.test"]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1,$2,'Fixture',$3,false,true)", [org, "org-" + org, user]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,
        boat_sandbox_id,worker_boot_id,worker_runtime_boot_id,worker_runtime_sha256,worker_token_hash,stop_generation,machine_person_activity_at)
      VALUES($1,$2,$3,'Fixture','fixture/app','topic','main','stopping','bx_fixture',$4,$4,repeat('a',64),sha256('fixture'),3,now())`, [id, org, user, boot]);
  });
  const read = async () => (await pool.query(`SELECT state,id,upload_until,retired_at, sealed_key IS NOT NULL AS keyed
    FROM cloud_v2_small_backups ORDER BY id`)).rows;
  async function seed() {
    await pool.query(`INSERT INTO cloud_v2_small_backups(workspace_id,state,boat_sandbox_id,stop_generation,access_epoch,attempt_id,
        upload_until,made_at,expires_at,confirmed_at,key_version,sealed_key,nonce,auth_tag,ciphertext_sha256,ciphertext_bytes,list_bytes)
      SELECT $1,slot,'bx_fixture',2,0,gen_random_uuid(),now(),now()-interval '20 days',now()-interval '6 days',
        now(),1,sha256('fixture'),substr(sha256('fixture'),1,12),substr(sha256('fixture'),1,16),sha256('fixture'),200,80
        FROM unnest(ARRAY['latest','older']) slot`, [id]);
    await pool.query(`INSERT INTO cloud_v2_small_backups(workspace_id,state,boat_sandbox_id,stop_generation,access_epoch,attempt_id,
        upload_until,made_at,expires_at) VALUES ($1,'pending','bx_fixture',3,0,gen_random_uuid(),now()+interval '1 minute',now(),now())`, [id]);
  }
  it.each(["workspace", "account", "organization", "old server purge"])("retires both keys and the pending intent on %s deletion", async scope => {
    await seed();
    const before = await read();
    if (scope === "old server purge") await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [id]);
    else if (scope === "workspace") await pool.query("UPDATE cloud_v2_workspaces SET state='deleting' WHERE id=$1", [id]);
    else await withSystemTx(pool, tx => scheduleCloudDeletion(tx, scope === "account" ? { userId: user } : { organizationId: org }));
    expect(await read()).toEqual(before.map(row => ({ ...row, state: "retired", keyed: false, retired_at: expect.any(Date) })));
  });

  it("keeps expired keys through an ordinary stop and hides the slots from a user session", async () => {
    await seed();
    await pool.query("UPDATE cloud_v2_workspaces SET state='stopped' WHERE id=$1", [id]);
    expect((await read()).filter(row => row.keyed)).toHaveLength(2);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE zeros_app");
      expect((await client.query("SELECT 1 FROM cloud_v2_small_backups")).rows).toEqual([]);
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
});
