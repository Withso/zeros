import { isFeatureEnabled } from "../../config/release-channel";
import { getActiveOrganizationIdSnapshot, useActiveOrganization } from "./team-store";
import { PERSONAL_ORGANIZATION_ID } from "./personal-organization";
import { getKnownPersonalOrganizationIds } from "./organization-membership-history";
import { ORGANIZATION_HOLD_MESSAGE } from "./organization-capabilities";
import { UpgradeToProButton } from "./organization-plan";

/** Retained routes can outlive an owner switch or come from a saved selection.
 * Keep their cloud forms unmounted while preserving Local entry points. A
 * member on Hold has the organization's cloud paused the same way. */
export function useOrganizationCloudPaused(): boolean {
  const organization = useActiveOrganization();
  const owner = organization?.id ?? getActiveOrganizationIdSnapshot();
  if (organization?.seat === "hold") return true;
  return !isFeatureEnabled("cloud-workspaces") && Boolean(owner) &&
    !organization?.isPersonal && owner !== PERSONAL_ORGANIZATION_ID &&
    !getKnownPersonalOrganizationIds().includes(owner!);
}

export function CloudWorkspacePausedNotice() {
  const organization = useActiveOrganization();
  const held = organization?.seat === "hold" && isFeatureEnabled("cloud-workspaces");
  if (!held) return <p className="text-fg2 text-sm">Cloud workspaces are paused</p>;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-fg2 text-sm">{ORGANIZATION_HOLD_MESSAGE}</p>
      <UpgradeToProButton organization={organization} />
    </div>
  );
}
