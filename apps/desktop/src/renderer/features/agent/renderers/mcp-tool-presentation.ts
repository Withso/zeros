import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import type { AgentToolMessage } from "../use-agent-session";
import { toolRecord } from "./native-tool-presentation";

/** A generic MCP call by server: `server` is the provider's identity for
 * folding; the labels are for reading. */
export interface McpToolCall {
  server: string; serverLabel: string; toolLabel: string;
  /** The provider's title when it says more than the server and tool. */
  description?: string;
}

/** Zeros' Local gateway serves several servers as `<server>__<tool>`. */
const LOCAL_GATEWAY = "zeros-gateway";
/** Cloud chats name each server `<name>_<id without dashes>` (cloud worker driverMcpKey). */
const CLOUD_ID_SUFFIX = /_[0-9a-f]{32}$/;

function split(server: string, tool: string): { server: string; tool: string } | null {
  if (server === LOCAL_GATEWAY) {
    const at = tool.indexOf("__");
    if (at > 0 && at < tool.length - 2) return { server: tool.slice(0, at), tool: tool.slice(at + 2) };
  }
  return server && tool ? { server, tool } : null;
}

/** The server and tool by native MCP identity: Codex server/tool, Cursor's
 * providerIdentifier/toolName, else Claude's qualified `mcp__<server>__<tool>`. */
function nativeIdentity(tool: AgentToolMessage): { server: string; tool: string } | null {
  const input = toolRecord(tool.rawInput);
  if (typeof input.server === "string" && typeof input.tool === "string") return split(input.server, input.tool);
  if (typeof input.providerIdentifier === "string" && !input.providerIdentifier.startsWith("mcp__") && typeof input.toolName === "string")
    return split(input.providerIdentifier, input.toolName);
  for (const value of [input.toolName, input.providerIdentifier, tool.title]) {
    if (typeof value !== "string") continue;
    const match = /^(?:MCP )?mcp__(.+?)__(.+)$/.exec(value.trim());
    if (match) return split(match[1]!, match[2]!);
  }
  return null;
}

const words = (value: string) => value.replace(/[_\s]+/g, " ").trim();

/** "Linear" · "create issue" for a call to an MCP server's tool. */
export function mcpToolCall(tool: AgentToolMessage): McpToolCall | null {
  if (tool.toolKind !== "mcp") return null;
  const identity = nativeIdentity(tool);
  if (!identity) return null;
  const serverLabel = words(identity.server.replace(CLOUD_ID_SUFFIX, "")) || identity.server;
  const toolLabel = words(identity.tool.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/-/g, " ")).toLowerCase() || identity.tool;
  const title = tool.title?.replace(/^MCP /, "").trim() ?? "";
  const spellings = new Set([identity.tool, `${identity.server}:${identity.tool}`, `${identity.server}/${identity.tool}`,
    `${identity.server}.${identity.tool}`, `mcp__${identity.server}__${identity.tool}`, `mcp__${LOCAL_GATEWAY}__${identity.server}__${identity.tool}`,
    `${LOCAL_GATEWAY}:${identity.server}__${identity.tool}`]);
  return { server: identity.server, serverLabel: serverLabel.slice(0, 80), toolLabel: toolLabel.slice(0, 120),
    ...(title && !spellings.has(title) ? { description: title } : {}) };
}

function errorText(tool: AgentToolMessage): string {
  const parts: string[] = [];
  for (const block of tool.content ?? []) {
    if (block.type === "content" && block.content.type === "text") parts.push(block.content.text);
  }
  if (parts.length) return parts.join("\n");
  const raw = tool.rawOutput;
  if (typeof raw === "string") return raw;
  const record = toolRecord(raw), error = toolRecord(record.error);
  for (const value of [record.message, error.message, record.error]) if (typeof value === "string") return value;
  if (Array.isArray(record.content))
    return record.content.map((item) => toolRecord(item).text).filter((text): text is string => typeof text === "string").join("\n");
  return "";
}

/** The first line of a failed call's error, kept short; the full text stays
 * in the row's details. */
export function mcpErrorLine(tool: AgentToolMessage): string | null {
  if (tool.status !== "failed") return null;
  const line = sanitizeProviderDisplayText(errorText(tool).slice(0, 4096)).split(/\r?\n/).map((part) => part.trim()).find(Boolean);
  if (!line) return null;
  const plain = line.replace(/^(?:error|mcp error -?\d+)\s*:\s*/i, "") || line;
  return plain.length > 120 ? `${plain.slice(0, 119)}…` : plain;
}
