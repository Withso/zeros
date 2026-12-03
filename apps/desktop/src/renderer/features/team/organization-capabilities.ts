import type { OrganizationSummary } from "./control-plane";
import { getKnownPersonalOrganizationIds } from "./organization-membership-history";
import { PERSONAL_ORGANIZATION_ID } from "./personal-organization";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { isFeatureEnabled } from "../../config/release-channel";
import { cloudOrganizationFor } from "./personal-cloud";

export type PersonalCloudApplicability = "not-applicable" | "pending" | "confirmed" | "error";

export function personalCloudApplicabilityState({
  unifiedWorkspacesEnabled,
  cloudWorkspacesEnabled,
  controlPlaneAvailable = true,
  localDevelopment,
  authStatus,
  accountStatus,
  accountSnapshotConfirmed,
}: {
  unifiedWorkspacesEnabled: boolean;
  cloudWorkspacesEnabled: boolean;
  controlPlaneAvailable?: boolean;
  localDevelopment: boolean;
  authStatus: "loading" | "authenticated" | "unauthenticated";
  accountStatus: "idle" | "loading" | "ready" | "error";
  accountSnapshotConfirmed: boolean;
}): PersonalCloudApplicability {
  if (!controlPlaneAvailable || !unifiedWorkspacesEnabled || !cloudWorkspacesEnabled || localDevelopment || authStatus === "unauthenticated") {
    return "not-applicable";
  }
  if (accountSnapshotConfirmed) return "confirmed";
  if (accountStatus === "error" || accountStatus === "ready") return "error";
  return "pending";
}

/** `unified-workspaces`: Local work belongs to this device, so unowned Local
 * rows and projects show under every owner while cloud and historical
 * organization-owned Local rows stay with their organization. */
export function localWorkShowsEverywhere(): boolean {
  return isFeatureEnabled("unified-workspaces");
}

/** Match archive owner filtering: null fails open; Personal exposes only its attached cloud. */
export function cloudWorkspacesVisibleForOrganization(
  organization: OrganizationSummary | null,
): boolean {
  if (!isFeatureEnabled("cloud-workspaces")) return false;
  if (!organization) return true;
  return organization.isPersonal
    ? Boolean(organization.cloudOrganization?.id)
    : Boolean(organization.id);
}

/** Every owner filter can include Local rows, including historical org-owned rows. */
export function localWorkspacesVisibleForOrganization(
  _organization: OrganizationSummary | null,
): boolean {
  return true;
}

export function archivedWorkspaceListCompleteForOrganization(
  localComplete: boolean,
  cloudComplete: boolean,
  organization: OrganizationSummary | null,
  personalCloudApplicability: PersonalCloudApplicability = "confirmed",
): boolean {
  if (organization?.isPersonal && ["pending", "error"].includes(personalCloudApplicability)) return false;
  const cloudVisible = organization?.isPersonal
    ? personalCloudApplicability === "confirmed" && cloudWorkspacesVisibleForOrganization(organization)
    : cloudWorkspacesVisibleForOrganization(organization);
  return (!localWorkspacesVisibleForOrganization(organization) || localComplete) &&
    (!cloudVisible || cloudComplete);
}

/** Repository choices follow their runtime owner, even before any workspace
 * rows are loaded. Never hand a cloud URI to the Local branch picker. */
export function filterProjectsForOrganization<T extends { repoRoot: string }>(
  projects: readonly T[], organization: OrganizationSummary | null, confirmedOrganizationId: string | null = null,
): T[] {
  const owner = organization?.isPersonal ? null : organization?.id ?? confirmedOrganizationId;
  const local = !owner || owner === PERSONAL_ORGANIZATION_ID || getKnownPersonalOrganizationIds().includes(owner);
  const everywhere = localWorkShowsEverywhere();
  // Personal's cloud projects: only the signed-in account's own Personal cloud.
  const cloudOwner = local ? organization?.cloudOrganization?.id ?? null : owner;
  const filtered = projects.filter(project => {
    if (!isCloudWorkspace(project.repoRoot)) return local || everywhere;
    if (!cloudOwner || !isFeatureEnabled("cloud-workspaces")) return false;
    try { return parseCloudWorkspaceKey(project.repoRoot)?.organizationId === cloudOwner.toLowerCase(); }
    catch { return false; }
  });
  return filtered.length === projects.length ? projects as T[] : filtered;
}

