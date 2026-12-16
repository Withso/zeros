import { mcpServerLabel } from "@zeros/protocol/cloud-v2-relay";
import type { CloudMcpExtension } from "./mcp-cloud-api";

/** What this device remembers per person and organization: servers whose
 * sign-in it has seen connected, and those it has already announced. */
export interface McpSignInMemory { connected: string[]; notified: string[] }

const MAX_REMEMBERED = 256;

export function readMcpSignInMemory(raw: unknown): McpSignInMemory {
  const ids = (value: unknown) => Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string").slice(-MAX_REMEMBERED)
    : [];
  const record = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  return { connected: ids(record.connected), notified: ids(record.notified) };
}

/** Servers to announce once: a server this person connected before whose
 * sign-in now needs renewing. A server they never connected, turned off,
 * or that is off for everyone stays quiet; reconnecting re-arms it. */
export function mcpSignInAlerts(extensions: readonly CloudMcpExtension[], memory: McpSignInMemory): {
  alerts: Array<{ id: string; name: string }>;
  memory: McpSignInMemory;
} {
  const connected = new Set(memory.connected), notified = new Set(memory.notified);
  const listed = new Set(extensions.map((extension) => extension.id));
  const alerts: Array<{ id: string; name: string }> = [];
  for (const extension of extensions) {
    if (extension.config.auth !== "oauth" || !extension.oauth) continue;
    if (extension.oauth.status === "connected") {
      connected.add(extension.id);
      notified.delete(extension.id);
      continue;
    }
    const inUse = extension.config.enabled !== false && extension.use !== false;
    if (!inUse || !connected.has(extension.id) || notified.has(extension.id)) continue;
    notified.add(extension.id);
    alerts.push({ id: extension.id, name: mcpServerLabel(typeof extension.config.name === "string" ? extension.config.name : null) ?? "An MCP server" });
  }
  // The list is the organization's whole set; a removed server is forgotten.
  const kept = (ids: Set<string>) => [...ids].filter((id) => listed.has(id)).slice(-MAX_REMEMBERED);
  return { alerts, memory: { connected: kept(connected), notified: kept(notified) } };
}

/** The app-wide sign-in toast's id for one server. */
export const mcpSignInToastId = (organizationId: string, serverId: string) => `mcp-sign-in:${organizationId}:${serverId}`;

// Servers a chat already announced with its own sign-in toast (B17) during
// this run: the app-wide toast stands down, so one expiry is one notice.
const claimedByChat = new Set<string>();
const MAX_CLAIMED = 256;

export function claimMcpSignInForChat(organizationId: string, serverId: string): void {
  const key = mcpSignInToastId(organizationId, serverId);
  claimedByChat.delete(key);
  claimedByChat.add(key);
  if (claimedByChat.size > MAX_CLAIMED) claimedByChat.delete(claimedByChat.values().next().value!);
}

export function mcpSignInClaimedByChat(organizationId: string, serverId: string): boolean {
  return claimedByChat.has(mcpSignInToastId(organizationId, serverId));
}
