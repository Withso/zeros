import type { Tx } from "./db.js";
import { cloudMinutes } from "./plans.js";

export interface CloudUsagePeriod {
  workspaceId: string;
  userId: string | null;
  cpus: number;
  startedAt: Date;
  endedAt: Date | null;
  lastSeenAt: Date | null;
  boatStoppedAt: Date | null;
  firstMessageAt: Date | null;
  firstPersonActivityAt: Date | null;
}

interface UsageWindow {
  from: Date;
  until: Date;
  firstUse?: "message" | "message_or_activity";
  // The caller chooses the signal tolerance explicitly. Use zero until signals are recorded.
  marginSeconds: number;
}

function timestamp(date: Date) {
  const value = date.getTime();
  if (!Number.isFinite(value)) throw new RangeError("Invalid usage timestamp");
  return value;
}

type MillisecondsBySize = Map<number, number>;

function add(sizes: MillisecondsBySize, cpus: number, elapsed: number) {
  sizes.set(cpus, (sizes.get(cpus) ?? 0) + elapsed);
}

function group(groups: Map<string, MillisecondsBySize>, id: string) {
  const sizes = groups.get(id) ?? new Map<number, number>();
  groups.set(id, sizes);
  return sizes;
}

// Keep elapsed milliseconds through the sum. A short run never costs a whole minute.
function totals(sizes: MillisecondsBySize) {
  let elapsed = 0, weighted = 0;
  const bySize = new Map<number, { seconds: number; cloudMinutes: number }>();
  for (const [cpus, ms] of sizes) {
    const cost = ms * cloudMinutes(cpus, 1);
    elapsed += ms;
    weighted += cost;
    bySize.set(cpus, { seconds: ms / 1_000, cloudMinutes: cost / 60_000 });
  }
  return { seconds: elapsed / 1_000, cloudMinutes: weighted / 60_000, bySize };
}

function groupedTotals(groups: Map<string, MillisecondsBySize>) {
  return new Map(Array.from(groups, ([id, sizes]) => [id, totals(sizes)] as const));
}

export function summarizeCloudUsage(periods: readonly CloudUsagePeriod[], window: UsageWindow & { asOf: Date }) {
  const from = timestamp(window.from), until = timestamp(window.until);
  const cutoff = Math.min(until, timestamp(window.asOf));
  const margin = window.marginSeconds * 1_000;
  if (from > until || !Number.isFinite(margin) || margin < 0) throw new RangeError("Invalid usage window");

  const organization: MillisecondsBySize = new Map();
  const members = new Map<string, MillisecondsBySize>();
  const workspaces = new Map<string, MillisecondsBySize>();
  for (const p of periods) {
    const first = Math.min(p.firstMessageAt ? timestamp(p.firstMessageAt) : Infinity,
      window.firstUse !== "message" && p.firstPersonActivityAt ? timestamp(p.firstPersonActivityAt) : Infinity);
    const started = timestamp(p.startedAt);
    const boat = p.boatStoppedAt ? timestamp(p.boatStoppedAt) : Infinity;
    const end = Math.min(cutoff, p.endedAt ? timestamp(p.endedAt) : Infinity,
      p.lastSeenAt ? timestamp(p.lastSeenAt) + margin : Infinity, boat >= started ? boat : Infinity);
    const elapsed = end - Math.max(started, from, first);
    if (elapsed <= 0) continue;
    add(organization, p.cpus, elapsed);
    add(group(workspaces, p.workspaceId), p.cpus, elapsed);
    if (p.userId !== null) add(group(members, p.userId), p.cpus, elapsed);
  }
  return { ...totals(organization), byMember: groupedTotals(members), byWorkspace: groupedTotals(workspaces) };
}

// Read the records and the workspace state at one instant. The next edge will
// persist the same bounds for missing starts and stops, using its OLD row.
export async function cloudUsage(tx: Tx, orgId: string, window: UsageWindow) {
  const { rows } = await tx.query<CloudUsagePeriod & { asOf: Date }>(`
    WITH periods AS (
      SELECT p.workspace_id,p.user_id,p.cpus,p.started_at,p.last_seen_at,p.boat_stopped_at,
        CASE WHEN p.ended_at IS NOT NULL THEN p.ended_at
          WHEN w.id IS NULL THEN coalesce(p.last_seen_at,p.started_at)
          WHEN w.state='running' AND w.archived_at IS NULL THEN NULL
          ELSE cloud_awake_recovered_stop(p.started_at,w.stopped_at,w.archived_at,
            p.boat_stopped_at,w.updated_at,statement_timestamp()) END AS ended_at
      FROM cloud_awake_periods p
      LEFT JOIN cloud_v2_workspaces w ON p.ended_at IS NULL AND w.id=p.workspace_id AND w.org_id=p.org_id
      WHERE p.org_id=$1 AND p.started_at<$3 AND (p.ended_at IS NULL OR p.ended_at>$2)
      UNION ALL
      -- Same provisional size as the trigger for a recovered start.
      SELECT w.id,w.creator_user_id,4,
        cloud_awake_recovered_start(w.running_at,w.created_at,
          (SELECT max(p.ended_at) FROM cloud_awake_periods p WHERE p.workspace_id=w.id AND p.ended_at IS NOT NULL),
          statement_timestamp()),NULL,NULL,NULL
      FROM cloud_v2_workspaces w
      WHERE w.org_id=$1 AND w.state='running' AND w.archived_at IS NULL AND w.created_at<$3
        AND NOT EXISTS (SELECT 1 FROM cloud_awake_periods p WHERE p.workspace_id=w.id AND p.ended_at IS NULL)
    )
    SELECT p.workspace_id AS "workspaceId",p.user_id AS "userId",p.cpus,p.started_at AS "startedAt",
      p.ended_at AS "endedAt",p.last_seen_at AS "lastSeenAt",p.boat_stopped_at AS "boatStoppedAt",
      f.first_message_at AS "firstMessageAt",f.first_person_activity_at AS "firstPersonActivityAt",
      statement_timestamp() AS "asOf"
    FROM periods p JOIN cloud_first_uses f ON f.org_id=$1 AND f.workspace_id=p.workspace_id
    WHERE public.app_require_system()
  `, [orgId, window.from, window.until]);
  return summarizeCloudUsage(rows, { ...window, asOf: rows[0]?.asOf ?? window.until });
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
