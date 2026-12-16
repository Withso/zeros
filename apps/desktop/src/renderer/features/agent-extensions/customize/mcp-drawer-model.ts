import { asString, disabledToolsOf, endpointSummary, transportOf, type RawServer } from "../mcp-server-model";
import type { CloudMcpExtension } from "../mcp-cloud-api";
import type { McpSecretChanges } from "../mcp-form-save";
import { availableToLabel, type McpAvailability } from "./customize-view-model";
import { MCP_MAC_ONLY_COMMAND_HINT, mcpMacOnlyCommand } from "../../../../../shared/mcp-mac-only-command";
import type { McpRow } from "./mcp-view-sources";
import { mcpDisplayName } from "./mcp-logo-catalog";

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
      : { label: "URL", value: urlWithoutScheme(endpointSummary(server)), mono: true },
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
  // A Zeros command server with tool rules stops running in this Mac's chats
  // (organization-runtime) until the gateway starts command servers (task 9).
  if (row.storage === "cloud") return transportOf(row.server) !== "stdio";
  return transportOf(row.server) !== "stdio" && (row.server.auth === "oauth" || row.server.auth === "header");
}

// ── Tool rules: Off, Ask, Allow (B16) ─────────────────────

export type McpToolMode = "off" | "ask" | "allow";
/** Read-only (the server's `readOnlyHint`) and Can make changes (every other tool). */
export type McpToolGroup = "read_only" | "changes";
/** The control plane's form, which This computer entries from Zeros' MCP store use too. */
export interface McpToolRules {
  v: 1;
  defaults?: Partial<Record<McpToolGroup, McpToolMode>>;
  tools?: Record<string, McpToolMode>;
}
const TOOL_MODES: ReadonlySet<unknown> = new Set(["off", "ask", "allow"]);

/** D4: a new server's changing tools ask first. */
export const NEW_SERVER_TOOL_RULES: McpToolRules = { v: 1, defaults: { changes: "ask" } };

/** The server's rules, or null for an entry that carries only `disabled_tools`. */
export function toolRulesOf(server: RawServer): McpToolRules | null {
  const rules = server.tool_permissions;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return null;
  const { defaults, tools } = rules as { defaults?: unknown; tools?: unknown };
  const modes = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([, mode]) => TOOL_MODES.has(mode))) as Record<string, McpToolMode> : undefined;
  const groups = modes(defaults), own = modes(tools);
  return { v: 1, ...(groups && Object.keys(groups).length ? { defaults: groups } : {}), ...(own && Object.keys(own).length ? { tools: own } : {}) };
}

/** What a tool does now: its own rule, then its group's default, then Allow. */
export function toolModeOf(server: RawServer, tool: string, readOnly: boolean): McpToolMode {
  const rules = toolRulesOf(server);
  if (!rules) return disabledToolsOf(server).includes(tool) ? "off" : "allow";
  if (rules.tools && Object.hasOwn(rules.tools, tool)) return rules.tools[tool]!;
  return rules.defaults?.[readOnly ? "read_only" : "changes"] ?? "allow";
}

export function withToolMode(rules: McpToolRules, tool: string, mode: McpToolMode): McpToolRules {
  return { ...rules, tools: { ...rules.tools, [tool]: mode } };
}

/** Allow is the implicit default, so it clears the group's rule. */
export function withGroupMode(rules: McpToolRules, group: McpToolGroup, mode: McpToolMode): McpToolRules {
  const { [group]: _previous, ...others } = rules.defaults ?? {};
  const defaults = mode === "allow" ? others : { ...others, [group]: mode };
  const { defaults: _defaults, ...rest } = rules;
  return { ...rest, ...(Object.keys(defaults).length ? { defaults } : {}) };
}

/** Where a tool set to Ask asks: the gateway here, for servers it fronts in
 * Zeros' MCP store, and the gateway or cloud worker for Zeros servers. */
export function askEnforced(row: { storage: McpAvailability["storage"]; server: RawServer }): boolean {
  if (!toolAccessEnforced(row)) return false;
  return row.storage === "cloud" || toolRulesOf(row.server) !== null;
}

/** The rules Customize edits, or null where only the Off list applies. A Zeros
 * server keeps rules only once one asks or a group has a default; until then
 * its Off list is its rules, which the control plane takes either way. */
export function editableToolRules(row: { storage: McpAvailability["storage"]; server: RawServer }): McpToolRules | null {
  if (!askEnforced(row)) return null;
  const rules = toolRulesOf(row.server);
  if (rules) return rules;
  const off = disabledToolsOf(row.server);
  return { v: 1, ...(off.length ? { tools: Object.fromEntries(off.map((tool) => [tool, "off" as const])) } : {}) };
}

// ── This computer only (D18–D20) ─────────────────────────

export interface CloudSecretField {
  kind: "env" | "headers" | "oauthClientSecret";
  /** The variable or header name; the OAuth client secret has none. */
  name: string;
  label: string;
}

/** One field per secret a Myself server stores in Zeros, which never sends the
 * values back: moving it to this computer asks for each again (D76). */
