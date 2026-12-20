/** Why a command (stdio) MCP server can't leave this Mac, or null. A command
 * that names a file (an absolute, home, relative or Windows drive path, or any
 * path with a separator) or a working folder only exists here; a bare command
 * such as `npx`, `uvx`, `node`, `docker` or `python` resolves on any machine.
 * The engine refuses `mcp.moveToCloud` by the same rule, so a stale view
 * can't move one. */
export type McpMacOnlyCommand = "command" | "cwd";

export const MCP_MAC_ONLY_COMMAND_HINT: Record<McpMacOnlyCommand, string> = {
  command: "Its command is a file on this Mac.",
  cwd: "Its working folder is on this Mac.",
};

/** Adding or saving such a server where cloud chats get it (Myself or an
 * organization): the same reason, and what it means there (D19, D77). */
export const MCP_MAC_ONLY_CLOUD_ERROR: Record<McpMacOnlyCommand, string> = {
  command: `${MCP_MAC_ONLY_COMMAND_HINT.command} Cloud chats can’t start it.`,
  cwd: `${MCP_MAC_ONLY_COMMAND_HINT.cwd} Cloud chats can’t start it.`,
};

export function macOnlyCommandPath(command: string): boolean {
  const value = command.trim();
  if (!value) return false;
  return value === "~" || value === "." || value === ".." || /[\\/]/.test(value) || /^[A-Za-z]:/.test(value);
}

export function mcpMacOnlyCommand(server: { transport?: unknown; command?: unknown; cwd?: unknown }): McpMacOnlyCommand | null {
  if (server.transport === "http" || server.transport === "sse") return null;
  if (typeof server.command === "string" && macOnlyCommandPath(server.command)) return "command";
  if (typeof server.cwd === "string" && server.cwd.trim()) return "cwd";
  return null;
}
