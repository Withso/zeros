import type { BridgeMessage } from "@zeros/protocol/messages";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";

// Private loopback bridge extensions. Relay and cloud clients keep the
// existing prompt and failure contract.
export type LocalPromptOverride = { localBackgroundOverride?: true };
export type LocalPromptDeferred = { localPromptDeferred: "background-restart" };
export type LocalCapabilityRefreshRequest = { localCapabilityRefresh: true };
export type LocalCapabilityRefreshDeferred = { localCapabilityRefreshDeferred: true };
export type LocalQueuedPrompt = AgentTextMessage & { localBackgroundRestart?: true };

export function isLocalPromptDeferred(message: BridgeMessage): message is BridgeMessage & LocalPromptDeferred {
  return message.type === "AGENT_PROMPT_FAILED" &&
    (message as Partial<LocalPromptDeferred>).localPromptDeferred === "background-restart";
}
