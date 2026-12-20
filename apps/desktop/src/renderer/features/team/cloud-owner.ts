import { isFeatureEnabled } from "../../config/release-channel";
import type { Me, OrganizationSummary } from "./control-plane";
import { desktopOrganizationChoices, selectableDefaultOrganization } from "./personal-organization";

/** The organization that owns cloud work for a selection: the selection
 * itself, when it may hold cloud work. This mirrors the control plane's gate
 * (`NOT is_personal OR cloud_organization_enabled`): an organization always
 * may, a default organization only while its row offers cloud. The device
 * entry never does. */
export function cloudOrganizationFor(selected: OrganizationSummary | null | undefined): OrganizationSummary | null {
  if (!selected) return null;
  return !selected.isPersonal || selected.workspaceCapabilities?.cloud === true ? selected : null;
}

/** The cloud owner a selection may build and create in: as `cloudOrganizationFor`,
 * except that a default organization's cloud needs its owner's Pro (the server's
 * rule for that organization), so its free seat has none (no Cloud Computer read,
 * no project build). An organization's free seat keeps its owner, as before. */
export function usableCloudOrganization(selected: OrganizationSummary | null | undefined): OrganizationSummary | null {
  const cloud = cloudOrganizationFor(selected);
  return cloud?.isPersonal && cloud.seat !== "pro" ? null : cloud;
}

/** The signed-in account's own default organization as a cloud owner, or null:
 * only with `unified-workspaces` and `cloud-workspaces`, a signed-in account and
 * a row that offers cloud. Derived from this one account snapshot, so another
 * account's rows never resolve here. */
export function defaultOrganizationCloud(me: Me | null | undefined): OrganizationSummary | null {
  if (!me?.user.id || !isFeatureEnabled("cloud-workspaces")) return null;
  const own = selectableDefaultOrganization(me);
  return own?.workspaceCapabilities.cloud ? own : null;
}

/** The selectable organizations of this account that may hold cloud work. */
export function accountCloudOrganizations(me: Me | null | undefined): OrganizationSummary[] {
  if (!me?.user.id) return [];
  return desktopOrganizationChoices(me).filter(
    (organization) => cloudOrganizationFor(organization) !== null && organization.workspaceCapabilities.cloud,
  );
}
