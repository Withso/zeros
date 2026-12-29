import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { configureCloudPersonal, configureOrganizationPlans } from "../db-context.js";
import { withSystemTx } from "../db.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { withPlanOperator } from "../test-organization-plan.js";
import { baseSweepCandidates, CloudV2Computers } from "./computer.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("Cloud Computer sweep plans", () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const computers = new CloudV2Computers(pool, pool, undefined, undefined, { readyCopies: true });
  const candidates = () => `SELECT o.id, c.install_script ${baseSweepCandidates(pool).text}`;
  const probe = () => `SELECT ${computers.basesDue().text} AS due`;
  const scans = async (tx: pg.PoolClient) => (await tx.query<{ count: number }>(
    "SELECT (seq_scan + idx_scan)::int AS count FROM pg_stat_xact_user_tables WHERE relname='organization_plans'",
  )).rows[0]!.count;

  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    configureCloudPersonal(pool, true);
    configureOrganizationPlans(pool, true);
  });
  afterAll(() => pool.end());

  it.each([["candidate list", candidates], ["due probe", probe]])("bounds lookups in the %s with five assignments", async (_, statement) => {
    const actor = (await pool.query("INSERT INTO users(email) VALUES ('owner@example.test') RETURNING id")).rows[0].id;
    // Only the first organization has a source. Free excludes it, so the probe must search to the end.
    for (const [first, last] of [[1, 50], [51, 500]] as const) {
      await pool.query(`INSERT INTO organizations(slug,name,created_by,cloud_workspaces_allowed)
        SELECT 'team-'||i,'Team', $1,true FROM generate_series($2::int,$3::int) i`, [actor, first, last]);
      if (first === 1) await withPlanOperator(pool, actor, tx => tx.query(`
        INSERT INTO organization_plans(org_id,plan) SELECT id,'free' FROM organizations ORDER BY slug LIMIT 5;
        INSERT INTO cloud_projects(id,org_id,name,level,created_by)
          SELECT id,id,'Example','organization',created_by FROM organizations WHERE slug='team-1';
        INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id)
          SELECT id,0,'org/repo','1' FROM cloud_projects`));
      await pool.query("ANALYZE organizations, organization_plans");
      for (const enabled of [false, true]) {
        configureOrganizationPlans(pool, enabled);
        await withSystemTx(pool, async tx => {
          const before = await scans(tx);
          const { rows } = await tx.query(statement());
          const reads = await scans(tx) - before;
          if (statement === probe) expect(rows).toEqual([{ due: !enabled }]);
          else expect(rows).toHaveLength(enabled ? 0 : 1);
          if (enabled) {
            expect(reads).toBeGreaterThan(0);
            expect(reads).toBeLessThanOrEqual(6);
          } else expect(reads).toBe(0);
        });
      }
    }
  });

  async function seedMatrix() {
    const users = await pool.query(`
      INSERT INTO users(email)
      SELECT state||'-'||pro||'@example.test'
      FROM unnest(ARRAY['none','expired','future','free','lite']) state
      CROSS JOIN unnest(ARRAY['yes','no']) pro RETURNING id`);
    await pool.query(`
      INSERT INTO account_entitlements(user_id,plan,status,cloud_workspaces_allowed,source)
        SELECT id,'pro','active',true,'operator' FROM users WHERE email LIKE '%-yes@%';
      INSERT INTO organizations(slug,name,created_by,is_personal,cloud_workspaces_allowed)
        SELECT kind||'-'||split_part(email,'@',1),'Test',id,kind='personal',kind='shared'
        FROM users CROSS JOIN unnest(ARRAY['personal','shared','disabled']) kind;
      INSERT INTO organization_members(org_id,user_id,role) SELECT id,created_by,'owner' FROM organizations;
      INSERT INTO cloud_projects(id,org_id,name,level,created_by)
        SELECT id,id,'Example','organization',created_by FROM organizations;
      INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id)
        SELECT id,0,'org/repo','1' FROM cloud_projects`);
    await withPlanOperator(pool, users.rows[0].id, tx => tx.query(`
      INSERT INTO organization_plans(org_id,plan,valid_from,valid_until)
        SELECT id, CASE WHEN slug LIKE '%-free-%' THEN 'free' ELSE 'lite' END::organization_plan_id,
          CASE WHEN slug LIKE '%-future-%' THEN now()+interval '1 day' ELSE now()-interval '2 days' END,
          CASE WHEN slug LIKE '%-expired-%' THEN now()-interval '1 day' END
        FROM organizations WHERE slug NOT LIKE '%-none-%'`));
  }

  it("matches the previous rule and the single-organization caller in the same snapshot", async () => {
    await seedMatrix();
    for (const personal of [false, true]) for (const plans of [false, true]) {
      configureCloudPersonal(pool, personal);
      configureOrganizationPlans(pool, plans);
      await withSystemTx(pool, async tx => {
        const { rows } = await tx.query(`
          WITH candidates AS (${candidates()})
          SELECT o.slug, cloud_organization_enabled(o) AS single, c.id IS NOT NULL AS sweep,
            CASE WHEN o.is_personal
              THEN $1 AND coalesce((organization_plan_rules(o.id)->>'cloud')::boolean, account_pro_active(o.created_by))
              ELSE o.cloud_workspaces_allowed AND coalesce((organization_plan_rules(o.id)->>'cloud')::boolean, true)
            END AS previous
          FROM organizations o LEFT JOIN candidates c ON c.id=o.id`, [personal]);
        expect(rows).toHaveLength(30);
        for (const { slug, single, sweep, previous } of rows) {
          expect([single, sweep], slug).toEqual([previous, previous]);
        }
      });
    }
  });

  it("rejects an incomplete plan catalogue for an active plan", async () => {
    await seedMatrix();
    for (const statement of [candidates, probe, () => "SELECT cloud_organization_enabled(o) FROM organizations o"]) {
      await expect(withSystemTx(pool, async tx => {
        await tx.query("SET LOCAL app.organization_plans='{}'");
        await tx.query(statement());
      })).rejects.toThrow("Incomplete organization plan settings");
    }
  });
});
