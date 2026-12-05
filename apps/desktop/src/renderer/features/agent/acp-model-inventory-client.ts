import type { AdvertisedModel } from "@zeros/protocol/agent-events";
import type { WorkspaceErrorMessage, WorkspaceResponseMessage } from "@zeros/protocol/messages";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { resolveBridgeWorkspaceIdForCwd } from "../../platform/bridge/workspace-id-resolver";

export async function loadAcpModelInventory(input: { agentId: string; owner: string; workspaceId?: string; force?: boolean }) {
  const bridge = getActiveBridge();
  if (!bridge || bridge.executionIdentity?.kind !== "local" || isCloudWorkspace(input.workspaceId)) {
    throw new Error("Local agent models are unavailable.");
  }
  const workspaceId = input.workspaceId && (await resolveBridgeWorkspaceIdForCwd(bridge, input.workspaceId) ?? input.workspaceId);
  if (bridge !== getActiveBridge()) throw new Error("The local engine changed.");
  const response = await bridge.request<WorkspaceResponseMessage | WorkspaceErrorMessage>({
    type: "WORKSPACE_REQUEST",
    op: "acp.discoverModels",
    params: { ...input, workspaceId },
  }, 60_000);
  if (bridge !== getActiveBridge()) throw new Error("The local engine changed.");
  if (response.type === "WORKSPACE_ERROR") throw new Error(response.message);
  const result = response.result as { models?: AdvertisedModel[]; selectedModelIds?: string[] } | null;
  if (!result || !Array.isArray(result.models) || !result.models.every(model => model && typeof model.value === "string" && typeof model.label === "string") ||
      result.selectedModelIds !== undefined && (!Array.isArray(result.selectedModelIds) || !result.selectedModelIds.every(id => typeof id === "string"))) {
    throw new Error("The agent returned an invalid model list.");
  }
  return { models: result.models, selectedModelIds: result.selectedModelIds };
}
