import { operatorDatabaseContext, configureCloudTeamOwnership, readCloudTeamOwnership } from "./db-context.js";
import {parseDatabaseTarget} from "./database-target.js";
import {createMigrationPool} from "./db.js";
// Guarded database-owner utility for granting and revoking product-wide staff
// roles. The default mode is read-only. Execution is bound to one database,
// deployment channel, subject, actor, current role, next role, and audit reason.
// The application role has no UPDATE privilege on users.staff_role and no
// access to staff_role_changes, so this cannot become a remote self-promotion
// path.

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import { z } from "zod";

import type { StaffRole } from "./authz.js";

const CHANNELS = ["development", "alpha", "production"] as const;
const StaffRoleInputSchema = z.enum(["platform_owner", "developer", "none"]);
const UserIdSchema = z.string().uuid();
const EmailSchema = z.string().trim().email().max(320);
const ReasonSchema = z.string().trim().min(16).max(512);

export interface StaffRoleRequestInput {
  databaseUrl: string;
  channel: string | undefined;
  railwayEnvironmentName?: string | undefined;
  execute: boolean;
  productionConfirmed?: string | undefined;
  approval?: string | undefined;
  subjectUserId: string | undefined;
  expectedEmail: string | undefined;
  actorUserId: string | undefined;
  nextRole: string | undefined;
  reason: string | undefined;
  ownerOrganizationId?: string | undefined;
}

export interface ValidatedStaffRoleRequest {
  databaseUrl: string;
  channel: (typeof CHANNELS)[number];
  execute: boolean;
  approval: string | null;
  subjectUserId: string;
  expectedEmail: string;
  actorUserId: string;
  nextRole: StaffRole | null;
  reason: string;
  targetFingerprint: string;
  ownerOrganizationId?: string;
}

export interface StaffRoleChangeResult {
  state: "planned" | "changed" | "unchanged";
  subjectUserId: string;
  actorUserId: string;
  previousRole: StaffRole | null;
  nextRole: StaffRole | null;
  targetFingerprint: string;
  approval: string | null;
  accountRevision: number;
}

export class StaffManagementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaffManagementError";
  }
}