export function cloudSecretFields(row: { cloud?: Pick<CloudMcpExtension, "secrets"> }): CloudSecretField[] {
  const secrets = row.cloud?.secrets;
  if (!secrets) return [];
  return [
    ...[...new Set(secrets.env)].map((name) => ({ kind: "env" as const, name, label: name })),
    ...[...new Set(secrets.headers)].map((name) => ({ kind: "headers" as const, name, label: name })),
    ...(secrets.oauthClientSecret ? [{ kind: "oauthClientSecret" as const, name: "", label: "Client secret" }] : []),
  ];
}

/** Every field filled: the secrets to store on this computer, otherwise null. */
export function cloudSecretChanges(fields: readonly CloudSecretField[], values: Readonly<Record<string, string>>): McpSecretChanges | null {
  const changes: McpSecretChanges = {};
  for (const field of fields) {
    const value = values[cloudSecretFieldId(field)] ?? "";
    if (!value.trim()) return null;
    if (field.kind === "oauthClientSecret") changes.oauthClientSecret = value;
    else changes[field.kind] = { ...changes[field.kind], [field.name]: value };
  }
  return changes;
}

export function cloudSecretFieldId(field: CloudSecretField): string {
  return `${field.kind}:${field.name}`;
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
    const macOnlyCommand = remote ? null : mcpMacOnlyCommand(row.server);
    const lock = macOnlyCommand ? MCP_MAC_ONLY_COMMAND_HINT[macOnlyCommand]
      : remote && macOnlyUrl(asString(row.server.url)) ? "Its address only works on this Mac."
      // Zeros signs in from the control plane, which calls only public HTTPS.
      : remote && row.server.auth === "oauth" && !asString(row.server.url).toLowerCase().startsWith("https:") ? "Sign-in in Zeros needs an HTTPS address."
        : !context.signedIn ? "Sign in to Zeros to store it there."
          : !context.cloud ? "This organization has no cloud."
            : !context.online ? "Offline" : null;
    return { checked: true, lock };
  }
  if (row.storage === "cloud" && row.owner === "user" && !row.repository) {
    const permissions = row.server.tool_permissions as { tools?: Record<string, unknown> } | undefined;
    const lock = Object.values(permissions?.tools ?? {}).includes("ask") ? "Its tool permissions can’t move yet."
        : !context.localEngine ? "Connect to the local engine to move it."
          : !context.online ? "Offline" : null;
    return { checked: false, lock };
  }
  return null;
}

/** The inline confirm for a move. Sign-ins can't move between this Mac and
 * Zeros, so a sign-in server needs a fresh one either way; stored values never
 * come back from Zeros, so they are entered again (D76). */
export function moveConfirmText(server: RawServer, toThisComputer: boolean, secrets = false): { title: string; body: string; action: string } {
  const name = mcpDisplayName(server) || "This server";
  const oauth = transportOf(server) !== "stdio" && server.auth === "oauth";
  // Cust-MCP-RunsIn #1 and #2.
  if (toThisComputer) {
    const keys = secrets ? " Enter its keys and values again; Zeros never sends them back." : "";
    return {
      title: "Keep on this computer only?",
      body: `${name} will be removed from your Zeros account, your cloud chats and your other computers. This computer keeps it${oauth ? ", and you’ll sign in again here." : "."}${keys}`,
      action: "Keep on this computer only",
    };
  }
  return {
    title: "Move to Myself?",
    body: `${name} will be saved to your Zeros account, encrypted, so cloud chats and your other computers can use it.${oauth ? " Your sign-in here isn’t uploaded, so you’ll sign in once more." : ""}`,
    action: "Move to Myself",
  };
}

// ── Used in and the account per repository (D45, D21, D22) ─

export interface UsedInChoice {
  /** The name the control plane takes (lowercase `owner/name`). */
  repository: string;
  label: string;
  used: boolean;
}

/** Used in as a checklist: the organization's repositories, each used unless
 * excluded, then any excluded repository the catalog no longer lists, so it
 * can be included again. */
export function usedInChoices(repositories: readonly { value: string; label: string }[], excluded: readonly string[]): UsedInChoice[] {
  const out = new Set(excluded.map((name) => name.toLowerCase()));
  const listed = new Set<string>();
  const choices: UsedInChoice[] = [];
  for (const row of repositories) {
    const repository = row.value.toLowerCase();
    if (listed.has(repository)) continue;
    listed.add(repository);
    choices.push({ repository, label: row.label, used: !out.has(repository) });
  }
  for (const repository of [...out].sort()) if (!listed.has(repository)) choices.push({ repository, label: repository, used: false });
  return choices;
}

/** One line for Used in: every repository, or which ones it leaves out. */
export function usedInSummary(excluded: readonly string[]): string {
  const names = [...new Set(excluded.map((name) => name.toLowerCase()))].sort();
  if (!names.length) return "All repositories";
  return names.length <= 2 ? `All but ${names.join(" and ")}` : `All but ${names.length} repositories`;
}

