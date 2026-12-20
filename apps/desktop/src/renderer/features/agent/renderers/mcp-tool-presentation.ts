import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import type { AgentToolMessage } from "../use-agent-session";
import { MCP_LOCAL_GATEWAY as LOCAL_GATEWAY, mcpToolErrorText, mcpToolIdentity } from "../../../../../shared/mcp-tool-identity";

/** A generic MCP call by server: `server` is the provider's identity for
 * folding; the labels are for reading. */
export interface McpToolCall {
  server: string; serverLabel: string; toolLabel: string;
  /** The provider's title when it says more than the server and tool. */
  description?: string;
}

/** Cloud chats name each server `<name>_<id without dashes>` (cloud worker driverMcpKey). */
const CLOUD_ID_SUFFIX = /_[0-9a-f]{32}$/;

const words = (value: string) => value.replace(/[_\s]+/g, " ").trim();

/** "Linear" · "create issue" for a call to an MCP server's tool. */
export function mcpToolCall(tool: AgentToolMessage): McpToolCall | null {
  const identity = mcpToolIdentity(tool);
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

/** The first line of a failed call's error, kept short; the full text stays
 * in the row's details. */
export function mcpErrorLine(tool: AgentToolMessage): string | null {
  if (tool.status !== "failed") return null;
  const line = sanitizeProviderDisplayText(mcpToolErrorText(tool).slice(0, 4096)).split(/\r?\n/).map((part) => part.trim()).find(Boolean);
  if (!line) return null;
  const plain = line.replace(/^(?:error|mcp error -?\d+)\s*:\s*/i, "") || line;
  return plain.length > 120 ? `${plain.slice(0, 119)}…` : plain;
}
