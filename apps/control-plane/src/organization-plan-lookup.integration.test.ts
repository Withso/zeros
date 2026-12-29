import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CloudV2Computers } from "./cloud/computer.js";
import { CloudV2ReadyCopies } from "./cloud/ready-copies.js";
import { CLOUD_V2_LIVE_ACCESS } from "./cloud/workspace-access.js";
import { configureCloudPersonal, configureOrganizationPlans } from "./db-context.js";
import { withSystemTx } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database("organization plan lookups", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await resetMigratedTestDatabase(pool);
    configureOrganizationPlans(pool, true);
    configureCloudPersonal(pool, true);
    // Both the number of candidate rows and the planner statistics affect
    // whether PostgreSQL checks access before or after the join.
    await pool.query(`
      INSERT INTO users(email) SELECT n||'@example.test' FROM generate_series(1,30) n;
      INSERT INTO organizations(slug,name,created_by,is_personal,cloud_workspaces_allowed)
        SELECT 'personal-'||id,'Personal',id,true,false FROM users;
      INSERT INTO organizations(slug,name,created_by,cloud_workspaces_allowed)
        SELECT 'team-'||n,'Team',id,true FROM (SELECT id,row_number() OVER (ORDER BY id) n FROM users LIMIT 10) t;
      INSERT INTO organization_members(org_id,user_id,role) SELECT id,created_by,'owner' FROM organizations;
      INSERT INTO organization_members(org_id,user_id,role)
        SELECT o.id,u.id,'member' FROM organizations o CROSS JOIN users u
        WHERE o.slug='team-2' AND u.id<>o.created_by LIMIT 10;
      INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
        SELECT gen_random_uuid(),id,created_by,'test-'||n,'org/project','topic-'||n,'main','stopped'
        FROM organizations CROSS JOIN generate_series(1,200) n WHERE slug='team-1';
      INSERT INTO cloud_v2_computer_builds(id,org_id,version,recipe,state,base_only,
        created_by,source_targets,source_policy_version,runtime_sha256,reason,finished_at,snapshot_id)
        SELECT gen_random_uuid(),id,n,'{}',CASE WHEN n>690 THEN 'failed' ELSE 'succeeded' END,true,
          created_by,'[]',3,repeat('b',64),'manual',now(),CASE WHEN n<=5 THEN 'snapshot-'||n END
        FROM generate_series(1,700) n JOIN organizations ON slug='team-'||(1+n%10);
      INSERT INTO cloud_v2_computers(org_id,active_build_id,snapshot_name)
        SELECT org_id,id,id::text FROM cloud_v2_computer_builds WHERE version<=10;
      INSERT INTO cloud_projects(id,org_id,name,level,created_by)
        SELECT gen_random_uuid(),id,'project','organization',created_by FROM organizations WHERE NOT is_personal;
      INSERT INTO cloud_v2_ready_copies(id,org_id,project_id,generation,state,idempotency_key,machine_id,stopped_at,last_forked_at)
        SELECT gen_random_uuid(),p.org_id,p.id,n,CASE WHEN n<=130 THEN 'retired' WHEN n<=140 THEN 'failed' ELSE 'ready' END,
          'key-'||n,CASE WHEN n>140 THEN 'machine-'||n END,now(),now()
        FROM generate_series(1,150) n JOIN organizations o ON o.slug='team-'||(1+n%10)
        JOIN cloud_projects p ON p.org_id=o.id;
      ANALYZE cloud_v2_ready_copies, users, organizations, organization_members, cloud_v2_workspaces, organization_plans,
        cloud_projects, cloud_project_repositories, cloud_v2_computers, cloud_v2_computer_builds`);
  });
  afterAll(() => pool.end());

  // Take a delta on one connection. A hash join can check every organization
  // and membership even when the caller asked about just one workspace.
  const scans = async (tx: pg.PoolClient) => (await tx.query<{ n: number }>(
    "SELECT (seq_scan + idx_scan)::int AS n FROM pg_stat_xact_user_tables WHERE relname='organization_plans'",
  )).rows[0]!.n;

  it("keeps one query plan for the primary-key lookup across different organizations", async () => {
    const { rows } = await pool.query(`SELECT proconfig FROM pg_proc
      WHERE oid = 'public.organization_plan_at(uuid,timestamptz)'::regprocedure`);
    expect(rows[0].proconfig).toContain("plan_cache_mode=force_generic_plan");
  });

  it("checks the workspace's own organization and creator for live access", async () => {
    const id = (await pool.query("SELECT id FROM cloud_v2_workspaces LIMIT 1")).rows[0].id;
    await withSystemTx(pool, async tx => {
      const before = await scans(tx);
      expect((await tx.query(`SELECT 1 FROM cloud_v2_workspaces w WHERE w.id=$1 AND ${CLOUD_V2_LIVE_ACCESS}`, [id])).rowCount).toBe(1);
      const reads = await scans(tx) - before;
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(4);
    });
  });

  it("bounds plan reads in the sweep probe for computers, bases and ready copies", async () => {
    const copies = new CloudV2ReadyCopies(pool);
    const computers = new CloudV2Computers(pool, pool, undefined, undefined, { readyCopies: true });
    const check = async (cleanup: boolean) => withSystemTx(pool, async tx => {
      const before = await scans(tx);
      const result = await tx.query(`SELECT ${computers.due("b".repeat(64)).text} AS builds,
        ${computers.basesDue().text} AS bases, ${copies.due(new Date()).text} AS copies`);
      expect(result.rows).toEqual([{ builds: cleanup, bases: false, copies: false }]);
      const reads = await scans(tx) - before;
      expect(reads).toBeGreaterThan(0);
      // Pending cleanup short-circuits the retry join, which otherwise scans all 40 organizations.
      expect(reads).toBeLessThanOrEqual(cleanup ? 30 : 30 + 40);
    });
    await check(false);
    await pool.query("UPDATE cloud_v2_computer_builds SET snapshot_id='unused' WHERE version=11");
    await check(true);
  });
});
