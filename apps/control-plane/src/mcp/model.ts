import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { McpToolPermissionsSchema, McpUuidSchema, TOO_MANY_MCP_TOOLS, type McpToolPermissions, type RuntimeMcpServer } from "../cloud/contract.js";

export { TOO_MANY_MCP_TOOLS };

export const SECRET_REF = "${zeros.secret}";
const text = z.string().max(16384).refine(value => !value.includes("\0"));
const name = z.string().trim().min(1).max(128).refine(value => [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127));
const headerName = z.string().min(1).max(128).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
  .refine(value => !/^(host|connection|content-length|transfer-encoding|cookie|set-cookie|proxy-authorization)$/i.test(value));
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const env = z.record(envName, text).refine(value => Object.keys(value).length <= 128);
const headers = z.record(headerName, text.refine(value => !/[\r\n]/.test(value))).refine(value => Object.keys(value).length <= 128);
export const McpRepositorySchema = z.string().max(255).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
  .refine(value => !value.split("/").some(part => part === "." || part === "..")).transform(value => value.toLowerCase());
export const McpRepositoryIdSchema = z.string().regex(/^[1-9][0-9]{0,15}$/)
  .refine(value => Number.isSafeInteger(Number(value)));
export function isLoopbackMcpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) && !url.username && !url.password && !url.hash;
  } catch { return false; }
}
const url = z.string().min(1).max(4096).url().refine(value => {
  const parsed = new URL(value);
  return ["https:", "http:"].includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.hash;
});
const common = { name, enabled: z.boolean().optional(), credential_id: z.string().min(1).max(256).optional(), env: env.optional(),
  tool_permissions: McpToolPermissionsSchema.optional() };
const remote = {
  ...common, url, headers: headers.optional(), auth: z.enum(["none", "header", "oauth"]).optional(),
  header_name: headerName.optional(), header_names: z.array(headerName).max(128).optional(),
  oauth_client_mode: z.enum(["auto", "metadata", "dynamic", "custom"]).optional(),
  oauth_client_id: z.string().trim().min(1).max(4096).optional(),
  oauth_scopes: z.array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/).max(512)).max(64).optional(),
  disabled_tools: z.array(z.string().min(1).max(256)).max(1024, TOO_MANY_MCP_TOOLS).optional(),
};
export const McpConfigSchema = z.discriminatedUnion("transport", [
  z.object({ ...common, transport: z.literal("stdio"), command: z.string().trim().min(1).max(4096).refine(value => !value.includes("\0")),
    args: z.array(z.string().max(8192).refine(value => !value.includes("\0"))).max(128).optional(), cwd: z.string().trim().min(1).max(4096).refine(value => !value.includes("\0")).optional(),
    listen_url: z.string().max(4096).refine(isLoopbackMcpUrl).optional() }).strict(),
  z.object({ ...remote, transport: z.literal("http") }).strict(),
  z.object({ ...remote, transport: z.literal("sse") }).strict(),
]);
export type McpConfig = z.infer<typeof McpConfigSchema>;
export function oauthClientMode(config: McpConfig): "auto" | "metadata" | "dynamic" | "custom" {
  return config.transport === "stdio" ? "auto" : config.oauth_client_mode ?? (config.oauth_client_id ? "custom" : "auto");
}
/** Why a command server can only run on the computer that added it, or null:
 * a command that names a file (absolute, home, relative or drive path, or any
 * path with a separator) or any working folder. A bare command such as `npx`
 * or `uvx` resolves anywhere. The desktop applies the same rule
 * (apps/desktop/shared/mcp-mac-only-command.ts). */
export function mcpCommandOnOneComputer(config: McpConfig): "command" | "cwd" | null {
  if (config.transport !== "stdio") return null;
  const command = config.command.trim();
  if (command === "~" || command === "." || command === ".." || /[\\/]/.test(command) || /^[A-Za-z]:/.test(command)) return "command";
  return config.cwd?.trim() ? "cwd" : null;
}

/** Myself and organization servers also run in cloud chats, so a new command
 * or working folder on one computer is refused (D19, D77). A definition saved
 * so before this rule keeps them through other edits. */
