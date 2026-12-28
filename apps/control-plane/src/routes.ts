import { queueCliSignIn } from "./cli-sign-in-notice.js";
// ──────────────────────────────────────────────────────────
// Organization API.
//
// The product hierarchy is Organization → Team → Member. For the first
// release every organization has exactly one persisted default team, while
// membership, billing, invitations, policy, and workspace ownership remain
// organization-scoped. `/v1/teams` is intentionally retained as a legacy
// alias for released desktop clients from the flat-Team era; its resource id
// is an ORGANIZATION id, never the new child-team id.
// ──────────────────────────────────────────────────────────

import { Hono } from "hono";
import { z } from "zod";
import type pg from "pg";
import { withUserTx, withSystemTx, type Tx } from "./db.js";
import {
  canCreateOrganization,
  HttpError,
  requireOrganizationCreationCapability,
  requireOrganizationMembership,
  requireOrganizationRole,
  type OrganizationRole,
} from "./authz.js";
import { audit } from "./audit.js";
import {
  accountProActive,
  assertInvitationCapacity,
  assertJoinCapacity,
  memberSeatsAcross,
  organizationSeats,
  type OrganizationSeat,
} from "./organization-seats.js";
import { generateInviteToken, hashInviteToken } from "./invites.js";
import {
  ORGANIZATION_ID_MAX_LENGTH,
  organizationIdCandidates,
  organizationIdProblem,
  type OrganizationIdProblem,
} from "./organization-slugs.js";
import type { EmailConfig } from "./email.js";
import { deliverInvitationEmail } from "./invitation-delivery.js";
import { rateLimit } from "./ratelimit.js";
import { mayConnect } from "./remote-hosts/staff.js";
import {createCloudAgentCredentialRoutes} from "./agent-credentials/agent-credential-routes.js";
import {DatabaseCloudAgentCredentialService} from "./agent-credentials/agent-credentials.js";
import type { CloudAgentCredentialKeys } from "./agent-credentials/agent-credential-envelope.js";
import {
  enqueueWorkOSCommand,
  workOSInvitationOrderingKey,
} from "./workos-command-outbox.js";
import type {
  WorkOSInvitationRecord,
  WorkOSManagementProvider,
} from "./workos-provider.js";
import { isNewlyReservedProviderEnvName } from "./cloud/environment-names.js";

const DEFAULT_INVITE_LINK_BASE = "https://app.zeros.build/invite";

export function inviteLink(
  rawToken: string,
  inviteLinkBase = DEFAULT_INVITE_LINK_BASE,
): string {
  return `${inviteLinkBase}?token=${encodeURIComponent(rawToken)}`;
}

const OrganizationRoleSchema = z.enum(["owner", "admin", "member"]);
const NameSchema = z.string().trim().min(1).max(80);
const EmailSchema = z.string().trim().toLowerCase().email().max(254);
const UuidSchema = z.string().uuid();
const LogoSchema = z
  .string()
  .regex(
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/,
    "Logo must be a png, jpeg, or webp data URL",
  )
  .max(200_000, "Logo image is too large — use an image under 150 KB");
const ScopeSchema = z
  .string()
  .trim()
  .regex(/^(\*|[\w.-]+(\/[\w.-]+)?)$/, "Scope must be * or a repo slug")
  .default("*");
const SettingsDocSchema = z.record(z.string(), z.unknown());
const InvitationCapabilitySchema = z.string().regex(/^[A-Za-z0-9_-]{20,200}$/);

function isSettingsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectOrganizationSettings(doc: unknown): unknown {
  if (!isSettingsObject(doc) || !isSettingsObject(doc.env)) return doc;
  const entries = Object.entries(doc.env);
  const env = entries.filter(([name]) => !isNewlyReservedProviderEnvName(name));
  return env.length === entries.length ? doc : { ...doc, env: Object.fromEntries(env) };
}

type WorkOSInvitationResolver = Pick<
  WorkOSManagementProvider,
  "findInvitationByToken" | "getInvitation"
>;

function providerHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== "object" || !("status" in error)) {
    return null;
  }
  const status = Number((error as { status: unknown }).status);
  return Number.isInteger(status) ? status : null;
}

function invalidInvitation(): HttpError {
  return new HttpError(
    404,
    "invalid_invite",
    "This invite link is no longer valid",
  );
}

async function readProviderInvitation(
  read: () => Promise<WorkOSInvitationRecord>,
): Promise<WorkOSInvitationRecord> {
  try {
    return await read();
  } catch (error) {
    const status = providerHttpStatus(error);
    if (status === 400 || status === 404 || status === 422) {
      throw invalidInvitation();
    }
    throw new HttpError(
      503,
      "auth_unavailable",
      "Invitation verification is temporarily unavailable",
    );
  }
}

function invitationMatches(
  invitation: WorkOSInvitationRecord,
  expected: {
    id: string;
    organizationId: string;
    email: string;
    role: Exclude<OrganizationRole, "owner">;
  },
): boolean {
  const role = OrganizationRoleSchema.exclude(["owner"]).safeParse(
    invitation.roleSlug,
  );
  return (
    invitation.id === expected.id &&
    invitation.state === "pending" &&
    invitation.organizationId === expected.organizationId &&
    invitation.email.toLowerCase() === expected.email.toLowerCase() &&
    role.success &&
    role.data === expected.role
  );
}

