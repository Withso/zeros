import { AGENT_HANDOVER_REFUSALS, type AgentHandoverRefusal } from "@zeros/protocol/agent-handover";
import { LOCAL_ORCHESTRATION_TOOL_SERVER } from "@zeros/protocol/local-orchestration";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { CLOUD } from "../../../../../shared/agent-handover";
import { parseCloudSessionId } from "../../../../../shared/cloud-session-id";
import type { AgentToolMessage } from "../use-agent-session";
import { toolRecord } from "./native-tool-presentation";
import { productToolCall, toolResultText } from "./workspace-tool-presentation";

/** What an agent did with another computer, or with Cloud. `chatId`: the chat there, once this row may name it. */
export interface HandoverRow { computer: string | null; label(computer: string): string; after?: string; chatId?: string; agentId?: string | null; name?: string }

const word = (value: unknown) => typeof value === "string" && value ? value : undefined;
/** Its name in a row. `machine`: what this app calls that computer, while it knows it. */
export const placeName = (computer: string | null, machine: string | undefined): string => computer === CLOUD ? "Cloud" : machine ?? "another computer";
/** Where a session is that isn't here, by its ID, and its chat's own. */
export function elsewhere(value: unknown): { hostId: string; id: string } | null {
  const cloud = typeof value === "string" ? parseCloudSessionId(value) : null;
  if (cloud) return { hostId: CLOUD, id: cloud.chatId };
  try { return parseRemoteScopedId(value); } catch { return null; }
}

const REASONS: Partial<Record<AgentHandoverRefusal, string>> = {
  busy: "8 chats already work there", "stopped-by-person": "You stopped that chat", "not-possible": "Not possible there",
  disabled: "Turned off there", administrator: "Turned off there",
};
/** The short reason for work that didn't begin. Everything else stands in the row's details. */
function reasonOf(message: string): string | undefined {
  const known = (Object.keys(REASONS) as AgentHandoverRefusal[]).find(reason => AGENT_HANDOVER_REFUSALS[reason] === message);
  return known ? REASONS[known] : message.startsWith("The user didn't agree to this work on ") ? "You said no"
    : message.endsWith(" isn't connected right now.") ? "Not connected"
    : message.endsWith(" needs a newer Zeros before it can take work from agents.") ? "Needs a newer Zeros" : undefined;
}

/** The row of a Zeros tool that reached for another computer, or null for any other call. It says what this agent did and
 * stays true later; whether the work there runs or has failed is shown by the chat behind the pill. */
export function handoverRow(tool: AgentToolMessage): HandoverRow | null {
  const call = productToolCall(tool, LOCAL_ORCHESTRATION_TOOL_SERVER);
  if (call?.name !== "CallWorkspaceTool") return null;
  const input = toolRecord(call.args.input), operation = call.args.operation, there = elsewhere(input.sessionId);
  if (operation === "computer.list") return { computer: null, label: () => "Computers listed" };
  const starts = operation === "session.create", computer = starts ? word(input.computer)?.toLowerCase() : there?.hostId;
  if (!computer) return null;
  const where = (name: string) => `${computer === CLOUD ? "in" : "on"} ${name}`;
  const running = tool.status === "pending" || tool.status === "in_progress";
  const chat = there ? { chatId: input.sessionId as string } : {};
  if (starts || operation === "message.send") {
    if (running) return { computer, label: name => `Asking to hand work to ${name}` };
    const { ok, data, error } = reply(tool), made = toolRecord(data), failed = toolRecord(error);
    if (ok !== true) return failed.code === "OUTCOME_UNKNOWN" || ok === undefined
      ? { computer, label: name => `Work may have started ${where(name)}. Look there before sending it again.` }
      : { computer, label: name => [`Work not handed to ${name}`, reasonOf(word(failed.message) ?? "")].filter(Boolean).join(" · ") };
    return starts ? { computer, label: name => `Handed work to ${name}`, ...(elsewhere(made.sessionId) && { chatId: made.sessionId as string }), name: word(made.name), agentId: word(made.agent) ?? null }
      : { computer, label: name => `Message sent to ${name}`, ...chat, ...(made.delivery === "queued" && { after: "Waiting there" }) };
  }
  const label = operation === "session.status" ? "Checked" : operation === "session.wait" ? "Waited for" : operation === "message.list" ? "Read chat" : null;
  return label && { computer, label: name => `${label} ${operation === "message.list" ? where(name) : name}`, ...chat };
}

/** The tool's own answer, or nothing where its text isn't one: a call that ended without it may have begun something. */
function reply(tool: AgentToolMessage): Record<string, unknown> {
  const kept = toolRecord(toolRecord(tool.rawOutput).structuredContent);
  if (typeof kept.ok === "boolean") return kept;
  try { return toolRecord(JSON.parse(toolResultText(tool))); } catch { return {}; }
}
