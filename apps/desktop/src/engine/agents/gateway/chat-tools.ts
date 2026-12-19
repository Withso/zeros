import { createHash } from "node:crypto";
import type {
  SessionToolInventoryEntry,
  SessionToolsInventorySnapshot,
  SessionToolsSnapshot,
} from "@zeros/protocol/agent-extensions";
import type { McpServerRegistration } from "../types";
import { MCP_GATEWAY_SERVER_NAME } from "./capability";

/** What this reads of a gateway backend's status (server.ts's
 * GatewayBackendStatus). Kept here, as organization-runtime.ts does: the
 * Electron main process reaches this file through the agent gateway, and the
 * gateway server isn't part of it. */
interface GatewayBackendStatus {
  name: string;
  state: "connected" | "needs-auth" | "error";
  toolCount: number;
  detail?: string;
}

/** The gateway calls a chat's view makes (server.ts's McpGateway). */
interface ChatGateway {
  getStatuses(): readonly GatewayBackendStatus[];
  canSignInFromChat(name: string): boolean;
  signingIn(): string | null;
  signInFromChat(name: string): Promise<{ authorizationUrl: string }>;
}

/** What a chat's Tools list reads from the Zeros gateway that fronts its
 * sign-in and API-key servers. */
export interface McpGatewayChatView {
  statuses(): readonly GatewayBackendStatus[];
  /** Whether this person can sign in to `name` from a chat: one of This
   * computer's servers that signs in through Zeros. */
  canSignInFromChat(name: string): boolean;
  /** The server a browser sign-in is waiting on, if any. */
  signingIn(): string | null;
  /** Start that sign-in. Resolves with the link to open; the sign-in finishes
   * when the browser comes back. */
  signInFromChat(name: string): Promise<{ authorizationUrl: string }>;
}

/** A gateway's view for chats. */
export function mcpGatewayChatView(gateway: ChatGateway): McpGatewayChatView {
  return {
    statuses: () => gateway.getStatuses(),
    canSignInFromChat: (name) => gateway.canSignInFromChat(name),
    signingIn: () => gateway.signingIn(),
    signInFromChat: (name) => gateway.signInFromChat(name),
  };
}

/** The MCP servers Zeros gave one execution. */
export interface ExecutionMcpDelivery {
  /** The person's servers the agent reaches itself or through a route, by
   * the name the agent got. */
  readonly servers: readonly string[];
  /** The Zeros gateway fronting the person's sign-in and API-key servers. */
  readonly gatewayUrl?: string;
  /** Zeros' own tool servers (Design, browser, computer, workspace…). */
  readonly product: ReadonlySet<string>;
}

/** What Zeros gave an execution: `configured` is what the person's servers
 * resolved to, `delivered` what the agent got after Zeros added its own. */
export function executionMcpDelivery(
  configured: readonly McpServerRegistration[],
  delivered: readonly McpServerRegistration[],
): ExecutionMcpDelivery {
  const own = new Set(configured.map((server) => server.name));
  const gateway = configured.find((server) => server.name === MCP_GATEWAY_SERVER_NAME);
  return {
    servers: configured.flatMap((server) => server.name === MCP_GATEWAY_SERVER_NAME ? [] : [server.name]),
    ...(gateway && gateway.transport !== "stdio" ? { gatewayUrl: gateway.url } : {}),
    product: new Set(delivered.flatMap((server) => own.has(server.name) ? [] : [server.name])),
  };
}

/** The Tools list id of a server the Zeros gateway fronts: stable, and never
 * a name an agent reports. */
export const gatewayRowId = (name: string) =>
  `gateway:${createHash("sha256").update(name).digest("hex")}`;

/** The server a gateway row id names, if the gateway still fronts it. */
export function gatewayRowServer(view: McpGatewayChatView | undefined, id: string): string | null {
  if (!view || !id.startsWith("gateway:")) return null;
  return view.statuses().find((status) => gatewayRowId(status.name) === id)?.name ?? null;
}

/** One row per server the gateway fronts. `agent` is the agent's own row for
 * the gateway, when it reports one: until the agent reaches the gateway, its
 * servers' tools can't reach the agent either. */
