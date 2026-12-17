import { asString, disabledToolsOf, endpointSummary, MCP_SECRET_SENTINEL, secureDraftFromServer, transportOf, type Draft, type RawServer } from "../mcp-server-model";
import type { CloudMcpExtension } from "../mcp-cloud-api";
import type { McpSecretChanges } from "../mcp-form-save";
import { availableToLabel, type McpAvailability } from "./customize-view-model";
import { MCP_MAC_ONLY_COMMAND_HINT, mcpMacOnlyCommand } from "../../../../../shared/mcp-mac-only-command";
import type { McpRow } from "./mcp-view-sources";
import type { McpConnectionView } from "../mcp-connection-view";
import { mcpDisplayName } from "./mcp-logo-catalog";
import { CONTROL_PLANE_URL } from "../../team/control-plane";
import { joinBasePath } from "../../../../../shared/base-url";

/** Where a Zeros-saved server's sign-in returns, the address its own OAuth
 * app allows (D33); This computer's servers use the gateway's loopback one. */
export function cloudMcpCallbackUrl(controlPlane: string | null = CONTROL_PLANE_URL): string | null {
  try { return controlPlane ? joinBasePath(controlPlane, "/mcp/oauth/callback").href : null; } catch { return null; }
}
import type { McpProbeResult } from "../mcp-server-editor";

const TRANSPORT_LABEL = { stdio: "STDIO", http: "Streamable HTTP", sse: "Legacy SSE" } as const;