async function resolveInvitationId(
  pool: pg.Pool,
  rawToken: string,
  workosProvider?: WorkOSInvitationResolver,
): Promise<string> {
  const local = await withSystemTx(pool, (tx) =>
    tx.query<{
      id: string;
      email: string;
      role: Exclude<OrganizationRole, "owner">;
      workos_invitation_id: string | null;
      workos_organization_id: string | null;
    }>(
      `SELECT i.id, i.email, i.role, i.workos_invitation_id,
              wol.workos_organization_id
       FROM invitations i
       JOIN organizations o
         ON o.id = i.org_id AND o.deleted_at IS NULL AND NOT o.is_personal
       LEFT JOIN workos_organization_links wol
         ON wol.organization_id = i.org_id AND wol.state = 'active'
       WHERE i.token_hash = $1
         AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND i.expires_at > now()
       LIMIT 1`,
      [hashInviteToken(rawToken)],
    ),
  );
  const localInvitation = local.rows[0];
  if (localInvitation) {
    if (!workosProvider) return localInvitation.id;
    if (!localInvitation.workos_invitation_id) {
      // The durable outbox has committed the Zeros invitation but has not yet
      // received WorkOS's provider object. The copied link must not bypass that
      // authority during this short window; callers can retry once prepared.
      throw new HttpError(
        503,
        "invite_preparing",
        "The invitation is still being prepared; try again",
      );
    }
    if (!localInvitation.workos_organization_id) throw invalidInvitation();
    const providerInvitation = await readProviderInvitation(() =>
      workosProvider.getInvitation(localInvitation.workos_invitation_id!),
    );
    if (
      !invitationMatches(providerInvitation, {
        id: localInvitation.workos_invitation_id,
        organizationId: localInvitation.workos_organization_id,
        email: localInvitation.email,
        role: localInvitation.role,
      })
    ) {
      throw invalidInvitation();
    }
    return localInvitation.id;
  }
  if (!workosProvider) throw invalidInvitation();

  const providerInvitation = await readProviderInvitation(() =>
    workosProvider.findInvitationByToken(rawToken),
  );
  const role = OrganizationRoleSchema.exclude(["owner"]).safeParse(
    providerInvitation.roleSlug,
  );
  if (
    providerInvitation.state !== "pending" ||
    !providerInvitation.organizationId ||
    !role.success
  ) {
    throw invalidInvitation();
  }

  const correlation = await withSystemTx(pool, async (tx) => {
    const exact = await tx.query<{ id: string }>(
      `SELECT i.id
       FROM invitations i
       JOIN workos_organization_links wol
         ON wol.organization_id = i.org_id
        AND wol.workos_organization_id = $2
        AND wol.state = 'active'
       JOIN organizations o
         ON o.id = i.org_id AND o.deleted_at IS NULL AND NOT o.is_personal
       WHERE i.workos_invitation_id = $1
         AND i.email = $3 AND i.role = $4
         AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND i.expires_at > now()
       LIMIT 1`,
      [
        providerInvitation.id,
        providerInvitation.organizationId,
        providerInvitation.email,
        role.data,
      ],
    );
    if (exact.rows[0]) return { kind: "exact" as const, id: exact.rows[0].id };

    // WorkOS can deliver the email immediately after accepting the outbox
    // command, just before the same worker transaction persists its returned
    // provider ID. Treat only that exact in-flight local command as retryable;
    // a Dashboard-created WorkOS invitation has no Zeros authorization record
    // and therefore fails closed instead of being correlated by email.
    const preparing = await tx.query(
      `SELECT 1
       FROM invitations i
       JOIN workos_organization_links wol
         ON wol.organization_id = i.org_id
        AND wol.workos_organization_id = $1
        AND wol.state = 'active'
       JOIN workos_command_outbox command
         ON command.aggregate_key = 'invitation:' || i.id::text
        AND command.operation = 'invitation.create'
        AND command.state IN ('queued', 'processing')
       WHERE i.workos_invitation_id IS NULL
         AND i.email = $2 AND i.role = $3
         AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND i.expires_at > now()
       LIMIT 1`,
      [providerInvitation.organizationId, providerInvitation.email, role.data],
    );
    return preparing.rows[0]
      ? { kind: "preparing" as const }
      : { kind: "missing" as const };
  });
  if (correlation.kind === "exact") return correlation.id;
  if (correlation.kind === "preparing") {
    throw new HttpError(
      503,
      "invite_preparing",
      "The invitation is still being prepared; try again",
    );
  }
  throw invalidInvitation();
}

/** A creator-chosen organization ID, lowercased. Never one a web route or
 * link word uses, and immutable once the organization exists. */
function requestedOrganizationId(value: unknown): string {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  const problem = organizationIdProblem(id);
  if (problem === "reserved") {
    throw new HttpError(422, "organization_id_reserved", "That organization ID is reserved. Choose another.");
  }
  if (problem) {
    throw new HttpError(
      422,
      "organization_id_invalid",
      `Use lowercase letters, numbers and single hyphens, up to ${ORGANIZATION_ID_MAX_LENGTH} characters.`,
    );
  }
  return id;
}

function parse<T>(
  schema: z.ZodType<T, unknown>,
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(
      422,
      "invalid_input",
      result.error.issues[0]?.message ?? "Invalid input",
    );
  }
  return result.data;
}

function uuidParam(value: string | undefined): string {
  const result = UuidSchema.safeParse(value);
  if (!result.success) throw new HttpError(404, "not_found", "Not found");
  return result.data;
}

async function recordOrganizationDataChange(
  tx: Tx,
  organizationId: string,
  reason: string,
): Promise<number> {
  const revision = await tx.query<{ data_revision: string | number }>(
    `UPDATE organizations
     SET data_revision = data_revision + 1
     WHERE id = $1 AND deleted_at IS NULL
     RETURNING data_revision`,
    [organizationId],
  );
  const value = Number(revision.rows[0]?.data_revision ?? 1);
  await tx.query(
    `INSERT INTO security_events (kind, org_id, data_revision, payload)
     VALUES (
       'organization.data_changed', $1, $2,
       jsonb_build_object('reason', $3::text)
     )`,
    [organizationId, value, reason],
  );
  return value;
}

async function recordOrganizationAuthorizationChange(
  tx: Tx,
  organizationId: string,
  userId: string,
  reason: string,
): Promise<number> {
  const revision = await tx.query<{
    authorization_revision: string | number;
  }>(
    `UPDATE organizations
     SET authorization_revision = authorization_revision + 1
     WHERE id = $1 AND deleted_at IS NULL
     RETURNING authorization_revision`,
    [organizationId],
  );
  const value = Number(revision.rows[0]?.authorization_revision ?? 1);
  await tx.query(
    `INSERT INTO security_events (
       kind, user_id, org_id, authorization_revision, payload
     ) VALUES (
       'organization.authorization_changed', $1, $2, $3,
       jsonb_build_object('reason', $4::text)
     )`,
    [userId, organizationId, value, reason],
  );
  return value;
}

type OrganizationRow = {
  id: string;
  slug: string;
  name: string;
  logo: string | null;
  role: OrganizationRole;
  is_personal: boolean;
  /** The member's own default (Personal) organization: is_personal and created by them. */
  is_default?: boolean;
  cloud_workspaces_allowed: boolean;
  /** cloud_organization_enabled (0262): a Personal organization's also needs its owner's Pro. */
  cloud_enabled?: boolean;
  /** CLOUD_V2_PERSONAL_CLOUD_ENABLED, as this transaction sees it (app.cloud_personal). */
  personal_cloud?: boolean;
  default_team_id: string | null;
  workos_sync_revision?: string | number;
};

export type OrganizationSummary = {
  id: string;
  slug: string;
  name: string;
  logo: string | null;
  role: OrganizationRole;
  /** Released desktops read this as "the device-local Personal entry" and keep its workspaces local.
   * It stays the organization's classification until those clients have moved to `isDefault`. */
  isPersonal: boolean;
  /** The signed-in member's own default organization, shown apart from the others (D26). It is a
   * normal organization: its owner renames it, edits its settings and manages its members. */
  isDefault: boolean;
  /** Inviting people to a default organization waits for team plans (D58): a later UI shows the
   * reason, which is also the error code the invitation route answers with. */
  invitations: OrganizationInvitationAvailability;
  defaultTeamId: string | null;
  workspaceCapabilities: { local: boolean; cloud: boolean };
  teamCapabilities: { multiple: false; canCreate: false };
  /** The signed-in member's Pro organization seat. For Personal only while its cloud is offered:
   * `pro` with the owner's Pro, else `free` (which, unlike an organization's, opens nothing). */
  seat?: OrganizationSeat;
};

/** The code a later UI shows as "Coming with team plans". */
export const PERSONAL_INVITATIONS_UNAVAILABLE = "personal_organization_invitations_unavailable";

export type OrganizationInvitationAvailability =
  | { available: true }
  | { available: false; reason: typeof PERSONAL_INVITATIONS_UNAVAILABLE };

function organizationSummary(row: OrganizationRow): OrganizationSummary {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    logo: row.logo,
    role: row.role,
    isPersonal: row.is_personal,
    isDefault: row.is_default === true,
    invitations: row.is_personal
      ? { available: false, reason: PERSONAL_INVITATIONS_UNAVAILABLE }
      : { available: true },
    defaultTeamId: row.default_team_id,
    workspaceCapabilities: {
      local: row.is_personal,
      // Display only; every authorization reads cloud_organization_enabled. A Personal row says cloud
      // is offered while the switch is on, and /v1/me adds its seat from the owner's live Pro.
      cloud: row.is_personal ? row.personal_cloud === true : row.cloud_enabled ?? row.cloud_workspaces_allowed,
    },
    teamCapabilities: { multiple: false, canCreate: false },
  };
}

