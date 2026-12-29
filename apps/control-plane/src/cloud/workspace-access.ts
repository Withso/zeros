import { PRO_ORGANIZATION_MEMBER_LIMIT, PRO_ORGANIZATION_FREE_MEMBER_LIMIT, memberOnHoldSql } from "../organization-seats.js";
import { sql, SqlFragment } from "../sql-fragment.js";
import { HttpError } from "../authz.js";

/** Legacy credential paths require a Creator; active paths supply an actor. */
export function requireWorkspaceCreator<T extends { creatorUserId: string | null }>(workspace: T): asserts workspace is T & { creatorUserId: string } {
  if (!workspace.creatorUserId) throw new HttpError(409, "workspace_creator_required", "This workspace has no Creator");
}

export function requireArchiveManager(role: string, creatorUserId: string | null, userId: string): void {
  if (role === "member" && creatorUserId !== userId)
    throw new HttpError(403, "workspace_management_denied", "Only the Creator or an administrator may archive this workspace");
}

/** The same live user check protects Bot sessions, deferred prompts and maintenance
 * wakes after the original request and its authenticated role have gone away. */
export const BOT_STAFF = sql`u.staff_role IN ('developer','platform_owner')`;
export const BOT_OWNER_ALLOWED = sql`(w.bot_parent IS NULL OR EXISTS (
  SELECT 1 FROM users u WHERE u.id=w.creator_user_id AND u.auth_status='active' AND u.deleted_at IS NULL AND ${BOT_STAFF}))`;

const LIVE_CREATOR = sql`SELECT 1 FROM organization_members m
  JOIN organizations o ON o.id = m.org_id AND o.deleted_at IS NULL
  JOIN users u ON u.id = m.user_id AND u.auth_status = 'active' AND u.deleted_at IS NULL
  WHERE m.org_id = w.org_id AND m.user_id = w.creator_user_id
    AND cloud_organization_enabled(o)`;
const ON_HOLD = sql`organization_member_on_hold(m.org_id, m.user_id,
  ${SqlFragment.integer(PRO_ORGANIZATION_MEMBER_LIMIT, 1, Number.MAX_SAFE_INTEGER)},
  ${SqlFragment.integer(PRO_ORGANIZATION_FREE_MEMBER_LIMIT, 0, Number.MAX_SAFE_INTEGER)})`;

export const CLOUD_V2_CREATOR_ACCESS_SQL = sql`EXISTS (
  ${LIVE_CREATOR}
    AND NOT ${ON_HOLD})`;

// An active VM belongs to the organization. Personal admission is separate:
// one person's departure must not invalidate another person's running turn.
export const CLOUD_V2_LIVE_ACCESS_SQL = sql`(${BOT_OWNER_ALLOWED} AND (
  (w.execution_mode='active' AND EXISTS (SELECT 1 FROM organizations o
    WHERE o.id=w.org_id AND o.deleted_at IS NULL AND NOT o.is_personal AND cloud_organization_enabled(o)))
  OR (w.execution_mode<>'active' AND ${CLOUD_V2_CREATOR_ACCESS_SQL})))`;
export const CLOUD_V2_LIVE_ACCESS = CLOUD_V2_LIVE_ACCESS_SQL.text;

/** Only these workspaces admit actors other than the creator or private owner. */
export const CLOUD_V2_SHARED_EXECUTION = "(w.execution_mode='active' AND w.private_owner_user_id IS NULL)";

/** Workspace access is membership-based. GitHub operations separately check
 * the acting person's repository authority at the token broker. */
export function cloudV2ActorAccess(parameter: "$1" | "$2" | "$3" | "h.user_id") {
  // A private repository's workspace is its member's alone, in shared execution too.
  return `(w.bot_parent IS NULL AND (w.execution_mode<>'active' AND w.creator_user_id=${parameter} OR w.execution_mode='active' AND EXISTS (
    SELECT 1 FROM organization_members am JOIN users au ON au.id=am.user_id
    WHERE am.org_id=w.org_id AND am.user_id=${parameter} AND au.auth_status='active' AND au.deleted_at IS NULL
      AND NOT ${memberOnHoldSql("am.org_id", "am.user_id")}))
    AND (w.private_owner_user_id IS NULL OR w.private_owner_user_id=${parameter}))`;
}

/** The owner's own workspace in their own Personal organization, with the switch
 * on, after their Pro ended: listed with its state and answered pro_required, to
 * them alone. Pro again restores access with no repair step. */
export const CLOUD_V2_PERSONAL_PRO_ENDED = sql`EXISTS (SELECT 1 FROM organizations o
  WHERE o.id = w.org_id AND o.is_personal AND o.created_by = w.creator_user_id AND o.deleted_at IS NULL
    AND coalesce(current_setting('app.cloud_personal', true), '0') = '1' AND NOT organization_cloud_start_allowed(o,w.creator_user_id,account_pro_active(w.creator_user_id)))`.text;

/** Live access fails only because the creator is on Hold. */
export const CLOUD_V2_CREATOR_ON_HOLD = sql`EXISTS (
  ${LIVE_CREATOR}
    AND ${ON_HOLD})`.text;
