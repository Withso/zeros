// Run locally from apps/control-plane with the server's DATABASE_URL and its
// Personal Cloud, team ownership and ORGANIZATION_PLANS_ENABLED settings.
// The comparison always simulates plans on. The switch describes the current environment.
// node --import tsx src/compare-staff-pro.ts [--internal UUID]... [--details new-local-file]
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type pg from "pg";
import { CANONICAL_UUID, readCloudTeamOwnership, readOrganizationPlans } from "./db-context.js";
import { createPool, withSystemTx } from "./db.js";
import { PLAN_RIGHTS_SQL } from "./plan-rights.js";
import { compareStaffPro, type StaffSnapshot } from "./staff-pro-comparison.js";

// UTC text retains PostgreSQL's microseconds for ties between free members.
const MEMBERS = `
  SELECT r.*, o.created_by AS "creatorId",
    (row_number() OVER (PARTITION BY m.org_id ORDER BY m.created_at, m.user_id))::int AS "joinPosition",
    to_char(f.since AT TIME ZONE 'UTC','YYYYMMDDHH24MISSUS') AS "freeSince",
    to_char(greatest(f.since,now()) AT TIME ZONE 'UTC','YYYYMMDDHH24MISSUS') AS "revokedSince"
  FROM (${PLAN_RIGHTS_SQL}) r
  JOIN organizations o ON o.id=r."orgId"
  JOIN organization_members m ON m.org_id=o.id AND m.user_id=r."userId"
  LEFT JOIN account_entitlements e ON e.user_id=m.user_id
  LEFT JOIN staff_pro_benefits b ON b.user_id=m.user_id
  CROSS JOIN LATERAL (SELECT greatest(m.created_at,account_entitlement_pro_ended_at(e,now()),b.revoked_at) AS since) f
  WHERE o.id IN (SELECT org_id FROM organization_members WHERE user_id=ANY($2::uuid[]))
     OR (o.is_personal AND o.created_by=ANY($2::uuid[]))
  ORDER BY m.org_id, m.user_id`;

export async function readStaffSnapshot(pool: pg.Pool, internal: string[], personalCloud: boolean, teamOwnership: boolean) {
  return withSystemTx(pool, async tx => {
    if (internal.length) {
      const eligible = await tx.query(`SELECT id FROM organizations WHERE id=ANY($1::uuid[])
        AND deleted_at IS NULL AND lifecycle_status='active' AND organization_internal_issue(id) IS NULL`, [internal]);
      if (eligible.rowCount !== new Set(internal).size) throw new Error("Invalid Internal organization");
    }
    const { rows: staff } = await tx.query<StaffSnapshot["staff"][number]>(`
      SELECT u.id AS "userId", coalesce(account_entitlement_pro_at(e, now()), false) AS "givenPro",
        EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id=u.id AND i.provider='workos'
          AND i.status='active' AND i.email_verified_at IS NOT NULL) AS "verifiedLogin"
      FROM staff_pro_benefits b JOIN users u ON u.id=b.user_id
      LEFT JOIN account_entitlements e ON e.user_id=u.id
      WHERE staff_pro_live(b,u) AND u.auth_status='active' AND u.deleted_at IS NULL
        AND app_require_system() ORDER BY u.id`);
    // Independent Pro survives in every scenario. Only read organizations in which
    // a benefit-only account can affect a seat or Personal Cloud.
    const people = staff.filter(s => !s.givenPro).map(s => s.userId);
    if (!people.length) return { staff, members: [], workspaces: [], turns: [] };
    const { rows: members } = await tx.query<StaffSnapshot["members"][number]>(MEMBERS,
      [personalCloud, people]);
    const orgIds = [...new Set(members.map(m => m.orgId))];
    const { rows: workspaces } = await tx.query<StaffSnapshot["workspaces"][number]>(`
      SELECT id, org_id AS "orgId", creator_user_id AS "userId" FROM cloud_v2_workspaces
      WHERE $2::boolean AND org_id=ANY($1::uuid[]) AND execution_mode='active' AND creator_user_id IS NOT NULL
        AND state NOT IN ('deleting','deleted') ORDER BY id`, [orgIds, teamOwnership]);
    const { rows: turns } = await tx.query<StaffSnapshot["turns"][number]>(`
      SELECT id, org_id AS "orgId",
        CASE WHEN sender_ended_at IS NOT NULL AND selection->>'version'='2'
          THEN (selection#>>'{payer,userId}')::uuid ELSE user_id END AS "userId",
        CASE WHEN selection->>'version'='2' THEN selection#>>'{payer,userId}' END AS "payerId"
      FROM cloud_v2_execution_contexts WHERE org_id=ANY($1::uuid[]) AND kind='turn' AND state='active'
        AND expires_at>now() ORDER BY id`, [orgIds]);
    return { staff, members, workspaces, turns };
  }, { consistentRead: true });
}

type Report = ReturnType<typeof compareStaffPro>;

export function summary(report: Report, plansEnabled: boolean) {
  const { individually, together } = report;
  const affected = individually.filter(p => p.losses.length).length;
  const rights: Record<string, number> = {};
  for (const { right } of together.losses) rights[right] = (rights[right] ?? 0) + 1;
  return {
    plansEnabled, benefits: individually.length, individualChangesWithLosses: affected,
    together: { people: new Set(together.losses.map(l => l.userId)).size, rights,
      workspaces: together.workspaces.length, turns: together.turns.length },
    ...(!affected && !together.losses.length && { result: plansEnabled ? "nobody loses anything" : "nobody would lose anything once plans are on" }),
  };
}

export async function runComparison(args: string[], env: NodeJS.ProcessEnv) {
  const { values } = parseArgs({ args, options: {
    internal: { type: "string", multiple: true }, details: { type: "string" },
  } });
  const internal = values.internal ?? [];
  const personal = env.CLOUD_V2_PERSONAL_CLOUD_ENABLED?.trim().toLowerCase();
  const plansEnabled = readOrganizationPlans(env.ORGANIZATION_PLANS_ENABLED);
  const ownership = readCloudTeamOwnership(env.ZEROS_CLOUD_TEAM_OWNERSHIP);
  if (!env.DATABASE_URL || (personal && !["true", "false"].includes(personal)) ||
    internal.some(id => !CANONICAL_UUID.test(id)) || (values.details !== undefined && (!values.details || env.CI || env.GITHUB_ACTIONS)))
    throw new Error("Invalid comparison options");
  const pool = createPool(env.DATABASE_URL, { maxConnections: 1 });
  try {
    const data = await readStaffSnapshot(pool, internal, personal === "true", ownership);
    const report = compareStaffPro(data, internal);
    if (values.details) await writeFile(values.details, JSON.stringify({ plansEnabled, ...report }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    return summary(report, plansEnabled);
  } finally { await pool.end(); }
}

// Never echo arguments, database errors or file paths, including on a failed run.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runComparison(process.argv.slice(2), process.env).then(result => console.log(JSON.stringify(result))).catch(() => {
    console.error("Staff comparison failed. Check the database, Internal eligibility and local output options.");
    process.exitCode = 1;
  });
}
