// The built-in agents that are connected on this Mac, each with the models it
// can start a chat on. Settings → Models draws one card per entry, and the
// app-level favorites sync seeds starters and keeps the Default stamp on one.

import { useEffect, useMemo } from "react";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import { useActiveOrganization } from "../team/team-store";
import { agentModelOwner } from "../team/personal-organization";
import { isSelectableAgent } from "./agent-runnable";
import { useAccountModels, useAccountModelsRefresh } from "./account-model-cache";
import { useEnabledAgents } from "./enabled-agents";
import { agentFamily, modelsForAgent, type ModelOption } from "./model-catalog";
import { DEFAULT_ORDER, syncConnectedAgents } from "./model-dock";
import { useSelectedOpenCodeModels } from "./opencode-model-selection";
import { acpInventoryChoices } from "./session-config-options";

export interface ConnectedAgentModels {
  agent: BridgeRegistryAgent;
  /** Empty while an account-listed agent's models are still loading. */
  models: readonly ModelOption[];
}

const orderOf = (agentId: string) => (DEFAULT_ORDER as readonly string[]).indexOf(agentFamily(agentId));

export function useConnectedAgentModels(
  agents: readonly BridgeRegistryAgent[] | null,
): { connected: ConnectedAgentModels[]; settled: boolean; antigravityId: string | null; owner: string } {
  const { isEnabled } = useEnabledAgents();
  const organization = useActiveOrganization();
  const owner = agentModelOwner(organization);
  const enabled = useMemo(
    () => (agents ?? []).filter((agent) => orderOf(agent.id) !== -1 && isEnabled(agent.id, agent.beta)),
    [agents, isEnabled],
  );
  const connected = enabled.filter(isSelectableAgent);
  const openCodeModels = useSelectedOpenCodeModels(connected.some((agent) => agentFamily(agent.id) === "opencode"));

  // Antigravity lists the models its signed-in account offers, saved on this
  // Mac and read again quietly in the background (account-model-cache).
  // OpenCode lists the models picked in its own settings.
  const antigravity = connected.find((agent) => agentFamily(agent.id) === "antigravity" && agent.managedAcp);
  const inventory = useAccountModels(antigravity?.id ?? null, owner);

  const list = useMemo(
    () =>
      connected
        .map((agent) => ({
          agent,
          models: (agent === antigravity
            ? acpInventoryChoices(inventory?.models, inventory?.selectedModelIds, null)
            : modelsForAgent(agent.id, null, agent, false, openCodeModels)
          ).filter((model) => model.selectable !== false),
        }))
        .sort((a, b) => orderOf(a.agent.id) - orderOf(b.agent.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `connected` is derived from `enabled`
    [enabled, antigravity, inventory, openCodeModels],
  );
  // A provider whose credential check hasn't answered yet would read as signed
  // out and could move the Default stamp away from it.
  const settled = agents !== null && enabled.every((agent) => typeof agent.authenticated === "boolean" || agent.credentialOptional);
  return { connected: list, settled, antigravityId: antigravity?.id ?? null, owner };
}

/** App-level: seeds starter favorites and keeps the Default stamp on a
 *  connected agent as agents sign in and out. */
export function useFavoritesSync(agents: readonly BridgeRegistryAgent[] | null): void {
  const { connected, settled, antigravityId, owner } = useConnectedAgentModels(agents);
  useAccountModelsRefresh(antigravityId, owner);
  const signature = JSON.stringify(connected.map(({ agent, models }) => [agent.id, models.map((m) => m.value)]));
  useEffect(() => {
    if (!settled) return;
    syncConnectedAgents(connected.map(({ agent, models }) => ({ id: agent.id, models })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by what changed, not by array identity
  }, [settled, signature]);
}