function requiredOrganizationSummary(
  row: OrganizationRow | undefined,
): OrganizationSummary {
  if (!row) {
    throw new HttpError(404, "not_found", "Organization not found");
  }
  return organizationSummary(row);
}

const ORGANIZATION_SUMMARY_SQL = `
  SELECT o.id, o.slug, o.name, o.logo, om.role, o.is_personal,
         (o.is_personal AND o.created_by = om.user_id) AS is_default,
         o.cloud_workspaces_allowed, cloud_organization_enabled(o) AS cloud_enabled,
         coalesce(current_setting('app.cloud_personal', true), '0') = '1' AS personal_cloud, dt.id AS default_team_id
  FROM organizations o
  JOIN organization_members om ON om.org_id = o.id
  LEFT JOIN LATERAL (
    SELECT t.id FROM teams t
    WHERE t.org_id = o.id AND t.is_default AND t.deleted_at IS NULL
    ORDER BY t.id LIMIT 1
  ) dt ON true`;

export function createRoutes(
  pool: pg.Pool,
  email?: EmailConfig,
  options: {
    cloudAgentCredentialKeys?: CloudAgentCredentialKeys | null;
    workosEnabled?: boolean;
    workosProvider?: WorkOSInvitationResolver;
    inviteLinkBase?: string;
    /** This server lets people connect computers. */
    remoteMachines?: boolean;
    cliSignInNotices?: boolean;
  } = {},
): Hono {
  const app = new Hono();

  app.get("/v1/me", async (c) => {
    const user = c.get("user");
    await queueCliSignIn(pool, user, options.cliSignInNotices === true, c.req.header("x-zeros-cli-sign-in"))
      .catch(() => console.warn("[notifications] Could not queue a sign-in message."));
    const result = await withUserTx(pool, user.id, (tx) =>
      tx.query<OrganizationRow>(
        `${ORGANIZATION_SUMMARY_SQL}
         WHERE om.user_id = $1 AND o.deleted_at IS NULL
         ORDER BY (o.is_personal AND o.created_by = om.user_id) DESC,
                  o.is_personal DESC, o.created_at, o.id`,
        [user.id],
      ),
    );
    const collaborative = result.rows.filter((row) => !row.is_personal).map((row) => row.id);
    const { sessionId, clientKind } = user.authentication;
    const { pro, seats, sessionEnds } = await withSystemTx(pool, async (tx) => ({
      pro: await accountProActive(tx, user.id),
      seats: await memberSeatsAcross(tx, user.id, collaborative),
      // A desktop or CLI login learns when its sign-in ends, so an unattended device can warn before it stops.
      sessionEnds: clientKind !== "desktop" ? undefined : !sessionId ? null : (await tx.query<{ expires_at: Date | null }>(
        `SELECT provider_session_expires_at AS expires_at FROM auth_sessions
          WHERE provider='workos' AND provider_session_id=$1 AND user_id=$2`, [sessionId, user.id])).rows[0]?.expires_at ?? null,
    }));
    const organizations = result.rows.map((row) => {
      // A Personal organization's cloud, while offered, is usable with its owner's Pro (an organization's free seat may still open its workspaces; Personal's may not).
      const seat = row.is_personal ? row.personal_cloud ? (pro ? "pro" as const : "free" as const) : undefined : seats.get(row.id);
      return seat ? { ...organizationSummary(row), seat } : organizationSummary(row);
    });
    // Compatibility: old clients treat these tenant roots as flat Teams. The
    // provider binding is server-only and never enters the account wire shape.
    const publicUser = {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      staffRole: user.staffRole,
    };
    return c.json({
      user: publicUser,
      // Desktop sessions only: when Zeros last learned the sign-in ends (null while unknown).
      ...(sessionEnds !== undefined && { session: { expiresAt: sessionEnds?.toISOString() ?? null } }),
      workspaceAccess: "membership",
      capabilities: {
        createOrganization: canCreateOrganization(pro),
        pro,
        // The one word for both halves of the app on whether this person may use other computers. Absent is no.
        ...(options.remoteMachines && mayConnect(pool, user.staffRole) && { remoteMachines: true }),
      },
      organizations,
      teams: organizations,
    });
  });

  app.route(
    "/v1/organizations",
    createOrganizationRouter(
      pool,
      email,
      false,
      options.workosEnabled === true,
      options.inviteLinkBase ?? DEFAULT_INVITE_LINK_BASE,
    ),
  );
  app.route(
    "/v1/teams",
    createOrganizationRouter(
      pool,
      email,
      true,
      options.workosEnabled === true,
      options.inviteLinkBase ?? DEFAULT_INVITE_LINK_BASE,
    ),
  );
  if (options.cloudAgentCredentialKeys) app.route("/", createCloudAgentCredentialRoutes(
    new DatabaseCloudAgentCredentialService(pool, options.cloudAgentCredentialKeys)));


  app.post(
    "/v1/invitations/accept",
    rateLimit("invite-accept", 30, 10 * 60_000),
  );
  app.post("/v1/invitations/accept", async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const raw = typeof body.token === "string" ? body.token : "";
    if (!InvitationCapabilitySchema.safeParse(raw).success) {
      throw new HttpError(422, "invalid_input", "Missing invitation token");
    }
    const invitationId = await resolveInvitationId(
      pool,
      raw,
      options.workosProvider,
    );

    const joined = await withSystemTx(pool, async (tx) => {
      // Discover the owning organization without taking a row lock, then lock
      // the organization before revalidating and locking the invitation. Every
      // organization mutation uses this same parent-before-child order.
      const candidate = await tx.query<{ org_id: string }>(
        `SELECT i.org_id
         FROM invitations i
         JOIN organizations o
           ON o.id = i.org_id AND o.deleted_at IS NULL AND NOT o.is_personal
         WHERE i.id = $1
           AND i.accepted_at IS NULL AND i.revoked_at IS NULL
           AND i.expires_at > now()`,
        [invitationId],
      );
      const candidateOrganizationId = candidate.rows[0]?.org_id;
      if (!candidateOrganizationId) {
        throw new HttpError(
          404,
          "invalid_invite",
          "This invite link is no longer valid",
        );
      }
      const organization = await tx.query(
        `SELECT 1 FROM organizations
         WHERE id = $1 AND deleted_at IS NULL AND NOT is_personal
         FOR UPDATE`,
        [candidateOrganizationId],
      );
      if (!organization.rows[0]) {
        throw new HttpError(
          404,
          "invalid_invite",
          "This invite link is no longer valid",
        );
      }
      const invitationResult = await tx.query<{
        id: string;
        org_id: string;
        email: string;
        role: OrganizationRole;
      }>(
        `SELECT i.id, i.org_id, i.email, i.role
         FROM invitations i
         WHERE i.id = $1
           AND i.org_id = $2
           AND i.accepted_at IS NULL AND i.revoked_at IS NULL
           AND i.expires_at > now()
         FOR UPDATE OF i`,
        [invitationId, candidateOrganizationId],
      );
      const invitation = invitationResult.rows[0];
      if (!invitation) {
        throw new HttpError(
          404,
          "invalid_invite",
          "This invite link is no longer valid",
        );
      }
      if ((!user.identity.verifiedEmail || invitation.email.toLowerCase() !== user.identity.verifiedEmail.trim().toLowerCase())) {
        throw new HttpError(
          403,
          "wrong_account",
          `This invite was sent to ${maskEmail(invitation.email)}`,
        );
      }

      const existingMembership = await tx.query(
        `SELECT 1 FROM organization_members WHERE org_id = $1 AND user_id = $2`,
        [invitation.org_id, user.id],
      );
      if (!existingMembership.rowCount) {
        await assertJoinCapacity(tx, invitation.org_id, user.id);
      }
      const membershipAggregateKey = `membership:${invitation.org_id}:${user.id}`;
      const insertedMembership = await tx.query(
        `INSERT INTO organization_members (
           org_id, user_id, role, workos_sync_revision
         )
         VALUES (
           $1, $2, $3,
           COALESCE(
             (
               SELECT MAX(aggregate_revision) + 1
               FROM workos_command_outbox
               WHERE aggregate_key = $4
             ),
             1
           )
         )
         ON CONFLICT (org_id, user_id) DO NOTHING
         RETURNING user_id`,
        [invitation.org_id, user.id, invitation.role, membershipAggregateKey],
      );
      const effectiveRole = await tx.query<{
        role: OrganizationRole;
        membership_source: string;
        workos_sync_revision: string | number;
        workos_membership_id: string | null;
      }>(
        `SELECT role, membership_source, workos_sync_revision,
                workos_membership_id
         FROM organization_members
         WHERE org_id = $1 AND user_id = $2`,
        [invitation.org_id, user.id],
      );
      await tx.query(
        `INSERT INTO team_members (team_id, org_id, user_id, role)
         SELECT t.id, t.org_id, $2,
                CASE WHEN $3 IN ('owner', 'admin')
                     THEN 'maintainer'::team_role ELSE 'member'::team_role END
         FROM teams t
         WHERE t.org_id = $1 AND t.is_default AND t.deleted_at IS NULL
         ON CONFLICT (team_id, user_id) DO NOTHING`,
        [invitation.org_id, user.id, effectiveRole.rows[0]!.role],
      );
      const acceptedInvitation = await tx.query<{
        workos_invitation_id: string | null;
        workos_sync_revision: string | number;
      }>(
        `UPDATE invitations
         SET accepted_at = now(),
             workos_sync_revision = workos_sync_revision + 1
         WHERE id = $1
         RETURNING workos_invitation_id, workos_sync_revision`,
        [invitation.id],
      );
      if (insertedMembership.rowCount) {
        await recordOrganizationAuthorizationChange(
          tx,
          invitation.org_id,
          user.id,
          "zeros_member_joined",
        );
      } else {
        // The user was already a member, but consuming the invitation still
        // changes the pending-invitation view for organization administrators.
        await recordOrganizationDataChange(
          tx,
          invitation.org_id,
          "zeros_invitation_accepted",
        );
      }
      if (options.workosEnabled) {
        const invitationState = acceptedInvitation.rows[0]!;
        const orderingKey = workOSInvitationOrderingKey(
          invitation.org_id,
          invitation.email,
        );
        // The user consumed a capability through Zeros' exact-recipient
        // authorization boundary. Retire every provider-side copy before
        // creating the coarse WorkOS membership so a delayed provider invite
        // cannot later re-add access.
        await enqueueWorkOSCommand(tx, {
          operation: "invitation.revoke",
          idempotencyKey: `invitation.${invitation.id}.${invitationState.workos_sync_revision}`,
          aggregateKey: `invitation:${invitation.id}`,
          orderingKey,
          aggregateRevision: Number(invitationState.workos_sync_revision),
          organizationId: invitation.org_id,
          providerObjectId: invitationState.workos_invitation_id,
          payload: {
            localInvitationId: invitation.id,
            email: invitation.email,
            role: invitation.role,
          },
        });
        if (
          user.identity.provider === "workos" &&
          effectiveRole.rows[0]!.membership_source !== "scim"
        ) {
          const member = effectiveRole.rows[0]!;
          await enqueueWorkOSCommand(tx, {
            operation: member.workos_membership_id
              ? "membership.update"
              : "membership.create",
            idempotencyKey: `membership.${invitation.org_id}.${user.id}.${member.workos_sync_revision}`,
            aggregateKey: membershipAggregateKey,
            orderingKey,
            aggregateRevision: Number(member.workos_sync_revision),
            organizationId: invitation.org_id,
            userId: user.id,
            providerObjectId: member.workos_membership_id,
            payload: {
              workosUserId: user.identity.subject,
              role: member.role,
            },
          });
        }
      }
      await audit(tx, invitation.org_id, user.id, "member.joined", {
        invitation: invitation.id,
      });
      const result = await tx.query<OrganizationRow>(
        `${ORGANIZATION_SUMMARY_SQL}
         WHERE o.id = $1 AND om.user_id = $2`,
        [invitation.org_id, user.id],
      );
      return requiredOrganizationSummary(result.rows[0]);
    });
    return c.json({ organization: joined, team: joined });
  });

  return app;
}

