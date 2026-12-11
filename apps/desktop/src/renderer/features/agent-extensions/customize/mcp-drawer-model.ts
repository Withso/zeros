import { asString, endpointSummary, transportOf, type RawServer } from "../mcp-server-model";
import { availableToLabel, type McpAvailability } from "./customize-view-model";

const TRANSPORT_LABEL = { stdio: "STDIO", http: "Streamable HTTP", sse: "Legacy SSE" } as const;

export interface McpDrawerFact {
  label: string;
  value: string;
  /** Literals (addresses, commands, identifiers) are set in mono. */
  mono?: boolean;
}

/** The read-only Metadata section, from data the list already holds. Without
 * an availability the server is a local settings server on this computer. */
export function mcpServerMetadata(
  server: RawServer,
  source: string,
  availability: McpAvailability = { storage: "local" },
  organizationName: string | null = null,
): McpDrawerFact[] {
  const transport = transportOf(server);
  return [
    { label: "Source", value: source },
    { label: "Transport", value: TRANSPORT_LABEL[transport] },
    transport === "stdio"
      ? { label: "Command", value: endpointSummary(server), mono: true }
      : { label: "URL", value: endpointSummary(server), mono: true },
    { label: "Available to", value: availableToLabel(availability, organizationName) },
    { label: "Identifier", value: asString(server.name) || "(unnamed)", mono: true },
  ];
}

/** Stable row ids: the name, disambiguated by occurrence for hand-written
 * duplicates, so an open drawer follows its server when rows above change. */
export function mcpRowIds(servers: readonly RawServer[], prefix: string): string[] {
  const seen = new Map<string, number>();
  return servers.map((server) => {
    const name = asString(server.name) || "(unnamed)";
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return `${prefix}:${count === 0 ? name : `${name}~${count}`}`;
  });
}

/** Whether a tool set to Off is withheld from agents. The cloud and the Mac
 * gateway (API key or sign-in servers) apply `disabled_tools`; a This computer
 * server registered directly (stdio, or HTTP without gateway auth) does not
 * carry them yet (engine `mcp-registry` toRegistration), so its tool access
 * is shown read-only rather than claiming a restriction. */
export function toolAccessEnforced(row: { storage: McpAvailability["storage"]; server: RawServer }): boolean {
  if (row.storage === "cloud") return true;
  return transportOf(row.server) !== "stdio" && (row.server.auth === "oauth" || row.server.auth === "header");
}