export function assertMcpCommandRunsInCloud(config: McpConfig, previous: McpConfig | undefined): void {
  const kind = mcpCommandOnOneComputer(config);
  if (!kind || (previous?.transport === "stdio" && config.transport === "stdio"
    && previous.command.trim() === config.command.trim() && (previous.cwd ?? "").trim() === (config.cwd ?? "").trim())) return;
  throw new HttpError(422, "mcp_command_on_this_computer", kind === "command"
    ? "This server's command is a file on one computer, so cloud chats can't start it"
    : "This server's working folder is on one computer, so cloud chats can't start it");
}
export const McpSecretsPatchSchema = z.object({
  env: z.record(envName, text.nullable()).refine(value => Object.keys(value).length <= 128).optional(),
  headers: z.record(headerName, text.refine(value => !/[\r\n]/.test(value)).nullable()).refine(value => Object.keys(value).length <= 128).optional(),
  oauthClientSecret: text.nullable().optional(),
}).strict();
export type McpSecretsPatch = z.infer<typeof McpSecretsPatchSchema>;
export interface McpSecrets { env?: Record<string, string>; headers?: Record<string, string>; oauthClientSecret?: string }
export const McpWriteSchema = z.object({
  kind: z.literal("mcp"), owner: z.enum(["organization", "user"]), repository: McpRepositorySchema.nullable(),
  expectedRevision: z.number().int().positive().safe().nullable(), config: McpConfigSchema,
  secrets: McpSecretsPatchSchema.optional(), oauthAttemptId: McpUuidSchema.optional(),
  /** Checked on its own (McpCreateUsedInSchema), so a client can tell a
   * control plane that takes it from one that refuses the key. */
  usedIn: z.unknown().optional(),
}).strict();
export type McpWrite = z.infer<typeof McpWriteSchema>;
/** The most repositories Share may leave a new server out of in its create. */
export const MCP_CREATE_EXCLUSIONS = 256;
/** Share's Used in (D45), sent with the create of a server for every
 * repository so it is never live in the ones it leaves out: each repository
 * by name and, where the caller's list knew it, GitHub ID. */
export const McpCreateUsedInSchema = z.object({
  excluded: z.array(z.object({ repository: McpRepositorySchema, repositoryId: McpRepositoryIdSchema.optional() }).strict()).max(MCP_CREATE_EXCLUSIONS),
}).strict();
export type McpCreateUsedIn = z.infer<typeof McpCreateUsedInSchema>;
export const McpDraftSchema = z.object({ config: McpConfigSchema, secrets: McpSecretsPatchSchema.optional(),
  extensionId: McpUuidSchema.optional(), expectedRevision: z.number().int().positive().safe().optional(), oauthAttemptId: McpUuidSchema.optional(),
  /** Sign-in only: the caller's account on the saved server to sign in; absent is the Default. */
  accountId: McpUuidSchema.optional() }).strict();
export type McpDraft = z.infer<typeof McpDraftSchema>;
const invalid = () => new HttpError(422, "invalid_mcp_config", "MCP configuration or a required secret is missing");

/** New organization values are sealed even when a caller omits the UI toggle.
 * Only an explicit reference retains this row's old value; no global key lookup. */
export function mergeMcpSecrets(config: McpConfig, patch: McpSecretsPatch, previous: McpSecrets): { config: McpConfig; secrets: McpSecrets } {
  const next = structuredClone(config), secrets: McpSecrets = {};
  for (const field of ["env", "headers"] as const) {
    const source = field === "env" ? next.env : next.transport === "stdio" ? undefined : next.headers;
    const required = field === "headers" && next.transport !== "stdio" ? next.header_names ?? (next.header_name ? [next.header_name] : []) : [];
    const names = new Set([...Object.keys(source ?? {}), ...required]);
    if (Object.keys(patch[field] ?? {}).some(key => !names.has(key))) throw invalid();
    const sealed: Record<string, string> = {}, refs: Record<string, string> = {};
    for (const key of names) {
      const value = Object.hasOwn(patch[field] ?? {}, key) ? patch[field]![key]
        : source?.[key] === SECRET_REF || source?.[key] === undefined ? previous[field]?.[key] : source[key];
      if (value === null || value === undefined) throw invalid();
      sealed[key] = value; refs[key] = SECRET_REF;
    }
    if (names.size) {
      secrets[field] = sealed;
      if (field === "env") next.env = refs;
      else if (next.transport !== "stdio") next.headers = refs;
    }
  }
  if (next.transport !== "stdio" && next.auth === "oauth") {
    const clientSecret = patch.oauthClientSecret === undefined ? previous.oauthClientSecret : patch.oauthClientSecret;
    if (clientSecret && oauthClientMode(next) === "custom") secrets.oauthClientSecret = clientSecret;
    if ((next.oauth_client_mode === "custom" || next.oauth_client_mode === "metadata") && !next.oauth_client_id) throw invalid();
    if (next.oauth_client_mode === "metadata" && (!next.oauth_client_id?.startsWith("https://") || !url.safeParse(next.oauth_client_id).success)) throw invalid();
  }
  return { config: next, secrets };
}

