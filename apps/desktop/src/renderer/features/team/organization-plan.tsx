import { ArrowUpRight } from "lucide-react";
import { Button } from "../../shared/ui/primitives/button";
import { toast } from "../../shared/ui/primitives/elements";
import { shellOpenUrl } from "../../platform/app";
import { APP_BASE_URL, organizationDashboardUrl } from "./organization-links";
import { isDeviceOrganizationEntry } from "./personal-organization";
import type { OrganizationSummary } from "./control-plane";

type PlanOwner = Pick<OrganizationSummary, "id" | "seat"> | null | undefined;
const PLAN_LABEL = { pro: "Pro", free: "Free", hold: "Hold" } as const;

/** The member's plan in an account organization; Local has none. */
export function organizationPlanLabel(organization: PlanOwner): string | null {
  if (!organization?.seat || isDeviceOrganizationEntry(organization)) return null;
  return PLAN_LABEL[organization.seat];
}

/** Free and Hold seats can upgrade to Pro. */
export function canUpgradeToPro(organization: PlanOwner): organization is Pick<OrganizationSummary, "id" | "seat"> {
  return !!organization && !isDeviceOrganizationEntry(organization) &&
    (organization.seat === "free" || organization.seat === "hold");
}

/** Opens the organization's billing in the web dashboard. */
export function openUpgradeToPro(organizationId: string): void {
  void shellOpenUrl(organizationDashboardUrl(APP_BASE_URL, { organizationId, section: "billing" }))
    .catch(() => toast.error("Could not open billing"));
}

/** Beside a "requires Pro" or Hold message. */
export function UpgradeToProButton({ organization }: { organization: PlanOwner }) {
  if (!canUpgradeToPro(organization)) return null;
  return (
    <Button variant="secondary" size="compact" className="self-start" onClick={() => openUpgradeToPro(organization.id)}>
      Upgrade to Pro
      <ArrowUpRight aria-hidden="true" />
    </Button>
  );
}