function gatewayRows(
  view: McpGatewayChatView | undefined,
  agent: Pick<SessionToolInventoryEntry, "status" | "detail"> | undefined,
): SessionToolInventoryEntry[] {
  if (!view) return [];
  const signingIn = view.signingIn();
  return view.statuses().slice(0, 1_000).map((status): SessionToolInventoryEntry => {
    const row = { id: gatewayRowId(status.name), name: status.name.slice(0, 512) };
    if (agent?.status === "connecting") return { ...row, status: "connecting" };
    if (agent && agent.status !== "connected" && agent.status !== "unverified")
      return { ...row, status: "error", detail: "The agent couldn't connect to Zeros for this server." };
    if (status.state === "connected")
      return { ...row, status: "connected", toolCount: Math.min(Math.max(0, status.toolCount), 100_000) };
    const detail = status.detail?.slice(0, 1_000);
    if (status.state === "error") return { ...row, status: "error", ...(detail ? { detail } : {}) };
    if (!view.canSignInFromChat(status.name))
      return { ...row, status: "needs-auth", detail: detail ?? "Sign in to this server in Customize." };
    // A browser sign-in already waiting shows as opening, not as a second Sign in.
    return signingIn === status.name
      ? { ...row, status: "connecting", canAuthenticate: true }
      : { ...row, status: "needs-auth", canAuthenticate: true, ...(detail ? { detail } : {}) };
  });
}

/** The strict top-level list older readers parse. */
function legacyRow(entry: SessionToolInventoryEntry): SessionToolsSnapshot["entries"][number] {
  const status = entry.status === "connected" || entry.status === "connecting" || entry.status === "needs-auth"
    ? entry.status : "error";
  return {
    id: entry.id,
    name: entry.name,
    status,
    ...(entry.canAuthenticate !== undefined ? { canAuthenticate: entry.canAuthenticate } : {}),
    ...(entry.detail ? { detail: entry.detail } : {}),
  };
}

/** A chat's Tools list names each server Zeros gave it (Cust-MCP-Chat #3):
 * the agent's row for the Zeros gateway becomes one row per server the
 * gateway fronts, with the gateway's status, and Zeros' own tool servers are
 * left out, as in cloud chats. Rows from the agent's own settings stay. */
export function withZerosMcp<T extends SessionToolsSnapshot | SessionToolsInventorySnapshot>(
  snapshot: T,
  delivery: ExecutionMcpDelivery | undefined,
  view: McpGatewayChatView | undefined,
): T {
  if (!delivery) return snapshot;
  const expand = <E extends { name: string; status: SessionToolInventoryEntry["status"]; detail?: string }>(
    entries: readonly E[],
    row: (entry: SessionToolInventoryEntry) => E,
  ): E[] => {
    const agent = entries.find((entry) => entry.name === MCP_GATEWAY_SERVER_NAME);
    const kept = entries.filter((entry) => entry.name !== MCP_GATEWAY_SERVER_NAME && !delivery.product.has(entry.name));
    if (!delivery.gatewayUrl) return kept;
    const reported = new Set(kept.map((entry) => entry.name));
    const fronted = gatewayRows(view, agent).filter((entry) => !reported.has(entry.name)).map(row);
    return [...kept, ...fronted].slice(0, 1_000);
  };
  const groups = "groups" in snapshot ? snapshot.groups : undefined;
  return {
    ...snapshot,
    entries: expand(snapshot.entries, legacyRow),
    ...(groups
      ? { groups: groups.map((group) => group.kind === "mcp" ? { ...group, entries: expand(group.entries, (entry) => entry) } : group) }
      : {}),
  };
}

/** The Tools list of an agent that reports no tools of its own (OpenCode,
 * Antigravity): the servers Zeros gave it. Zeros can't see whether the agent
 * connected to a server it reaches itself, so those rows say Not verified;
 * the servers the Zeros gateway fronts show the gateway's status. */
export function deliveredMcpInventory(
  delivery: ExecutionMcpDelivery | undefined,
  view: McpGatewayChatView | undefined,
  agentName: string,
): SessionToolsInventorySnapshot {
  const detail = `${agentName} doesn't report whether this server connected.`;
  const direct = (delivery?.servers ?? []).map((name): SessionToolInventoryEntry => ({
    id: name.length > 512 ? `mcp:${createHash("sha256").update(name).digest("hex")}` : name,
    name: name.slice(0, 512),
    status: "unverified",
    detail,
  }));
  const reported = new Set(direct.map((entry) => entry.name));
  const fronted = delivery?.gatewayUrl
    ? gatewayRows(view, undefined).filter((entry) => !reported.has(entry.name))
    : [];
  const entries = [...direct, ...fronted].slice(0, 1_000);
  return {
    state: "ready",
    entries: entries.map(legacyRow),
    groups: [{ kind: "mcp", state: "ready", entries }],
  };
}
