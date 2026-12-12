import type { OrganizationSeat, OrganizationSummary, TeamRole } from "./control-plane";

const SEATS: ReadonlySet<unknown> = new Set<OrganizationSeat>(["pro", "free", "hold"]);

export type OrganizationSummaryWire = {
  id: string;
  slug: string;
  name: string;
  logo?: string | null;
  role: TeamRole;
  isPersonal?: boolean;
  isDefault?: boolean;
  defaultTeamId?: string | null;
  workspaceCapabilities?: { local?: boolean; cloud?: boolean };
  teamCapabilities?: { multiple?: boolean; canCreate?: boolean };
  seat?: OrganizationSeat;
  invitations?: { available?: unknown };
};

/**
 * The control plane and desktop ship independently. Fill additive hierarchy
 * fields when talking to a pre-0009 server so an older flat Team is treated as
 * the collaborative organization it will become, never as Personal.
 */
export function normalizeOrganizationSummary(
  value: OrganizationSummaryWire,
): OrganizationSummary {
  const isPersonal = value.isPersonal === true;
  // A pre-hierarchy server returns none of the additive ownership fields. Its
  // one flat Team historically owned the same local collection now represented
  // by null organization ids, so the renderer must keep those rows visible
  // until a hierarchy-aware snapshot can normalize to Personal.
  const legacyFlat =
    value.isPersonal == null &&
    value.defaultTeamId == null &&
    value.workspaceCapabilities == null &&
    value.teamCapabilities == null;
  // A default organization's row says cloud while the control plane offers it,
  // with a seat from its owner's Pro; without Pro that seat opens nothing.
  // Released desktops never select that row, so it changes nothing for them.
  const cloud = isPersonal
    ? value.workspaceCapabilities?.cloud === true
    : value.workspaceCapabilities?.cloud ?? true;
  const seat: OrganizationSeat | undefined = isPersonal
    ? cloud ? value.seat === "pro" ? "pro" : "free" : undefined
    : value.seat && SEATS.has(value.seat) ? value.seat : undefined;
  return {
    id: value.id,
    slug: value.slug,
    name: value.name,
    logo: value.logo ?? null,
    role: value.role,
    isPersonal,
    ...(typeof value.isDefault === "boolean" ? { isDefault: value.isDefault } : {}),
    ...(legacyFlat ? { legacyFlat: true } : {}),
    defaultTeamId: value.defaultTeamId ?? null,
    workspaceCapabilities: { local: isPersonal, cloud },
    teamCapabilities: { multiple: false, canCreate: false },
    ...(seat ? { seat } : {}),
    ...(typeof value.invitations?.available === "boolean"
      ? { invitations: { available: value.invitations.available } }
      : {}),
  };
}

/** Whether this organization takes invitations now. An older control plane
 * omits the answer; it refused every default organization's (409). */
export function organizationInvitationsOpen(
  organization: Pick<OrganizationSummary, "isPersonal" | "invitations">,
): boolean {
  return organization.invitations?.available ?? !organization.isPersonal;
}
