// One account's organizations as a current control plane sends them: its own
// default organization (one member, the owner) and an organization of several
// members. Shared by vitest suites and UI-smoke harnesses.
import type { Me } from "../features/team/control-plane";
import { normalizeOrganizationSummary, type OrganizationSummaryWire } from "../features/team/organization-summary";

export const DEFAULT_ORGANIZATION_ID = "d3fa0170-0000-4000-8000-000000000001";
export const TEAM_ORGANIZATION_ID = "7ea40170-0000-4000-8000-000000000002";

/** The account's own default organization. Its row offers cloud while the
 * control plane's switch is on; its seat is the owner's Pro. */
export function defaultOrganizationRow(
  options: { cloud?: boolean; seat?: "pro" | "free"; id?: string; name?: string; olderServer?: boolean } = {},
): OrganizationSummaryWire {
  const cloud = options.cloud ?? false;
  return {
    id: options.id ?? DEFAULT_ORGANIZATION_ID,
    slug: `personal-${(options.id ?? DEFAULT_ORGANIZATION_ID).replaceAll("-", "")}`,
    name: options.name ?? "Ada Lovelace",
    logo: null,
    role: "owner",
    isPersonal: true,
    // A control plane before `isDefault` sends only `isPersonal`. Invitations
    // wait for team plans (D58).
    ...(options.olderServer ? {} : { isDefault: true, invitations: { available: false } }),
    defaultTeamId: null,
    workspaceCapabilities: { local: true, cloud },
    teamCapabilities: { multiple: false, canCreate: false },
    ...(cloud ? { seat: options.seat ?? "pro" } : {}),
  };
}

export function teamOrganizationRow(
  options: { id?: string; name?: string; role?: "owner" | "admin" | "member"; cloud?: boolean; olderServer?: boolean } = {},
): OrganizationSummaryWire {
  return {
    id: options.id ?? TEAM_ORGANIZATION_ID,
    slug: "acme",
    name: options.name ?? "Acme",
    logo: null,
    role: options.role ?? "admin",
    isPersonal: false,
    ...(options.olderServer ? {} : { isDefault: false, invitations: { available: true } }),
    defaultTeamId: null,
    workspaceCapabilities: { local: false, cloud: options.cloud ?? true },
    teamCapabilities: { multiple: false, canCreate: false },
    seat: "pro",
  };
}

export function accountSnapshot(rows: readonly OrganizationSummaryWire[], userId = "user-default-org"): Me {
  const organizations = rows.map(normalizeOrganizationSummary);
  return {
    user: { id: userId, email: `${userId}@example.test`, displayName: "Ada Lovelace", staffRole: null },
    organizations,
    teams: organizations,
  };
}
