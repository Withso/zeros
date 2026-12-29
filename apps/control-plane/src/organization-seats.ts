// Without a given plan each collaborative organization admits at most
// PRO_ORGANIZATION_MEMBER_LIMIT members (owner included) plus pending
// invitations, and at most PRO_ORGANIZATION_FREE_MEMBER_LIMIT active members
// without Pro. Members without Pro beyond that allowance are on Hold. Seats are
// stored by input-write triggers (migration 0249) so HTTP and cloud authority
// agree without recomputing the organization on each read. Stored intervals
// include scheduled plan changes; expiry needs no read-time refresh.
// Seat reads cross accounts, so they run only in a system transaction, after
// the caller has authorized the actor; elsewhere the SQL raises.

import { HttpError } from "./authz.js";
import type { Tx } from "./db.js";

export const PRO_ORGANIZATION_MEMBER_LIMIT = 10;
export const PRO_ORGANIZATION_FREE_MEMBER_LIMIT = 5;

export type OrganizationSeat = "pro" | "free" | "hold";

export interface OrganizationSeatUsage {
  members: number;
  pendingInvitations: number;
  freeMembers: number;
  heldMembers: number;
  memberLimit: number;
  unlimitedMembers?: true;
  freeMemberLimit: number;
}

const LIMITS = `${PRO_ORGANIZATION_MEMBER_LIMIT}, ${PRO_ORGANIZATION_FREE_MEMBER_LIMIT}`;

/** SQL predicate: the member is on Hold. Arguments are SQL expressions. */
export function memberOnHoldSql(organizationId: string, userId: string): string {
  return `organization_member_on_hold(${organizationId}, ${userId}, ${LIMITS})`;
}

export function memberNotOnHoldSql(organizationId: string, userId: string): string {
  return `NOT ${memberOnHoldSql(organizationId, userId)}`;
}

export function organizationMemberOnHold(): HttpError {
  return new HttpError(
    403,
    "organization_member_on_hold",
    "You're on Hold in this organization. Get Pro, or ask an owner to free a seat.",
  );
}

export async function accountProActive(tx: Tx, userId: string): Promise<boolean> {
  const { rows } = await tx.query<{ pro: boolean }>(
    "SELECT account_pro_active($1) AS pro",
    [userId],
  );
  return rows[0]?.pro === true;
}

/** Read both rights at the same instant. An Internal membership never changes the account's Pro flag. */
export async function organizationCreationRights(tx: Tx, userId: string) {
  const { rows } = await tx.query<{ pro: boolean; internal: boolean }>(`
    SELECT account_pro_active($1) AS pro,
      CASE WHEN nullif(current_setting('app.organization_plans',true),'') IS NULL THEN false
      ELSE EXISTS (
        SELECT 1 FROM organization_members m JOIN organizations o ON o.id=m.org_id
        WHERE m.user_id=$1 AND o.deleted_at IS NULL AND o.lifecycle_status='active'
          AND organization_plan_rules(o.id)->>'id'='internal'
          AND ${memberNotOnHoldSql("m.org_id", "m.user_id")}
      ) END AS internal`, [userId]);
  return rows[0]!;
}

export async function organizationMemberSeats(
  tx: Tx,
  organizationId: string,
): Promise<Map<string, OrganizationSeat>> {
  const { rows } = await tx.query<{ user_id: string; seat: OrganizationSeat }>(
    `SELECT user_id, seat FROM organization_member_seats($1, ${LIMITS})`,
    [organizationId],
  );
  return new Map(rows.map((row) => [row.user_id, row.seat]));
}

/** One member's seat in each organization, in a single statement. */
export async function memberSeatsAcross(
  tx: Tx,
  userId: string,
  organizationIds: readonly string[],
): Promise<Map<string, OrganizationSeat>> {
  if (!organizationIds.length) return new Map();
  const { rows } = await tx.query<{ org_id: string; seat: OrganizationSeat }>(
    // Released apps use Personal's seat to distinguish offered Cloud from usable Cloud.
    `SELECT o.id AS org_id, CASE
       WHEN o.is_personal THEN CASE WHEN organization_cloud_start_allowed(o,$1,account_pro_active($1)) THEN 'pro' ELSE 'free' END
       ELSE (SELECT s.seat FROM organization_member_seats(o.id, ${LIMITS}) s WHERE s.user_id=$1)
     END AS seat
     FROM organizations o WHERE o.id=ANY($2::uuid[])`,
    [userId, organizationIds],
  );
  return new Map(rows.map((row) => [row.org_id, row.seat]));
}

/** Pending invitations reserve a seat until accepted, revoked or expired. */
export async function organizationSeats(
  tx: Tx,
  organizationId: string,
): Promise<{ seats: Map<string, OrganizationSeat>; usage: OrganizationSeatUsage }> {
  const seats = await organizationMemberSeats(tx, organizationId);
  const pending = await tx.query<{ count: number; rules: { members: number | null } | null }>(
    `SELECT count(*)::integer AS count, organization_plan_rules($1) AS rules FROM invitations
     WHERE org_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
    [organizationId],
  );
  const values = [...seats.values()];
  const { count, rules } = pending.rows[0]!;
  const unlimited = rules?.members === null;
  // Older apps require a number and must still offer an invitation when places are unlimited.
  const memberLimit = unlimited ? Math.max(PRO_ORGANIZATION_MEMBER_LIMIT, seats.size + count + 1)
    : rules?.members ?? PRO_ORGANIZATION_MEMBER_LIMIT;
  return {
    seats,
    usage: {
      members: seats.size,
      pendingInvitations: count,
      freeMembers: rules ? 0 : values.filter((seat) => seat === "free").length,
      heldMembers: values.filter((seat) => seat === "hold").length,
      memberLimit,
      ...(unlimited ? { unlimitedMembers: true as const } : {}),
      freeMemberLimit: rules ? 0 : PRO_ORGANIZATION_FREE_MEMBER_LIMIT,
    },
  };
}

/** Run with the organization row locked, after superseded invitations are revoked. */
export async function assertInvitationCapacity(tx: Tx, organizationId: string): Promise<void> {
  const { usage } = await organizationSeats(tx, organizationId);
  if (!usage.unlimitedMembers && usage.members + usage.pendingInvitations >= usage.memberLimit) {
    throw new HttpError(
      409,
      "organization_member_limit",
      usage.memberLimit === 1 ? "This organization already has 1 member" :
        `This organization already has ${usage.memberLimit} members and pending invitations`,
    );
  }
}

/** Run with the organization row locked, before inserting a new membership. */
export async function assertJoinCapacity(
  tx: Tx,
  organizationId: string,
  userId: string,
): Promise<void> {
  const { usage } = await organizationSeats(tx, organizationId);
  if (!usage.unlimitedMembers && usage.members >= usage.memberLimit) {
    throw new HttpError(
      409,
      "organization_member_limit",
      `This organization already has ${usage.memberLimit} ${usage.memberLimit === 1 ? "member" : "members"}`,
    );
  }
  if (usage.freeMemberLimit > 0 && usage.freeMembers >= usage.freeMemberLimit && !(await accountProActive(tx, userId))) {
    throw new HttpError(
      409,
      "organization_free_member_limit",
      `This organization's ${PRO_ORGANIZATION_FREE_MEMBER_LIMIT} free seats are taken. Join with Pro, or ask an owner to free a seat.`,
    );
  }
}
