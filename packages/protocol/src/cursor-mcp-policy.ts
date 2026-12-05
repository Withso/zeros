/** Cursor SDK 1.5 rejects inline MCP servers a team policy does not allow
 *  with InlineMcpServersBlockedError (not exported; recognised by name). */
export const CURSOR_MCP_SERVERS_BLOCKED = "mcp_servers_blocked";

export interface CursorBlockedMcpServer {
  name: string;
  reason?: string;
  message?: string;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** The blocked servers an error (or its host-serialized copy) names. */
export function cursorBlockedMcpServers(error: unknown, depth = 0): CursorBlockedMcpServer[] | undefined {
  const row = record(error);
  if (!row || depth > 3) return undefined;
  if (row.name === "InlineMcpServersBlockedError" && Array.isArray(row.servers)) {
    const servers = row.servers.slice(0, 64).flatMap((value) => {
      const server = record(value);
      const name = typeof server?.name === "string" ? server.name.trim().slice(0, 200) : "";
      return name ? [{
        name,
        ...(typeof server!.reason === "string" && server!.reason ? { reason: server!.reason.slice(0, 100) } : {}),
        ...(typeof server!.message === "string" && server!.message ? { message: server!.message.slice(0, 500) } : {}),
      }] : [];
    });
    return servers.length ? servers : undefined;
  }
  for (const nested of [row.cause, row.error]) {
    const found = cursorBlockedMcpServers(nested, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** Why one server is blocked, in the user's terms. */
export function cursorBlockedMcpReason(server: CursorBlockedMcpServer): string {
  if (server.reason === "server_not_allowed") return "not on your team's allowlist";
  return trimTrailingPunctuation(server.message ?? "") || "blocked by your team's MCP policy";
}

/** Drops trailing periods and whitespace in one linear pass; the provider's
 *  message is untrusted, and `/[.\s]+$/` backtracks on long whitespace runs. */
function trimTrailingPunctuation(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "." || /\s/.test(text[end - 1]!))) end--;
  return text.slice(0, end);
}

function names(servers: readonly CursorBlockedMcpServer[]): string {
  const list = servers.map((server) => server.name);
  return list.length <= 2 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

/** One notice: which servers, why, and what Retry does next. */
export function cursorBlockedMcpMessage(servers: readonly CursorBlockedMcpServer[], retryExcludes: boolean): string {
  const reasons = [...new Set(servers.map(cursorBlockedMcpReason))];
  const why = reasons.length === 1 ? ` (${reasons[0]})` : "";
  const plural = servers.length === 1 ? "this MCP server" : "these MCP servers";
  return `Your Cursor team blocks ${plural}: ${names(servers)}${why}. ` +
    (retryExcludes ? `Retry sends without ${servers.length === 1 ? "it" : "them"}; manage` : "Manage") +
    " servers in Settings → Integrations.";
}
