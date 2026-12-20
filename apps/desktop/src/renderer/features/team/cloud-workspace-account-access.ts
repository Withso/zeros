import type { Me } from "./control-plane";
import { getTeamStoreState, useTeams } from "./team-store";
import { isFeatureEnabled } from "../../config/release-channel";
import { defaultOrganizationCloud } from "./cloud-owner";

/** Account admission, independent of staff roles and retired preferences.
 * A known organization's Cloud entitlement must remain enabled and the member
 * must not be on Hold. Guests can have a server-granted workspace without
 * organization membership; callers still require its exact cloud target and
 * confirmed document capabilities. */
export function cloudWorkspaceAccountAccess(
  me: Me | null,
  organizationId?: string,
): boolean {
  if (!isFeatureEnabled("cloud-workspaces") || !me?.user.id) return false;
  if (!organizationId) return true;
  const organization = (me.organizations ?? me.teams ?? []).find(
    candidate => candidate.id === organizationId,
  );
  // A default organization's cloud reaches only its own account here, listed
  // with any seat; opening it without Pro answers pro_required.
  if (organization?.isPersonal) return defaultOrganizationCloud(me)?.id === organizationId;
  return !organization ||
    organization.workspaceCapabilities.cloud &&
    organization.seat !== "hold";
}

export function hasCloudWorkspaceAccountAccess(organizationId?: string): boolean {
  return cloudWorkspaceAccountAccess(getTeamStoreState().me, organizationId);
}

export function useCloudWorkspaceAccountAccess(organizationId?: string): boolean {
  const { me } = useTeams();
  return cloudWorkspaceAccountAccess(me, organizationId);
}

/** The signed-in account's name when it is `userId`, else null. The workspace
 * document carries only the creator's id; cloud access is creator-only. */
export function useSignedInUserName(userId: string | undefined): string | null {
  const { me } = useTeams();
  if (!userId || me?.user.id !== userId) return null;
  return me.user.displayName?.trim() || me.user.email || null;
}