export function materializeMcp(config: McpConfig, secrets: McpSecrets): McpConfig {
  const variables = Object.fromEntries(Object.entries(config.env ?? {}).map(([key, value]) => [key, value === SECRET_REF ? secrets.env?.[key] : value]));
  if (Object.values(variables).some(value => value === undefined)) throw invalid();
  const substitute = (value: string): string => value.replace(/\$\{(?:env[:.])?([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
    if (variables[key] === undefined) throw invalid();
    return variables[key]!;
  });
  if (config.transport === "stdio") return { ...config, ...(config.env ? { env: variables as Record<string, string> } : {}) };
  const resolved = Object.fromEntries(Object.entries(config.headers ?? {}).map(([key, value]) => {
    const raw = value === SECRET_REF ? secrets.headers?.[key] : value;
    if (raw === undefined) throw invalid();
    return [key, substitute(raw)];
  }));
  if (!headers.safeParse(resolved).success) throw invalid();
  return { ...config, ...(config.env ? { env: variables as Record<string, string> } : {}), ...(Object.keys(resolved).length ? { headers: resolved } : {}) };
}

/** Each new identity gets an independent opaque marker, never a credential digest. */
export function newOAuthBinding(): string {
  return randomBytes(32).toString("hex");
}

type OAuthIdentity = { config: McpConfig; secrets: McpSecrets };
function oauthIdentityBytes({ config, secrets }: OAuthIdentity): Buffer {
  return Buffer.from(JSON.stringify(config.transport === "stdio" ? [config.transport] : [
    config.transport, config.url, config.auth ?? "none", oauthClientMode(config), config.oauth_client_id ?? "",
    [...new Set(config.oauth_scopes ?? [])].sort(), secrets.oauthClientSecret ?? "",
  ]));
}

/** Retain historical markers only after comparing the complete identity against
 * authenticated decrypted material. Clear temporary secret-bearing bytes. */
export function sameOAuthIdentity(left: OAuthIdentity, right: OAuthIdentity): boolean {
  const leftBytes = oauthIdentityBytes(left);
  let rightBytes: Buffer | undefined;
  try {
    rightBytes = oauthIdentityBytes(right);
    return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
  } finally { leftBytes.fill(0); rightBytes?.fill(0); }
}

/** Explicit Off entries. */
export function offTools(permissions: McpToolPermissions): string[] {
  return Object.entries(permissions.tools ?? {}).filter(([, mode]) => mode === "off").map(([tool]) => tool);
}
/** Consumers that cannot prompt receive Ask as Off, never as Allow. This is
 * also the stored and editor-visible `disabled_tools`. */
export function unpromptedOffTools(permissions: McpToolPermissions): string[] {
  return Object.entries(permissions.tools ?? {}).filter(([, mode]) => mode !== "allow").map(([tool]) => tool);
}
export const tooManyMcpTools = () => new HttpError(422, "mcp_too_many_tools", "An MCP configuration can set at most 1024 tool rules");
/** Allow is the implicit mode: never stored as a default, and stored as a
 * tool rule only as the exception to a stricter default. */
const permissionsFrom = (tools: Iterable<[string, "off" | "ask" | "allow"]>, defaults?: McpToolPermissions["defaults"]): McpToolPermissions => {
  const strict = Object.fromEntries(Object.entries(defaults ?? {}).filter(([, mode]) => mode !== "allow"));
  const hasDefaults = Object.keys(strict).length > 0;
  const kept = [...tools].filter(([tool, mode]) => (hasDefaults || mode !== "allow") && tool !== "__proto__");
  if (kept.length > 1024) throw tooManyMcpTools();
  return { v: 1, ...(hasDefaults ? { defaults: strict } : {}), ...(kept.length ? { tools: Object.fromEntries(kept) } : {}) };
};
/** Rules `disabled_tools` cannot carry: a default other than Allow, or any
 * rule on a stdio server (stdio has no `disabled_tools`). */
function needsToolPermissions(transport: McpConfig["transport"], permissions: McpToolPermissions): boolean {
  return Object.values(permissions.defaults ?? {}).some(mode => mode !== "allow") ||
    transport === "stdio" && Object.values(permissions.tools ?? {}).some(mode => mode !== "allow");
}
/** For a desktop or worker that predates tool permissions: no
 * `tool_permissions` (they parse runtime servers strictly) and no server whose
 * rules `disabled_tools` cannot carry, since it would run every tool. Expects
 * servers as McpStore.runtime delivers them without `toolPermissions`, with
 * Ask already listed in `disabled_tools`. */
export function legacyRuntimeMcpServers(servers: readonly RuntimeMcpServer[]): RuntimeMcpServer[] {
  return servers.flatMap(server => {
    const { tool_permissions: permissions, ...rest } = server;
    return permissions && needsToolPermissions(server.transport, permissions) ? [] : [rest as RuntimeMcpServer];
  });
}
/** U9: a member's own rules for an organization server, as stored: null when
 * they add nothing (no stricter default and no tool rule other than an Allow
 * that only means "no rule"). */
export function memberToolPermissionsFrom(rules: McpToolPermissions): McpToolPermissions | null {
  const permissions = permissionsFrom(Object.entries(rules.tools ?? {}), rules.defaults);
  return permissions.defaults || permissions.tools ? permissions : null;
}
const STRICTNESS = { allow: 0, ask: 1, off: 2 } as const;
type McpToolMode = keyof typeof STRICTNESS;
const strictest = (left: McpToolMode, right: McpToolMode): McpToolMode => STRICTNESS[right] > STRICTNESS[left] ? right : left;
const groupMode = (permissions: McpToolPermissions, group: "read_only" | "changes", tool?: string): McpToolMode =>
  (tool !== undefined && permissions.tools && Object.hasOwn(permissions.tools, tool) ? permissions.tools[tool] : undefined)
    ?? permissions.defaults?.[group] ?? "allow";
/** One set of rules no looser than either for any tool (U9: Off over Ask over
 * Allow). Whether a tool only reads is known only when a chat lists it, so a
 * tool with a rule in either set takes the stricter of its two possible
 * modes where they differ: exact wherever the group does not matter, never
 * looser where it does. Runtimes that apply both sets apply them exactly. */
export function strictestToolPermissions(admin: McpToolPermissions, member: McpToolPermissions): McpToolPermissions {
  const defaults = {
    read_only: strictest(groupMode(admin, "read_only"), groupMode(member, "read_only")),
    changes: strictest(groupMode(admin, "changes"), groupMode(member, "changes")),
  };
  const names = [...new Set([...Object.keys(admin.tools ?? {}), ...Object.keys(member.tools ?? {})])];
  const tools = names.map(tool => [tool, strictest(
    strictest(groupMode(admin, "read_only", tool), groupMode(member, "read_only", tool)),
    strictest(groupMode(admin, "changes", tool), groupMode(member, "changes", tool)))] as [string, McpToolMode]);
  return permissionsFrom(tools, defaults);
}
/** For a desktop or worker that does not apply `member_tool_permissions`
 * (U9): each server with them gets one set of rules that is never looser
 * (strictestToolPermissions), and its `disabled_tools` lists the tools that
 * set turns Off, and Ask too for a consumer that cannot ask (`prompts`
 * false). A server whose folded rules pass the tool limit is left out rather
 * than run its tools. Servers without member rules pass unchanged; then
 * legacyRuntimeMcpServers applies for consumers without tool permissions. */
export function foldMemberToolPermissions(servers: readonly RuntimeMcpServer[], options: { prompts: boolean }): RuntimeMcpServer[] {
  return servers.flatMap(server => {
    const { member_tool_permissions: member, ...rest } = server;
    if (!member) return [server];
    let permissions: McpToolPermissions;
    try { permissions = strictestToolPermissions(rest.tool_permissions ?? { v: 1 }, member); }
    catch (error) { if (error instanceof HttpError) return []; throw error; }
    if (rest.transport === "stdio") return [{ ...rest, tool_permissions: permissions } as RuntimeMcpServer];
    const disabled = [...new Set([...rest.disabled_tools ?? [], ...Object.entries(permissions.tools ?? {})
      .filter(([, mode]) => mode === "off" || (mode === "ask" && !options.prompts)).map(([tool]) => tool)])];
    const { disabled_tools: _disabled, ...remote } = rest;
    return [{ ...remote, ...(disabled.length ? { disabled_tools: disabled } : {}), tool_permissions: permissions } as RuntimeMcpServer];
  });
}
/** What a cloud worker receives: everything when it applies both rule sets;
 * the member's rules folded in (Ask stays in `disabled_tools`, as McpStore
 * delivers cloud servers) when it applies only `tool_permissions`; and only
 * what `disabled_tools` can carry when it applies neither. */
export function workerRuntimeMcpServers(servers: readonly RuntimeMcpServer[], features: { toolPermissions: boolean; memberToolRules: boolean; account?: boolean }): RuntimeMcpServer[] {
  // mcp-tool-account-v1: an older worker parses runtime servers strictly, so it never gets `account`.
  const named = features.account ? servers.slice() : servers.map(withoutMcpAccount);
  if (features.toolPermissions && features.memberToolRules) return named;
  const folded = foldMemberToolPermissions(named, { prompts: false });
  return features.toolPermissions ? folded : legacyRuntimeMcpServers(folded);
}
function withoutMcpAccount(server: RuntimeMcpServer): RuntimeMcpServer {
  if (!("account" in server)) return server;
  const { account: _account, ...rest } = server;
  return rest as RuntimeMcpServer;
}
/** Rows without `tool_permissions` convert on read, never by an UPDATE: any
 * `organization_extensions` UPDATE ends active cloud turns. Every tool not
 * listed takes its group's default, Allow unless one is set. */
export function toolPermissionsOf(config: McpConfig): McpToolPermissions {
  if (config.tool_permissions) return config.tool_permissions;
  return permissionsFrom(config.transport === "stdio" ? [] : (config.disabled_tools ?? []).map(tool => [tool, "off"]));
}
/** Editor view of a stored row: `tool_permissions` (converted for older rows)
 * beside the stored `disabled_tools`, which lists Off and Ask tools. */
export function withToolPermissions(config: McpConfig): McpConfig {
  return { ...config, tool_permissions: toolPermissionsOf(config) };
}
const samePermissions = (left: McpToolPermissions, right: McpToolPermissions) => {
  const entries = (value: McpToolPermissions) => JSON.stringify([value.v, Object.entries(value.defaults ?? {}).sort(),
    "defaults" in value, Object.entries(value.tools ?? {}).sort()]);
  return entries(left) === entries(right);
};
/** Stored form, safe for a control plane or runtime that predates tool
 * permissions: `disabled_tools` always lists every tool that is Off or Ask, so
 * code that reads only it fails closed. `tool_permissions` is written only
 * when it says more than that list (some tool is Ask, a default is not Allow,
 * or a stdio server has rules), so a plain save stores exactly what older
 * releases stored. Defaults and stdio rules reach only runtimes that read
 * `tool_permissions`; legacyRuntimeMcpServers leaves those servers out for
 * the rest.
 *
 * Incoming `tool_permissions` is authoritative when it differs from the
 * stored permissions; `disabled_tools` is then ignored. When it is absent or
 * equal, the writer is an older editor that carried it forward (or dropped
 * it) and edited only `disabled_tools`, omitting an empty list: a newly listed
 * tool becomes Off and an Off or Ask tool no longer listed becomes Allow.
 * Defaults and a stdio server's rules, which such an editor cannot show, stay. */
export function reconcileToolPermissions(config: McpConfig, previous?: McpConfig): McpConfig {
  const stored = previous ? toolPermissionsOf(previous) : { v: 1 as const };
  const { tool_permissions: incoming, ...rest } = config;
  let permissions: McpToolPermissions;
  if (incoming && !samePermissions(incoming, stored)) permissions = permissionsFrom(Object.entries(incoming.tools ?? {}), incoming.defaults);
  else if (config.transport === "stdio") permissions = stored;
  else {
    const tools = new Map(Object.entries(stored.tools ?? {}));
    const listed = new Set(config.disabled_tools ?? []), projected = new Set(unpromptedOffTools(stored));
    for (const tool of listed) if (!projected.has(tool)) tools.set(tool, "off");
    // Re-enabled in an editor that shows only Off: Allow, even under a stricter default.
    for (const tool of projected) if (!listed.has(tool)) tools.set(tool, "allow");
    permissions = permissionsFrom(tools, stored.defaults);
  }
  if (rest.transport === "stdio") return { ...rest, ...(permissions.defaults || permissions.tools ? { tool_permissions: permissions } : {}) };
  const { disabled_tools: _disabled, ...remote } = rest, disabled = unpromptedOffTools(permissions);
  const hasAsk = Object.values(permissions.tools ?? {}).includes("ask");
  return { ...remote, ...(hasAsk || permissions.defaults ? { tool_permissions: permissions } : {}), ...(disabled.length ? { disabled_tools: disabled } : {}) };
}

type McpSelectable = { id: string; ownerUserId: string | null; repository: string | null; config: McpConfig };

/** The entry that claims each name: the caller's own over the organization's,
 * a repository's over every repository's. A disabled entry claims its name too. */
function claimMcpNames<T extends McpSelectable>(entries: readonly T[], userId: string, repository: string): T[] {
  const rank = (entry: T) => (entry.ownerUserId === userId ? 2 : 0) + (entry.repository === repository ? 1 : 0);
  const ordered = entries.filter(entry => (entry.ownerUserId === null || entry.ownerUserId === userId) && (entry.repository === null || entry.repository === repository))
    .sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id));
  const seen = new Set<string>(), result: T[] = [];
  for (const entry of ordered) {
    if (seen.has(entry.config.name)) continue;
    seen.add(entry.config.name);
    result.push(entry);
  }
  return result;
}