export interface RepositoryAccountChoice {
  accounts: { id: string; label: string }[];
  selected: string;
}

/** The account a repository signs in with: its chosen account, otherwise the
 * Default. Null until the person has an account on this server. */
export function repositoryAccountChoice(cloud: Pick<CloudMcpExtension, "accounts" | "accountRepositories"> | undefined, repository: string): RepositoryAccountChoice | null {
  const accounts = cloud?.accounts ?? [];
  const fallback = accounts.find((account) => account.isDefault) ?? accounts[0];
  if (!fallback) return null;
  const name = repository.toLowerCase();
  const chosen = cloud?.accountRepositories?.find((row) => row.repository.toLowerCase() === name)?.accountId;
  return {
    accounts: accounts.map((account) => {
      const label = account.label ?? account.identity ?? (account.isDefault ? "Default" : "Account");
      return { id: account.id, label: account.isDefault && label !== "Default" ? `${label} · Default` : label };
    }),
    selected: accounts.some((account) => account.id === chosen) ? chosen! : fallback.id,
  };
}

/** Names only: a record's keys with empty values, so no key or token is copied. */
function namesOnly(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const keys = Object.keys(value as Record<string, unknown>);
  return keys.length ? Object.fromEntries(keys.map((key) => [key, ""])) : undefined;
}

/** "Copy configuration" in the drawer's ··· menu (Cust-MCP-Accounts): the
 * server as `.mcp.json`, with every env and header value left empty, since
 * keys and tokens never leave secure storage. */
export function mcpConfigurationText(server: RawServer): string {
  const name = asString(server.name) || "server";
  const entry: Record<string, unknown> = transportOf(server) === "stdio"
    ? {
      command: asString(server.command),
      ...(Array.isArray(server.args) && server.args.length ? { args: server.args.filter((arg) => typeof arg === "string") } : {}),
      ...(namesOnly(server.env) ? { env: namesOnly(server.env) } : {}),
    }
    : {
      type: transportOf(server),
      url: asString(server.url),
      ...(namesOnly(server.headers) ? { headers: namesOnly(server.headers) } : {}),
    };
  return JSON.stringify({ mcpServers: { [name]: entry } }, null, 2);
}

export const toolText = (count: number) => `${count} ${count === 1 ? "tool" : "tools"}`;

const DAY_MS = 24 * 60 * 60 * 1000;
const startOfDay = (at: number) => { const day = new Date(at); day.setHours(0, 0, 0, 0); return day.getTime(); };

/** Tools › meta: when the tool list was last read (Cust-MCP-States #1), or
 * null when that time is unknown. */
export function toolsUpdatedText(updatedAt: number | null | undefined, now: number): string | null {
  if (!updatedAt || !Number.isFinite(updatedAt) || updatedAt <= 0) return null;
  const minutes = Math.floor(Math.max(0, now - updatedAt) / 60_000);
  if (minutes < 1) return "Updated just now";
  if (minutes < 60) return `Updated ${minutes} min ago`;
  const days = Math.round((startOfDay(now) - startOfDay(updatedAt)) / DAY_MS);
  if (days <= 0) return "Updated today";
  return days === 1 ? "Updated yesterday" : `Updated ${days} days ago`;
}

/** What a row that needs attention says, one kind each (Cust-MCP-Signin #3). */
export function attentionText(row: Pick<McpRow, "status" | "tone"> & { server?: RawServer }): string {
  if (row.status.action === "connect") return "Sign-in needed";
  switch (row.status.problem) {
    case "rejected": return "API key rejected";
    case "tools": return "Connected, but tools didn’t load";
    case "protocol": return "Didn’t accept the connection";
    case "details": return "Check its details";
    // A command that exits is a start failure, not an unreachable host (Cust-MCP-States #4).
    default: return row.tone !== "error" ? row.status.label : row.server && transportOf(row.server) === "stdio" ? "Couldn’t start" : "Couldn’t reach the server";
  }
}

/** The drawer header's pill: one or two words for the server's state. */
export function statusPill(row: Pick<McpRow, "status" | "tone" | "server">): string {
  if (row.tone === "success") return "Connected";
  if (row.tone === "error") return "Error";
  if (row.status.action === "connect" && row.tone === "warning") return "Not signed in";
  if (row.server.enabled === false) return "Off";
  if (transportOf(row.server) === "stdio") return "Starts with each chat";
  return row.status.label;
}

/** A tool's name as people read it (Cust-MCP-States #1): "list_issues" and
 * "listIssues" read "List issues". Names with spaces stay as they are. */
export function toolLabel(name: string): string {
  if (/\s/.test(name)) return name;
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[_\-.]+|\s+/).filter(Boolean);
  if (!words.length) return name;
  const text = words.map((word) => /^[A-Z0-9]+$/.test(word) && word.length > 1 ? word : word.toLowerCase()).join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A URL as the drawer shows it: host and path, no scheme (Cust-MCP-Drawer). */
export function urlWithoutScheme(url: string): string {
  return url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
}
