import { isAgentProviderId } from "@zeros/protocol/agent-providers";
import { getStoredAuthUser } from "../auth/auth-store";
import { getActiveOrganizationIdSnapshot, getTeamStoreState } from "../team/team-store";
import { settingsOwnerKey, writeScopedSettingsSelection } from "./settings-scope";

const SETTINGS_SECTION_EVENT = "zeros:settings-section-requested";

export function activeSettingsOwner(): string {
  return settingsOwnerKey(getTeamStoreState().me?.user.id ?? "pending", getActiveOrganizationIdSnapshot());
}

export function openCodeSettingsOwner(owner = activeSettingsOwner()): string {
  const storedAccountId = getStoredAuthUser()?.accountId;
  if (!storedAccountId || owner === "local") return owner;
  const [accountId, organizationId] = JSON.parse(owner) as [string, string];
  // Main's stored account ID identifies the saved selection before /v1/me.
  return accountId === "pending" ? settingsOwnerKey(storedAccountId, organizationId) : owner;
}

// Persistence replays the destination on a cold mount; the event updates a retained panel synchronously.
export function requestUserSettingsSection(section: string): void {
  const selection = `user:${section}`;
  const owner = activeSettingsOwner();
  writeScopedSettingsSelection(owner, "section", selection);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(SETTINGS_SECTION_EVENT, { detail: { owner, section } }),
    );
  }
}

export function subscribeUserSettingsSection(
  listener: (section: string) => void,
  owner = activeSettingsOwner(),
): () => void {
  if (typeof window === "undefined") return () => {};
  const onRequest = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (detail && typeof detail === "object" && "owner" in detail && detail.owner === owner && "section" in detail && typeof detail.section === "string") listener(detail.section);
  };
  window.addEventListener(SETTINGS_SECTION_EVENT, onRequest);
  return () => window.removeEventListener(SETTINGS_SECTION_EVENT, onRequest);
}

const PROVIDER_TAB_EVENT = "zeros:provider-settings-requested";

/** Publish both nested selections before changing the app route. Retained and
 * cold Settings surfaces see the same provider on their first visible paint. */
export function requestProviderSettings(provider: string): void {
  if (!isAgentProviderId(provider)) return;
  const owner = activeSettingsOwner();
  writeScopedSettingsSelection(owner, "provider", provider);
  if (typeof window !== "undefined")
    window.dispatchEvent(
      new CustomEvent(PROVIDER_TAB_EVENT, { detail: { owner, provider } }),
    );
  requestUserSettingsSection("providers");
}
export function subscribeProviderSettingsTab(
  listener: (provider: string) => void,
  owner = activeSettingsOwner(),
): () => void {
  if (typeof window === "undefined") return () => {};
  const onRequest = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (detail && typeof detail === "object" && "owner" in detail && detail.owner === owner && "provider" in detail && isAgentProviderId(detail.provider))
      listener(detail.provider);
  };
  window.addEventListener(PROVIDER_TAB_EVENT, onRequest);
  return () => window.removeEventListener(PROVIDER_TAB_EVENT, onRequest);
}

let askedMachine: string | null = null, askedAddition: string | null = null, askedAgent: { hostId: string; provider: string } | null = null;
const machineListeners = new Set<() => void>();
const machineAsked = () => { for (const listener of [...machineListeners]) listener(); };
export function askForMachine(hostId: string | null): void {
  askedMachine = hostId;
  machineAsked();
}
/** Stays until that computer's page has shown the agent's row, or was left. */
export function askForMachineAgent(agent: typeof askedAgent): void {
  askedAgent = agent;
  machineAsked();
}
/** Opens Machines, then that computer's page once the list knows this person may see it. `provider`: at that agent's row. */
export function requestMachineSettings(hostId: string, provider?: string): void {
  requestUserSettingsSection("machines");
  askForMachineAgent(provider ? { hostId, provider } : null);
  askForMachine(hostId);
}
export function askToAddMachine(hostId: string | null): void {
  askedAddition = hostId;
  machineAsked();
}
/** Opens Machines and goes on to add that computer again. */
export function requestMachineAddition(hostId: string): void {
  requestUserSettingsSection("machines");
  askForMachineAgent(null);
  askForMachine(null);
  askToAddMachine(hostId);
}
export const askedToAddMachine = () => askedAddition;
export const askedForMachine = () => askedMachine;
export const askedForMachineAgent = () => askedAgent;
export function subscribeAskedMachine(listener: () => void): () => void {
  machineListeners.add(listener);
  return () => { machineListeners.delete(listener); };
}