function parseDatabaseUrl(databaseUrl: string): URL {
  let parsed: URL;
  try {
    parsed = parseDatabaseTarget(databaseUrl);
  } catch {
    throw new StaffManagementError(
      "Invalid staff configuration: DATABASE_URL must be a PostgreSQL URL",
    );
  }
  if (
    (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
    !parsed.hostname ||
    parsed.pathname === "/"
  ) {
    throw new StaffManagementError(
      "Invalid staff configuration: DATABASE_URL must identify one PostgreSQL database",
    );
  }
  return parsed;
}

function targetFingerprint(databaseUrl: string, channel: string): string {
  const parsed = parseDatabaseUrl(databaseUrl);
  const target = [
    "zeros-control-plane-staff.v1",
    channel,
    parsed.hostname.toLowerCase(),
    parsed.port || "5432",
    parsed.pathname,
    decodeURIComponent(parsed.username),
  ].join("\0");
  return createHash("sha256").update(target, "utf8").digest("hex").slice(0, 16);
}

function roleLabel(role: StaffRole | null): string {
  return role ?? "none";
}

function reasonFingerprint(reason: string): string {
  return createHash("sha256").update(reason, "utf8").digest("hex").slice(0, 12);
}

export function validateStaffRoleRequest(
  input: StaffRoleRequestInput,
): ValidatedStaffRoleRequest {
  const channel = input.channel?.trim().toLowerCase() ?? "";
  if (!CHANNELS.includes(channel as (typeof CHANNELS)[number])) {
    throw new StaffManagementError(
      "CONTROL_PLANE_STAFF_CHANNEL must be development, alpha, or production",
    );
  }
  const railwayEnvironment = input.railwayEnvironmentName?.trim().toLowerCase();
  if (railwayEnvironment && railwayEnvironment !== channel) {
    throw new StaffManagementError(
      "Staff channel does not match RAILWAY_ENVIRONMENT_NAME",
    );
  }
  if (
    input.execute &&
    channel === "production" &&
    input.productionConfirmed !== "true"
  ) {
    throw new StaffManagementError(
      "CONTROL_PLANE_STAFF_PRODUCTION_CONFIRMED=true is required for production confirmation",
    );
  }

  const subjectUserId = UserIdSchema.safeParse(input.subjectUserId);
  const actorUserId = UserIdSchema.safeParse(input.actorUserId);
  const expectedEmail = EmailSchema.safeParse(input.expectedEmail);
  const nextRole = StaffRoleInputSchema.safeParse(input.nextRole);
  const reason = ReasonSchema.safeParse(input.reason);
  if (!subjectUserId.success) {
    throw new StaffManagementError(
      "CONTROL_PLANE_STAFF_SUBJECT_USER_ID must be one exact UUID",
    );
  }
  if (!actorUserId.success) {
    throw new StaffManagementError(
      "CONTROL_PLANE_STAFF_ACTOR_USER_ID must be one exact UUID",
    );
  }
  if (!expectedEmail.success) {
    throw new StaffManagementError(
      "CONTROL_PLANE_STAFF_EXPECTED_EMAIL must be one valid email address",
    );
  }
  if (!nextRole.success) {
    throw new StaffManagementError(
      "CONTROL_PLANE_STAFF_ROLE must be platform_owner, developer, or none",
    );
  }
  if (!reason.success) {
    throw new StaffManagementError(
      "CONTROL_PLANE_STAFF_REASON must contain 16 to 512 characters",
    );
  }
  const ownerOrganizationId = input.ownerOrganizationId === undefined ? undefined : UserIdSchema.safeParse(input.ownerOrganizationId);
  if (ownerOrganizationId && !ownerOrganizationId.success) {
    throw new StaffManagementError("Staff owner Organization must be one exact UUID");
  }

  return {
    databaseUrl: input.databaseUrl,
    channel: channel as ValidatedStaffRoleRequest["channel"],
    execute: input.execute,
    approval: input.approval?.trim() || null,
    subjectUserId: subjectUserId.data,
    expectedEmail: expectedEmail.data.toLowerCase(),
    actorUserId: actorUserId.data,
    nextRole: nextRole.data === "none" ? null : nextRole.data,
    reason: reason.data,
    targetFingerprint: targetFingerprint(input.databaseUrl, channel),
    ...(ownerOrganizationId?.success ? {ownerOrganizationId: ownerOrganizationId.data} : {}),
  };
}

export function staffRoleApprovalText(
  request: ValidatedStaffRoleRequest,
  previousRole: StaffRole | null,
): string {
  return [
    "staff",
    request.channel,
    request.targetFingerprint,
    request.subjectUserId,
    request.actorUserId,
    roleLabel(previousRole),
    roleLabel(request.nextRole),
    reasonFingerprint(request.reason),
    ...(request.ownerOrganizationId ? [request.ownerOrganizationId] : []),
  ].join(":");
}

async function staffTransaction<T extends { state: string }>(
  pool: pg.Pool, run: (client: pg.PoolClient, principal: string) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    // The hosted migration owner is intentionally not a superuser. The users
    // and security_events tables FORCE RLS even for their owner, so this
    // transaction must explicitly enter the same bounded system context used
    // by server-side lifecycle work. Relation privileges and the exact table-
    // ownership checks below remain independently enforced.
    await client.query(operatorDatabaseContext(pool));

    const privilege = await client.query<{
      principal: string;
      owns_users: boolean;
      owns_audit: boolean;
      can_update_staff: boolean;
      can_write_audit: boolean;
    }>(
      `SELECT current_user AS principal,
              pg_get_userbyid(users_table.relowner) = current_user AS owns_users,
              pg_get_userbyid(audit_table.relowner) = current_user AS owns_audit,
              has_column_privilege(
                current_user, 'public.users', 'staff_role', 'UPDATE'
              ) AS can_update_staff,
              has_table_privilege(
                current_user, 'public.staff_role_changes', 'INSERT'
              ) AS can_write_audit
       FROM pg_class users_table
       CROSS JOIN pg_class audit_table
       WHERE users_table.oid = 'public.users'::regclass
         AND audit_table.oid = 'public.staff_role_changes'::regclass`,
    );
    const owner = privilege.rows[0];
    if (
      !owner ||
      owner.principal === "zeros_app" ||
      !owner.owns_users ||
      !owner.owns_audit ||
      !owner.can_update_staff ||
      !owner.can_write_audit
    ) {
      throw new StaffManagementError(
        "Staff changes require the database/migration owner; the application role is refused",
      );
    }

    // Serialize the staff check with every operator role change. A waiter reads
    // the staff list in a new statement after the previous writer has committed.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('zeros.staff.roles', 0)) /*lock_purpose='staff-role-change'*/");
    const result = await run(client, owner.principal);
    await client.query(result.state === "changed" ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function manageStaffRole(
  pool: pg.Pool,
  request: ValidatedStaffRoleRequest,
): Promise<StaffRoleChangeResult> {
  return staffTransaction<StaffRoleChangeResult>(pool, async (client, principal) => {
    if (request.ownerOrganizationId) {
      const organizations = await client.query<{
        is_personal: boolean;
        lifecycle_status: string;
        deleted_at: Date | null;
        role: string;
      }>(
        `SELECT organization.is_personal, organization.lifecycle_status,
                organization.deleted_at, membership.role::text
         FROM organizations organization
         JOIN organization_members membership ON membership.org_id = organization.id
           AND membership.user_id = $2
         JOIN users subject_user ON subject_user.id = membership.user_id
           AND subject_user.auth_status = 'active' AND subject_user.deleted_at IS NULL
         JOIN users actor_user ON actor_user.id = $3
           AND actor_user.auth_status = 'active' AND actor_user.deleted_at IS NULL
         WHERE organization.id = $1
         FOR UPDATE OF organization, membership, subject_user, actor_user`,
        [request.ownerOrganizationId, request.subjectUserId, request.actorUserId],
      );
      const organization = organizations.rows[0];
      if (!organization || organization.is_personal || organization.lifecycle_status !== "active" ||
        organization.deleted_at !== null || organization.role !== "owner") {
        throw new StaffManagementError("Staff owner Organization must be active, nonpersonal and owned by the exact active subject");
      }
    }

    const users = await client.query<{
      id: string;
      email: string;
      staff_role: StaffRole | null;
      auth_status: string;
      auth_revision: string | number;
    }>(
      `SELECT id, email, staff_role, auth_status, auth_revision
       FROM users
       WHERE id = ANY($1::uuid[])
       ORDER BY id
       FOR UPDATE`,
      [[request.subjectUserId, request.actorUserId]],
    );
    const subject = users.rows.find((row) => row.id === request.subjectUserId);
    const actor = users.rows.find((row) => row.id === request.actorUserId);
    if (!subject) {
      throw new StaffManagementError("Staff subject user was not found");
    }
    if (!actor || actor.auth_status !== "active") {
      throw new StaffManagementError(
        "Staff actor must be one active Zeros user",
      );
    }
    if (subject.email.toLowerCase() !== request.expectedEmail) {
      throw new StaffManagementError(
        "Staff subject UUID does not match CONTROL_PLANE_STAFF_EXPECTED_EMAIL",
      );
    }
    if (request.nextRole !== null && subject.auth_status !== "active") {
      throw new StaffManagementError(
        "Staff authority can be granted only to an active Zeros user",
      );
    }

    const previousRole = subject.staff_role;
    const approval = staffRoleApprovalText(request, previousRole);
    const accountRevision = Number(subject.auth_revision);
    if (previousRole === request.nextRole) {
      if (request.execute) {
        throw new StaffManagementError(
          "Staff role is already at the requested value; generate a fresh plan",
        );
      }
      return {
        state: "unchanged",
        subjectUserId: subject.id,
        actorUserId: actor.id,
        previousRole,
        nextRole: request.nextRole,
        targetFingerprint: request.targetFingerprint,
        approval: null,
        accountRevision,
      };
    }

    if (!request.execute) {
      return {
        state: "planned",
        subjectUserId: subject.id,
        actorUserId: actor.id,
        previousRole,
        nextRole: request.nextRole,
        targetFingerprint: request.targetFingerprint,
        approval,
        accountRevision,
      };
    }
    if (request.approval !== approval) {
      throw new StaffManagementError(
        "CONTROL_PLANE_STAFF_APPROVAL does not match the current target-bound plan",
      );
    }

    const nextRevision = await writeStaffRole(client, principal, request, previousRole);
    return {
      state: "changed",
      subjectUserId: subject.id,
      actorUserId: actor.id,
      previousRole,
      nextRole: request.nextRole,
      targetFingerprint: request.targetFingerprint,
      approval: null,
      accountRevision: nextRevision,
    };
  });
}

async function writeStaffRole(
  client: pg.PoolClient, principal: string, request: ValidatedStaffRoleRequest, previousRole: StaffRole | null,
) {
  const updated = await client.query<{ auth_revision: string | number }>(
    `UPDATE users
     SET staff_role = $2::staff_role,
         auth_revision = auth_revision + 1
     WHERE id = $1
     RETURNING auth_revision`,
    [request.subjectUserId, request.nextRole],
  );
  const nextRevision = Number(updated.rows[0]!.auth_revision);
  await client.query(
    `INSERT INTO staff_role_changes (
       subject_user_id, actor_user_id, previous_role, next_role,
       account_revision, deployment_channel, target_fingerprint,
       database_principal, reason
     ) VALUES ($1, $2, $3::staff_role, $4::staff_role, $5, $6, $7, $8, $9)`,
    [
      request.subjectUserId,
      request.actorUserId,
      previousRole,
      request.nextRole,
      nextRevision,
      request.channel,
      request.targetFingerprint,
      principal,
      request.reason,
    ],
  );
  await client.query(
    `INSERT INTO security_events (
       kind, user_id, account_revision, payload
     ) VALUES (
       'account.authorization_changed', $1, $2,
       jsonb_build_object(
         'reason', 'staff_role_changed',
         'previous_role', $3::text,
         'next_role', $4::text
       )
     )`,
    [request.subjectUserId, nextRevision, previousRole, request.nextRole],
  );
  return nextRevision;
}

export interface FirstStaffRequest {
  change: "grant" | "remove";
  channel: "production";
  databaseUrl: string;
  expectedEmail: string;
  developerEmail: string;
  reason: string;
  execute: boolean;
  approval?: string;
  productionConfirmed?: string;
}

// Only fixed messages are safe to return to the public workflow.
export const firstStaffRefusals = {
  firstAccount: "No active account fits the first address. Sign in with it once, then try again.",
  secondAccount: "No active account fits the second address. Sign in with it once, then try again.",
  firstIdentity: "The first account needs a confirmed WorkOS sign-in with the same address.",
  secondIdentity: "The second account needs a confirmed WorkOS sign-in with the same address.",
  different: "The two accounts must have different addresses.",
  outsideStaff: "Another account already has a staff role.",
  secondOwner: "The second account is already a platform owner.",
  removal: "Removal requires the exact pair of platform owner and developer.",
  approvalChanged: "The approval no longer matches. Create a fresh plan.",
} as const;

export class FirstStaffRefusal extends StaffManagementError {
  constructor(readonly code: keyof typeof firstStaffRefusals) {
    super(firstStaffRefusals[code]);
  }
}

function staffAddress(value: string, account: "firstAccount" | "secondAccount") {
  const address = EmailSchema.safeParse(value);
  if (!address.success) throw new FirstStaffRefusal(account);
  return address.data.toLowerCase();
}

export async function manageFirstStaff(pool: pg.Pool, input: FirstStaffRequest) {
  if (input.channel !== "production" || !["grant", "remove"].includes(input.change)) {
    throw new StaffManagementError("Invalid first staff request");
  }
  const first = staffAddress(input.expectedEmail, "firstAccount");
  const second = staffAddress(input.developerEmail, "secondAccount");
  if (first === second) throw new FirstStaffRefusal("different");
  return staffTransaction(pool, async (client, principal) => {
    const accounts = await client.query<{ id: string; email: string; staff_role: StaffRole | null; auth_revision: string }>(
      `SELECT id, email, staff_role, auth_revision FROM users
       WHERE (email=$1 OR email=$2) AND auth_status='active' AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
      [first, second],
    );
    const resolve = async (address: string, position: "first" | "second") => {
      const matches = accounts.rows.filter(row => row.email.toLowerCase() === address);
      if (matches.length !== 1) throw new FirstStaffRefusal(position === "first" ? "firstAccount" : "secondAccount");
      const account = matches[0]!;
      const links = await client.query<{ id: string; verified: string }>(
        `SELECT id, (extract(epoch FROM email_verified_at)*1000000)::bigint::text AS verified
         FROM user_identities WHERE user_id=$1 AND provider='workos' AND status='active'
           AND email_at_link=$2 AND email_verified_at IS NOT NULL FOR SHARE`,
        [account.id, address],
      );
      if (links.rows.length !== 1) throw new FirstStaffRefusal(position === "first" ? "firstIdentity" : "secondIdentity");
      return { ...account, link: links.rows[0]! };
    };
    const owner = await resolve(first, "first"), developer = await resolve(second, "second");
    const others = await client.query(
      "SELECT 1 FROM users WHERE staff_role IS NOT NULL AND id NOT IN ($1,$2) LIMIT 1", [owner.id, developer.id],
    );
    if (others.rows.length) throw new FirstStaffRefusal("outsideStaff");
    const remove = input.change === "remove";
    if (remove && (owner.staff_role !== "platform_owner" || developer.staff_role !== "developer")) {
      throw new FirstStaffRefusal("removal");
    }
    if (!remove && developer.staff_role === "platform_owner") throw new FirstStaffRefusal("secondOwner");

    const change = (account: typeof owner, role: "platform_owner" | "developer") => {
      const request = validateStaffRoleRequest({
        ...input, subjectUserId: account.id, actorUserId: owner.id,
        expectedEmail: account.email, nextRole: remove ? "none" : role,
      });
      return {
        request, roles: { previousRole: account.staff_role, nextRole: request.nextRole },
        binding: [staffRoleApprovalText(request, account.staff_role), account.auth_revision, account.link.id, account.link.verified],
      };
    };
    const a = change(owner, "platform_owner"), b = change(developer, "developer");
    const changes = [a, b].filter(item => item.roles.previousRole !== item.roles.nextRole);
    const roles = { first: a.roles, second: b.roles };
    // Bind both accounts, including an already-correct one. The approval stays in memory.
    const approval = createHash("sha256").update(JSON.stringify(["first-owner", a.binding, b.binding])).digest("hex");
    if (!input.execute) {
      return changes.length ? { state: "planned" as const, ...roles, approval }
        : { state: "unchanged" as const, ...roles, approval: null };
    }
    if (!changes.length || input.approval !== approval) throw new FirstStaffRefusal("approvalChanged");
    for (const item of changes) await writeStaffRole(client, principal, item.request, item.roles.previousRole);
    return { state: "changed" as const, ...roles, approval: null };
  });
}

async function runCli(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new StaffManagementError("DATABASE_URL is required");
  }
  const request = validateStaffRoleRequest({
    databaseUrl,
    channel: process.env.CONTROL_PLANE_STAFF_CHANNEL,
    railwayEnvironmentName: process.env.RAILWAY_ENVIRONMENT_NAME,
    execute: process.argv.includes("--execute"),
    productionConfirmed: process.env.CONTROL_PLANE_STAFF_PRODUCTION_CONFIRMED,
    approval: process.env.CONTROL_PLANE_STAFF_APPROVAL,
    subjectUserId: process.env.CONTROL_PLANE_STAFF_SUBJECT_USER_ID,
    expectedEmail: process.env.CONTROL_PLANE_STAFF_EXPECTED_EMAIL,
    actorUserId: process.env.CONTROL_PLANE_STAFF_ACTOR_USER_ID,
    nextRole: process.env.CONTROL_PLANE_STAFF_ROLE,
    reason: process.env.CONTROL_PLANE_STAFF_REASON,
  });
  const pool = createMigrationPool(databaseUrl, {maxConnections: 1});
  configureCloudTeamOwnership(pool, readCloudTeamOwnership(process.env.ZEROS_CLOUD_TEAM_OWNERSHIP));
  try {
    const result = await manageStaffRole(pool, request);
    console.log(
      `[staff] state=${result.state} channel=${request.channel} ` +
        `target=${result.targetFingerprint} subject=${result.subjectUserId} ` +
        `actor=${result.actorUserId} previous=${roleLabel(result.previousRole)} ` +
        `next=${roleLabel(result.nextRole)} revision=${result.accountRevision}`,
    );
    if (result.approval) {
      console.log(`[staff] approval=${result.approval}`);
    }
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  runCli().catch((error) => {
    console.error(
      `[staff] failed: ${error instanceof Error ? error.message : "unknown error"}`,
    );
    process.exitCode = 1;
  });
}