export interface McpDrawerFact {
  label: string;
  value: string;
  /** Literals (addresses, commands, identifiers) are set in mono. */
  mono?: boolean;
  /** A line under the label, such as where values are kept. */
  hint?: string;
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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** When, as the Source line says it: "just now", "5 min ago", "today", "2 Dec",
 * or "20 Nov 2025" in another year. Null for a time that can't be read. */
function sourceDateText(at: string | undefined, now: number): string | null {
  const time = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(time)) return null;
  const minutes = Math.floor(Math.max(0, now - time) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const day = new Date(time), today = new Date(now);
  if (day.toDateString() === today.toDateString()) return "today";
  const text = `${day.getDate()} ${MONTHS[day.getMonth()]}`;
  return day.getFullYear() === today.getFullYear() ? text : `${text} ${day.getFullYear()}`;
}

/** Who added or removed a server, as the control plane names them. */
export interface McpSourceAuthor { you: boolean; name: string | null }

/** Metadata › Source (Cust-MCP-Drawer, Roles #1–3): "Added by you · 2 Dec",
 * "Shared by Ravi (admin) · 3 Dec", "Removed by Ravi (admin) · just now".
 * Only admins share or remove an organization's server. Without an author
 * (servers saved before authors were recorded) the words stay as before. */
export function mcpSourceText(kind: "added" | "shared" | "removed", by: McpSourceAuthor | null | undefined, at: string | undefined, now = Date.now()): string {
  const who = !by ? null : by.you ? "you" : by.name ? `${by.name} (admin)` : "an admin";
  const text = kind === "added" ? "Added by you"
    : kind === "shared" ? `Shared by ${who ?? "organization"}`
      : `Removed by ${who ?? "an admin"}`;
  const when = sourceDateText(at, now);
  return when ? `${text} · ${when}` : text;
}

/** Metadata › Source of a server imported from another tool: "Imported from Cursor · 2 Dec". */
export function importedSourceText(tool: string, at: string | undefined, now = Date.now()): string {
  const when = sourceDateText(at, now);
  return when ? `Imported from ${tool} · ${when}` : `Imported from ${tool}`;
}

/** The tool a found server comes from, without the place it was found in:
 * "Claude Code (project) · /repo" reads "Claude Code (project)". */
export function foundToolName(label: string): string {
  return label.split(" · ")[0]!.trim().slice(0, 64) || label.slice(0, 64);
}

/** The Command card of a command server (Cust-MCP-Repos #2, Cust-MCP-RunsIn
 * #3): the whole command, its environment variables by name with how many
 * and where their values are kept ("1 variable · Keychain" on this computer,
 * Zeros for Myself and organizations) and where it runs. Null for a server
 * with a URL. */
export function commandFacts(server: RawServer, storage: McpAvailability["storage"] = "local"): McpDrawerFact[] | null {
  if (transportOf(server) !== "stdio") return null;
  const values = server.env && typeof server.env === "object" && !Array.isArray(server.env) ? server.env as Record<string, unknown> : {};
  const env = Object.keys(values);
  const cwd = asString(server.cwd);
  // This computer keeps a value in the Keychain only when settings hold its
  // sentinel: an imported "${MODE}" reference has no value to keep.
  const inKeychain = env.filter((name) => values[name] === MCP_SECRET_SENTINEL).length;
  const kept = storage === "cloud" ? " · Zeros"
    : inKeychain === 0 ? "" : inKeychain === env.length ? " · Keychain" : ` · ${inKeychain} in Keychain`;
  return [
    { label: "Command", value: endpointSummary(server), mono: true },
    ...(env.length ? [{ label: "Environment", value: env.join(", "), mono: true, hint: `${env.length} ${env.length === 1 ? "variable" : "variables"}${kept}` }] : []),
    cwd ? { label: "Working directory", value: cwd, mono: true } : { label: "Working directory", value: "Workspace folder" },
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

/** The Share form's "Most it may do" (Cust-MCP-Edit-flows #2): the most a
 * shared server's tools may do. Ask is D4's default, changing tools ask
 * first; Off turns every tool off; Allow lets every tool run. */
export type McpToolCeiling = McpToolMode;
export function sharedToolRules(ceiling: McpToolCeiling): McpToolRules {
  if (ceiling === "off") return { v: 1, defaults: { read_only: "off", changes: "off" } };
  return ceiling === "ask" ? NEW_SERVER_TOOL_RULES : { v: 1 };
}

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

// ── A member's own stricter rules (U9, Cust-MCP-Roles #2) ──

const STRICTNESS: Record<McpToolMode, number> = { allow: 0, ask: 1, off: 2 };
/** Off over Ask over Allow: what a tool gets under two sets of rules. */
export function stricterMode(left: McpToolMode, right: McpToolMode): McpToolMode {
  return STRICTNESS[right] > STRICTNESS[left] ? right : left;
}

/** The member's own rules for an organization server: null for none, and
 * undefined where the control plane keeps none, so none can be set. */
export function memberToolRulesOf(extension: { memberToolPermissions?: McpToolRules | null } | undefined): McpToolRules | null | undefined {
  const rules = extension?.memberToolPermissions;
  if (rules === undefined || rules === null) return rules;
  return toolRulesOf({ tool_permissions: rules });
}

/** A mode the member's own rules give a tool, before the admins' cap. */
export function memberModeOf(rules: McpToolRules | null, tool: string, readOnly: boolean): McpToolMode {
  if (rules?.tools && Object.hasOwn(rules.tools, tool)) return rules.tools[tool]!;
  return rules?.defaults?.[readOnly ? "read_only" : "changes"] ?? "allow";
}

/** Every option looser than the admins' level stays visible but can't be
 * chosen, its tooltip naming that level. */
export function cappedToolOptions<T extends { value: McpToolMode; label: string }>(options: readonly T[], cap: McpToolMode): (T & { disabled?: true; disabledReason?: string })[] {
  if (cap === "allow") return [...options];
  const reason = cap === "ask" ? "Admins allow Ask at most" : "Admins turned this off";
  return options.map((option) => STRICTNESS[option.value] < STRICTNESS[cap] ? { ...option, disabled: true as const, disabledReason: reason } : option);
}

const memberRules = (rules: McpToolRules): McpToolRules | null => rules.defaults || (rules.tools && Object.keys(rules.tools).length) ? rules : null;

/** A group's own rule is kept only while it is stricter than the admins'. */
export function withMemberGroupMode(rules: McpToolRules | null, group: McpToolGroup, mode: McpToolMode, admin: McpToolMode): McpToolRules | null {
  return memberRules(withGroupMode(rules ?? { v: 1 }, group, STRICTNESS[mode] > STRICTNESS[admin] ? mode : "allow"));
}

/** A tool's own rule is kept only where it changes what the tool would get
 * without it: the stricter of the admins' mode (`admin`) and the member's group. */
export function withMemberToolMode(rules: McpToolRules | null, tool: string, readOnly: boolean, mode: McpToolMode, admin: McpToolMode): McpToolRules | null {
  const { [tool]: _previous, ...others } = rules?.tools ?? {};
  const without: McpToolRules = { v: 1, ...(rules?.defaults ? { defaults: rules.defaults } : {}), ...(Object.keys(others).length ? { tools: others } : {}) };
  if (stricterMode(admin, memberModeOf(without, tool, readOnly)) === mode) return memberRules(without);
  return withToolMode(without, tool, mode);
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
  /** The lock comes from what the server is, not from now: it never moves,
   * so the drawer shows a lock in place of the checkbox (Cust-MCP-Repos #2). */
  fixed?: true;
}

/** Packages whose server drives a browser on the machine it runs on. */
const BROWSER_PACKAGE = /^(@playwright\/mcp|@modelcontextprotocol\/server-puppeteer|puppeteer-mcp-server|chrome-devtools-mcp|@browsermcp\/mcp)(@[^/]*)?$/i;

/** Why a command server's arguments keep it on this computer, or null: it
 * drives a browser here (Cust-MCP-States #4), or it runs a file in this
 * repository (Cust-MCP-Repos #2) or elsewhere on this Mac. */
export function commandArgsStayHere(server: RawServer): string | null {
  const args = (Array.isArray(server.args) ? server.args : []).filter((arg): arg is string => typeof arg === "string").map((arg) => arg.trim());
  // `--package=<name>` names the package as `--package <name>` does.
  if (args.some((arg) => BROWSER_PACKAGE.test(arg.replace(/^--(?:package|from)=/, "")))) return "Its command needs a browser on this computer";
  const paths = containerRuntime(asString(server.command)) ? containerHostPaths(args) : args;
  if (paths.some((arg) => /^\.\.?[\\/]/.test(arg))) return "Its command uses a file in this repository";
  if (paths.some((arg) => /^(~[\\/]|\/|[A-Za-z]:[\\/])/.test(arg))) return "Its command uses a file on this Mac";
  return null;
}

const containerRuntime = (command: string) => /^(?:docker|podman)(?:\.exe)?$/i.test(command.trim().split(/[\\/]/).pop() ?? "");
/** Container options whose value is a path on the host, not in the container. */
const CONTAINER_HOST_PATH_FLAGS = new Set(["-v", "--volume", "--env-file"]);

/** The host paths a container command uses: a mount's source and an env
 * file. Every other path (`--workdir /app`, the image's own arguments) is
 * inside the container. */
function containerHostPaths(args: readonly string[]): string[] {
  const paths: string[] = [];
  args.forEach((arg, index) => {
    const inline = /^(--volume|--env-file|-v)=(.*)$/.exec(arg);
    const value = inline ? inline[2]! : index > 0 && CONTAINER_HOST_PATH_FLAGS.has(args[index - 1]!) ? arg : null;
    if (value === null) return;
    const flag = inline ? inline[1]! : args[index - 1]!;
    // A volume is source:target[:options] (a Windows drive's colon kept); an env file is the whole value.
    paths.push(flag === "--env-file" ? value : value.split(/:(?!\\)/)[0]!);
  });
  return paths;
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
    const fixed = macOnlyCommand ? MCP_MAC_ONLY_COMMAND_HINT[macOnlyCommand]
      : !remote ? commandArgsStayHere(row.server)
        : macOnlyUrl(asString(row.server.url)) ? "Its address only works on this Mac."
          // Zeros signs in from the control plane, which calls only public HTTPS.
          : row.server.auth === "oauth" && !asString(row.server.url).toLowerCase().startsWith("https:") ? "Sign-in in Zeros needs an HTTPS address." : null;
    if (fixed) return { checked: true, lock: fixed, fixed: true };
    const lock = !context.signedIn ? "Sign in to Zeros to store it there."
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

/** "A", "A and B", "A, B and C". */
function listText(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The keys a This computer server takes to Zeros when it moves (D20): its
 * secret variables and API key headers, by name, as the engine uploads them. */
export function movedSecretNames(server: RawServer): string[] {
  const secretKeys = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry === MCP_SECRET_SENTINEL).map(([key]) => key) : [];
  const names = secretKeys(server.env);
  if (transportOf(server) !== "stdio") {
    const headers = server.headers && typeof server.headers === "object" && !Array.isArray(server.headers) ? server.headers as Record<string, unknown> : {};
    const required = [...(Array.isArray(server.header_names) ? server.header_names : []), ...(server.header_name ? [server.header_name] : [])]
      .filter((name): name is string => typeof name === "string" && headers[name] === undefined);
    names.push(...secretKeys(headers), ...required);
  }
  return [...new Set(names)];
}

const FOLDED = (name: string) => name.trim().toLowerCase();

/** Why a server can't move under this name, or null (D29). Names already in
 * the other place count in any case, as the list shows "github" as GitHub. */
export function moveNameError(name: string, taken: readonly string[]): string | null {
  const value = name.trim();
  if (!value) return "Name is required.";
  if (value.length > 128 || [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return "Use a server name of up to 128 characters without control characters.";
  if (value === "zeros-gateway") return "That server name is reserved. Choose another name.";
  if (taken.some((other) => FOLDED(other) === FOLDED(value))) return `Another server is already named “${value}”.`;
  return null;
}

/** The name, as the list shows it, of a server in the other place that has
 * this server's name, or null (D29). */
export function moveNameClash(server: RawServer, others: readonly RawServer[]): string | null {
  const own = [asString(server.name), mcpDisplayName(server)].filter(Boolean).map(FOLDED);
  const clash = others.find((other) => [asString(other.name), mcpDisplayName(other)].some((name) => name && own.includes(FOLDED(name))));
  return clash ? mcpDisplayName(clash) || asString(clash.name) : null;
}

/** Every name a place's servers go by, as typed and as the list shows them. */
export function serverNames(servers: readonly RawServer[]): string[] {
  return servers.flatMap((server) => [asString(server.name), mcpDisplayName(server)]).filter(Boolean);
}

/** The new name a move offers when the name is taken (D29): "-local" for a
 * server leaving this computer, "-personal" for one coming from Myself. */
export function suggestedMoveName(name: string, toThisComputer: boolean, taken: readonly string[]): string {
  const base = `${name.trim() || "server"}-${toThisComputer ? "personal" : "local"}`;
  if (!moveNameError(base, taken)) return base;
  for (let index = 2; ; index++) if (!moveNameError(`${base}-${index}`, taken)) return `${base}-${index}`;
}

/** The inline confirm for a move. Sign-ins can't move between this Mac and
 * Zeros, so a sign-in server needs a fresh one either way; stored values never
 * come back from Zeros, so they are entered again, by name (D76). Moving to
 * Myself names the keys that go with it (D20). A name the other place already
 * has stops the move for a new one (D29). */
export function moveConfirmText(
  server: RawServer,
  toThisComputer: boolean,
  options: { secrets?: readonly string[]; rename?: { place: string; taken: string } } = {},
): { title: string; body: string; action: string } {
  const name = mcpDisplayName(server) || "This server";
  const oauth = transportOf(server) !== "stdio" && server.auth === "oauth";
  const uploaded = toThisComputer ? [] : movedSecretNames(server);
  if (options.rename) {
    const keys = uploaded.length ? ` Its ${listText(uploaded)} will be saved to your Zeros account, encrypted.` : "";
    // Cust-MCP-Edit-flows #3.
    return {
      title: "Rename and move?",
      body: `${options.rename.place} already has a server named ${options.rename.taken}. Give this one a new name to move it.${keys}`,
      action: "Rename and move",
    };
  }
  // Cust-MCP-RunsIn #1 and #2.
  if (toThisComputer) {
    const typed = (options.secrets ?? []).map((label) => label === "Client secret" ? "its client secret" : label);
    const keys = typed.length ? ` Enter ${listText(typed)} again; Zeros never sends ${typed.length === 1 ? "it" : "them"} back.` : "";
    return {
      title: "Keep on this computer only?",
      body: `${name} will be removed from your Zeros account, your cloud chats and your other computers. This computer keeps it${oauth ? ", and you’ll sign in again here." : "."}${keys}`,
      action: "Keep on this computer only",
    };
  }
  return {
    title: "Move to Myself?",
    body: `${name}${uploaded.length ? ` and its ${listText(uploaded)}` : ""} will be saved to your Zeros account, encrypted, so cloud chats and your other computers can use it.${oauth ? " Your sign-in here isn’t uploaded, so you’ll sign in once more." : ""}`,
    action: "Move to Myself",
  };
}

// ── Used in and the account per repository (D45, D21, D22) ─

export interface UsedInChoice {
  /** The name the control plane takes (lowercase `owner/name`); for a This computer server, the folder. */
  repository: string;
  label: string;
  used: boolean;
}

/** Used in as a checklist: the organization's repositories, each used unless
 * excluded, then any excluded repository the catalog no longer lists, so it
 * can be included again. `included` is set while New repositories is off: a
 * repository is used only when named there, and a named one the catalog no
 * longer lists is shown too, so it can be left out. */
export function usedInChoices(repositories: readonly { value: string; label: string }[], excluded: readonly string[], included: readonly string[] | null = null): UsedInChoice[] {
  const out = new Set(excluded.map((name) => name.toLowerCase()));
  const named = included ? new Set(included.map((name) => name.toLowerCase())) : null;
  const used = (repository: string) => !out.has(repository) && (!named || named.has(repository));
  const listed = new Set<string>();
  const choices: UsedInChoice[] = [];
  for (const row of repositories) {
    const repository = row.value.toLowerCase();
    if (listed.has(repository)) continue;
    listed.add(repository);
    choices.push({ repository, label: row.label, used: used(repository) });
  }
  for (const repository of [...new Set([...out, ...named ?? []])].sort())
    if (!listed.has(repository)) choices.push({ repository, label: repository, used: used(repository) });
  return choices;
}

/** The repositories a list of names uses, in one line. */
function onlyThese(names: readonly string[]): string {
  if (!names.length) return "No repositories";
  return names.length <= 2 ? names.join(" and ") : `${names.length} repositories`;
}

/** One line for Used in: every repository, or which ones it leaves out; while
 * New repositories is off (`included` set), the ones it is used in. */
export function usedInSummary(excluded: readonly string[], included: readonly string[] | null = null): string {
  const names = [...new Set(excluded.map((name) => name.toLowerCase()))].sort();
  if (included) return onlyThese([...new Set(included.map((name) => name.toLowerCase()))].filter((name) => !names.includes(name)).sort());
  if (!names.length) return "All repositories";
  return names.length <= 2 ? `All but ${names.join(" and ")}` : `All but ${names.length} repositories`;
}

/** Used in for a This computer server (D45, D85): each repository on this Mac, used unless the server is off
 * there. `off` is the Local engine's answer per folder, names without case. */
export function localUsedInChoices(
  serverName: string,
  projects: readonly { repoRoot: string; name: string }[],
  off: ReadonlyMap<string, ReadonlySet<string>>,
): UsedInChoice[] {
  const name = serverName.trim().toLowerCase();
  const seen = new Set<string>();
  const choices: UsedInChoice[] = [];
  for (const project of projects) {
    if (seen.has(project.repoRoot)) continue;
    seen.add(project.repoRoot);
    choices.push({ repository: project.repoRoot, label: project.name, used: !off.get(project.repoRoot)?.has(name) });
  }
  return choices;
}

/** One line for a checklist's Used in, by the names it shows; with New repositories off, the ones it is used in. */
export function usedInChoicesSummary(choices: readonly UsedInChoice[], newRepositories = true): string {
  if (!newRepositories) return onlyThese(choices.filter((choice) => choice.used).map((choice) => choice.label));
  const left = choices.filter((choice) => !choice.used).map((choice) => choice.label);
  if (!left.length) return "All repositories";
  return left.length <= 2 ? `All but ${left.join(" and ")}` : `All but ${left.length} repositories`;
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

/** What a row that needs attention says, one kind each (Cust-MCP-Signin #3).
 * An organization's server asks each member for their own account (Cust-MCP-Scope
 * #3, Roles #3); a server just moved to Myself asks once for cloud chats, as
 * sign-ins made on this computer aren't uploaded (Cust-MCP-RunsIn #4). A known
 * reason a sign-in can't be used comes first (Cust-MCP-Signin #3, Signin-2 #1
 * (D33) and #2 (D34)); a server that reports none reads as needing sign-in. */
export function attentionText(row: Pick<McpRow, "status" | "tone"> & Partial<Pick<McpRow, "storage" | "owner" | "movedToCloud" | "thisComputer">> & { server?: RawServer }): string {
  const places = placesStatusText(row);
  if (places) return places;
  if (row.status.action === "connect") {
    if (row.status.signIn === "expired") return "Sign-in expired";
    if (row.status.signIn === "client") return "Needs a client identity";
    if (row.status.signIn === "redirect") return "Sign-in not allowed from Zeros cloud";
    if (row.storage === "cloud" && row.owner === "organization") return "Sign in with your account";
    if (row.storage === "cloud" && row.movedToCloud) return "Sign in once for cloud chats";
    return "Sign-in needed";
  }
  switch (row.status.problem) {
    case "rejected": return "API key rejected";
    case "tools": return "Connected, but tools didn’t load";
    case "protocol": return "Didn’t accept the connection";
    case "details": return "Check its details";
    // A command that exits is a start failure, not an unreachable host (Cust-MCP-States #4).
    default: return row.tone !== "error" ? row.status.label : row.server && transportOf(row.server) === "stdio" ? "Couldn’t start" : "Couldn’t reach the server";
  }
}

/** A remote server saved without sign-in whose check says it needs one
 * (a 401 that isn't an API key's): Sign in switches it to sign-in first. */
export function switchesToSignIn(row: Pick<McpRow, "server" | "status">): boolean {
  return transportOf(row.server) !== "stdio" && row.server.auth !== "oauth" && row.status.action === "connect";
}
/** That server's definition with sign-in, saved through the usual path. */
export function signInDraft(server: RawServer): Draft {
  return { ...secureDraftFromServer(server), auth: "oauth" };
}

/** Whether a place has said how the server runs: connected, or a problem. */
export const placeKnown = (view: McpConnectionView | undefined): view is McpConnectionView => !!view && view.tone !== "neutral";
/** This computer's state, when both places have one to set side by side (U1). */
export const comparedThisComputer = (row: Pick<McpRow, "status" | "thisComputer">): McpConnectionView | undefined =>
  placeKnown(row.status) && placeKnown(row.thisComputer) ? row.thisComputer : undefined;

/** One place's problem, as the per-place line names it (U1). */
function placeProblem(view: McpConnectionView): string {
  if (view.action === "connect") {
    return view.signIn === "expired" ? "sign-in expired" : view.signIn === "client" ? "needs a client identity"
      : view.signIn === "redirect" ? "sign-in not allowed" : "sign-in needed";
  }
  switch (view.problem) {
    case "rejected": return "access refused";
    case "tools": return "tools didn’t load";
    case "protocol": return "didn’t accept the connection";
    case "details": return "check its details";
    default: return "couldn’t reach the server";
  }
}

/** A Zeros server that runs differently on this computer and in the cloud
 * (U1, Cust-MCP-Signin #3): "Works on this computer · cloud: access refused".
 * Null where either place has no state yet, or both read the same. */
export function placesStatusText(row: Pick<McpRow, "status"> & Partial<Pick<McpRow, "storage" | "thisComputer">>): string | null {
  const here = row.storage === "cloud" ? comparedThisComputer({ status: row.status, thisComputer: row.thisComputer }) : undefined;
  if (!here) return null;
  const hereWorks = here.tone === "success", cloudWorks = row.status.tone === "success";
  if (hereWorks && cloudWorks) return null;
  if (hereWorks) return `Works on this computer · cloud: ${placeProblem(row.status)}`;
  if (cloudWorks) return `Works in the cloud · this computer: ${placeProblem(here)}`;
  const herePlace = placeProblem(here), cloudPlace = placeProblem(row.status);
  return herePlace === cloudPlace ? null : `This computer: ${herePlace} · cloud: ${cloudPlace}`;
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

// ── Connection steps (Cust-MCP-Signin #4, Cust-MCP-Add-flows #3) ─

export interface ConnectionStep {
  id: "validation" | "transport" | "initialize" | "signin" | "tools";
  label: string;
  state: "done" | "failed" | "active" | "pending";
}

const STEP_LABEL: Record<ConnectionStep["id"], string> = {
  validation: "Details saved", transport: "Server reached", initialize: "MCP connection", signin: "Sign-in", tools: "Load tools",
};
/** A failed step names what went wrong in its place. */
const STEP_FAILED: Record<McpProbeResult["stages"][number]["stage"], string> = {
  validation: "Check the server details",
  transport: "Couldn’t reach the server",
  initialize: "The server didn’t accept the MCP connection",
  tools: "Connected, but tools didn’t load",
};

/** The steps of a connection, from the last check: shown while signing in,
 * or when a check failed; null otherwise, so the status card stays. A step
 * that answered "sign in" is reached; the Sign-in step carries it. */
export function connectionSteps(input: { result?: McpProbeResult; oauth: boolean; signingIn: boolean; waitingForCode?: boolean }): ConnectionStep[] | null {
  const { result, oauth, signingIn } = input;
  const failed = result?.status === "failed" && result.stages.some((row) => row.status === "failed");
  if (!signingIn && !failed) return null;
  const reported = new Map((result?.stages ?? []).map((row) => [row.stage, row.status]));
  const ids: ConnectionStep["id"][] = ["validation", "transport", "initialize", ...(oauth ? ["signin" as const] : []), "tools"];
  let stopped = false;
  return ids.map((id): ConnectionStep => {
    if (id === "signin") {
      if (signingIn) { stopped = true; return { id, label: input.waitingForCode ? "Waiting for the code…" : "Waiting for your browser sign-in…", state: "active" }; }
      return { id, label: STEP_LABEL.signin, state: stopped ? "pending" : "done" };
    }
    const status = reported.get(id);
    // The details are saved before any sign-in starts.
    if (id === "validation" && !status && signingIn) return { id, label: STEP_LABEL.validation, state: "done" };
    if (stopped || !status) { stopped = stopped || !status; return { id, label: STEP_LABEL[id], state: "pending" }; }
    if (status === "failed") { stopped = true; return { id, label: STEP_FAILED[id], state: "failed" }; }
    return { id, label: STEP_LABEL[id], state: "done" };
  });
}

/** The Server card's hint under URL after a failed check (Cust-MCP-Signin
 * #4): a server that answered but didn't accept MCP is usually at the wrong
 * path. Null when the check failed elsewhere. */
export function serverUrlHint(result?: McpProbeResult): string | null {
  return result?.stages.some((row) => row.stage === "initialize" && row.status === "failed") ? "Check the address ends in /mcp" : null;
}
