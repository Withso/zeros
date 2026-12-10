import { asString, endpointSummary, transportOf, type RawServer } from "../mcp-server-model";

const TRANSPORT_LABEL = { stdio: "STDIO", http: "Streamable HTTP", sse: "Legacy SSE" } as const;

export interface McpDrawerFact {
  label: string;
  value: string;
  /** Literals (addresses, commands, identifiers) are set in mono. */
  mono?: boolean;
}

/** The read-only Metadata section, from data the list already holds. Local
 * settings servers are available on this computer only. */
export function mcpServerMetadata(server: RawServer, source: string): McpDrawerFact[] {
  const transport = transportOf(server);
  return [
    { label: "Source", value: source },
    { label: "Transport", value: TRANSPORT_LABEL[transport] },
    transport === "stdio"
      ? { label: "Command", value: endpointSummary(server), mono: true }
      : { label: "URL", value: endpointSummary(server), mono: true },
    { label: "Available to", value: "This computer" },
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
