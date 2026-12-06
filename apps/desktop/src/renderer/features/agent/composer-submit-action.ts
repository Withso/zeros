import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import type { AgentSessionState } from "./use-agent-session";

export type ComposerSubmitPrimary = "send" | "queue" | "save";

export function providerFollowUpPolicy(slot?: Pick<AgentSessionState, "cwd" | "initialize" | "followUpPolicy">): "queue" | "steer" | undefined {
  if (!slot || isCloudWorkspace(slot.cwd)) return undefined;
  return slot.followUpPolicy ?? slot.initialize?.agentCapabilities?.followUpPolicy;
}

// Send keeps the right-most slot and never becomes Stop; Stop gets its own slot
// beside it for the whole turn, so a click aimed at Send cannot stop a turn.
export function composerSubmitState(input: {
  streaming: boolean;
  hasDraft: boolean;
  editingQueuedMessage: boolean;
  followUpPolicy?: "queue" | "steer";
}): {
  primary: ComposerSubmitPrimary;
  stop: boolean;
  followUpBehaviorOverride?: "queue" | "steer";
} {
  const stop = input.streaming;
  if (input.editingQueuedMessage) return { primary: "save", stop };
  if (input.streaming) {
    return {
      primary: input.followUpPolicy === "steer" ? "send" : "queue",
      stop,
      followUpBehaviorOverride: input.followUpPolicy ?? "queue",
    };
  }
  return { primary: "send", stop };
}
