import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { describe, it, expect } from "vitest";
import { createMigrationPool, createPool, withSystemTx, withUserTx } from "./db.js";
import { planMigrations, runMigrations, verifyMigrations } from "./migrate.js";
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("stable migration owner with rotating NOINHERIT logins", () => {
  it("plans without DDL and preserves every object owner across login rotation", async () => {
    const url = process.env.TEST_DATABASE_URL!;
    const admin = new pg.Pool({ connectionString: url, max: 1 });
    const suffix = randomBytes(6).toString("hex"),
      owner = "owner_" + suffix,
      first = "migrator_a_" + suffix,
      second = "migrator_b_" + suffix;
    const roles = [first, second, owner];
    const passwords = new Map([
      [first, randomBytes(24).toString("hex")],
      [second, randomBytes(24).toString("hex")],
    ]);
    const pools: pg.Pool[] = [];
    try {
      await admin.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
      const emptyPlan = await planMigrations(admin);
      expect(emptyPlan.pendingMigrations.length).toBeGreaterThan(0);
      expect(emptyPlan.controlledApprovals).toHaveLength(22);
      expect(emptyPlan.controlledApprovals).toContain("0182_retire_legacy_cloud.sql");
      expect(emptyPlan.controlledApprovals).toContain("0200_retire_legacy_cloud_11.sql");
      expect(emptyPlan.controlledApprovals).toContain("0217_drop_auth0_tables.sql");
      expect(
        (
          await admin.query(
            "SELECT to_regclass('public.schema_migrations') AS ledger",
          )
        ).rows[0].ledger,
      ).toBeNull();
      await admin.query(`CREATE ROLE ${owner} NOLOGIN NOINHERIT NOBYPASSRLS`);
      await admin.query(
        `CREATE ROLE ${first} LOGIN NOINHERIT NOBYPASSRLS PASSWORD '${passwords.get(first)}';CREATE ROLE ${second} LOGIN NOINHERIT NOBYPASSRLS PASSWORD '${passwords.get(second)}'; GRANT ${owner} TO ${first},${second}`,
      );
      await admin.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zeros_app') THEN CREATE ROLE zeros_app NOLOGIN NOBYPASSRLS; END IF; END $$; GRANT zeros_app TO ${owner} WITH ADMIN OPTION`,
      );
      await admin.query(`ALTER SCHEMA public OWNER TO ${owner}`);
      const databaseName = (
        await admin.query("SELECT current_database() AS name")
      ).rows[0].name as string;
      await admin.query(
        `GRANT CREATE ON DATABASE "${databaseName.replaceAll('"', '""')}" TO ${owner}`,
      );
      const routed = (login: string) => {
        const result = new URL(url);
        result.username = login;
        result.password = passwords.get(login)!;
        return result.toString();
      };
      const raw = createPool(routed(first), { maxConnections: 1 });
      pools.push(raw);
      await expect(
        raw.query("CREATE TABLE public.forbidden_owner_drift (id integer)"),
      ).rejects.toMatchObject({ code: "42501" });
      const initial = createMigrationPool(routed(first), {
        role: owner,
        maxConnections: 1,
      });
      pools.push(initial);
      await runMigrations(initial, {
        env: {
          NODE_ENV: "production",
          CONTROL_PLANE_MIGRATION_APPROVALS:
            emptyPlan.controlledApprovals.join(","),
        },
      });
      const rotated = createMigrationPool(routed(second), {
        role: owner,
        maxConnections: 1,
      });
      pools.push(rotated);
      expect(
        (
          await rotated.query(
            "SELECT current_user AS principal,session_user AS login",
          )
        ).rows[0],
      ).toEqual({ principal: owner, login: second });
      await expect(runMigrations(rotated)).resolves.toEqual([]);
      await rotated.query(
        "CREATE TABLE qualification_owner_probe(id integer PRIMARY KEY)",
      );
      const wrong = (
        await admin.query(
          "SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','S') AND pg_get_userbyid(relowner)<>$1",
          [owner],
        )
      ).rows;
      expect(wrong).toEqual([]);
      await verifyMigrations(rotated);
      expect(await planMigrations(rotated)).toEqual({
        pendingMigrations: [],
        controlledApprovals: [],
      });
      expect(
        (
          await admin.query(
            "SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid=$1::regclass",
            ["qualification_owner_probe"],
          )
        ).rows[0].owner,
      ).toBe(owner);
      const planGrants = await rotated.query(`SELECT table_name, grantee, privilege_type
        FROM information_schema.role_table_grants
        WHERE table_schema='public' AND table_name IN ('organization_plans','organization_plan_changes')
          AND grantee IN ('PUBLIC','zeros_app')`);
      expect(planGrants.rows).toEqual([{ table_name: "organization_plans", grantee: "zeros_app", privilege_type: "SELECT" }]);
      const cacheTables = ["cloud_v2_history_cache", "cloud_v2_history_changes", "cloud_v2_prompt_cache"];
      await withSystemTx(rotated, async tx => {
        for (const table of cacheTables) {
          expect((await tx.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
        }
      });
      const cacheGrants = (await rotated.query(`SELECT table_name,grantee,privilege_type
        FROM information_schema.role_table_grants
        WHERE table_schema='public' AND table_name=ANY($1::text[]) AND grantee IN ('PUBLIC','zeros_app')
        ORDER BY table_name,grantee,privilege_type`, [cacheTables])).rows;
      expect(cacheGrants).toEqual(cacheTables.map(table_name => ({ table_name, grantee: "zeros_app", privilege_type: "SELECT" })));
      await withSystemTx(rotated, async tx => {
        for (const table of cacheTables) {
          for (const statement of [`INSERT INTO ${table} DEFAULT VALUES`, `UPDATE ${table} SET revision=revision WHERE false`, `DELETE FROM ${table} WHERE false`]) {
            await tx.query("SAVEPOINT cache_write");
            await expect(tx.query(statement)).rejects.toMatchObject({ code: "42501" });
            await tx.query("ROLLBACK TO SAVEPOINT cache_write; RELEASE SAVEPOINT cache_write");
          }
        }
      });
      // Other suites own the tables as a superuser, whom row security never stops. Counting has to work for this owner too.
      const person = randomUUID(), org = randomUUID(), workspace = randomUUID();
      const PERIODS = "SELECT user_id,end_reason FROM cloud_awake_periods";
      const USES = "SELECT first_message_at IS NOT NULL AS message,first_person_activity_at IS NOT NULL AS activity FROM cloud_first_uses";
      const counted = () => withSystemTx(rotated, async tx => ({ periods: (await tx.query(PERIODS)).rows, uses: (await tx.query(USES)).rows }));
      const send = `INSERT INTO cloud_v2_prompt_outbox
        (workspace_id,chat_id,user_message_id,creator_user_id,sequence,epoch,access_epoch,payload_hash,payload_bytes,receipt)
        VALUES($1,'chat','first',$2,1,0,0,repeat('a',64),0,'{}')`;
      await withSystemTx(rotated, async tx => {
        await tx.query("INSERT INTO users(id,email) VALUES($1,'owner@example.test')", [person]);
        await tx.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,'counted','Counted',$2)", [org, person]);
        await tx.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, person]);
        await tx.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
          VALUES($1,$2,$3,'Counted','demo/project','topic','main','running')`, [workspace, org, person]);
        await tx.query("INSERT INTO cloud_v2_prompt_chats(workspace_id,chat_id) VALUES($1,'chat')", [workspace]);
      });
      // The first message's trigger reads the workspace and relies on this refusal: only the system context inserts one.
      await expect(withUserTx(rotated, person, tx => tx.query(send, [workspace, person]))).rejects.toMatchObject({ code: "42501" });
      await withSystemTx(rotated, async tx => {
        await tx.query(send, [workspace, person]);
        await tx.query("UPDATE cloud_v2_workspaces SET machine_person_activity_at=now() WHERE id=$1", [workspace]);
      });
      expect(await counted()).toEqual({ periods: [{ user_id: person, end_reason: null }], uses: [{ message: true, activity: true }] });

      // The migration itself, on a database that already has a running workspace and a message.
      const upgrade = await rotated.connect();
      try {
        await upgrade.query(`BEGIN; DROP TABLE cloud_awake_periods,cloud_first_uses;
          DROP FUNCTION record_cloud_awake_edge(),record_cloud_first_message(),record_cloud_first_person_activity(),
            erase_cloud_awake_person(),erase_cloud_awake_organization() CASCADE;
          DROP FUNCTION cloud_awake_recovered_start,cloud_awake_recovered_stop`);
        await upgrade.query(readFileSync(new URL("../migrations/0385_cloud_awake_periods.sql", import.meta.url), "utf8"));
        expect((await upgrade.query("SELECT app_is_system() AS system")).rows).toEqual([{ system: false }]);
        expect((await upgrade.query(PERIODS)).rows).toEqual([{ user_id: person, end_reason: null }]);
        expect((await upgrade.query(USES)).rows).toEqual([{ message: true, activity: false }]);
      } finally { await upgrade.query("ROLLBACK"); upgrade.release(); }

      await withSystemTx(rotated, tx => tx.query("UPDATE cloud_v2_workspaces SET state='stopping' WHERE id=$1", [workspace]));
      expect((await counted()).periods).toEqual([{ user_id: person, end_reason: "stopping" }]);
      const saved = randomUUID();
      await withSystemTx(rotated, async tx => {
        await tx.query("SAVEPOINT erased; UPDATE users SET auth_status='deleted',deleted_at=now()");
        expect((await tx.query(PERIODS)).rows).toEqual([{ user_id: null, end_reason: "stopping" }]);
        await tx.query("ROLLBACK TO SAVEPOINT erased");
        await tx.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [workspace]);
        expect((await tx.query("SELECT app_is_system() AS system")).rows).toEqual([{ system: true }]);
        // The person's organization deletion below cascades to this workspace under forced row security.
        await tx.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
          VALUES($1,$2,$3,'Saved','demo/project','saved','main','stopped')`, [saved, org, person]);
        await tx.query(`INSERT INTO cloud_v2_small_backups(workspace_id,state,boat_sandbox_id,stop_generation,access_epoch,attempt_id,
            upload_until,made_at,expires_at,confirmed_at,key_version,sealed_key,nonce,auth_tag,ciphertext_sha256,ciphertext_bytes,list_bytes)
          SELECT $1,slot,'bx_fixture',1,0,gen_random_uuid(),now()+interval '1 minute',now(),now()+interval '14 days',
            now(),1,sha256('fixture'),substr(sha256('fixture'),1,12),substr(sha256('fixture'),1,16),sha256('fixture'),200,80
          FROM unnest(ARRAY['latest','older']) slot`, [saved]);
      });
      // Membership policies recurse for an owner without BYPASSRLS, so only their lookup moves to the superuser here.
      await admin.query("ALTER FUNCTION app_user_org_ids() OWNER TO CURRENT_USER");
      await withUserTx(rotated, person, async tx => {
        expect((await tx.query("SELECT app_is_system() AS system")).rows).toEqual([{ system: false }]);
        expect((await tx.query("DELETE FROM organizations WHERE id=$1", [org])).rowCount).toBe(1);
        // Erasing the usage must not leave the person's transaction with the server's rights.
        expect((await tx.query("SELECT app_is_system() AS system")).rows).toEqual([{ system: false }]);
        expect((await tx.query("SELECT 1 FROM cloud_v2_small_backups")).rows).toEqual([]);
      });
      await withSystemTx(rotated, async tx => {
        const retired = await tx.query("SELECT state,sealed_key IS NULL AS erased FROM cloud_v2_small_backups WHERE workspace_id=$1", [saved]);
        expect(retired.rows).toEqual(Array(2).fill({ state: "retired", erased: true }));
      });
      expect(await counted()).toEqual({ periods: [], uses: [] });
    } finally {
      for (const pool of pools) await pool.end();
      try {
        await admin.query("DROP SCHEMA public CASCADE;CREATE SCHEMA public");
        for (const role of roles) {
          if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role])).rowCount) continue;
          await admin.query(`DROP OWNED BY ${role}`);
          await admin.query(`DROP ROLE ${role}`);
        }
      } finally { await admin.end(); }
    }
  }, 60000);
});
