// The built-in agents that are connected on this Mac, each with the models it
// can start a chat on. Settings → Models draws one card per entry, and the
// app-level favorites sync seeds starters and keeps the Default stamp on one.

import { useEffect, useMemo } from "react";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { useActiveOrganization } from "../team/team-store";
import { isSelectableAgent } from "./agent-runnable";
import { loadAcpModelInventory } from "./acp-model-inventory-client";
import { useEnabledAgents } from "./enabled-agents";
import { agentFamily, modelsForAgent, type ModelOption } from "./model-catalog";
import { DEFAULT_ORDER, syncConnectedAgents } from "./model-dock";
import { useSelectedOpenCodeModels } from "./opencode-model-selection";
import { acpInventoryChoices } from "./session-config-options";
import { useAcpModelInventory } from "./use-acp-model-inventory";

export interface ConnectedAgentModels {
  agent: BridgeRegistryAgent;
  /** Empty while an account-listed agent's models are still loading. */
  models: readonly ModelOption[];
}

const orderOf = (agentId: string) => (DEFAULT_ORDER as readonly string[]).indexOf(agentFamily(agentId));

export function useConnectedAgentModels(
  agents: readonly BridgeRegistryAgent[] | null,
  folder: string | null | undefined,
  active = true,
): { connected: ConnectedAgentModels[]; settled: boolean } {
  const { isEnabled } = useEnabledAgents();
  const organization = useActiveOrganization();
  const owner = organization && !organization.isPersonal ? organization.id : "personal";
  const enabled = useMemo(
    () => (agents ?? []).filter((agent) => orderOf(agent.id) !== -1 && isEnabled(agent.id, agent.beta)),
    [agents, isEnabled],
  );
  const connected = enabled.filter(isSelectableAgent);
  const openCodeModels = useSelectedOpenCodeModels(connected.some((agent) => agentFamily(agent.id) === "opencode"));

  // Antigravity lists the models its signed-in account offers, read from the
  // local runtime. OpenCode lists the models picked in its own settings.
  const antigravity = connected.find((agent) => agentFamily(agent.id) === "antigravity" && agent.managedAcp);
  const inventory = useAcpModelInventory({
    active: active && !!antigravity,
    agentId: antigravity?.id ?? null,
    owner,
    workspaceId: folder && !isCloudWorkspace(folder) ? folder : null,
    placement: "local",
    load: loadAcpModelInventory,
  });

  const list = useMemo(
    () =>
      connected
        .map((agent) => ({
          agent,
          models: (agent === antigravity
            ? acpInventoryChoices(inventory.models, inventory.selectedModelIds, null)
            : modelsForAgent(agent.id, null, agent, false, openCodeModels)
          ).filter((model) => model.selectable !== false),
        }))
        .sort((a, b) => orderOf(a.agent.id) - orderOf(b.agent.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `connected` is derived from `enabled`
    [enabled, antigravity, inventory.models, inventory.selectedModelIds, openCodeModels],
  );
  // A provider whose credential check hasn't answered yet would read as signed
  // out and could move the Default stamp away from it.
  const settled = agents !== null && enabled.every((agent) => typeof agent.authenticated === "boolean" || agent.credentialOptional);
  return { connected: list, settled };
}

/** App-level: seeds starter favorites and keeps the Default stamp on a
 *  connected agent as agents sign in and out. */
export function useFavoritesSync(agents: readonly BridgeRegistryAgent[] | null, folder: string | null | undefined): void {
  const { connected, settled } = useConnectedAgentModels(agents, folder);
  const signature = JSON.stringify(connected.map(({ agent, models }) => [agent.id, models.map((m) => m.value)]));
  useEffect(() => {
    if (!settled) return;
    syncConnectedAgents(connected.map(({ agent, models }) => ({ id: agent.id, models })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by what changed, not by array identity
  }, [settled, signature]);
}
