import { agentProviderHas } from "@zeros/protocol/agent-providers";
import { CloudMcpFailureSchema, type CloudMcpFailure } from "@zeros/protocol/cloud-v2-relay";
import { parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { subscribeActiveTeam } from "../team/active-team";
import { getActiveCloudOrganizationIdSnapshot, getOrganizationStoreGeneration, getTeamStoreState, subscribeOrganizationSnapshots } from "../team/team-store";
import { requestProviderSettings } from "../settings/settings-navigation";

let selection = 0;
/** `folder` is null for a request from outside a chat (the sign-in toast). */
interface McpRecovery { id: string; owner: string; folder: string | null; organizationId: string; serverId: string }
let pending: McpRecovery | null = null;
const listeners = new Set<() => void>();
const publish = () => { for (const listener of listeners) listener(); };
let observing = false;
function observeOwner(): void {
  if (observing) return;
  observing = true;
  // The team/store import graph can still be initializing on a cold mount.
  subscribeActiveTeam(() => { selection++; pending = null; publish(); });
  subscribeOrganizationSnapshots(() => {
    if (pending && pending.owner !== recoveryOwner(pending)) { pending = null; publish(); }
  });
}

/** A restored owner selection cannot revive an action from its previous visit. */
export function captureCloudFailureOwner(folder: string | null | undefined): string | null {
  observeOwner();
  const target = parseCloudWorkspaceKey(folder), userId = getTeamStoreState().me?.user.id;
  if (!target || !userId || getActiveCloudOrganizationIdSnapshot() !== target.organizationId) return null;
  return JSON.stringify([userId, getOrganizationStoreGeneration(), selection, folder]);
}

/** The same owner check for the active cloud organization itself. */
export function captureOrganizationMcpOwner(organizationId: string): string | null {
  observeOwner();
  const userId = getTeamStoreState().me?.user.id;
  if (!userId || getActiveCloudOrganizationIdSnapshot() !== organizationId) return null;
  return JSON.stringify([userId, getOrganizationStoreGeneration(), selection, organizationId]);
}
const recoveryOwner = (request: McpRecovery) =>
  request.folder ? captureCloudFailureOwner(request.folder) : captureOrganizationMcpOwner(request.organizationId);

export function requestCloudProviderRecovery(folder: string, provider: string, owner: string | null): boolean {
  if (!owner || owner !== captureCloudFailureOwner(folder) || !agentProviderHas(provider, "cloud")) return false;
  requestProviderSettings(provider);
  return true;
}

export function requestCloudMcpRecovery(folder: string, failure: CloudMcpFailure, owner: string | null): boolean {
  const target = parseCloudWorkspaceKey(folder), parsed = CloudMcpFailureSchema.safeParse(failure);
  if (!target || !parsed.success || !owner || owner !== captureCloudFailureOwner(folder)) return false;
  pending = { id: crypto.randomUUID(), owner, folder, organizationId: target.organizationId, serverId: parsed.data.serverId };
  publish();
  return true;
}

/** Connect from outside a chat: opens the server in Customize like the chat's note. */
export function requestOrganizationMcpConnect(organizationId: string, serverId: string, owner: string | null): boolean {
  if (!owner || owner !== captureOrganizationMcpOwner(organizationId) || !CloudMcpFailureSchema.shape.serverId.safeParse(serverId).success) return false;
  pending = { id: crypto.randomUUID(), owner, folder: null, organizationId, serverId };
  publish();
  return true;
}

export function cloudMcpRecoverySnapshot(organizationId: string): McpRecovery | null {
  return pending?.organizationId === organizationId && pending.owner === recoveryOwner(pending) ? pending : null;
}
export function subscribeCloudMcpRecovery(listener: () => void): () => void { observeOwner(); listeners.add(listener); return () => listeners.delete(listener); }
export function consumeCloudMcpRecovery(request: McpRecovery): void { if (pending === request) { pending = null; publish(); } }
