import { roleAtLeast, type OrganizationRole } from "./authz.js";
import { PRO_ORGANIZATION_MEMBER_LIMIT, type OrganizationSeat } from "./organization-seats.js";
import { ORGANIZATION_PLANS, PLAN_IDS, type PlanId } from "./plans.js";

export interface PlanRightsLine {
  orgId: string;
  userId: string;
  role: OrganizationRole;
  personal: boolean;
  ownPersonal: boolean;
  personalCloud: boolean;
  active: boolean;
  verifiedLogin: boolean;
  givenPro: boolean;
  staffPro: boolean;
  pro: boolean;
  seat: OrganizationSeat;
  cloud: boolean;
  position: number;
  members: number;
  pendingInvitations: number;
  plan: PlanId | null;
}

// Read-only reporting needs visibility of all tenants without binding a session user.
// The report takes the Personal Cloud switch as $1. In Ops, $1 and $2 identify
// the caller, $3 scopes the organization and the transaction supplies the switch.
export const PLAN_RIGHTS_SQL = rightsSql(false);
export const ORGANIZATION_RIGHTS_SQL = rightsSql(true);

function rightsSql(scoped: boolean) {
  const personalCloud = scoped ? "coalesce(current_setting('app.cloud_personal',true),'0')='1'" : "$1::boolean";
  return `
WITH accounts AS NOT MATERIALIZED (
  SELECT u.id, u.auth_status = 'active' AND u.deleted_at IS NULL AS active,
    coalesce(account_entitlement_pro_at(e, now()), false) AS given_pro, staff_pro_live(b, u) AS staff_pro,
    EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id AND i.provider = 'workos'
      AND i.status = 'active' AND i.email_verified_at IS NOT NULL) AS verified
  FROM users u
  LEFT JOIN account_entitlements e ON e.user_id = u.id
  LEFT JOIN staff_pro_benefits b ON b.user_id = u.id
), pending AS (
  SELECT org_id, count(*)::int AS invitations
  FROM invitations WHERE ${scoped ? "org_id=$3 AND" : ""} accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()
  GROUP BY org_id
)
SELECT m.org_id AS "orgId", m.user_id AS "userId", m.role, o.is_personal AS personal,
  o.is_personal AND o.created_by = m.user_id AS "ownPersonal", ${personalCloud} AS "personalCloud",
  a.active, a.verified AS "verifiedLogin", a.given_pro AS "givenPro", a.staff_pro AS "staffPro",
  a.given_pro OR a.staff_pro AS pro,
  CASE WHEN s.user_id IS NULL OR s.hold_periods @> now() THEN 'hold'
       WHEN s.pro_periods @> now() THEN 'pro' ELSE 'free' END AS seat,
  CASE WHEN o.is_personal THEN ${personalCloud} AND coalesce(creator.given_pro OR creator.staff_pro, false)
       ELSE o.cloud_workspaces_allowed END AS cloud,
  (row_number() OVER (PARTITION BY m.org_id ORDER BY (m.role = 'owner') DESC, m.created_at, m.user_id))::int AS position,
  (count(*) OVER (PARTITION BY m.org_id))::int AS members,
  coalesce(p.invitations, 0) AS "pendingInvitations", organization_plan_at(o.id, now()) AS plan
FROM organizations o JOIN organization_members m ON m.org_id = o.id
JOIN accounts a ON a.id = m.user_id
LEFT JOIN accounts creator ON creator.id = o.created_by
LEFT JOIN organization_member_seat_periods s ON s.org_id = m.org_id AND s.user_id = m.user_id
LEFT JOIN pending p ON p.org_id = o.id
WHERE o.deleted_at IS NULL AND o.lifecycle_status = 'active' ${scoped ? "AND o.id=$3" : ""}
ORDER BY m.org_id, position`;
}

function invitationRights(line: PlanRightsLine, limit: number | null) {
  if (!line.active || line.personal || !roleAtLeast(line.role, "admin")) {
    return { invite: false, remainingInvites: 0 };
  }
  const remainingInvites = limit === null ? null : Math.max(0, limit - line.members - line.pendingInvitations);
  return { invite: remainingInvites === null || remainingInvites > 0, remainingInvites };
}

// Compare membership gates for an existing workspace of this person, with remote
// access otherwise available. Session, repository and machine checks stay external.
export function rightsToday(line: PlanRightsLine) {
  const workspace = line.active && line.cloud && line.seat !== "hold";
  return {
    openWorkspace: workspace,
    writeWorkspace: workspace,
    createWorkspace: workspace && line.pro,
    cloudBots: workspace && (!line.personal || line.ownPersonal),
    // Connecting a login checks membership even on Hold. Only Personal checks Cloud here.
    connectAgentLogin: line.active && line.verifiedLogin && line.pro && (!line.personal || line.cloud),
    handover: workspace && line.pro,
    ...invitationRights(line, PRO_ORGANIZATION_MEMBER_LIMIT),
  };
}

type Rights = ReturnType<typeof rightsToday>;

export function rightsByPlan(line: PlanRightsLine, plan: PlanId): Rights {
  const limits = ORGANIZATION_PLANS[plan];
  const admitted = line.active && (limits.members === null || line.position <= limits.members);
  const cloud = admitted && limits.cloudMinutesPerMonth !== 0 && (line.personal ? line.personalCloud : line.cloud);
  return {
    openWorkspace: cloud,
    writeWorkspace: cloud,
    createWorkspace: cloud,
    cloudBots: cloud && limits.cloudBots && (!line.personal || line.ownPersonal),
    connectAgentLogin: cloud && line.verifiedLogin,
    handover: cloud && limits.otherComputers !== 0,
    ...invitationRights(line, limits.members),
  };
}

type Change = Pick<PlanRightsLine, "orgId" | "userId"> & (
  | { right: Exclude<keyof Rights, "remainingInvites"> }
  | { right: "remainingInvites"; before: number | null; after: number | null }
);

export function compareRights(
  lines: readonly PlanRightsLine[],
  planFor: (line: PlanRightsLine) => PlanId | null,
  current: PlanId | null = null,
) {
  const losses: Change[] = [], gains: Change[] = [];
  for (const line of lines) {
    const plan = planFor(line);
    if (plan === current) continue;
    const today = current === null ? rightsToday(line) : rightsByPlan(line, current);
    const proposed = plan === null ? rightsToday(line) : rightsByPlan(line, plan);
    for (const right of Object.keys(today) as (keyof Rights)[]) {
      if (today[right] === proposed[right]) continue;
      if (right === "remainingInvites") {
        const before = today[right], after = proposed[right];
        const changes = (after ?? Infinity) < (before ?? Infinity) ? losses : gains;
        changes.push({ orgId: line.orgId, userId: line.userId, right, before, after });
        continue;
      }
      (today[right] ? losses : gains).push({ orgId: line.orgId, userId: line.userId, right });
    }
  }
  return { losses, gains };
}

export function planThatKeeps(lines: readonly PlanRightsLine[]): PlanId | null {
  // A truncated report cannot establish preservation for the missing members.
  const first = lines[0];
  if (!first || lines.some(line => line.orgId !== first.orgId || line.members !== lines.length)) return null;
  if (new Set(lines.map(line => line.userId)).size !== lines.length) return null;
  // Minutes, machine sizes and storage aren't metered today, so we can't establish that a lower plan preserves Pro.
  const candidates = lines.some(line => line.pro) ? PLAN_IDS.slice(PLAN_IDS.indexOf("pro")) : PLAN_IDS;
  return candidates.find(plan => plan !== "internal" && compareRights(lines, () => plan).losses.length === 0) ?? null;
}