export type WorkspacePlacement = "local" | "cloud";

export const ORGANIZATION_HOLD_MESSAGE =
  "You're on Hold in this organization. Get Pro, or ask an owner to free a seat.";

/** Why this member can't create in an organization that allows cloud. Members
 * without Pro use existing cloud workspaces but never create them. */
export function cloudCreateSeatReason(organization: OrganizationSummary | null): string | null {
  if (organization?.seat === "hold") return ORGANIZATION_HOLD_MESSAGE;
  if (organization?.seat === "free") return "Creating a cloud workspace requires Pro.";
  return null;
}

/** One policy function for every create affordance. Server entitlements still
 * authorize provisioning; this prevents the desktop from offering an invalid
 * ownership/placement combination in the first place. */
export function canCreateWorkspaceIn(
  organization: OrganizationSummary | null,
  placement: WorkspacePlacement,
): boolean {
  if (placement === "local") return !organization || organization.isPersonal || localWorkShowsEverywhere();
  // The Personal entry creates in its account's Personal cloud only when it carries one.
  const cloud = cloudOrganizationFor(organization);
  return Boolean(
    isFeatureEnabled("cloud-workspaces") &&
    cloud &&
    cloud.workspaceCapabilities.cloud &&
    !cloudCreateSeatReason(cloud),
  );
}

export function localWorkspaceOwner(organization: OrganizationSummary | null): {
  organizationId: string | null;
  placement: "local";
};
export function localWorkspaceOwner(
  organization: OrganizationSummary | null,
  confirmedOrganizationId: string | null,
): {
  organizationId: string | null;
  placement: "local";
};
export function localWorkspaceOwner(
  organization: OrganizationSummary | null,
  confirmedOrganizationId: string | null = null,
): {
  organizationId: string | null;
  placement: "local";
} {
  const ownerId = organization?.id ?? confirmedOrganizationId;
  const isPersonal =
    ownerId === PERSONAL_ORGANIZATION_ID ||
    (organization
      ? organization.isPersonal
      : ownerId != null && getKnownPersonalOrganizationIds().includes(ownerId));
  if (ownerId && !isPersonal && !localWorkShowsEverywhere()) {
    throw new Error("Organization workspaces run in the cloud. Select Personal to create a local workspace.");
  }
  return {
    organizationId: null,
    placement: "local",
  };
}

type OrganizationOwned = {
  /** Missing and null are the durable compatibility representation for
   * device-local Personal workspaces, including pre-ownership workspaces. */
  organizationId?: string | null;
  placement?: WorkspacePlacement;
};

/** Select rows for the active semantic owner without allocating when every row
 * is visible. A null organization is a mixed-version/loading state, so it must
 * fail open: hiding local data while `/v1/me` revalidates would create a data
 * waterfall and a misleading empty screen. */
export function filterRowsForOrganization<T extends OrganizationOwned>(
  rows: readonly T[],
  organization: OrganizationSummary | null,
): T[] {
  if (!isFeatureEnabled("cloud-workspaces") && rows.some(row => row.placement === "cloud"))
    rows = rows.filter(row => row.placement !== "cloud");
  if (!organization) return rows as T[];
  const personalIds = organization.isPersonal
    ? new Set(
        organization.legacyPersonalOrganizationIds ??
          getKnownPersonalOrganizationIds(),
      )
    : null;
  const unownedLocal = !organization.isPersonal && localWorkShowsEverywhere()
    ? new Set(getKnownPersonalOrganizationIds())
    : null;
  // Personal's cloud rows: only the signed-in account's own Personal cloud, never a known earlier Personal id.
  const personalCloud = organization.isPersonal ? organization.cloudOrganization?.id.toLowerCase() ?? null : null;
  const filtered = rows.filter((row) =>
    organization.isPersonal
      ? row.placement === "cloud"
        ? personalCloud !== null && row.organizationId?.toLowerCase() === personalCloud
        : row.organizationId == null ||
          row.organizationId === organization.id ||
          personalIds!.has(row.organizationId!)
      : unownedLocal
        ? row.organizationId === organization.id ||
          (row.placement !== "cloud" &&
            (row.organizationId == null || unownedLocal.has(row.organizationId)))
        : organization.legacyFlat
          ? row.organizationId == null || row.organizationId === organization.id
          : row.organizationId === organization.id,
  );
  return filtered.length === rows.length ? (rows as T[]) : filtered;
}
