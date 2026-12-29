import pg from "pg";
import { HttpError, requireOrganizationMembership, roleAtLeast } from "./authz.js";
import { withSystemTx } from "./db.js";
import { cloudMinutes, MACHINE_SIZES, ORGANIZATION_PLANS, PLAN_IDS } from "./plans.js";

interface Month {
  enabled: boolean;
  plan: string | null;
  valid_until: Date | null;
  period_start: Date;
  period_end: Date;
  counted_since: Date;
  counted_at: Date;
  member_count: number;
}

export function organizationUsagePage(pool: pg.Pool, orgId: string, userId: string) {
  return withSystemTx(pool, async tx => {
    await tx.query("SET LOCAL statement_timeout = '2s'");
    const role = await requireOrganizationMembership(tx, orgId, userId);
    const all = roleAtLeast(role, "admin");
    const { rows: [month] } = await tx.query<Month>(`
      SELECT nullif(current_setting('app.organization_plans',true),'') IS NOT NULL AS enabled,
        organization_plan_rules($1)->>'id' AS plan, p.valid_until,
        date_trunc('month',now(),'UTC') AS period_start,
        (date_trunc('month',now() AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' AS period_end,
        m.applied_at AS counted_since, now() AS counted_at,
        (SELECT count(*)::int FROM organization_members WHERE org_id=$1) AS member_count
      FROM schema_migrations m LEFT JOIN organization_plans p ON p.org_id=$1
      WHERE m.name='0385_cloud_awake_periods.sql'`, [orgId]);
    if (!month) throw new Error("Missing start of Cloud counting");
    const plan = PLAN_IDS.find(id => id === month.plan) ?? null;
    if (plan !== month.plan) throw new Error("Unknown organization plan");

    const { rows: people } = await tx.query<{ id: string; name: string }>(`
      SELECT u.id, coalesce(nullif(u.display_name,''),u.email::text) AS name
      FROM organization_members m JOIN users u ON u.id=m.user_id
      WHERE m.org_id=$1 AND ($2 OR m.user_id=$3) ORDER BY m.created_at,u.id`, [orgId,all,userId]);
    // Aggregate before leaving the database. Neither former creators nor workspaces belong in the response.
    const { rows } = await tx.query<{ creator: string | null; cpus: number; seconds: number }>(`
      SELECT CASE WHEN $2 OR user_id=$3 THEN user_id END AS creator,cpus,sum(seconds)::float8 AS seconds
      FROM cloud_usage_periods($1,date_trunc('month',now(),'UTC'),now())
      GROUP BY creator,cpus`, [orgId,all,userId]);
    const minutes = new Map(people.map(person => [person.id, 0]));
    let total = 0, former = 0;
    for (const row of rows) {
      const amount = cloudMinutes(row.cpus, row.seconds / 60);
      total += amount;
      if (row.creator && minutes.has(row.creator)) minutes.set(row.creator, minutes.get(row.creator)! + amount);
      else former += amount;
    }
    const limits = plan ? ORGANIZATION_PLANS[plan] : null;
    const largest = MACHINE_SIZES.find(size => size.cpus === limits?.largestMachineCpus);
    return {
      plansEnabled: month.enabled, plan, validUntil: plan ? month.valid_until : null,
      limits: limits && { ...limits, largestMachineMemoryGb: largest?.memoryGb ?? 0 },
      from: month.period_start, until: month.period_end, countedSince: month.counted_since, countedAt: month.counted_at,
      cloudMinutes: total, memberCount: month.member_count,
      members: people.map(({ id, name }) => ({ id, name, cloudMinutes: minutes.get(id)! })),
      ...(all ? { formerCloudMinutes: former, includesUnassigned: rows.some(row => row.creator === null) } : {}),
    };
  }, { consistentRead: true }).catch((error: unknown) => {
    if (error instanceof pg.DatabaseError && (error.code === "57014" || error.code === "55P03")) {
      throw new HttpError(503, "usage_unavailable", "Counting Cloud minutes took too long. Try again.");
    }
    throw error;
  });
}
