import type { BridgeMessage } from "@zeros/protocol/messages";

// Private loopback bridge extensions. Relay and cloud clients keep the
// existing prompt and failure contract.
export type LocalPromptOverride = { localBackgroundOverride?: true };
export type LocalPromptDeferred = { localPromptDeferred: "background-restart" };

export function isLocalPromptDeferred(message: BridgeMessage): message is BridgeMessage & LocalPromptDeferred {
  return message.type === "AGENT_PROMPT_FAILED" &&
    (message as Partial<LocalPromptDeferred>).localPromptDeferred === "background-restart";
}
