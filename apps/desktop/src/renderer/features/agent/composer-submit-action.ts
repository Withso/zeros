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

/** What the Send button says and whether it can be pressed. A chat answers how its message stands; the words and the
 *  order they win in are the same everywhere. */
export function composerSendButton(submit: ReturnType<typeof composerSubmitState>, now: {
  /** The message is on its way: its files are being read, or its chat is. */
  preparing: boolean;
  failed: boolean;
  /** Something chosen for the next message isn't settled yet. An edit can still be saved. */
  held: boolean;
  empty: boolean;
  canSend: boolean;
  canSave: boolean;
  /** What is open in the frame around the box: Send answers it. */
  asked?: { label: string; ready: boolean; icon?: "next" } | null;
}): { label: string; shortcut: string | undefined; status: "ready" | "submitted" | "error"; disabled: boolean; icon?: "next" } {
  const { primary } = submit;
  if (now.asked) return { label: now.asked.label, icon: now.asked.icon, shortcut: "Enter", status: "ready", disabled: !now.asked.ready };
  return {
    label: primary === "save" ? "Save message"
      : now.preparing ? "Submitting"
        : primary === "queue" ? "Queue message"
          : submit.followUpBehaviorOverride === "steer" ? "Steer agent" : "Send message",
    shortcut: primary === "queue" || now.preparing ? undefined : "Enter",
    // submitted: parked on a cold read or a rebuild with the text still in the
    // composer. Without the spinner the button looked dead and people kept
    // pressing Enter.
    status: now.failed ? "error" : now.preparing ? "submitted" : "ready",
    disabled: now.preparing || (primary !== "save" && now.held)
      ? true
      : primary === "save" ? !now.canSave : primary === "queue" ? now.empty : !now.canSend,
  };
}
