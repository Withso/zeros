import { initialAgentControlAvailability, type AgentControlFeature } from "@zeros/protocol/agent-control-rollout";

// Availability is independent of the user's tool settings, managed policy and approvals.
const availability = Object.freeze(initialAgentControlAvailability());

export function isAgentControlFeatureActive(feature: AgentControlFeature): boolean {
  return availability[feature];
}

export const useAgentControlFeatureActive = isAgentControlFeatureActive;
export const agentControlAvailability = () => availability;
export const useAgentControlAvailability = agentControlAvailability;