/** One entry runs per name: the caller's own server hides the organization's. */
export function selectMcpEntries<T extends McpSelectable>(entries: readonly T[], userId: string, repository: string, includeDisabled = false): T[] {
  return claimMcpNames(entries, userId, repository).filter(entry => includeDisabled || entry.config.enabled !== false);
}

/** Both run (D2): names are claimed within each owner, so the caller's own
 * server and the organization's of the same name both run. D57: an own copy
 * that is switched off kept the organization's server off before both run, so
 * it still does; `offByCopy` names those organization servers. */
export function selectMcpEntriesByOwner<T extends McpSelectable>(entries: readonly T[], userId: string, repository: string, includeDisabled = false): { entries: T[]; offByCopy: Set<string> } {
  const own = claimMcpNames(entries.filter(entry => entry.ownerUserId === userId), userId, repository);
  const shared = claimMcpNames(entries.filter(entry => entry.ownerUserId === null), userId, repository);
  const offCopies = new Set(own.filter(entry => entry.config.enabled === false).map(entry => entry.config.name));
  const claimed = [...own, ...shared];
  const running = claimed.filter(entry => entry.config.enabled !== false);
  return { entries: includeDisabled ? claimed : running, offByCopy: new Set(running.filter(entry => entry.ownerUserId === null && offCopies.has(entry.config.name)).map(entry => entry.id)) };
}

