// The agents a cloud create offers: what the organization's cloud can run, i.e. its connected cloud logins. This Mac's
// registry only names and draws them; its own CLI logins say nothing about the cloud. A created workspace lists its own
// agents from its worker (workspace-agent-registry.ts); before it exists, the organization's logins are the truth.
import { useMemo } from "react";
import { AGENT_PROVIDERS, CLOUD_AGENT_PROVIDER_IDS, agentProviderHas } from "@zeros/protocol/agent-providers";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import { cloudOrganizationConnectionsCache, readCloudOrganizationConnections } from "../../features/settings/cloud-provider-connection";
import { settingsOwnerKey } from "../../features/settings/settings-scope";
import { useRecoveringRead } from "../../state/use-recovering-read";

/** The agents a cloud workspace runs, in the order the menu groups them. */
const CLOUD_AGENTS = CLOUD_AGENT_PROVIDER_IDS.map((id) => [id, AGENT_PROVIDERS[id].name] as const);
type Connection = { provider: string; connected: boolean };

/** Null while the organization's logins are unknown. */
export function cloudCreateAgents(local: readonly BridgeRegistryAgent[] | null, connections: readonly Connection[] | undefined): BridgeRegistryAgent[] | null {
  if (!connections) return null;
  return CLOUD_AGENTS.map(([id, name]) => {
    const entry = local?.find(agent => agent.id === id) ?? { id, name, version: "", description: "" };
    return { ...entry, installedVersion: undefined, bedrockRegion: undefined, vertexRegion: undefined, authenticated: connections.some(connection => connection.provider === id && connection.connected) };
  });
}

/** The selected agent when the cloud owner has no connected login for it, so Create waits for one. Null while the
 * logins are unknown or the agent is connected; the control plane still refuses a turn without a login. */
export function missingCloudAgent(agents: readonly BridgeRegistryAgent[] | null, agentId: string | null | undefined): BridgeRegistryAgent | null {
  const agent = agentId ? agents?.find(candidate => candidate.id === agentId) : undefined;
  return agent?.authenticated === false ? agent : null;
}

/** The Create page shares one agent choice between its sides. A choice the cloud cannot run (OpenCode, Antigravity)
 * stays on This Mac, so the cloud composer seeds its default from the agents it offers instead. */
export function cloudCreateConfiguration<T extends { selection: { agentId: string } }>(configuration: T | undefined): T | undefined {
  return configuration && agentProviderHas(configuration.selection.agentId, "cloud") ? configuration : undefined;
}

/** The organization's cloud logins through Settings' own keyed read, so connecting one there re-lists them here. */
export function useCloudCreateAgents(userId: string | null, organizationId: string | null, active: boolean,
  local: readonly BridgeRegistryAgent[] | null): { agents: BridgeRegistryAgent[] | null; failed: boolean; retry: () => void } {
  const key = userId && organizationId ? settingsOwnerKey(userId, organizationId) : null;
  const read = useRecoveringRead(cloudOrganizationConnectionsCache, key,
    () => readCloudOrganizationConnections(organizationId!), { enabled: active, maxAgeMs: 30_000 });
  const connections = read.data?.connections;
  const agents = useMemo(() => cloudCreateAgents(local, connections), [local, connections]);
  return { agents, failed: !agents && !!read.error, retry: read.refresh };
}
