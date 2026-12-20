// With `unified-workspaces` a signed-in account selects its default
// organization directly. Selections the device entry kept under its owner keys
// ("local", "personal", "local-personal") are copied to that organization's
// keys once per account and organization. Copies, not moves: signed out, the
// stable channel and older desktops keep reading the device keys unchanged.

import { getSetting, setSetting } from "../../platform/settings";
import { adoptAccountModelsOwner } from "../agent/account-model-cache";
import { adoptLocalOpenCodeModelSelection } from "../agent/opencode-model-selection-storage";
import { adoptLocalSettingsSelections, settingsOwnerKey } from "../settings/settings-scope";
import { adoptLocalSidebarOwnerPreferences, sidebarRepositoryFilterOwner } from "../../state/sidebar-list-preferences";
import { adoptOrganizationDestination } from "../../state/organization-destination-cache";
import { adoptShellTabs } from "../../shell/shell-tabs-storage";
import { isRecordedDefaultOrganizationOf } from "./organization-membership-history";
import { DEVICE_MODEL_OWNER, PERSONAL_ORGANIZATION_ID } from "./personal-organization";

const ADOPTED_KEY = "organization:default-adoption-v1";
const MAX_ADOPTIONS = 16;
/** The shell tab strip key of a null active selection. */
const DEVICE_SHELL_TABS_KEY = "personal";

function adopted(): string[] {
  const raw = getSetting<{ version?: unknown; keys?: unknown } | null>(ADOPTED_KEY, null);
  return raw?.version === 1 && Array.isArray(raw.keys)
    ? raw.keys.filter((key): key is string => typeof key === "string").slice(0, MAX_ADOPTIONS)
    : [];
}

/** Runs before the default organization becomes the active selection, so
 * stores that follow the selection read their adopted value at once. A later
 * change under the organization is never overwritten: each store copies only
 * into a key that is still empty, and this runs once per pair. */
export function adoptDeviceSelectionsForDefaultOrganization(
  userId: string,
  organizationId: string,
  previousActiveId: string | null,
): void {
  if (!userId || !organizationId || organizationId === PERSONAL_ORGANIZATION_ID) return;
  const marker = JSON.stringify([userId, organizationId]);
  const done = adopted();
  if (done.includes(marker)) return;
  // Known default ids cover every account on this device: only this account's
  // own earlier default organization may hand over its tab strip.
  const previousWasDevice =
    previousActiveId === null ||
    previousActiveId === PERSONAL_ORGANIZATION_ID ||
    isRecordedDefaultOrganizationOf(userId, previousActiveId);
  adoptLocalSettingsSelections(settingsOwnerKey(userId, organizationId));
  adoptLocalOpenCodeModelSelection(settingsOwnerKey(userId, organizationId));
  adoptLocalSidebarOwnerPreferences(sidebarRepositoryFilterOwner(userId, organizationId));
  adoptAccountModelsOwner(DEVICE_MODEL_OWNER, organizationId);
  adoptOrganizationDestination(PERSONAL_ORGANIZATION_ID, organizationId);
  adoptShellTabs([
    ...(previousWasDevice ? [previousActiveId ?? DEVICE_SHELL_TABS_KEY] : []),
    PERSONAL_ORGANIZATION_ID,
    DEVICE_SHELL_TABS_KEY,
  ], organizationId);
  setSetting(ADOPTED_KEY, { version: 1, keys: [marker, ...done].slice(0, MAX_ADOPTIONS) });
}
