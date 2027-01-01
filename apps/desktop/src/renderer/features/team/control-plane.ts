// ──────────────────────────────────────────────────────────
// Control-plane client — the desktop app's door to organizations, membership, and
// invitations in apps/control-plane/.
//
// Auth: every call carries the CURRENT WorkOS access token from the app's
// existing session (main owns refresh/rotation via auth-session.ts — we read,
// never manage). The backend verifies it against the JWKS and decides
// authorization in Postgres; the client sends identity, nothing more.
//
// Config: VITE_CONTROL_PLANE_URL (unset → organization context is unavailable;
// local-only legacy behavior remains usable).
// ──────────────────────────────────────────────────────────

import type { z } from "zod";
import {
  RemoteAccessPauseSchema, RemoteMachineDetailSchema, RemoteMachineListSchema, type RemoteMachinePersonSchema, type RemoteMachineSettingsSchema,
} from "@zeros/protocol/remote-machines";
import { RemotePullRequestStateSchema, type RemotePullRequestAction, type RemoteGithubSourcesLook, type RemotePullRequestLook } from "@zeros/protocol/remote-github";
import { getSession, type AuthUser } from "../auth/auth-store";
import { controlPlaneFetch } from "../update/control-plane-fetch";
import { cloudRequestCensus } from "../../platform/cloud-request-census";
import {
  normalizeOrganizationSummary,
  type OrganizationSummaryWire,
} from "./organization-summary";

export const CONTROL_PLANE_URL: string | null =
  (import.meta.env.VITE_CONTROL_PLANE_URL as string | undefined)?.replace(
    /\/+$/,
    "",
  ) || null;

export type OrganizationRole = "owner" | "admin" | "member";
/** The member's seat in a collaborative organization. A member without Pro
 * beyond the free allowance is on Hold: still a member, without the
 * organization's cloud workspaces and chats. */
export type OrganizationSeat = "pro" | "free" | "hold";
/** Compatibility name used by the pre-hierarchy Administration components. */
export type TeamRole = OrganizationRole;

export type OrganizationSummary = {
  id: string;
  slug: string;
  name: string;
  /** Small raster logo as a data: URL (png/jpeg/webp), or null. */
  logo: string | null;
  role: OrganizationRole;
  /** Wire contract read by released desktops, web and iOS: an account's
   * default organization. Never a reason for a screen to differ. */
  isPersonal: boolean;
  /** The signed-in account's own default organization (D26). Absent from an
   * older control plane, where the one `isPersonal` row is the account's own. */
  isDefault?: boolean;
  /** Renderer-only compatibility evidence for device Personal. Never sent as
   * server ownership; changing this snapshot invalidates local list memos. */
  legacyPersonalOrganizationIds?: readonly string[];
  /** Mixed-version marker for a pre-hierarchy flat Team response. */
  legacyFlat?: boolean;
  defaultTeamId: string | null;
  workspaceCapabilities: { local: boolean; cloud: boolean };
  teamCapabilities: { multiple: false; canCreate: false };
  /** Absent from an older control plane, and from a default organization
   * whose cloud is not offered. */
  seat?: OrganizationSeat;
  /** §16: "membership" once every member may open the organization's cloud workspaces; absent from an older control plane. */
  workspaceAccess?: "membership";
  /** Whether people can be invited now; a default organization's wait for
   * team plans (D58). Absent from an older control plane. */
  invitations?: { available: boolean };
};
export type TeamSummary = OrganizationSummary;

/** Product-wide staff role. NOT an OrganizationRole and never comparable to
 *  one — it says "works on Zeros", not "may do X in this organization".
 *  null ⇒ ordinary user.
 *  Backed by `users.staff_role` and re-read from Postgres on every request;
 *  see apps/control-plane/migrations/0007_staff_role.sql. */
export type StaffRole = "platform_owner" | "developer" | "support_admin";

export type Me = {
  user: {
    id: string;
    email: string;
    displayName: string | null;
    avatarUrl?: string | null;
    staffRole: StaffRole | null;
  };
  /** Server-computed product capabilities. Optional only for safe compatibility
   * with an older control plane; absence always means disabled. */
  capabilities?: {
    createOrganization: boolean;
    pro?: boolean;
    /** This person may use other computers. */
    remoteMachines?: boolean;
    remoteUsage?: boolean;
  };
  organizations?: OrganizationSummary[];
  /** Compatibility mirror returned by the control plane. */
  teams: TeamSummary[];
};

export type TeamMember = {
  id: string;
  email: string;
  display_name: string | null;
  role: TeamRole;
  created_at: string;
  seat?: OrganizationSeat;
};

