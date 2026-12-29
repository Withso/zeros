import type { Tx } from "./db.js";
import { cloudMinutes } from "./plans.js";

/** The part of one awake period that counts, as cloud_usage_periods bounded it. */
export interface CloudUsagePeriod {
  workspaceId: string;
  userId: string | null;
  cpus: number;
  seconds: number;
}

interface UsageWindow {
  from: Date;
  until: Date;
  firstUse?: "message" | "message_or_activity";
  // Only comparisons override the margin. Reports and limits use cloud_usage_periods' default.
  marginSeconds?: number;
}

function timestamp(date: Date) {
  const value = date.getTime();
  if (!Number.isFinite(value)) throw new RangeError("Invalid usage timestamp");
  return value;
}

type SecondsBySize = Map<number, number>;

function add(sizes: SecondsBySize, cpus: number, seconds: number) {
  sizes.set(cpus, (sizes.get(cpus) ?? 0) + seconds);
}

function group(groups: Map<string, SecondsBySize>, id: string) {
  const sizes = groups.get(id) ?? new Map<number, number>();
  groups.set(id, sizes);
  return sizes;
}

// Keep fractions through the sum. A short run never costs a whole minute.
function totals(sizes: SecondsBySize) {
  let elapsed = 0, weighted = 0;
  const bySize = new Map<number, { seconds: number; cloudMinutes: number }>();
  for (const [cpus, seconds] of sizes) {
    const cost = seconds * cloudMinutes(cpus, 1);
    elapsed += seconds;
    weighted += cost;
    bySize.set(cpus, { seconds, cloudMinutes: cost / 60 });
  }
  return { seconds: elapsed, cloudMinutes: weighted / 60, bySize };
}

function groupedTotals(groups: Map<string, SecondsBySize>) {
  return new Map(Array.from(groups, ([id, sizes]) => [id, totals(sizes)] as const));
}

export function summarizeCloudUsage(periods: readonly CloudUsagePeriod[]) {
  const organization: SecondsBySize = new Map();
  const members = new Map<string, SecondsBySize>();
  const workspaces = new Map<string, SecondsBySize>();
  for (const p of periods) {
    add(organization, p.cpus, p.seconds);
    add(group(workspaces, p.workspaceId), p.cpus, p.seconds);
    if (p.userId !== null) add(group(members, p.userId), p.cpus, p.seconds);
  }
  return { ...totals(organization), byMember: groupedTotals(members), byWorkspace: groupedTotals(workspaces) };
}

// The database bounds each period at one instant, by the same rule that counts for the limits.
export async function cloudUsage(tx: Tx, orgId: string, window: UsageWindow) {
  const { from, until, marginSeconds } = window;
  if (timestamp(from) > timestamp(until) ||
    (marginSeconds !== undefined && (!Number.isFinite(marginSeconds) || marginSeconds < 0)))
    throw new RangeError("Invalid usage window");
  const params = [orgId, from, until, window.firstUse === "message"];
  const override = marginSeconds === undefined ? "" : ", signal_margin => make_interval(secs => $5)";
  const { rows } = await tx.query<CloudUsagePeriod>(`
    SELECT workspace_id AS "workspaceId",user_id AS "userId",cpus,seconds::float8 AS seconds
    FROM cloud_usage_periods($1,$2,$3, message_only => $4${override})
  `, marginSeconds === undefined ? params : [...params, marginSeconds]);
  return summarizeCloudUsage(rows);
}

interface UsageIssue {
  issue: "lost_stop" | "recovered_start" | "open_without_awake" | "awake_without_open"
    | "gone_workspace" | "overlap" | "before_creation";
  count: number;
  workspaceIds: string[];
}

// Count each affected period, listing each opaque workspace ID just once.
// A missing workspace is expected for closed periods retained after deletion.
export async function checkCloudUsage(tx: Tx) {
  const { rows } = await tx.query<UsageIssue>(`
    WITH periods AS (
      SELECT p.workspace_id,p.started_at,p.ended_at,p.end_reason,p.start_recovered,w.created_at,w.state,w.archived_at,
        max(coalesce(p.ended_at,'infinity'::timestamptz)) OVER (
          PARTITION BY p.workspace_id ORDER BY p.started_at,p.id
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ) AS previous_end
      FROM cloud_awake_periods p LEFT JOIN cloud_v2_workspaces w ON w.id=p.workspace_id
    ), issues AS (
      SELECT 'lost_stop' AS issue,workspace_id FROM periods WHERE end_reason='lost_stop'
      UNION ALL SELECT 'recovered_start',workspace_id FROM periods WHERE start_recovered
      UNION ALL SELECT 'open_without_awake',workspace_id FROM periods
        WHERE ended_at IS NULL AND (state<>'running' OR archived_at IS NOT NULL)
      UNION ALL SELECT 'gone_workspace',workspace_id FROM periods WHERE ended_at IS NULL AND state IS NULL
      UNION ALL SELECT 'before_creation',workspace_id FROM periods WHERE started_at<created_at
      UNION ALL SELECT 'overlap',workspace_id FROM periods
        WHERE started_at<previous_end AND (ended_at IS NULL OR started_at<ended_at)
      UNION ALL SELECT 'awake_without_open',w.id FROM cloud_v2_workspaces w
        WHERE w.state='running' AND w.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM cloud_awake_periods p WHERE p.workspace_id=w.id AND p.ended_at IS NULL)
    )
    SELECT issue,count(*)::integer AS count,array_agg(DISTINCT workspace_id ORDER BY workspace_id) AS "workspaceIds"
    FROM issues WHERE public.app_require_system() GROUP BY issue ORDER BY issue
  `);
  return rows;
}
