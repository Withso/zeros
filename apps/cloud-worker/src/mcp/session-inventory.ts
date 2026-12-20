import { createHash } from "node:crypto";
import { sessionToolGroups, type SessionToolInventoryEntry, type SessionToolsInventorySnapshot, type SessionToolsSnapshot } from "@zeros/protocol/agent-extensions";
import { cloudFailureMessage } from "@zeros/protocol/cloud-v2-relay";
import type { McpConnectionOutcome } from "./gateway";

type LegacyStatus = SessionToolsSnapshot["entries"][number]["status"];
const MAX_ENTRIES = 1_000;

/** A native server name as a bounded inventory row identity. */
export function mcpRowIdentity(name: string): { id: string; name: string } {
  return { id: name.length > 512 ? `mcp:${createHash("sha256").update(name).digest("hex")}` : name, name: name.slice(0, 512) };
}

/** Grouped MCP rows plus the strict top-level list older clients parse. */
export function mcpInventory(rows: readonly SessionToolInventoryEntry[], state: "ready" | "partial", detail?: string): SessionToolsInventorySnapshot {
  const entries = rows.slice(0, MAX_ENTRIES);
  const partial = state === "partial" || rows.length > MAX_ENTRIES;
  const note = detail ?? (rows.length > MAX_ENTRIES ? "The provider returned an incomplete tool list." : undefined);
  return {
    state: partial ? "partial" : "ready", ...(note ? { detail: note } : {}),
    entries: entries.map(({ source: _source, environmentId: _environment, toolCount: _count, status, ...entry }) => ({ ...entry, status: legacyStatus(status) })),
    groups: [{ kind: "mcp", state: partial ? "partial" : "ready", entries, ...(note ? { detail: note } : {}) }],
  };
}

function legacyStatus(status: SessionToolInventoryEntry["status"]): LegacyStatus {
  if (status === "connected" || status === "connecting" || status === "needs-auth") return status;
  return status === "deferred" ? "connecting" : "error";
}

/** An organization server the worker's gateway serves to this execution. */
export interface CloudMcpServerView { key: string; name: string; connection?: McpConnectionOutcome }

function fromGateway(connection: McpConnectionOutcome | undefined): Pick<SessionToolInventoryEntry, "status" | "detail"> | undefined {
  if (connection === undefined) return undefined;
  if (connection === "connected") return { status: "connected", detail: "The agent connected to this server in this chat." };
  return { status: connection.reason === "sign-in-required" ? "needs-auth" : "error", detail: cloudFailureMessage(connection) };
}

/** Name gateway servers as configured, add what the gateway saw of each
 * connection, and leave out the worker's own product tools. A status the
 * provider confirmed stays as it is. */
export function withCloudMcp(snapshot: SessionToolsInventorySnapshot, servers: readonly CloudMcpServerView[], hidden: ReadonlySet<string>): SessionToolsInventorySnapshot {
  const group = sessionToolGroups(snapshot).find(value => value.kind === "mcp")!;
  const byKey = new Map(servers.map(server => [server.key, server]));
  const reported = new Set<string>();
  const rows = group.entries.filter(entry => !hidden.has(entry.name)).map((entry): SessionToolInventoryEntry => {
    const server = byKey.get(entry.name);
    if (!server) return entry;
    reported.add(server.key);
    const named = { ...entry, name: server.name };
    if (entry.status === "connected" || entry.status === "needs-auth") return named;
    const seen = fromGateway(server.connection);
    // Only an unverified row may become connected; a provider's own failure stays.
    if (!seen || (seen.status === "connected" && entry.status !== "unverified")) return named;
    return { ...named, ...seen };
  });
  for (const server of servers) {
    if (reported.has(server.key)) continue;
    rows.push({ id: server.key, name: server.name, ...(fromGateway(server.connection) ?? { status: "deferred" }) });
  }
  return mcpInventory(rows, group.state === "ready" ? "ready" : "partial", group.detail);
}