export type TeamInvitation = {
  id: string;
  email: string;
  role: TeamRole;
  expires_at: string;
  created_at: string;
};

export type CreatedInvitation = {
  id: string;
  expiresAt: string;
  /** Returned exactly ONCE at creation; never retrievable again. */
  token: string;
  acceptUrl: string;
};

/** Structured API error — `code` mirrors the backend's error codes
 *  (last_owner, wrong_account, …) so UI can special-case. */
export class ControlPlaneError extends Error {
  retryAfterMs?: number;

  constructor(
    public status: number,
    public code: string,
    message: string,
    /** Team sharing's agent_login_required names the agent the person must connect. */
    public agent?: "claude" | "codex" | "cursor",
    /** Creator pays: whose login agent_login_required names (absent from an older control plane). */
    public loginRequiredFrom?: "self" | "creator",
  ) {
    super(message);
  }
}

export type AccountSession = {
  id: string;
  kind: "web" | "desktop" | "ios" | "android" | "windows" | "linux" | "unknown";
  name: string;
  /** A computer that may not be a Mac (absent from an older control plane). */
  computer?: boolean;
  signedInAt: string;
  lastSeenAt: string;
  isCurrent: boolean;
};

export function accountSessionKey(user: AuthUser | null | undefined): string | null {
  return user ? JSON.stringify([user.accountId ?? user.sub, user.sessionId ?? null]) : null;
}

export async function withLegacyOrganizationSettingsFallback<T>(
  organizationRequest: () => Promise<T>,
  legacyTeamRequest: () => Promise<T>,
): Promise<T> {
  try {
    return await organizationRequest();
  } catch (error) {
    if (!(error instanceof ControlPlaneError) || error.status !== 404) {
      throw error;
    }
    return legacyTeamRequest();
  }
}