function createOrganizationRouter(
  pool: pg.Pool,
  email: EmailConfig | undefined,
  legacy: boolean,
  workosEnabled: boolean,
  inviteLinkBase: string,
): Hono {
  const app = new Hono();
  const param = (c: { req: { param(name: string): string } }): string =>
    uuidParam(c.req.param("organization"));

  app.post("/", async (c) => {
    const user = c.get("user");
    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const name = parse(NameSchema, body.name);
    const logo = body.logo == null ? null : parse(LogoSchema, body.logo);
    // The creator's chosen ID, or the name's own ID and then its `-org` form.
    const chosen = body.slug == null || body.slug === ""
      ? null
      : requestedOrganizationId(body.slug);
    const organization = await withSystemTx(pool, async (tx) => {
      requireOrganizationCreationCapability(await accountProActive(tx, user.id));
      const candidates = chosen ? [chosen] : organizationIdCandidates(name);
      let root: OrganizationRow | undefined;
      for (const slug of candidates) {
        const result = await tx.query<OrganizationRow>(
          `INSERT INTO organizations (
             slug, name, logo, created_by, is_personal,
             cloud_workspaces_allowed
           )
           VALUES ($1, $2, $3, $4, false, true)
           ON CONFLICT (slug) DO NOTHING
           RETURNING id, slug, name, logo, is_personal,
                     cloud_workspaces_allowed, workos_sync_revision`,
          [slug, name, logo, user.id],
        );
        root = result.rows[0];
        if (root) break;
      }
      if (!root) {
        throw chosen
          ? new HttpError(409, "organization_id_taken", "That organization ID is taken. Choose another.")
          : new HttpError(
              409,
              "organization_id_required",
              `${candidates.join(" and ")} ${candidates.length === 1 ? "is" : "are"} taken. Choose an organization ID.`,
            );
      }
      await tx.query(
        `INSERT INTO organization_members (org_id, user_id, role)
         VALUES ($1, $2, 'owner')`,
        [root.id, user.id],
      );
      const team = await tx.query<{ id: string }>(
        `INSERT INTO teams (org_id, slug, name, is_default, created_by)
         VALUES ($1, 'default', 'Default', true, $2)
         RETURNING id`,
        [root.id, user.id],
      );
      await tx.query(
        `INSERT INTO team_members (team_id, org_id, user_id, role)
         VALUES ($1, $2, $3, 'maintainer')`,
        [team.rows[0]!.id, root.id, user.id],
      );
      if (workosEnabled && user.identity.provider === "workos") {
        await tx.query(
          `INSERT INTO workos_organization_links (
             organization_id, external_id, state
           ) VALUES ($1::uuid, $1::text, 'provisioning')`,
          [root.id],
        );
        const syncRevision = Number(root.workos_sync_revision ?? 1);
        await enqueueWorkOSCommand(tx, {
          operation: "organization.create",
          idempotencyKey: `organization.${root.id}.${syncRevision}`,
          aggregateKey: `organization:${root.id}`,
          aggregateRevision: syncRevision,
          organizationId: root.id,
          payload: { externalId: root.id, name },
        });
        await enqueueWorkOSCommand(tx, {
          operation: "membership.create",
          idempotencyKey: `membership.${root.id}.${user.id}.1`,
          aggregateKey: `membership:${root.id}:${user.id}`,
          orderingKey: workOSInvitationOrderingKey(root.id, user.email),
          aggregateRevision: 1,
          organizationId: root.id,
          userId: user.id,
          payload: {
            workosUserId: user.identity.subject,
            role: "owner",
          },
        });
      }
      await audit(tx, root.id, user.id, "organization.created", {});
      // The creator has Pro and is the only member.
      return {
        ...organizationSummary({
          ...root,
          role: "owner",
          default_team_id: team.rows[0]!.id,
        }),
        seat: "pro" as const,
      };
    });
    return legacy
      ? c.json({ team: organization }, 201)
      : c.json({ organization }, 201);
  });

  // The create form's live check, before the dynamic `/:organization` routes.
  // `?name=` answers the ID that name would get (null when the creator must
  // choose one); `?id=` answers whether a chosen ID can be used.
  app.get(
    "/id-availability",
    rateLimit("organization-id-availability", 120, 60_000),
    async (c) => {
      const user = c.get("user");
      const id = c.req.query("id");
      const name = id === undefined ? c.req.query("name") : undefined;
      if (id === undefined && name === undefined) {
        throw new HttpError(422, "invalid_input", "Pass name or id");
      }
      const answer = await withSystemTx(pool, async (tx) => {
        requireOrganizationCreationCapability(await accountProActive(tx, user.id));
        const taken = async (slugs: string[]): Promise<Set<string>> => {
          if (slugs.length === 0) return new Set();
          const result = await tx.query<{ slug: string }>(
            "SELECT lower(slug::text) AS slug FROM organizations WHERE slug = ANY($1::citext[])",
            [slugs],
          );
          return new Set(result.rows.map((row) => row.slug));
        };
        if (id !== undefined) {
          const normalized = id.trim().toLowerCase();
          const problem: OrganizationIdProblem | "taken" | null =
            organizationIdProblem(normalized) ??
            ((await taken([normalized])).has(normalized) ? "taken" : null);
          return problem
            ? { id: normalized, available: false, reason: problem }
            : { id: normalized, available: true };
        }
        const candidates = organizationIdCandidates(parse(NameSchema, name));
        const used = await taken(candidates);
        return {
          suggestion: candidates.find((slug) => !used.has(slug)) ?? null,
          candidates,
        };
      });
      return c.json(answer);
    },
  );

  app.get("/:organization", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const organization = await withUserTx(pool, user.id, async (tx) => {
      await requireOrganizationMembership(tx, orgId, user.id);
      const result = await tx.query<OrganizationRow>(
        `${ORGANIZATION_SUMMARY_SQL}
         WHERE o.id = $1 AND om.user_id = $2 AND o.deleted_at IS NULL`,
        [orgId, user.id],
      );
      return requiredOrganizationSummary(result.rows[0]);
    });
    return legacy ? c.json({ team: organization }) : c.json({ organization });
  });

  app.patch("/:organization", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (body.slug !== undefined) {
      throw new HttpError(
        422,
        "organization_id_immutable",
        "An organization's ID can't change. Rename it instead.",
      );
    }
    const name =
      body.name === undefined ? undefined : parse(NameSchema, body.name);
    const logo =
      body.logo === undefined
        ? undefined
        : body.logo === null
          ? null
          : parse(LogoSchema, body.logo);
    if (name === undefined && logo === undefined) {
      throw new HttpError(422, "invalid_input", "Nothing to update");
    }
    const organization = await withSystemTx(pool, async (tx) => {
      const { isPersonal } = await lockMemberOrganization(tx, orgId, user.id);
      await requireOrganizationRole(tx, orgId, user.id, organizationManagerRole(isPersonal));
      const updated = await tx.query<{
        name: string;
        data_revision: string | number;
        workos_sync_revision: string | number;
      }>(
        `UPDATE organizations
         SET name = COALESCE($2, name),
             logo = CASE WHEN $3 THEN logo ELSE $4 END,
             data_revision = data_revision + 1,
             workos_sync_revision = workos_sync_revision +
               CASE WHEN $2::text IS NULL THEN 0 ELSE 1 END
         WHERE id = $1 AND deleted_at IS NULL
         RETURNING name, data_revision, workos_sync_revision`,
        [orgId, name ?? null, logo === undefined, logo ?? null],
      );
      if (name !== undefined) {
        await audit(tx, orgId, user.id, "organization.renamed", { name });
      }
      if (logo !== undefined) {
        await audit(tx, orgId, user.id, "organization.logo_updated", {
          cleared: logo === null,
        });
      }
      const revision = updated.rows[0];
      if (revision) {
        await tx.query(
          `INSERT INTO security_events (kind, org_id, data_revision, payload)
           VALUES (
             'organization.data_changed', $1, $2,
             jsonb_build_object('reason', 'zeros_organization_updated')
           )`,
          [orgId, Number(revision.data_revision)],
        );
        // A default organization is never linked to WorkOS (workos_links_collaborative_only).
        if (workosEnabled && name !== undefined && !isPersonal) {
          await enqueueWorkOSCommand(tx, {
            operation: "organization.update",
            idempotencyKey: `organization.${orgId}.${revision.workos_sync_revision}`,
            aggregateKey: `organization:${orgId}`,
            aggregateRevision: Number(revision.workos_sync_revision),
            organizationId: orgId,
            payload: { externalId: orgId, name: revision.name },
          });
        }
      }
      const result = await tx.query<OrganizationRow>(
        `${ORGANIZATION_SUMMARY_SQL}
         WHERE o.id = $1 AND om.user_id = $2`,
        [orgId, user.id],
      );
      return requiredOrganizationSummary(result.rows[0]);
    });
    return legacy ? c.json({ team: organization }) : c.json({ organization });
  });

  app.get("/:organization/members", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const members = await withUserTx(pool, user.id, async (tx) => {
      await requireOrganizationMembership(tx, orgId, user.id);
      const result = await tx.query(
        `SELECT u.id, u.email, u.display_name, u.avatar_url, om.role,
                om.created_at,
                (om.membership_source = 'scim') AS directory_managed
         FROM organization_members om
         JOIN users u ON u.id = om.user_id
         WHERE om.org_id = $1
         ORDER BY om.created_at, u.id`,
        [orgId],
      );
      return result.rows;
    });
    const { seats, usage } = await withSystemTx(pool, (tx) => organizationSeats(tx, orgId));
    return c.json({
      members: members.map((member) => ({ ...member, seat: seats.get(member.id) ?? "free" })),
      seats: usage,
    });
  });

  app.patch("/:organization/members/:user", async (c) => {
    const actor = c.get("user");
    const orgId = param(c);
    const targetId = uuidParam(c.req.param("user"));
    const body = await c.req.json().catch(() => ({}));
    const role = parse(
      OrganizationRoleSchema,
      (body as { role?: unknown }).role,
    );
    await withSystemTx(pool, async (tx) => {
      const organization = await lockMemberOrganization(tx, orgId, actor.id);
      const actorRole = await requireOrganizationRole(
        tx,
        orgId,
        actor.id,
        "admin",
      );
      const target = await tx.query<{
        role: OrganizationRole;
        membership_source: string;
        workos_membership_id: string | null;
        workos_sync_revision: string | number;
        workos_user_id: string | null;
        user_email: string;
      }>(
        `SELECT om.role, om.membership_source, om.workos_membership_id,
                om.workos_sync_revision,
                ui.provider_sub AS workos_user_id, u.email AS user_email
         FROM organization_members om
         JOIN users u ON u.id = om.user_id
         LEFT JOIN user_identities ui
           ON ui.user_id = om.user_id AND ui.provider = 'workos'
          AND ui.status = 'active'
         WHERE om.org_id = $1 AND om.user_id = $2
         FOR UPDATE OF om`,
        [orgId, targetId],
      );
      const current = target.rows[0]?.role;
      if (!current) throw new HttpError(404, "not_found", "Member not found");
      if (target.rows[0]!.membership_source === "scim") {
        throw new HttpError(
          409,
          "directory_managed_membership",
          "This membership is managed by the organization's identity provider",
        );
      }
      if ((current === "owner" || role === "owner") && actorRole !== "owner") {
        throw new HttpError(
          403,
          "forbidden",
          "Only owners can change owner roles",
        );
      }
      if (current === "owner" && role !== "owner") {
        await assertNotLastOwner(tx, orgId);
        assertNotDefaultOrganizationCreator(organization, targetId);
      }
      const changed = await tx.query<{
        workos_sync_revision: string | number;
        authorization_revision: string | number;
      }>(
        `UPDATE organization_members
         SET role = $3,
             authorization_revision = authorization_revision + 1,
             workos_sync_revision = workos_sync_revision + 1
         WHERE org_id = $1 AND user_id = $2
         RETURNING workos_sync_revision, authorization_revision`,
        [orgId, targetId, role],
      );
      await tx.query(
        `UPDATE team_members
         SET role = CASE WHEN $3 IN ('owner', 'admin')
                         THEN 'maintainer'::team_role
                         ELSE 'member'::team_role END
         WHERE org_id = $1 AND user_id = $2`,
        [orgId, targetId, role],
      );
      await audit(tx, orgId, actor.id, "member.role_changed", {
        user: targetId,
        role,
      });
      const orgRevision = await tx.query<{
        authorization_revision: string | number;
      }>(
        `UPDATE organizations
         SET authorization_revision = authorization_revision + 1
         WHERE id = $1 RETURNING authorization_revision`,
        [orgId],
      );
      await tx.query(
        `INSERT INTO security_events (
           kind, user_id, org_id, authorization_revision, payload
         ) VALUES (
           'organization.authorization_changed', $1, $2, $3,
           jsonb_build_object('reason', 'zeros_member_role_changed')
         )`,
        [
          targetId,
          orgId,
          Number(orgRevision.rows[0]?.authorization_revision ?? 1),
        ],
      );
      const targetRow = target.rows[0]!;
      const memberRevision = changed.rows[0];
      if (
        workosEnabled && !organization.isPersonal &&
        targetRow.workos_user_id && memberRevision
      ) {
        await enqueueWorkOSCommand(tx, {
          operation: targetRow.workos_membership_id
            ? "membership.update"
            : "membership.create",
          idempotencyKey: `membership.${orgId}.${targetId}.${memberRevision.workos_sync_revision}`,
          aggregateKey: `membership:${orgId}:${targetId}`,
          orderingKey: workOSInvitationOrderingKey(orgId, targetRow.user_email),
          aggregateRevision: Number(memberRevision.workos_sync_revision),
          organizationId: orgId,
          userId: targetId,
          providerObjectId: targetRow.workos_membership_id,
          payload: { workosUserId: targetRow.workos_user_id, role },
        });
      }
    });
    return c.json({ ok: true });
  });

  app.delete("/:organization/members/:user", async (c) => {
    const actor = c.get("user");
    const orgId = param(c);
    const targetId = uuidParam(c.req.param("user"));
    await withSystemTx(pool, async (tx) => {
      const organization = await lockMemberOrganization(tx, orgId, actor.id);
      const selfLeave = actor.id === targetId;
      const actorRole = selfLeave
        ? await requireOrganizationMembership(tx, orgId, actor.id)
        : await requireOrganizationRole(tx, orgId, actor.id, "admin");
      const target = await tx.query<{
        role: OrganizationRole;
        membership_source: string;
        workos_membership_id: string | null;
        workos_sync_revision: string | number;
        workos_user_id: string | null;
        user_email: string;
      }>(
        `SELECT om.role, om.membership_source, om.workos_membership_id,
                om.workos_sync_revision,
                ui.provider_sub AS workos_user_id, u.email AS user_email
         FROM organization_members om
         JOIN users u ON u.id = om.user_id
         LEFT JOIN user_identities ui
           ON ui.user_id = om.user_id AND ui.provider = 'workos'
          AND ui.status = 'active'
         WHERE om.org_id = $1 AND om.user_id = $2
         FOR UPDATE OF om`,
        [orgId, targetId],
      );
      const current = target.rows[0]?.role;
      if (!current) throw new HttpError(404, "not_found", "Member not found");
      if (target.rows[0]!.membership_source === "scim") {
        throw new HttpError(
          409,
          "directory_managed_membership",
          "This membership is managed by the organization's identity provider",
        );
      }
      if (current === "owner" && !selfLeave && actorRole !== "owner") {
        throw new HttpError(
          403,
          "forbidden",
          "Only owners can remove an owner",
        );
      }
      if (current === "owner") {
        await assertNotLastOwner(tx, orgId);
        assertNotDefaultOrganizationCreator(organization, targetId);
      }
      // Audit before a self-leave: after removing the membership RLS no longer
      // permits this actor to insert an organization-scoped audit row.
      await audit(
        tx,
        orgId,
        actor.id,
        selfLeave ? "member.left" : "member.removed",
        { user: targetId },
      );
      const targetRow = target.rows[0]!;
      const relatedInvitations = await tx.query<{
        id: string;
        email: string;
        role: OrganizationRole;
        workos_invitation_id: string | null;
        workos_sync_revision: string | number;
      }>(
        `UPDATE invitations
         SET revoked_at = CASE
                            WHEN accepted_at IS NULL THEN now()
                            ELSE revoked_at
                          END,
             workos_sync_revision = workos_sync_revision +
               CASE WHEN $3::boolean THEN 1 ELSE 0 END
         WHERE org_id = $1 AND email = $2 AND revoked_at IS NULL
           AND ($3::boolean OR accepted_at IS NULL)
         RETURNING id, email, role, workos_invitation_id,
                   workos_sync_revision`,
        [orgId, targetRow.user_email, workosEnabled],
      );
      if (workosEnabled && !organization.isPersonal) {
        const orderingKey = workOSInvitationOrderingKey(
          orgId,
          targetRow.user_email,
        );
        for (const invitation of relatedInvitations.rows) {
          await enqueueWorkOSCommand(tx, {
            operation: "invitation.revoke",
            idempotencyKey: `invitation.${invitation.id}.${invitation.workos_sync_revision}`,
            aggregateKey: `invitation:${invitation.id}`,
            orderingKey,
            aggregateRevision: Number(invitation.workos_sync_revision),
            organizationId: orgId,
            providerObjectId: invitation.workos_invitation_id,
            payload: {
              localInvitationId: invitation.id,
              email: invitation.email,
              role: invitation.role,
            },
          });
        }
        if (targetRow.workos_user_id) {
          const syncRevision = Number(targetRow.workos_sync_revision) + 1;
          await enqueueWorkOSCommand(tx, {
            operation: "membership.delete",
            idempotencyKey: `membership.${orgId}.${targetId}.${syncRevision}`,
            aggregateKey: `membership:${orgId}:${targetId}`,
            orderingKey,
            aggregateRevision: syncRevision,
            organizationId: orgId,
            userId: targetId,
            providerObjectId: targetRow.workos_membership_id,
            payload: {
              workosUserId: targetRow.workos_user_id,
              role: targetRow.role,
            },
          });
        }
      }
      await tx.query(
        `DELETE FROM organization_members
         WHERE org_id = $1 AND user_id = $2`,
        [orgId, targetId],
      );
      const revision = await tx.query<{
        authorization_revision: string | number;
      }>(
        `UPDATE organizations
         SET authorization_revision = authorization_revision + 1
         WHERE id = $1 RETURNING authorization_revision`,
        [orgId],
      );
      await tx.query(
        `INSERT INTO security_events (
           kind, user_id, org_id, authorization_revision, payload
         ) VALUES (
           'organization.access_revoked', $1, $2, $3,
           jsonb_build_object('reason', $4::text)
         )`,
        [
          targetId,
          orgId,
          Number(revision.rows[0]?.authorization_revision ?? 1),
          selfLeave ? "zeros_member_left" : "zeros_member_removed",
        ],
      );
    });
    return c.json({ ok: true });
  });

  app.post(
    "/:organization/invitations",
    rateLimit("invite-create", 20, 10 * 60_000),
  );
  app.post("/:organization/invitations", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const emailAddress = parse(EmailSchema, body.email);
    const role = parse(
      OrganizationRoleSchema.exclude(["owner"]).default("member"),
      body.role ?? "member",
    );
    const result = await withSystemTx(pool, async (tx) => {
      const { isPersonal } = await lockMemberOrganization(tx, orgId, user.id);
      await requireOrganizationRole(tx, orgId, user.id, "admin");
      // D58: a default organization opens to other people with team plans.
      if (isPersonal) {
        throw new HttpError(
          409,
          PERSONAL_INVITATIONS_UNAVAILABLE,
          "Inviting people to your personal organization is coming with team plans",
        );
      }
      const superseded = await tx.query<{
        id: string;
        email: string;
        role: OrganizationRole;
        workos_invitation_id: string | null;
        workos_sync_revision: string | number;
      }>(
        `UPDATE invitations
         SET revoked_at = now(),
             workos_sync_revision = workos_sync_revision + 1
         WHERE org_id = $1 AND email = $2
           AND accepted_at IS NULL AND revoked_at IS NULL
         RETURNING id, email, role, workos_invitation_id, workos_sync_revision`,
        [orgId, emailAddress],
      );
      if (workosEnabled) {
        for (const invitation of superseded.rows) {
          await enqueueWorkOSCommand(tx, {
            operation: "invitation.revoke",
            idempotencyKey: `invitation.${invitation.id}.${invitation.workos_sync_revision}`,
            aggregateKey: `invitation:${invitation.id}`,
            orderingKey: workOSInvitationOrderingKey(orgId, invitation.email),
            aggregateRevision: Number(invitation.workos_sync_revision),
            organizationId: orgId,
            providerObjectId: invitation.workos_invitation_id,
            payload: {
              localInvitationId: invitation.id,
              email: invitation.email,
              role: invitation.role,
            },
          });
        }
      }
      await assertInvitationCapacity(tx, orgId);
      const { raw, hash } = generateInviteToken();
      const created = await tx.query<{
        id: string;
        expires_at: string;
        workos_sync_revision: string | number;
      }>(
        `INSERT INTO invitations (org_id, email, role, token_hash, invited_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, expires_at, workos_sync_revision`,
        [orgId, emailAddress, role, hash, user.id],
      );
      const organization = await tx.query<{ name: string }>(
        `SELECT name FROM organizations WHERE id = $1`,
        [orgId],
      );
      await audit(tx, orgId, user.id, "member.invited", {
        email: emailAddress,
        role,
      });
      await recordOrganizationDataChange(tx, orgId, "zeros_invitation_created");
      const invitation = created.rows[0]!;
      if (workosEnabled) {
        await enqueueWorkOSCommand(tx, {
          operation: "invitation.create",
          idempotencyKey: `invitation.${invitation.id}.${invitation.workos_sync_revision}`,
          aggregateKey: `invitation:${invitation.id}`,
          orderingKey: workOSInvitationOrderingKey(orgId, emailAddress),
          aggregateRevision: Number(invitation.workos_sync_revision),
          organizationId: orgId,
          payload: {
            localInvitationId: invitation.id,
            email: emailAddress,
            role,
            ...(user.identity.provider === "workos"
              ? { inviterWorkosUserId: user.identity.subject }
              : {}),
          },
        });
      }
      return {
        id: invitation.id,
        expiresAt: invitation.expires_at,
        token: raw,
        organizationName: organization.rows[0]?.name ?? "your organization",
      };
    });
    await deliverInvitationEmail({
      email,
      workosEnabled,
      destination: emailAddress,
      organizationName: result.organizationName,
      inviterName: user.displayName ?? user.email,
      acceptUrl: inviteLink(result.token, inviteLinkBase),
    });
    return c.json(
      {
        invitation: {
          id: result.id,
          expiresAt: result.expiresAt,
          token: result.token,
          acceptUrl: inviteLink(result.token, inviteLinkBase),
        },
      },
      201,
    );
  });

  app.get("/:organization/invitations", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const invitations = await withUserTx(pool, user.id, async (tx) => {
      await requireOrganizationRole(tx, orgId, user.id, "admin");
      const result = await tx.query(
        `SELECT id, email, role, expires_at, created_at
         FROM invitations
         WHERE org_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
           AND expires_at > now()
         ORDER BY created_at DESC`,
        [orgId],
      );
      return result.rows;
    });
    return c.json({ invitations });
  });

  app.delete("/:organization/invitations/:id", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const inviteId = uuidParam(c.req.param("id"));
    await withSystemTx(pool, async (tx) => {
      await lockMemberOrganization(tx, orgId, user.id);
      await requireOrganizationRole(tx, orgId, user.id, "admin");
      const result = await tx.query<{
        email: string;
        role: OrganizationRole;
        workos_invitation_id: string | null;
        workos_sync_revision: string | number;
      }>(
        `UPDATE invitations
         SET revoked_at = now(),
             workos_sync_revision = workos_sync_revision + 1
         WHERE id = $1 AND org_id = $2
           AND accepted_at IS NULL AND revoked_at IS NULL
         RETURNING email, role, workos_invitation_id, workos_sync_revision`,
        [inviteId, orgId],
      );
      if (!result.rowCount) {
        throw new HttpError(404, "not_found", "Invitation not found");
      }
      await audit(tx, orgId, user.id, "invitation.revoked", {
        invitation: inviteId,
      });
      await recordOrganizationDataChange(tx, orgId, "zeros_invitation_revoked");
      const invitation = result.rows[0]!;
      if (workosEnabled) {
        await enqueueWorkOSCommand(tx, {
          operation: "invitation.revoke",
          idempotencyKey: `invitation.${inviteId}.${invitation.workos_sync_revision}`,
          aggregateKey: `invitation:${inviteId}`,
          orderingKey: workOSInvitationOrderingKey(orgId, invitation.email),
          aggregateRevision: Number(invitation.workos_sync_revision),
          organizationId: orgId,
          providerObjectId: invitation.workos_invitation_id,
          payload: {
            localInvitationId: inviteId,
            email: invitation.email,
            role: invitation.role,
          },
        });
      }
    });
    return c.json({ ok: true });
  });

  app.get("/:organization/teams", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const teams = await withUserTx(pool, user.id, async (tx) => {
      await requireOrganizationMembership(tx, orgId, user.id);
      const result = await tx.query(
        `SELECT t.id, t.org_id, t.slug, t.name, t.is_default,
                tm.role, t.created_at
         FROM teams t
         JOIN team_members tm
           ON tm.team_id = t.id AND tm.user_id = $2
         WHERE t.org_id = $1 AND t.deleted_at IS NULL
         ORDER BY t.is_default DESC, t.created_at, t.id`,
        [orgId, user.id],
      );
      return result.rows;
    });
    return c.json({
      teams,
      capabilities: { multiple: false, canCreate: false },
    });
  });

  app.post("/:organization/teams", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    await withUserTx(pool, user.id, async (tx) => {
      await assertCollaborativeOrganization(tx, orgId, user.id);
      await requireOrganizationRole(tx, orgId, user.id, "admin");
    });
    throw new HttpError(
      409,
      "multiple_teams_not_available",
      "Every organization uses its default team for now",
    );
  });

  app.get("/:organization/billing", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const billing = await withUserTx(pool, user.id, async (tx) => {
      await requireOrganizationMembership(tx, orgId, user.id);
      const org = await tx.query<{ is_personal: boolean }>(
        `SELECT is_personal FROM organizations
         WHERE id = $1 AND deleted_at IS NULL`,
        [orgId],
      );
      if (org.rows[0]!.is_personal) {
        return {
          applicable: false as const,
          managementAvailable: false as const,
        };
      }
      const subscription = await tx.query(
        `SELECT status, plan, seats, current_period_end, updated_at
         FROM billing_subscriptions
         WHERE org_id = $1
         ORDER BY updated_at DESC LIMIT 1`,
        [orgId],
      );
      const members = await tx.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM organization_members WHERE org_id = $1`,
        [orgId],
      );
      return {
        applicable: true as const,
        managementAvailable: false as const,
        subscription: subscription.rows[0] ?? null,
        memberCount: Number(members.rows[0]?.count ?? 0),
      };
    });
    return c.json({ billing });
  });

  app.get("/:organization/settings", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const scope = parse(ScopeSchema, c.req.query("scope") ?? "*");
    const document = await withUserTx(pool, user.id, async (tx) => {
      await requireOrganizationMembership(tx, orgId, user.id);
      // A default organization's settings are stored like any organization's.
      // Released desktops never read them: they keep Personal device-local.
      const result = await tx.query<{ doc: unknown; updated_at: string }>(
        `SELECT doc, updated_at FROM organization_settings
         WHERE org_id = $1 AND scope = $2`,
        [orgId, scope],
      );
      const row = result.rows[0];
      return row ? { ...row, doc: projectOrganizationSettings(row.doc) } : { doc: {}, updated_at: null };
    });
    return c.json({ scope, ...document });
  });

  app.put("/:organization/settings", async (c) => {
    const user = c.get("user");
    const orgId = param(c);
    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const scope = parse(ScopeSchema, body.scope ?? "*");
    const doc = parse(SettingsDocSchema, body.doc ?? {});
    await withSystemTx(pool, async (tx) => {
      const { isPersonal } = await lockMemberOrganization(tx, orgId, user.id);
      await requireOrganizationRole(tx, orgId, user.id, organizationManagerRole(isPersonal));
      const reserved = isSettingsObject(doc.env) ? Object.keys(doc.env).find(isNewlyReservedProviderEnvName) : undefined;
      if (reserved) throw new HttpError(422, "invalid_input", `${reserved} is reserved for provider startup.`);
      await tx.query(
        `INSERT INTO organization_settings (org_id, scope, doc, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, scope)
         DO UPDATE SET doc = EXCLUDED.doc, updated_by = EXCLUDED.updated_by,
                       updated_at = now()`,
        [orgId, scope, JSON.stringify(doc), user.id],
      );
      await audit(tx, orgId, user.id, "settings.updated", { scope });
      const revision = await tx.query<{ data_revision: string | number }>(
        `UPDATE organizations
         SET data_revision = data_revision + 1
         WHERE id = $1
         RETURNING data_revision`,
        [orgId],
      );
      await tx.query(
        `INSERT INTO security_events (kind, org_id, data_revision, payload)
         VALUES (
           'organization.data_changed', $1, $2,
           jsonb_build_object('reason', 'zeros_settings_updated', 'scope', $3::text)
         )`,
        [orgId, Number(revision.rows[0]!.data_revision), scope],
      );
    });
    return c.json({ ok: true });
  });

  return app;
}

type LockedOrganization = { isPersonal: boolean; createdBy: string };

/** Lock a live organization the actor belongs to, before any member or invitation row. */
async function lockMemberOrganization(
  tx: Tx,
  orgId: string,
  actorId: string,
): Promise<LockedOrganization> {
  const result = await tx.query<{ is_personal: boolean; created_by: string }>(
    `SELECT o.is_personal, o.created_by FROM organizations o
     WHERE o.id = $1 AND o.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id=o.id AND m.user_id=$2)
     FOR UPDATE OF o`,
    [orgId, actorId],
  );
  const row = result.rows[0];
  if (!row) {
    throw new HttpError(404, "not_found", "Organization not found");
  }
  return { isPersonal: row.is_personal, createdBy: row.created_by };
}

async function assertCollaborativeOrganization(
  tx: Tx,
  orgId: string,
  actorId: string,
): Promise<void> {
  if ((await lockMemberOrganization(tx, orgId, actorId)).isPersonal) {
    throw new HttpError(
      409,
      "personal_organization",
      "Personal is permanent and device-local",
    );
  }
}

/** Who may rename an organization and edit its settings. A default organization
 * keeps that with its owners until team plans decide otherwise. */
function organizationManagerRole(isPersonal: boolean): OrganizationRole {
  return isPersonal ? "owner" : "admin";
}

/** Sign-in repairs a default organization's creator back to owner
 * (ensurePersonalOrganization), so a removal or demotion would not hold. */
function assertNotDefaultOrganizationCreator(
  organization: LockedOrganization,
  targetId: string,
): void {
  if (organization.isPersonal && organization.createdBy === targetId) {
    throw new HttpError(
      409,
      "default_organization_owner",
      "A personal organization's own account stays its owner",
    );
  }
}

async function assertNotLastOwner(tx: Tx, orgId: string): Promise<void> {
  await tx.query(`SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE`, [
    orgId,
  ]);
  const result = await tx.query<{ n: string }>(
    `SELECT count(*) AS n FROM organization_members
     WHERE org_id = $1 AND role = 'owner'`,
    [orgId],
  );
  if (Number(result.rows[0]?.n ?? 0) <= 1) {
    throw new HttpError(
      409,
      "last_owner",
      "An organization must keep at least one owner",
    );
  }
}

export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  const head = local.slice(0, 2);
  return `${head}${"*".repeat(Math.max(1, local.length - 2))}@${domain}`;
}