/** D57 as Customize lists it: the organization servers an own copy of the
 * same name that is switched off keeps off for the caller, as resolve does
 * with both run (selectMcpEntriesByOwner). The copy that decides is the one
 * resolve would pick for the server's repository: an own copy for that
 * repository, else the own every-repository copy. Required servers are left
 * out by the caller (D81). */
export function mcpOffByCopy<T extends McpSelectable>(entries: readonly T[], userId: string): Set<string> {
  const own = entries.filter(entry => entry.ownerUserId === userId);
  const result = new Set<string>();
  for (const shared of entries.filter(entry => entry.ownerUserId === null)) {
    const copies = own.filter(entry => entry.config.name === shared.config.name);
    const repository = shared.repository?.toLowerCase();
    const copy = (repository ? copies.find(entry => entry.repository?.toLowerCase() === repository) : undefined)
      ?? copies.find(entry => entry.repository === null);
    if (copy?.config.enabled === false) result.add(shared.id);
  }
  return result;
}

/** Appended to an organization server's name when the caller's own server of
 * the same name also runs and its organization's name leaves nothing to use
 * (mcpOrganizationNameSuffix). Agents and their permission rules address
 * servers by name, so the caller's own server keeps its name and only the
 * newly running one changes. */
export const MCP_ORGANIZATION_NAME_SUFFIX = "-org";
const MCP_ORGANIZATION_SUFFIX_MAX = 32;
const MCP_NAME_MAX = 128;
/** D21: the suffix an organization's server takes beside an own server of the
 * same name, named by its owner: the organization's name as a tool namespace
 * ("Acme, Inc." gives "-acme-inc"), at most 32 characters after the hyphen;
 * "-org" when no letter or digit of it survives. */
