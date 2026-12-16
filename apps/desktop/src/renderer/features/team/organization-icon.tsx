import { Building2, LaptopMinimal, UserRound } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "../../shared/ui/primitives/avatar";
import type { OrganizationSummary } from "./control-plane";
import { localWorkShowsEverywhere } from "./organization-capabilities";
import { isDeviceOrganizationEntry } from "./personal-organization";

// Only the inline raster logo the control plane accepts; never a remote URL
// (no request leaves the app) or SVG.
const LOGO = /^data:image\/(?:png|jpeg|webp);base64,/;

export function organizationLogo(organization: { logo?: string | null } | null | undefined): string | null {
  const logo = organization?.logo;
  return typeof logo === "string" && LOGO.test(logo) ? logo : null;
}

/** The device entry is a person (or this Mac); an organization shows its
 * uploaded logo, else a building. */
export function OrganizationIcon({
  organization,
}: {
  organization: (Pick<OrganizationSummary, "id"> & { logo?: string | null }) | null;
}) {
  if (!organization || isDeviceOrganizationEntry(organization))
    return localWorkShowsEverywhere() ? <UserRound strokeWidth={1.5} /> : <LaptopMinimal strokeWidth={1.5} />;
  const logo = organizationLogo(organization);
  if (!logo) return <Building2 strokeWidth={1.5} />;
  return (
    <Avatar data-organization-logo="" className="size-3.5 rounded-sm" aria-hidden="true">
      <AvatarImage src={logo} alt="" className="rounded-sm" />
      <AvatarFallback className="bg-transparent">
        <Building2 strokeWidth={1.5} />
      </AvatarFallback>
    </Avatar>
  );
}
