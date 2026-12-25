import type { AgentMessage, AgentToolMessage } from "@zeros/protocol/agent-messages";
import type { RemoteHostPromptView } from "../../platform/bridge/remote-host-stream";
import { readPlan } from "../agent/renderers/plan-body";
import type { PendingPermission } from "../agent/use-agent-session";

/** The newest plan while nobody has decided about it. An earlier one was answered, or its turn is over. */
function openPlan(messages: readonly AgentMessage[]): AgentToolMessage | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.kind === "text" && message.role === "user" && !message.steeredTurnId) return null;
    if (message.kind !== "tool" || message.toolKind !== "switch_mode") continue;
    if (readPlan(message.rawInput)) return message.status === "completed" || message.status === "failed" ? null : message;
  }
  return null;
}

/** The step of the finished plan that this asks about. Null: it asks for something else, or the plan can't be read in the chat, and
 * the ordinary card says all that is asked. Only Claude's steps carry their tool's name. With another agent that name can be the
 * model's own words, and the plan's card would hide the command behind it. An earlier computer sends the tool's whole input here, and
 * no plan to the chat. */
export function askedPlan(agentId: string | null | undefined, prompt: RemoteHostPromptView | null | undefined, messages: readonly AgentMessage[]): AgentToolMessage | null {
  return agentId === "claude" && prompt?.kind === "permission" && /^ExitPlanMode: (?!\{)/.test(prompt.title) ? openPlan(messages) : null;
}

/** What waits, as the shared transcript knows it from a chat here: it keeps that step in sight while the ones around it are folded. */
export const waitsAt = (chatId: string, toolCallId: string): PendingPermission =>
  ({ permissionId: toolCallId, agentId: "claude", request: { sessionId: chatId, toolCall: { toolCallId, title: "ExitPlanMode" }, options: [] } });
