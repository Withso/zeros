import { asString, endpointSummary, transportOf, type RawServer } from "../mcp-server-model";
import type { CloudMcpExtension } from "../mcp-cloud-api";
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

// ── This computer only (D18–D20) ─────────────────────────

/** Whether a Myself server holds secret values in the control plane. */
export function cloudSecretsOf(row: { cloud?: Pick<CloudMcpExtension, "secrets"> }): boolean {
  const secrets = row.cloud?.secrets;
  return !!secrets && (secrets.env.length > 0 || secrets.headers.length > 0 || secrets.oauthClientSecret);
}

const PRIVATE_V4 = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];

/** A URL only this Mac can reach: loopback, private or link-local addresses
 * and `.local`/`.localhost` names. A cloud machine calls servers itself, so
 * these never work in cloud chats. Unparseable counts as this Mac's. */
export function macOnlyUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return true; }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return PRIVATE_V4.some((range) => range.test(host));
  if (host.includes(":")) return host === "::" || host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith("::ffff:");
  return false;
}

export interface ThisComputerOnlyContext {
  /** This computer's servers live in zeros.db (the local MCP store). */
  localStore: boolean;
  signedIn: boolean;
  /** The current organization has a cloud, so Myself exists. */
  cloud: boolean;
  online: boolean;
  /** The Mac engine is connected. */
  localEngine: boolean;
}

export interface ThisComputerOnly {
  checked: boolean;
  /** Why the choice can't change now (one line), or null. */
  lock: string | null;
}

/** The "This computer only" choice for a server, or null where it doesn't
 * apply: This computer and Myself servers you can edit, once This computer's
 * servers are in the local store. Organization and repository servers keep
 * their owner. A server the cloud can't reach stays on this computer (D19). */
export function thisComputerOnly(
  row: { storage: McpAvailability["storage"]; owner?: "organization" | "user"; repository?: string | null; repoRoot?: string; canEdit: boolean; server: RawServer; cloud?: Pick<CloudMcpExtension, "secrets"> },
  context: ThisComputerOnlyContext,
): ThisComputerOnly | null {
  if (!context.localStore || !row.canEdit) return null;
  if (row.storage === "local" && !row.repoRoot) {
    const remote = transportOf(row.server) !== "stdio";
    const lock = remote && macOnlyUrl(asString(row.server.url)) ? "Its address only works on this Mac."
      // Zeros signs in from the control plane, which calls only public HTTPS.
      : remote && row.server.auth === "oauth" && !asString(row.server.url).toLowerCase().startsWith("https:") ? "Sign-in in Zeros needs an HTTPS address."
        : !context.signedIn ? "Sign in to Zeros to store it there."
          : !context.cloud ? "This organization has no cloud."
            : !context.online ? "Offline" : null;
    return { checked: true, lock };
  }
  if (row.storage === "cloud" && row.owner === "user" && !row.repository) {
    const permissions = row.server.tool_permissions as { tools?: Record<string, unknown> } | undefined;
    const lock = cloudSecretsOf(row) ? "Its API keys can’t be copied to this Mac yet."
      : Object.values(permissions?.tools ?? {}).includes("ask") ? "Its tool permissions can’t move yet."
        : !context.localEngine ? "Connect to the local engine to move it."
          : !context.online ? "Offline" : null;
    return { checked: false, lock };
  }
  return null;
}

/** The inline confirm for a move. Sign-ins can't move between this Mac and
 * Zeros, so a sign-in server needs a fresh one either way. */
export function moveConfirmText(server: RawServer, toThisComputer: boolean): { title: string; body: string } {
  const signIn = transportOf(server) !== "stdio" && server.auth === "oauth" ? " You’ll need to sign in again." : "";
  return toThisComputer
    ? { title: "Keep on this computer only?", body: `It moves out of Zeros and stops running in cloud chats.${signIn}` }
    : { title: "Store in Zeros?", body: `Its API keys are uploaded to Zeros, and it runs here and in cloud chats.${signIn}` };
}
