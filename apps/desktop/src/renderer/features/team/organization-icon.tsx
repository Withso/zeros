import { Building2, LaptopMinimal, UserRound } from "lucide-react";
import type { OrganizationSummary } from "./control-plane";
import { localWorkShowsEverywhere } from "./organization-capabilities";
import { isDeviceOrganizationEntry } from "./personal-organization";

/** The device entry is a person (or this Mac); every organization, a default
 * one included, is a building. */
export function OrganizationIcon({
  organization,
}: {
  organization: Pick<OrganizationSummary, "id"> | null;
}) {
  return !organization || isDeviceOrganizationEntry(organization) ? (
    localWorkShowsEverywhere() ? <UserRound strokeWidth={1.5} /> : <LaptopMinimal strokeWidth={1.5} />
  ) : (
    <Building2 strokeWidth={1.5} />
  );
}