export function mcpOrganizationNameSuffix(organizationName: string | null | undefined): string {
  const slug = (organizationName ?? "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, MCP_ORGANIZATION_SUFFIX_MAX).replace(/-+$/, "");
  return slug ? `-${slug}` : MCP_ORGANIZATION_NAME_SUFFIX;
}
/** The tool namespace a name becomes: the Mac gateway's sanitizing, without case. */
const mcpNamespace = (name: string) => name.replace(/[^A-Za-z0-9-]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();

/** The tool namespace of an MCP server name, as the Mac gateway sanitizes it, without case. */
export const mcpNameNamespace = (name: string) => mcpNamespace(name);

/** Both run: the name an organization server takes beside an own server of
 * the same name. `<name><suffix>` (mcpOrganizationNameSuffix, e.g.
 * `linear-acme`), then `<name><suffix>-<8 hex of its ID>`, then the whole ID,
 * whichever is first free of `taken` (tool namespaces); each cut to 128
 * characters. */
export function mcpOrganizationAlias(name: string, id: string, taken: ReadonlySet<string>, suffix = MCP_ORGANIZATION_NAME_SUFFIX): string {
  const hex = id.replaceAll("-", "").toLowerCase();
  const withSuffix = (ending: string) => {
    let base = name.slice(0, MCP_NAME_MAX - ending.length);
    if (/[\uD800-\uDBFF]$/.test(base)) base = base.slice(0, -1);
    return `${base}${ending}`;
  };
  const names = [suffix, `${suffix}-${hex.slice(0, 8)}`, `${suffix}-${hex}`].map(withSuffix);
  let alias = names.find(candidate => !taken.has(mcpNamespace(candidate)));
  // Every candidate taken by other delivered names: count up after the whole ID.
  for (let n = 2; !alias; n++) {
    const candidate = withSuffix(`${suffix}-${hex}-${n}`);
    if (!taken.has(mcpNamespace(candidate))) alias = candidate;
  }
  return alias;
}

/** Both run: the names to deliver, by server ID, for organization servers whose
 * name a running own server also has (mcpOrganizationAlias), each free of
 * every other delivered name's tool namespace. */
export function mcpBothRunNames(servers: readonly { id: string; name: string; owner: "user" | "organization" }[],
  suffix = MCP_ORGANIZATION_NAME_SUFFIX): Map<string, string> {
  const own = new Set(servers.filter(server => server.owner === "user").map(server => server.name));
  const renamed = servers.filter(server => server.owner === "organization" && own.has(server.name)).sort((a, b) => a.id.localeCompare(b.id));
  const taken = new Set(servers.filter(server => !renamed.includes(server)).map(server => mcpNamespace(server.name)));
  const result = new Map<string, string>();
  for (const server of renamed) {
    const name = mcpOrganizationAlias(server.name, server.id, taken, suffix);
    taken.add(mcpNamespace(name));
    result.set(server.id, name);
  }
  return result;
}