async function request<T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  expectedSessionKey?: string,
): Promise<T> {
  if (!CONTROL_PLANE_URL) {
    throw new ControlPlaneError(
      0,
      "not_configured",
      "Control plane URL not configured",
    );
  }
  const session = await getSession();
  const token = session?.access_token;
  if (!token) {
    throw new ControlPlaneError(401, "signed_out", "You're not signed in");
  }
  if (expectedSessionKey !== undefined && accountSessionKey(session.user) !== expectedSessionKey)
    throw new ControlPlaneError(409, "account_changed", "Your sign-in changed. Reopen Account settings.");
  const res = await controlPlaneFetch(`${CONTROL_PLANE_URL}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const parsed = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    throw new ControlPlaneError(
      res.status,
      parsed?.error?.code ?? "request_failed",
      parsed?.error?.message ?? `Request failed (${res.status})`,
    );
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

const MACHINES = "/v1/remote-hosts/machines";

export const controlPlane = {
  listAccountSessions: (key: string) =>
    request<{ sessions: AccountSession[] }>("GET", "/v1/auth/sessions", undefined, key),
  revokeAccountSession: (key: string, id: string) =>
    request<{ revoked: number }>("DELETE", `/v1/auth/sessions/${encodeURIComponent(id)}`, undefined, key),
  revokeOtherAccountSessions: (key: string) =>
    request<{ revoked: number }>("POST", "/v1/auth/sessions/revoke-others", undefined, key),

  me: async (): Promise<Me> => {
    cloudRequestCensus.route("account_me");
    const raw = await request<
      Omit<Me, "organizations" | "teams"> & {
        organizations?: OrganizationSummaryWire[];
        teams?: OrganizationSummaryWire[];
      }
    >("GET", "/v1/me");
    const rows = raw.organizations ?? raw.teams ?? [];
    const organizations = rows.map(normalizeOrganizationSummary);
    return { ...raw, organizations, teams: organizations };
  },

  createOrganization: (name: string, logo?: string | null) =>
    request<{ organization: OrganizationSummary }>(
      "POST",
      "/v1/organizations",
      { name, ...(logo ? { logo } : {}) },
    ),

  getOrganizationSettings: (organizationId: string, scope = "*") =>
    withLegacyOrganizationSettingsFallback(
      () => {
        cloudRequestCensus.route("org_settings");
        return request<{
          scope: string;
          doc: Record<string, unknown>;
          updated_at: string | null;
          localOnly?: boolean;
        }>(
          "GET",
          `/v1/organizations/${organizationId}/settings?scope=${encodeURIComponent(scope)}`,
        );
      },
      () => {
        cloudRequestCensus.route("org_settings");
        return request<{
          scope: string;
          doc: Record<string, unknown>;
          updated_at: string | null;
          localOnly?: boolean;
        }>(
          "GET",
          `/v1/teams/${organizationId}/settings?scope=${encodeURIComponent(scope)}`,
        );
      },
    ),

  /** Compatibility operation: the flat-Team route now creates an organization
   *  and its default child team. New UI creates organizations in the web app. */
  createTeam: (name: string, logo?: string | null) =>
    request<{
      team: { id: string; slug: string; name: string; logo: string | null };
    }>("POST", "/v1/teams", { name, ...(logo ? { logo } : {}) }),

  /** Partial update: rename and/or change the logo (logo: null clears it). */
  updateTeam: (
    teamId: string,
    patch: { name?: string; logo?: string | null },
  ) => request<{ team: TeamSummary }>("PATCH", `/v1/teams/${teamId}`, patch),

  /** Owner-only soft delete; pending invitations are revoked server-side. */
  deleteTeam: (teamId: string) =>
    request<{ ok: true }>("DELETE", `/v1/teams/${teamId}`),

  listMembers: (teamId: string) =>
    request<{ members: TeamMember[] }>("GET", `/v1/teams/${teamId}/members`),

  setMemberRole: (teamId: string, userId: string, role: TeamRole) =>
    request<{ ok: true }>("PATCH", `/v1/teams/${teamId}/members/${userId}`, {
      role,
    }),

  removeMember: (teamId: string, userId: string) =>
    request<{ ok: true }>("DELETE", `/v1/teams/${teamId}/members/${userId}`),

  createInvitation: (teamId: string, email: string, role: "admin" | "member") =>
    request<{ invitation: CreatedInvitation }>(
      "POST",
      `/v1/teams/${teamId}/invitations`,
      { email, role },
    ),

  listInvitations: (teamId: string) =>
    request<{ invitations: TeamInvitation[] }>(
      "GET",
      `/v1/teams/${teamId}/invitations`,
    ),

  revokeInvitation: (teamId: string, invitationId: string) =>
    request<{ ok: true }>(
      "DELETE",
      `/v1/teams/${teamId}/invitations/${invitationId}`,
    ),

  /** Computers people control from another device, and who may use each. */
  selectUsage: (machineIds: string[], organizationId: string | null) =>
    request<void>("POST", `${MACHINES}/usage`, { machineIds, organizationId }),
  listMachines: async () => RemoteMachineListSchema.parse(await request<unknown>("GET", MACHINES)).machines,
  machine: async (machineId: string) => RemoteMachineDetailSchema.parse(await request<unknown>("GET", `${MACHINES}/${machineId}?updates=1&elsewhere=1`)),
  remoteAccessPause: async () => RemoteAccessPauseSchema.parse(await request<unknown>("GET", "/v1/remote-hosts/pause")),
  setRemoteAccessPause: async (paused: boolean) => RemoteAccessPauseSchema.parse(await request<unknown>("PUT", "/v1/remote-hosts/pause", { paused, reason: null })),
  /** The pull request of one workspace's branch there, as this person sees it on GitHub. */
  remotePullRequest: async (look: RemotePullRequestLook) => RemotePullRequestStateSchema.parse(await request<unknown>("POST", "/v1/remote-hosts/pull-request", look)),
  /** What a new workspace there can go on with, as this person sees it on GitHub. Its answer is Cloud's (cloud-source-direct.ts). */
  remoteGithubSources: (look: RemoteGithubSourcesLook) => request<unknown>("POST", "/v1/remote-hosts/github-sources", look),
  /** Its answer is Cloud's for the same operation (cloud-github-pr.ts). */
  remotePullRequestAct: async (action: RemotePullRequestAction) => (await request<{ result: unknown }>("POST", "/v1/remote-hosts/pull-request/act", action)).result,
  setMachineRules: (machineId: string, change: z.input<typeof RemoteMachineSettingsSchema>) =>
    request<void>("PATCH", `${MACHINES}/${machineId}`, change),
  setMachinePerson: (machineId: string, accountId: string, person: z.input<typeof RemoteMachinePersonSchema>) =>
    request<void>("PUT", `${MACHINES}/${machineId}/people/${accountId}`, person),
  removeMachinePerson: (machineId: string, accountId: string) => request<void>("DELETE", `${MACHINES}/${machineId}/people/${accountId}`),

  acceptInvitation: (token: string) =>
    request<{ team: { id: string; slug: string; name: string } }>(
      "POST",
      "/v1/invitations/accept",
      { token },
    ),

  /** The team settings doc (the engine's `team` resolve layer). */
  getTeamSettings: (teamId: string, scope = "*") =>
    request<{
      scope: string;
      doc: Record<string, unknown>;
      updated_at: string | null;
    }>(
      "GET",
      `/v1/teams/${teamId}/settings?scope=${encodeURIComponent(scope)}`,
    ),
};
