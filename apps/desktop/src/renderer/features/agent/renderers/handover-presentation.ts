import { AGENT_HANDOVER_REFUSALS, type AgentHandoverRefusal } from "@zeros/protocol/agent-handover";
import { AGENT_HANDOVER_OVER_ACTION, readAgentHandoverOver, type AgentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { LOCAL_ORCHESTRATION_TOOL_SERVER } from "@zeros/protocol/local-orchestration";
import { parseRemoteScopedId } from "@zeros/protocol/remote-host";
import { CLOUD } from "../../../../../shared/agent-handover";
import { parseCloudSessionId } from "../../../../../shared/cloud-session-id";
import type { AgentTextMessage, AgentToolMessage } from "../use-agent-session";
import { toolRecord } from "./native-tool-presentation";
import { productToolCall, toolResultText, workspaceToolCall } from "./workspace-tool-presentation";

/** What an agent did with another computer, or with Cloud. `chatId`: the chat there, once this row may name it. `asking`: its
 * work may still wait for the person. */
export interface HandoverRow { computer: string | null; asking?: true; label(computer: string): string; after?: string; chatId?: string; agentId?: string | null; name?: string }

const word = (value: unknown) => typeof value === "string" && value ? value : undefined;
/** Its name in a row. `machine`: what this app calls that computer, while it knows it. */
export const placeName = (computer: string | null, machine: string | undefined): string => computer === CLOUD ? "Cloud" : machine ?? "another computer";
/** Where a session is that isn't here, by its ID, and its chat's own. */
export function elsewhere(value: unknown): { hostId: string; id: string } | null {
  const cloud = typeof value === "string" ? parseCloudSessionId(value) : null;
  if (cloud) return { hostId: CLOUD, id: cloud.chatId };
  try { return parseRemoteScopedId(value); } catch { return null; }
}

/** The work elsewhere that a message says is over, or null for one that somebody sent. */
export const workOver = (message: AgentTextMessage | null): AgentHandoverOver[] | null =>
  message?.role === "user" && message.autoAction === AGENT_HANDOVER_OVER_ACTION ? readAgentHandoverOver(message.retryText ?? message.text) : null;

const REASONS: Partial<Record<AgentHandoverRefusal, string>> = {
  busy: "8 chats already work there", "stopped-by-person": "You stopped that chat", "not-possible": "Not possible there",
  disabled: "Turned off there", administrator: "Turned off there",
};
/** The short reason for work that didn't begin. Everything else stands in the row's details. */
function reasonOf(message: string): string | undefined {
  const known = (Object.keys(REASONS) as AgentHandoverRefusal[]).find(reason => AGENT_HANDOVER_REFUSALS[reason] === message);
  return known ? REASONS[known] : message.startsWith("The user didn't agree to this work on ") ? "You said no"
    : message.includes(" isn't connected right now.") ? "Not connected"
    : message.endsWith(" needs a newer Zeros before it can take work from agents.") ? "Needs a newer Zeros" : undefined;
}

interface Handing { operation: unknown; computer: string | null | undefined; chatId?: string | undefined; running: boolean; reply(): Record<string, unknown> }
/** All words for what an agent did with another computer, wherever the agent runs. It says what this agent did and stays true
 * later; whether the work there runs or has failed is shown by the chat behind the pill. */
function handoverWords({ operation, computer, chatId, running, reply }: Handing): HandoverRow | null {
  if (operation === "computer.list") return { computer: null, label: () => reply().ok === false ? "Computers couldn’t be listed" : "Computers listed" };
  if (!computer) return null;
  const where = (name: string) => `${computer === CLOUD ? "in" : "on"} ${name}`;
  const chat = chatId ? { chatId } : {}, starts = operation === "session.create";
  if (starts || operation === "message.send") {
    if (running) return { computer, asking: true, label: name => `Asking to hand work to ${name}` };
    const { ok, data, error } = reply(), made = toolRecord(data), failed = toolRecord(error);
    if (ok !== true) return failed.code === "OUTCOME_UNKNOWN" || ok === undefined
      ? { computer, label: name => `Work may have started ${where(name)}. Look there before sending it again.` }
      : { computer, label: name => [`Work not handed to ${name}`, reasonOf(word(failed.message) ?? "")].filter(Boolean).join(" · ") };
    return starts ? { computer, label: name => `Handed work to ${name}`, ...(elsewhere(made.sessionId) && { chatId: made.sessionId as string }), name: word(made.name), agentId: word(made.agent) ?? null }
      : { computer, label: name => `Message sent to ${name}`, ...chat, ...(made.delivery === "queued" && { after: "Waiting there" }) };
  }
  if (operation === "session.cancel") {
    const { outcome } = toolRecord(reply().data);
    return { computer, ...chat, label: name => running ? `Stopping work ${where(name)}` : outcome === "stopped" ? `Stopped work ${where(name)}` : outcome === "already-ended" ? `Work ${where(name)} had already ended`
      : outcome === "goes-on-for-a-person" ? `Work ${where(name)} goes on · You wrote there` : `Work ${where(name)} not stopped` };
  }
  const label = operation === "session.status" ? "Checked" : operation === "session.wait" ? running ? "Waiting for" : "Waited for" : operation === "message.list" ? "Read chat" : null;
  return label && { computer, label: name => `${label} ${operation === "message.list" ? where(name) : name}`, ...chat };
}

const isRunning = ({ status }: AgentToolMessage) => status === "pending" || status === "in_progress";
/** The row of a Zeros tool that reached for another computer, or null for any other call. */
export function handoverRow(tool: AgentToolMessage): HandoverRow | null {
  const call = productToolCall(tool, LOCAL_ORCHESTRATION_TOOL_SERVER) ?? workspaceToolCall(tool);
  if (call?.name !== "CallWorkspaceTool") return tool.rawInput === undefined ? resultRow(tool) : null;
  const input = toolRecord(call.args.input), operation = call.args.operation, there = elsewhere(input.sessionId);
  return handoverWords({ operation, computer: operation === "session.create" ? word(input.computer)?.toLowerCase() : there?.hostId, chatId: there ? input.sessionId as string : undefined, running: isRunning(tool), reply: () => reply(tool) });
}

/** The same tools on a connected computer (engine/host/publish-tool.ts), as each agent spells them. */
const ON_COMPUTER = /^(?:mcp__zeros__|zeros:|MCP |zeros_)(ListWorkspaceTools|CallWorkspaceTool)$/;
/** The answer names the operation and the computer first, so also one that was cut says them. OpenCode can put a note before it. */
const HEAD = /\{"version":1,"placement":"local"(?:,"computer":"([0-9a-f-]{36}|cloud)")?,"ok":(true|false)(?:,"operation":"([a-z.]+)")?/;
/** A row from there never holds the call itself: while it runs, nobody can say what it does. */
function resultRow(tool: AgentToolMessage): HandoverRow | null {
  const name = ON_COMPUTER.exec(tool.title)?.[1];
  if (!name) return null;
  if (name === "ListWorkspaceTools") return { computer: null, label: () => "Tools for other computers listed" };
  if (isRunning(tool)) return { computer: null, label: () => "Asking another computer" };
  const text = toolResultText(tool), said = HEAD.exec(text), answer = said ? parsed(text.slice(said.index)) : {}, data = toolRecord(answer.data);
  const session = [data.sessionId, ...(Array.isArray(data.items) ? data.items.map(row => toolRecord(row).senderSessionId) : [])].find(id => elsewhere(id)) as string | undefined;
  const words = said?.[3] ? handoverWords({ operation: said[3], computer: said[1], chatId: session, running: false, reply: () => answer }) : null;
  return words ?? { computer: null, label: () => "Another computer wasn’t reached" };
}

/** The tool's own answer, or nothing where its text isn't one: a call that ended without it may have begun something. */
function reply(tool: AgentToolMessage): Record<string, unknown> {
  const kept = toolRecord(toolRecord(tool.rawOutput).structuredContent);
  if (typeof kept.ok === "boolean") return kept;
  return parsed(toolResultText(tool));
}
function parsed(text: string): Record<string, unknown> { try { return toolRecord(JSON.parse(text)); } catch { return {}; } }
