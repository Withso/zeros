import { isFeatureEnabled } from "../../config/release-channel";
import type { Me, OrganizationSummary } from "./control-plane";

/** Device-local selection key, never a server tenant or workspace owner ID.
 * Persisted in the existing active-selection key; do not rename without a
 * migration. Personal workspace rows use organizationId: null. With
 * `unified-workspaces` and a signed-in account it is read as the account's
 * default organization (see `desktopOrganizationChoices`). */
export const PERSONAL_ORGANIZATION_ID = "local-personal";

export const PERSONAL_ORGANIZATION: OrganizationSummary = Object.freeze({
  id: PERSONAL_ORGANIZATION_ID,
  slug: "personal",
  name: "Personal",
  logo: null,
  role: "owner",
  isPersonal: true,
  defaultTeamId: null,
  workspaceCapabilities: Object.freeze({ local: true, cloud: false }),
  teamCapabilities: Object.freeze({ multiple: false, canCreate: false }),
});

const personalOnly: readonly OrganizationSummary[] = Object.freeze([
  PERSONAL_ORGANIZATION,
]);
export type OrganizationList = Pick<Me, "organizations" | "teams">;
const choicesBySnapshot = new WeakMap<OrganizationList, readonly OrganizationSummary[]>();

/** The device entry that stands in for an organization: signed out, without a
 * control plane, in local development, or before an account snapshot names a
 * default organization. Never a server owner. */
/** The agent model owner of the device entry. An organization's is its id,
 * the default organization's included. Persisted in saved model lists and
 * sent to the engine; do not rename without a migration. */
export const DEVICE_MODEL_OWNER = "personal";

export function agentModelOwner(
  organization: Pick<OrganizationSummary, "id"> | null | undefined,
): string {
  return organization && !isDeviceOrganizationEntry(organization)
    ? organization.id
    : DEVICE_MODEL_OWNER;
}

export function isDeviceOrganizationEntry(
  organization: Pick<OrganizationSummary, "id"> | null | undefined,
): boolean {
  return organization?.id === PERSONAL_ORGANIZATION_ID;
}

/** The signed-in account's own default organization in a `/v1/me` snapshot.
 * A current control plane names it with `isDefault`; an older one sends only
 * `isPersonal`, and then the one such row is the account's own. */
export function accountDefaultOrganization(
  me: OrganizationList | null | undefined,
): OrganizationSummary | null {
  return accountDefaultOrganizations(me)[0] ?? null;
}

/** As `accountDefaultOrganization`, every row an older control plane marks
 * `isPersonal` (it never admitted members to another person's). */
export function accountDefaultOrganizations(
  me: OrganizationList | null | undefined,
): OrganizationSummary[] {
  const rows = (me ? me.organizations ?? me.teams ?? [] : []).filter(
    (row) => row.id !== PERSONAL_ORGANIZATION_ID,
  );
  return rows.some((row) => typeof row.isDefault === "boolean")
    ? rows.filter((row) => row.isDefault === true)
    : rows.filter((row) => row.isPersonal);
}

/** The organizations a person can select. One device entry without an account
 * snapshot. With `unified-workspaces`, a signed-in account selects its default
 * organization directly, as any other organization, listed first (D26); the
 * device entry remains only while no snapshot names that organization. Without
 * the flag (stable), the device entry replaces the server default row exactly
 * as released desktops do. Preserve the raw Me snapshot separately for account
 * authorization and migration of old local ownership metadata. */
export function desktopOrganizationChoices(
  me: OrganizationList | null,
): readonly OrganizationSummary[] {
  if (!me) return personalOnly;
  const cached = choicesBySnapshot.get(me);
  if (cached) return cached;
  const rows = (me.organizations ?? me.teams).filter(
    (organization) => organization.id !== PERSONAL_ORGANIZATION_ID,
  );
  const own = isFeatureEnabled("unified-workspaces")
    ? accountDefaultOrganization(me)
    : null;
  let choices: readonly OrganizationSummary[];
  if (own) {
    choices = [
      cloudAvailableHere(own),
      ...rows.filter((organization) => organization !== own),
    ];
  } else {
    const collaborative = rows.filter((organization) => !organization.isPersonal);
    choices = collaborative.length
      ? [PERSONAL_ORGANIZATION, ...collaborative]
      : personalOnly;
  }
  choicesBySnapshot.set(me, choices);
  return choices;
}

/** The selectable default organization of this snapshot, or null where the
 * device entry stands in for it. */
export function selectableDefaultOrganization(
  me: OrganizationList | null,
): OrganizationSummary | null {
  const first = desktopOrganizationChoices(me)[0] ?? null;
  return first && !isDeviceOrganizationEntry(first) && first.isPersonal ? first : null;
}

/** A default organization's cloud reaches this client only where cloud
 * workspaces ship, as its separate cloud owner did before. */
function cloudAvailableHere(organization: OrganizationSummary): OrganizationSummary {
  if (!organization.workspaceCapabilities.cloud || isFeatureEnabled("cloud-workspaces"))
    return organization;
  const { seat: _seat, ...rest } = organization;
  return Object.freeze({
    ...rest,
    workspaceCapabilities: Object.freeze({ ...organization.workspaceCapabilities, cloud: false }),
  });
}
