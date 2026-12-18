/** Which MCP server a tool call went to, read the same way by the engine (chat
 * notices) and the renderer (tool rows). */

/** Zeros' Local gateway serves several servers as `<server>__<tool>`. */
export const MCP_LOCAL_GATEWAY = "zeros-gateway";

/** A server's name as a gateway tool prefix: keep [A-Za-z0-9-], collapse every
 * run of other characters (underscores too) to one `_` and trim `_`, so the
 * name never itself holds the `__` delimiter. */
export function mcpGatewayServerKey(name: string): string {
  return name.replace(/[^A-Za-z0-9-]+/g, "_").replace(/^_+|_+$/g, "") || "server";
}

/** The fields of a tool message this reads. */
export interface McpToolLike {
  toolKind?: string | undefined;
  title?: string | undefined;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: readonly unknown[] | null | undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function split(server: string, tool: string): { server: string; tool: string } | null {
  if (server === MCP_LOCAL_GATEWAY) {
    const at = tool.indexOf("__");
    if (at > 0 && at < tool.length - 2) return { server: tool.slice(0, at), tool: tool.slice(at + 2) };
  }
  return server && tool ? { server, tool } : null;
}

/** The server and tool by native MCP identity: Codex server/tool, Cursor's
 * providerIdentifier/toolName, else Claude's qualified `mcp__<server>__<tool>`.
 * A gateway tool names the server it fronts, not the gateway. */
export function mcpToolIdentity(tool: McpToolLike): { server: string; tool: string } | null {
  if (tool.toolKind !== "mcp") return null;
  const input = record(tool.rawInput);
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

/** The text a failed call reported: its content blocks, else the raw output's message. */
export function mcpToolErrorText(tool: McpToolLike): string {
  const parts: string[] = [];
  for (const block of tool.content ?? []) {
    const content = record(record(block).content);
    if (record(block).type === "content" && content.type === "text" && typeof content.text === "string") parts.push(content.text);
  }
  if (parts.length) return parts.join("\n");
  const raw = tool.rawOutput;
  if (typeof raw === "string") return raw;
  const output = record(raw), error = record(output.error);
  for (const value of [output.message, error.message, output.error]) if (typeof value === "string") return value;
  if (Array.isArray(output.content))
    return output.content.map((item) => record(item).text).filter((text): text is string => typeof text === "string").join("\n");
  return "";
}

/** OpenCode runs MCP tools from a script (its `execute` tool), and reports each
 * call that failed as `MCP tool "<tool>" on server "<server>" failed: <error>`
 * in that tool's output, whatever the script's own status. */
const SCRIPT_CALL_FAILED = /MCP tool "([^"\n]{1,256})" on server "([^"\n]{1,256})" failed: ([^\n]*)/g;

/** The MCP calls a script tool reports as failed, by server and tool, with
 * each one's error. */
export function mcpScriptCallFailures(tool: McpToolLike): { server: string; tool: string; error: string }[] {
  if (tool.toolKind === "mcp") return [];
  const text = mcpToolErrorText(tool).slice(0, 16384);
  if (!text.includes("MCP tool \"")) return [];
  const failures: { server: string; tool: string; error: string }[] = [];
  for (const match of text.matchAll(SCRIPT_CALL_FAILED)) {
    const identity = split(match[2]!, match[1]!);
    if (identity && failures.length < 16) failures.push({ ...identity, error: match[3]!.trim() });
  }
  return failures;
}
