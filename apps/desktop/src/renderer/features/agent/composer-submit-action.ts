import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import type { AgentSessionState } from "./use-agent-session";

export type ComposerSubmitPrimary = "send" | "queue" | "stop" | "save";

export function providerFollowUpPolicy(slot?: Pick<AgentSessionState, "cwd" | "initialize" | "followUpPolicy">): "queue" | "steer" | undefined {
  if (!slot || isCloudWorkspace(slot.cwd)) return undefined;
  return slot.followUpPolicy ?? slot.initialize?.agentCapabilities?.followUpPolicy;
}

export function composerSubmitState(input: {
  streaming: boolean;
  hasDraft: boolean;
  editingQueuedMessage: boolean;
  followUpPolicy?: "queue" | "steer";
}): {
  primary: ComposerSubmitPrimary;
  separateStop: boolean;
  followUpBehaviorOverride?: "queue" | "steer";
} {
  if (input.streaming && input.hasDraft && !input.editingQueuedMessage) {
    return {
      primary: input.followUpPolicy === "steer" ? "send" : "queue",
      separateStop: true,
      followUpBehaviorOverride: input.followUpPolicy ?? "queue",
    };
  }
  if (input.streaming) return { primary: "stop", separateStop: false };
  if (input.editingQueuedMessage) return { primary: "save", separateStop: false };
  return { primary: "send", separateStop: false };
}
