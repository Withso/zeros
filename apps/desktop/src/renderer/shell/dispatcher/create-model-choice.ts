import { isAgentEnabled } from "../../features/agent/enabled-agents";
import { isSelectableAgent } from "../../features/agent/agent-runnable";
import { modelsForAgent } from "../../features/agent/model-catalog";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import type { CreateModelChoice } from "../../state/create-composer-drafts";

/** What was picked on Create for the workspace that isn't made yet. The page is built anew each time
 *  somebody comes back to it. A text keeps its own copy, which also outlives the app. */
let current: CreateModelChoice | undefined;
export const createModelChoice = (): CreateModelChoice | undefined => current;
export const setCreateModelChoice = (choice: CreateModelChoice | undefined): void => { current = choice; };

/** Whether a choice made earlier can still start a chat with these agents. */
export function choiceIsOffered(agents: readonly BridgeRegistryAgent[], { agentId, model }: CreateModelChoice): boolean {
  const agent = agents.find(row => row.id === agentId);
  if (!agent || !isAgentEnabled(agent.id, agent.beta) || !isSelectableAgent(agent)) return false;
  // Such an agent names its models only once it is asked.
  if (model === null || agent.managedAcp) return true;
  return modelsForAgent(agentId, null, agent).some(option => option.value === model && option.selectable !== false);
}
