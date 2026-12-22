import type { OrganizationSummary } from "../team/control-plane";
import { getActiveOrganizationIdSnapshot, getActiveOrganizationSnapshot } from "../team/team-store";

/**
 * Whether the work on a computer shows under the organization chosen now. A
 * personal computer (null) belongs under Personal, which for a signed-in
 * person is an organization with an id of its own. Not known yet (undefined)
 * is nobody's, rather than a guess.
 */
export function machineShownHere(owner: string | null | undefined, chosen = getActiveOrganizationIdSnapshot()): boolean {
  if (owner !== null) return owner !== undefined && owner === chosen;
  const organization = getActiveOrganizationSnapshot();
  return organization ? machineShownUnder(owner, organization) : chosen === null;
}

/** The same for an organization that isn't, or is no longer, the one chosen. */
export function machineShownUnder(owner: string | null | undefined, organization: Pick<OrganizationSummary, "id" | "isPersonal" | "isDefault">): boolean {
  // Someone else's Personal can be listed here too, and is not this person's.
  return owner === null ? organization.isPersonal && organization.isDefault !== false : owner === organization.id;
}
