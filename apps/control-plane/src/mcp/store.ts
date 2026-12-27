import { randomUUID } from "node:crypto";
import type pg from "pg";
import { z } from "zod";
import { HttpError, roleAtLeast, type OrganizationRole } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { McpToolPermissionsSchema, McpUuidSchema, type McpToolPermissions, type RuntimeMcpServer } from "../cloud/contract.js";
import { openMcpMaterial, sealMcpMaterial, type McpBinding, type McpEnvelope } from "./envelope.js";
import type { McpRepository } from "./repositories.js";
import { isMcpLogo } from "./logo.js";
import { MCP_REFRESH_CLAIM_MS, defaultMcpAccount, MCP_ACCOUNT_LIMIT, MCP_GRANT_CONNECTED, mcpAccounts, withMcpAccountNames, type McpAccount } from "./accounts.js";
import { mcpChoices, mcpExcludedIn, mcpRepositoryChoice, mcpRepositoryChoiceTarget, mcpRequired, noMcpChoices, type McpChoices, type McpOmission } from "./choices.js";
import { McpConfigSchema, McpCreateUsedInSchema, McpDraftSchema, McpRepositorySchema, McpRepositoryIdSchema, McpSecretsPatchSchema, McpWriteSchema,
  assertMcpCommandRunsInCloud, materializeMcp, memberToolPermissionsFrom, mcpBothRunNames, mcpOffByCopy, mcpOrganizationNameSuffix, MCP_ORGANIZATION_NAME_SUFFIX, mergeMcpSecrets, newOAuthBinding, oauthClientMode, reconcileToolPermissions, sameOAuthIdentity, selectMcpEntries, selectMcpEntriesByOwner, TOO_MANY_MCP_TOOLS, tooManyMcpTools, toolPermissionsOf,
  unpromptedOffTools, withToolPermissions, type McpConfig, type McpDraft, type McpSecrets } from "./model.js";

export interface McpRow {
  id: string; org_id: string; owner_user_id: string | null; kind: "mcp"; repository: string | null; repository_id: string | null; repository_identity_revision: number | null; revision: number;
  config: McpConfig; secret_names: { env: string[]; headers: string[]; oauthClientSecret: boolean };
  secret_envelope: McpEnvelope; oauth_binding: string; created_at: Date; updated_at: Date; connected?: boolean; legacy_grant?: boolean;
  /** Who inserted the row (migration 0322); null for rows saved before it. */
  created_by?: string | null;
  /** Read with the row: the author's display name, while their account exists. */
  created_by_name?: string | null;
  /** Read with the row: the caller's last check of this revision (organization_mcp_checks). */
  last_check?: { status: McpLastCheck["status"]; tool_count: number | null; failed_stage: McpLastCheck["failedStage"] | null; checked_at: string } | null;
  /** List and present only: why the caller's sign-in can't be used (MCP_SIGN_IN_REASON). */
  sign_in_reason?: McpSignInReason | null;
  /** Resolve only: the caller's choices for the repository resolved. */
  turned_off?: boolean; excluded?: boolean; chosen_account_id?: string | null; default_account_id?: string | null; required?: boolean;
  /** Resolve only: the caller's own stricter tool rules for an organization server (U9). */
  member_tool_rules?: unknown;
  /** List and present only: the logo chosen for it (organization_mcp_logos, migration 0329). */
  logo?: string | null;
}
/** A person as the drawer names them: `you`, or their display name (null
 * when they have none or deleted their account). Never an email. */
export interface McpAuthor { you: boolean; name: string | null }
/** The last connection check of a saved server (migration 0323): the list's
 * status for a server without sign-in. Never its tool names. */
export interface McpLastCheck {
  status: "connected" | "needs-auth" | "failed";
  toolCount?: number;
  failedStage?: "validation" | "transport" | "initialize" | "tools";
  checkedAt: string;
}
export interface McpExtension {
  id: string; kind: "mcp"; owner: "organization" | "user"; repository: string | null; revision: number; config: McpConfig;
  secrets: McpRow["secret_names"]; canEdit: boolean; updatedAt: string;
  /** `status` is the Default account's. `reason`, while it needs sign-in: the
   * Default's sign-in expired, or no sign-in can work as configured (D33
   * "client", D34 "redirect"). Clients in the field parse `oauth` loosely and ignore it. */
  oauth: { status: "connected" | "needs-auth"; reason?: McpSignInReason };
  /** The drawer's Source line. Clients in the field parse this response
   * loosely and ignore both. `createdBy` is null when nobody is recorded: a
   * shared server saved before authors were (migration 0322). */
  createdAt: string; createdBy: McpAuthor | null;
  /** The caller's last check of this revision; for a shared server without
   * sign-in, anyone's (its keys are the same for everyone). Null when none. */
  lastCheck: McpLastCheck | null;
  /** The caller's accounts on this server. Clients in the field parse this
   * response loosely and ignore it; `oauth.status` stays the Default's. */
  accounts: McpAccount[];
  /** Ignored by clients in the field like `accounts`. See McpChoices. */
  use: McpChoices["use"]; required: McpChoices["required"]; usedIn: McpChoices["usedIn"]; accountRepositories: McpChoices["accountRepositories"];
  /** U9, organization-shared servers only: the caller's own stricter tool
   * rules, null when they have none. Its presence tells a client this
   * control plane keeps them. Clients in the field ignore it. */
  memberToolPermissions?: McpToolPermissions | null;
  /** The logo chosen for it (Cust-MCP-Add-flows #2), a small PNG data URL, in
   * place of the one the desktop finds; null when none was. Its presence
   * tells a client this control plane keeps logos. Clients in the field ignore it. */
  logo: string | null;
}
/** Every runtime server carries `tool_permissions`, and by default its
 * `disabled_tools` also lists Ask, so a worker that reads only that list
 * fails closed. `toolPermissions`: the consumer asks before an Ask tool runs
 * and reads `disabled_tools` first, so Ask is left out of it. Desktops and
 * workers in the field parse runtime servers strictly: what reaches them goes
 * through legacyRuntimeMcpServers. */
export interface McpRuntimeDelivery {
  toolPermissions?: boolean;
  /** The consumer takes both-run resolution: an own server and an
   * organization server of the same name both run, the organization's
   * renamed (mcpBothRunNames). Applies only while the store's `bothRun` flag
   * is on; otherwise the own server hides the organization's, as before. */
  bothRun?: boolean;
}
/** Resolve for a turn already running: the servers it started with stay
 * selected through the caller's turn-off and Used in choices made since, so
 * the turn finishes with them and the next turn resolves without them (D71).
 * A definition change or delete still ends the turn through its own fence. */
export interface McpResolutionOptions extends McpRuntimeDelivery {
  /** Inventory only. Leave every secret reference unexpanded. */
  inventoryOnly?: true;
  startedWith?: ReadonlySet<string>;
  /** Each delivered server's `account` (mcp-tool-account-v1), for a Local
   * chat's Ask card. Never for sealed cloud material: a lease adds its own. */
  accountNames?: boolean;
}
/** What resolve selected for one repository. `accounts` maps a server to the
 * caller's account for this repository: its own choice, else the Default at
 * resolve time; a server absent from it (no account yet) uses the Default. `omitted` names the servers the caller's choices left
 * out; only a client that opts in receives it. */
export interface McpResolution {
  servers: RuntimeMcpServer[]; accounts: Map<string, string>;
  omitted: { id: string; name: string; reason: McpOmission }[];
  /** D21: what to show for each server delivered under a generated name, by
   * ID: its configured name and its organization's, "Linear · Acme". */
  labels: Map<string, string>;
  /** The delivered servers the caller owns (Myself), by ID. */
  mine: Set<string>;
  /** The delivered servers whose tool rules the caller may change, by ID: those
   * they own, and the organization's while they are an admin or owner. A chat's
   * Ask card offers Always allow only for these (allowTool enforces it again). */
  editable: Set<string>;
}
/** Organization servers that both run delivers under a generated name, with
 * the name they are configured with and their organization's suffix (D21).
 * Kept beside the object, never sent: a workspace of several repositories
 * reads it so a name configured in one repository wins over a name generated
 * in another. */
const generatedNames = new WeakMap<RuntimeMcpServer, { name: string; suffix: string }>();
export function withMcpGeneratedName(server: RuntimeMcpServer, name: string, suffix = MCP_ORGANIZATION_NAME_SUFFIX): RuntimeMcpServer {
  const renamed = { ...server, name };
  generatedNames.set(renamed, generatedNames.get(server) ?? { name: server.name, suffix });
  return renamed;
}
/** The configured name of a server delivered under a generated name; undefined for every other server. */
export const mcpConfiguredName = (server: RuntimeMcpServer): string | undefined => generatedNames.get(server)?.name;
/** The suffix a server delivered under a generated name was named with (mcpOrganizationNameSuffix). */
export const mcpGeneratedSuffix = (server: RuntimeMcpServer): string => generatedNames.get(server)?.suffix ?? MCP_ORGANIZATION_NAME_SUFFIX;
export type AttachOAuth = (tx: Tx, organizationId: string, userId: string, attemptId: string, row: McpRow) => Promise<void>;
export type CloudMcpRepositoryTarget = { repositoryId: string };
export type CloudMcpRepositoryAdmission = (organizationId: string, userId: string, repository: string) => Promise<
  CloudMcpRepositoryTarget & { assertCurrent(tx: Tx): Promise<void> }>;
/** Used in's "New repositories" (0328): `repositories`, when turning it
 * off, are those the caller's list shows as used, which keep the server. */
const McpUsedInNewSchema = z.object({
  newRepositories: z.boolean(),
  repositories: z.array(McpRepositorySchema).max(10_000).default([]),
}).strict();
const McpAccountLabelSchema = z.string().trim().min(1).max(128)
  .refine(value => [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127));
const McpAccountInputSchema = z.object({ label: McpAccountLabelSchema.optional() }).strict();
const McpAccountPatchSchema = z.object({ label: McpAccountLabelSchema.nullable().optional(), isDefault: z.literal(true).optional() }).strict()
  .refine(value => value.label !== undefined || value.isDefault !== undefined);
const invalidMcpUsedIn = () => new HttpError(422, "invalid_mcp_used_in", "Invalid Used in");
type McpCreateExclusion = { repository: string; repositoryId?: string | undefined };
/** Share's Used in, once per repository; undefined when the write has none.
 * Only a server for every repository has one. */
function createExclusions(raw: unknown, repository: string | null): McpCreateExclusion[] | undefined {
  if (raw === undefined) return undefined;
  const parsed = McpCreateUsedInSchema.safeParse(raw);
  if (!parsed.success || repository !== null) throw invalidMcpUsedIn();
  const byName = new Map<string, McpCreateExclusion>();
  for (const entry of parsed.data.excluded) {
    const seen = byName.get(entry.repository);
    if (seen && seen.repositoryId !== entry.repositoryId) throw invalidMcpUsedIn();
    byName.set(entry.repository, entry);
  }
  return [...byName.values()];
}
export const mcpNotFound = () => new HttpError(404, "not_found", "MCP configuration not found");
export const mcpConflict = () => new HttpError(409, "revision_conflict", "MCP configuration changed. Reload it before saving.");
export function uuid(value: string): string {
  const result = McpUuidSchema.safeParse(value);
  if (!result.success) throw mcpNotFound();
  return result.data.toLowerCase();
}
/** Who added the row: its recorded author, or for a personal row saved
 * before authors were recorded, its owner (only the owner saves one). */
const authorOf = (row: McpRow) => row.created_by ?? row.owner_user_id;
/** Selects the author's display name beside `e.*` (alias of organization_extensions). */
const AUTHOR_NAME = `(SELECT u.display_name FROM users u WHERE u.id=coalesce(e.created_by,e.owner_user_id) AND u.deleted_at IS NULL) AS created_by_name`;
/** Selects the last check beside `e.*` for the user in parameter `user` (such as "$2"). */
const lastCheckSql = (user: string) => `(SELECT jsonb_build_object('status',c.status,'tool_count',c.tool_count,'failed_stage',c.failed_stage,'checked_at',c.checked_at)
  FROM organization_mcp_checks c WHERE c.extension_id=e.id AND c.revision=e.revision
    AND (c.user_id=${user} OR (e.owner_user_id IS NULL AND coalesce(e.config->>'auth','none')<>'oauth'))
  ORDER BY c.user_id=${user} DESC,c.checked_at DESC LIMIT 1) AS last_check`;
/** Selects the server's chosen logo beside `e.*`. */
const LOGO = `(SELECT l.logo FROM organization_mcp_logos l WHERE l.extension_id=e.id) AS logo`;
const lastCheckOf = (row: Pick<McpRow, "last_check">): McpLastCheck | null => row.last_check ? {
  status: row.last_check.status,
  ...(row.last_check.status === "connected" && row.last_check.tool_count !== null ? { toolCount: row.last_check.tool_count } : {}),
  ...(row.last_check.status !== "connected" && row.last_check.failed_stage ? { failedStage: row.last_check.failed_stage } : {}),
  checkedAt: new Date(row.last_check.checked_at).toISOString(),
} : null;
/** The fields that decide what a check connects to, as saved (secret values are references). */
const connectionOf = (config: McpConfig) => config.transport === "stdio" ? JSON.stringify([config.transport, config.command, config.args ?? []])
  : JSON.stringify([config.transport, config.url, config.auth ?? null, config.header_name ?? null, config.header_names ?? null,
    Object.entries(config.headers ?? {}).sort(), Object.entries(config.env ?? {}).sort(), oauthClientMode(config), config.oauth_client_id ?? null, config.oauth_scopes ?? null]);
/** `oauth.status` is the Default account's; without accounts, the member's one grant. */
const publicRow = (row: McpRow, userId: string, role: OrganizationRole, accounts: McpAccount[], choices: McpChoices,
  memberRules: ReadonlyMap<string, McpToolPermissions> = new Map()): McpExtension => {
  const fallback = accounts.find(account => account.isDefault);
  return {
    id: row.id, kind: row.kind, owner: row.owner_user_id ? "user" : "organization", repository: row.repository,
    revision: row.revision, config: withToolPermissions(McpConfigSchema.parse(row.config)), secrets: row.secret_names,
    canEdit: row.owner_user_id === userId || (row.owner_user_id === null && roleAtLeast(role, "admin")),
    updatedAt: row.updated_at.toISOString(),
    oauth: (fallback ? fallback.status === "connected" : row.connected) ? { status: "connected" }
      : { status: "needs-auth", ...(row.sign_in_reason ? { reason: row.sign_in_reason } : {}) },
    accounts, ...choices,
    createdAt: row.created_at.toISOString(),
    createdBy: authorOf(row) ? { you: authorOf(row) === userId, name: row.created_by_name ?? null } : null,
    lastCheck: lastCheckOf(row),
    ...(row.owner_user_id === null ? { memberToolPermissions: memberRules.get(row.id) ?? null } : {}),
    logo: row.logo ?? null,
  };
};
export type McpSignInReason = "expired" | "client" | "redirect";
/** Why the caller ($2) can't use their Default sign-in to server `e`: a
 * recorded problem for its current definition, else a Default grant that ran
 * out (an access-only token past expiry, or a renewal that never finished). */
const MCP_SIGN_IN_REASON = `coalesce((SELECT p.problem FROM organization_mcp_sign_in_problems p
    WHERE p.extension_id=e.id AND p.owner_user_id=$2 AND p.binding=e.oauth_binding),
  CASE WHEN EXISTS(SELECT 1 FROM organization_mcp_oauth g LEFT JOIN organization_mcp_accounts a ON a.id=g.account_id
      WHERE g.extension_id=e.id AND g.owner_user_id=$2 AND g.binding=e.oauth_binding AND (g.account_id IS NULL OR a.is_default))
    OR EXISTS(SELECT 1 FROM organization_mcp_account_grants n JOIN organization_mcp_accounts a ON a.id=n.account_id
      WHERE n.extension_id=e.id AND n.owner_user_id=$2 AND n.binding=e.oauth_binding AND a.is_default)
    THEN 'expired' END)`;
const connected = MCP_GRANT_CONNECTED;
/** How long a removed server can be restored (migration 0316). */
export const MCP_RESTORE_DAYS = 30;
/** Inserts rows that to_jsonb wrote earlier into `table` as it is now: only
 * the columns both the rows and the table have, so a column added since takes
 * its default and a dropped one is ignored. `table` is a fixed name, never input. */
async function insertSnapshot<T extends pg.QueryResultRow = pg.QueryResultRow>(tx: Tx, table: string, rows: Record<string, unknown>[]) {
  const columns = (await tx.query<{ name: string }>(`SELECT attname AS name FROM pg_attribute
    WHERE attrelid=$1::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`, [table])).rows.map(r => r.name)
    .filter(name => rows.some(row => Object.hasOwn(row, name)));
  const list = columns.map(name => `"${name.replaceAll('"', '""')}"`).join(",");
  return tx.query<T>(`INSERT INTO ${table}(${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb) RETURNING *`,
    [JSON.stringify(rows)]);
}
/** Erases removed servers past their restore window, oldest first and a
 * bounded batch at a time; `restore` refuses them even before this runs. */
export async function purgeRemovedMcp(tx: Tx, limit = 100): Promise<number> {
  return (await tx.query(`DELETE FROM organization_mcp_removed WHERE id IN (SELECT id FROM organization_mcp_removed
    WHERE removed_at<=clock_timestamp()-make_interval(days=>$1) ORDER BY removed_at LIMIT $2)`, [MCP_RESTORE_DAYS, limit])).rowCount ?? 0;
}
export const MCP_REMOVED_PURGE_MS = 60 * 60_000;
/** Removed servers hold sealed keys and sign-ins: erase them on time even in
 * an organization that never removes another server. */
export function startRemovedMcpPurge(pool: pg.Pool, intervalMs = MCP_REMOVED_PURGE_MS): () => void {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try { while (await withSystemTx(pool, tx => purgeRemovedMcp(tx)) === 100); }
    catch { console.warn("[mcp] removed server purge failed"); }
    finally { running = false; }
  };
  void sweep();
  const timer = setInterval(() => void sweep(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
/** A stored member rule set (U9), or undefined when there is none or it no longer parses. */
/** A tool's mode under one set of rules: its own rule, then its group's
 * default (the stricter of the two when the group is unknown), then Allow. */
function mcpToolModeOf(permissions: McpToolPermissions, tool: string, readOnly: boolean | undefined): "off" | "ask" | "allow" {
  if (permissions.tools && Object.hasOwn(permissions.tools, tool)) return permissions.tools[tool]!;
  const read = permissions.defaults?.read_only ?? "allow", changes = permissions.defaults?.changes ?? "allow";
  const rank = { allow: 0, ask: 1, off: 2 } as const;
  return readOnly === undefined ? rank[read] >= rank[changes] ? read : changes : readOnly ? read : changes;
}
const memberRulesOf = (value: unknown): McpToolPermissions | undefined => {
  const parsed = McpToolPermissionsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
/** U9: the caller's own stricter tool rules for these organization-shared servers. */
async function mcpMemberToolRules(tx: Tx, userId: string, extensionIds: readonly string[]): Promise<Map<string, McpToolPermissions>> {
  if (!extensionIds.length) return new Map();
  const rows = (await tx.query<{ extension_id: string; rules: unknown }>(`SELECT t.extension_id,t.rules FROM organization_mcp_member_tool_rules t
    JOIN organization_extensions e ON e.id=t.extension_id AND e.owner_user_id IS NULL WHERE t.user_id=$1 AND t.extension_id=ANY($2::uuid[])`,
  [userId, extensionIds])).rows;
  return new Map(rows.flatMap(row => { const rules = memberRulesOf(row.rules); return rules ? [[row.extension_id, rules] as const] : []; }));
}
export const mcpServerRequired = () => new HttpError(409, "mcp_server_required", "Your organization's admins require this server, so it stays on");
/** D87: an older one-per-person cloud workspace receives its servers in its
 * worker configuration, which follows login_revision. A member choice that
 * changes the servers it delivers publishes another configuration, so the
 * change reaches the worker before its next turn; the worker applies it once
 * idle. Shared workspaces resolve each turn and need nothing. `userId` null:
 * every creator in the organization. */
export async function reloadCreatorWorkspaces(tx: Tx, organizationId: string, userId: string | null): Promise<void> {
  const reloaded = await tx.query(`UPDATE cloud_v2_workspaces SET login_revision=login_revision+1
    WHERE org_id=$1 AND ($2::uuid IS NULL OR creator_user_id=$2) AND execution_mode<>'active' AND state IN ('creating','starting','running')`,
  [organizationId, userId]);
  if (reloaded.rowCount) await tx.query("SELECT pg_notify('zeros_cloud_v2_logins',$1)", [JSON.stringify({ organizationId, ownerUserId: userId })]);
}
/** D81 without both run: a required organization server that runs in this
 * repository takes its name from the caller's own server of the same name,
 * which this resolve skips, switched off or not. Both run delivers both. */
function withoutCopiesOfRequired<T extends McpRow & Parameters<typeof selectMcpEntries>[0][number]>(view: readonly T[], userId: string, repository: string): T[] {
  const shared = selectMcpEntries(view.filter(row => row.owner_user_id === null), userId, repository);
  const required = new Set(shared.filter(row => row.required && !row.excluded).map(row => row.config.name));
  return required.size ? view.filter(row => row.owner_user_id === null || !required.has(row.config.name)) : view.slice();
}
export const mcpAccountLimit = () => new HttpError(409, "mcp_account_limit", `You can keep up to ${MCP_ACCOUNT_LIMIT} accounts on one MCP server`);
export const mcpAccountNotFound = () => new HttpError(404, "mcp_account_not_found", "MCP account not found");
/** Removing a member's only account would leave the server without one; sign out of it instead. */
export const mcpAccountOnly = () => new HttpError(409, "mcp_account_only", "This is the server's only account. Sign out of it instead.");

export class McpStore {
  attachOAuth?: AttachOAuth;
  /** MCP_BOTH_RUN: whether a consumer that asks for both-run receives it. */
  bothRun = false;
  constructor(readonly pool: pg.Pool, readonly keys: CloudAgentCredentialKeys,
    private readonly repositories: (organizationId: string, userId: string, tx?: Tx) => Promise<readonly (string | McpRepository)[] | null>,
    private readonly cloudRepositoryAdmission?: CloudMcpRepositoryAdmission) {}

  /** D57 in the list, only while MCP_BOTH_RUN is on: an organization server
   * the caller's own copy, switched off, keeps off for them is `offByCopy`.
   * Its `use` stays the caller's own turn-off. A required one is never off (D81). */
  private markOffByCopy(rows: readonly McpRow[], userId: string, choices: Map<string, McpChoices>): void {
    if (!this.bothRun) return;
    const entries = rows.map(row => ({ id: row.id, ownerUserId: row.owner_user_id, repository: row.repository, config: row.config }));
    for (const id of mcpOffByCopy(entries, userId)) {
      const choice = choices.get(id);
      if (choice && !choice.required) choice.offByCopy = true;
    }
  }
  /** One organization server's choices, as the list shows them. */
  private async choicesOf(tx: Tx, row: McpRow, userId: string): Promise<McpChoices> {
    const choices = await mcpChoices(tx, userId, [row.id]);
    if (this.bothRun) {
      const copies = (await tx.query<McpRow>(`SELECT * FROM organization_extensions WHERE org_id=$1 AND owner_user_id=$2
        AND config->>'name'=$3`, [row.org_id, userId, row.config.name])).rows;
      this.markOffByCopy([row, ...copies], userId, choices);
    }
    return choices.get(row.id)!;
  }
  async member(tx: Tx, organizationId: string, userId: string, mutation = false): Promise<OrganizationRole> {
    const result = await tx.query<{ role: OrganizationRole }>(
      `SELECT m.role FROM organization_members m JOIN organizations o ON o.id=m.org_id
       JOIN users u ON u.id=m.user_id
       WHERE m.org_id=$1 AND m.user_id=$2 AND (NOT o.is_personal OR cloud_organization_enabled(o)) AND o.deleted_at IS NULL AND u.deleted_at IS NULL AND u.auth_status='active'
       ${mutation ? "FOR SHARE OF m,o,u" : ""}`, [uuid(organizationId), uuid(userId)]);
    if (!result.rows[0]) throw mcpNotFound();
    return result.rows[0].role;
  }
  async requireMember(organizationId: string, userId: string): Promise<void> {
    await withSystemTx(this.pool, tx => this.member(tx, organizationId, userId));
  }
  async mutation(tx: Tx, organizationId: string, userId: string): Promise<OrganizationRole> {
    await tx.query("/* lock_purpose='mcp-configuration' */ SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`mcp:${uuid(organizationId)}`]);
    return this.member(tx, organizationId, userId, true);
  }
  async listRepositories(organizationId: string, userId: string): Promise<McpRepository[]> {
    await this.requireMember(organizationId, userId);
    const rows = await this.repositories(organizationId, userId);
    await this.requireMember(organizationId, userId);
    return (rows ?? []).map(row => typeof row === "string" ? { repository: row } : row);
  }
  async requireRepository(organizationId: string, userId: string, repository: string, tx?: Tx): Promise<McpRepository> {
    const parsed = McpRepositorySchema.safeParse(repository);
    const admitted = parsed.success ? (await this.repositories(organizationId, userId, tx))?.find(row => (typeof row === "string" ? row : row.repository).toLowerCase() === parsed.data) : undefined;
    if (!admitted)
      throw new HttpError(404, "repository_not_found", "Select a repository available to this organization");
    return typeof admitted === "string" ? { repository: admitted } : admitted;
  }
  binding(row: McpRow): McpBinding {
    return { organizationId: row.org_id, ownerUserId: row.owner_user_id, id: row.id, revision: row.revision, purpose: "config" };
  }
  secrets(row: McpRow): McpSecrets {
    const material = McpSecretsPatchSchema.parse(openMcpMaterial(row.secret_envelope, this.binding(row), this.keys));
    if (Object.values(material.env ?? {}).some(value => value === null) || Object.values(material.headers ?? {}).some(value => value === null) || material.oauthClientSecret === null)
      throw new Error("Invalid stored MCP secret material");
    return material as McpSecrets;
  }
  private async attemptBinding(tx: Tx, organizationId: string, userId: string, attemptId: string,
    target: { extensionId: string | undefined; expectedRevision: number | null | undefined; config: McpConfig; secrets: McpSecrets; retainedBinding: string | undefined },
    save = false): Promise<string> {
    const invalid = () => save ? new HttpError(422, "mcp_oauth_failed", "MCP sign-in could not complete. Check the client configuration and try again.")
      : new HttpError(409, "mcp_auth_required", "Sign in to this MCP server");
    const attempt = (await tx.query<{ extension_id: string | null; expected_revision: number | null; binding: string; envelope: McpEnvelope }>(
      `SELECT extension_id,expected_revision,binding,envelope FROM organization_mcp_oauth_attempts
       WHERE id=$1 AND org_id=$2 AND owner_user_id=$3 AND status='connected' AND expires_at>clock_timestamp() ${save ? "FOR UPDATE" : ""}`,
      [uuid(attemptId), uuid(organizationId), uuid(userId)])).rows[0];
    // A supplied attempt must be admitted before considering its identity.
    // It cannot bypass a stale revision or another row.
    if (!attempt || (attempt.extension_id !== null && (attempt.extension_id !== target.extensionId || attempt.expected_revision !== target.expectedRevision))) throw invalid();
    const material = openMcpMaterial(attempt.envelope,
      { organizationId, ownerUserId: userId, id: attemptId, revision: 1, purpose: "attempt" }, this.keys) as { config: McpConfig; secrets: McpSecrets };
    if (!sameOAuthIdentity(material, target)) throw invalid();
    // Drafts only read. Saving can reconcile a fresh same-identity attempt to
    // the saved row's opaque binding, preserving every other member's grant.
    // The caller's mutation transaction rolls this back if attach refuses it.
    if (save && target.retainedBinding && attempt.binding !== target.retainedBinding) {
      await tx.query("UPDATE organization_mcp_oauth_attempts SET binding=$2 WHERE id=$1", [attemptId, target.retainedBinding]);
      return target.retainedBinding;
    }
    return attempt.binding;
  }
  async read(tx: Tx, organizationId: string, userId: string, id: string, lock = false): Promise<McpRow> {
    const result = await tx.query<McpRow>(`SELECT * FROM organization_extensions WHERE id=$1 AND org_id=$2
      AND (owner_user_id IS NULL OR owner_user_id=$3) ${lock ? "FOR UPDATE" : ""}`, [uuid(id), uuid(organizationId), uuid(userId)]);
    if (!result.rows[0]) throw mcpNotFound();
    return result.rows[0];
  }
  /** The caller's account a repository server's repository chose for it; null
   * is the Default account, as for a server used in every repository. */
  async repositoryAccount(organizationId: string, userId: string, row: McpRow): Promise<string | null> {
    const repository = row.repository?.toLowerCase();
    if (!repository) return null;
    return withSystemTx(this.pool, async tx => {
      await this.member(tx, organizationId, userId);
      return (await tx.query<{ account_id: string }>(`SELECT m.account_id FROM organization_mcp_account_repositories m
        WHERE m.extension_id=$1 AND m.owner_user_id=$2 AND ${mcpRepositoryChoice("m", "$3", "$4")}
        ORDER BY m.repository=$3 DESC,m.created_at DESC LIMIT 1`, [row.id, uuid(userId), repository, row.repository_id])).rows[0]?.account_id ?? null;
    });
  }
  async get(organizationId: string, userId: string, id: string): Promise<McpRow> {
    return withSystemTx(this.pool, async tx => { await this.member(tx, organizationId, userId); return this.read(tx, organizationId, userId, id); });
  }
  async list(organizationId: string, userId: string): Promise<McpExtension[]> {
    return withSystemTx(this.pool, async tx => {
      const role = await this.member(tx, organizationId, userId);
      const result = await tx.query<McpRow>(`SELECT e.*, EXISTS(SELECT 1 FROM organization_mcp_oauth g
        WHERE g.extension_id=e.id AND g.owner_user_id=$2 AND g.binding=e.oauth_binding AND ${connected}) AS connected,
        EXISTS(SELECT 1 FROM organization_mcp_oauth g WHERE g.extension_id=e.id AND g.owner_user_id=$2 AND g.account_id IS NULL) AS legacy_grant,
        ${AUTHOR_NAME}, ${lastCheckSql("$2")}, ${MCP_SIGN_IN_REASON} AS sign_in_reason, ${LOGO}
        FROM organization_extensions e WHERE e.org_id=$1 AND (e.owner_user_id IS NULL OR e.owner_user_id=$2)
        ORDER BY e.created_at,e.id LIMIT 129`, [organizationId, userId]);
      if (result.rows.length > 128) throw new HttpError(409, "mcp_limit", "Too many MCP configurations");
      // A sign-in an older replica saved has no account yet: it is the Default.
      for (const row of result.rows) if (row.legacy_grant) await defaultMcpAccount(tx, row.id, row.org_id, userId);
      const ids = result.rows.map(row => row.id), accounts = await mcpAccounts(tx, userId, ids), choices = await mcpChoices(tx, userId, ids);
      this.markOffByCopy(result.rows, userId, choices);
      const memberRules = await mcpMemberToolRules(tx, userId, ids);
      return result.rows.map(row => publicRow(row, userId, role, accounts.get(row.id) ?? [], choices.get(row.id) ?? noMcpChoices(), memberRules));
    });
  }

  async put(organizationId: string, userId: string, id: string, raw: unknown, githubPlacement: "local" | "cloud" = "local"): Promise<McpExtension> {
    organizationId = uuid(organizationId); userId = uuid(userId); id = uuid(id);
    const parsed = McpWriteSchema.safeParse(raw);
    if (!parsed.success && parsed.error.issues.some(issue => issue.message === TOO_MANY_MCP_TOOLS)) throw tooManyMcpTools();
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_config", "Invalid MCP configuration");
    const input = parsed.data;
    const excluded = createExclusions(input.usedIn, input.repository);
    await this.requireMember(organizationId, userId);
    // The settings chooser is explicit. Cloud provider I/O finishes before
    // the mutation transaction; native runtime admission below stays separate.
    let cloudAdmission: Awaited<ReturnType<CloudMcpRepositoryAdmission>> | undefined;
    if (input.repository && githubPlacement === "cloud") {
      if (!this.cloudRepositoryAdmission) throw new HttpError(503, "cloud_github_unavailable", "Cloud GitHub is unavailable.");
      cloudAdmission = await this.cloudRepositoryAdmission(organizationId, userId, input.repository);
    }
    const excludedAdmissions = excluded?.length && githubPlacement === "cloud" ? await this.admitCloudRepositories(organizationId, userId, excluded) : undefined;
    try {
      return await withSystemTx(this.pool, async tx => {
        // Mutations alone serialize the per-owner bound and name uniqueness.
        const role = await this.mutation(tx, organizationId, userId);
        let repositoryId: string | null = null;
        if (cloudAdmission) {
          await cloudAdmission.assertCurrent(tx);
          repositoryId = McpRepositoryIdSchema.parse(cloudAdmission.repositoryId);
        } else if (input.repository) {
          const admitted = await this.requireRepository(organizationId, userId, input.repository, tx);
          repositoryId = admitted.repositoryId ? McpRepositoryIdSchema.parse(admitted.repositoryId) : null;
        }
        if (input.owner === "organization" && !roleAtLeast(role, "admin")) throw new HttpError(403, "forbidden", "Requires admin role");
        const existing = (await tx.query<McpRow>("SELECT * FROM organization_extensions WHERE id=$1 FOR UPDATE", [id])).rows[0];
        if (existing && (existing.org_id !== organizationId || (existing.owner_user_id !== null && existing.owner_user_id !== userId))) throw mcpNotFound();
        // Share's Used in comes with a create only: an edit changes it through used-in.
        if (existing && excluded) throw invalidMcpUsedIn();
        // An id that another owner's removed server still holds stays theirs
        // until it is restored or purged, so removing a copy here can't erase their Undo.
        if (!existing && (await tx.query(`SELECT 1 FROM organization_mcp_removed WHERE id=$1
          AND (org_id<>$2 OR owner_user_id IS DISTINCT FROM $3::uuid)`, [id, organizationId, input.owner === "user" ? userId : null])).rowCount) throw mcpNotFound();
        if (existing?.owner_user_id === null && !roleAtLeast(role, "admin")) throw new HttpError(403, "forbidden", "Requires admin role");
        if (existing ? existing.revision !== input.expectedRevision : input.expectedRevision !== null) throw mcpConflict();
        // Never downgrade recorded identity, or silently rebind retained secrets
        // when an unrelated repository takes an existing definition's name.
        if (existing?.repository_id && input.repository && (!repositoryId ||
          (existing.repository === input.repository && existing.repository_id !== repositoryId)))
          throw new HttpError(409, "mcp_repository_changed", "This repository changed. Select the original repository's current name before saving.");
        const ownerUserId = input.owner === "user" ? userId : null;
        const count = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM organization_extensions
          WHERE org_id=$1 AND owner_user_id IS NOT DISTINCT FROM $2::uuid AND id<>$3`, [organizationId, ownerUserId, id]);
        if (count.rows[0]!.count >= 64) throw new HttpError(409, "mcp_limit", "This owner already has 64 MCP configurations");
        const saved = existing ? McpConfigSchema.parse(existing.config) : undefined;
        assertMcpCommandRunsInCloud(input.config, saved);
        const previous = existing ? this.secrets(existing) : {};
        const next = mergeMcpSecrets(reconcileToolPermissions(input.config, saved), input.secrets ?? {}, previous);
        // Historical SHA/HMAC markers stay opaque; only decrypted identity
        // equality permits retention, independently of the current server key.
        const retainedBinding = existing && sameOAuthIdentity({ config: existing.config, secrets: previous }, next) ? existing.oauth_binding : undefined;
        const binding = input.oauthAttemptId ? await this.attemptBinding(tx, organizationId, userId, input.oauthAttemptId,
          { extensionId: id, expectedRevision: input.expectedRevision, ...next, retainedBinding }, true) : retainedBinding ?? newOAuthBinding();
        const revision = (existing?.revision ?? 0) + 1;
        const names = { env: Object.keys(next.secrets.env ?? {}), headers: Object.keys(next.secrets.headers ?? {}), oauthClientSecret: !!next.secrets.oauthClientSecret };
        const envelope = sealMcpMaterial(next.secrets, { organizationId, ownerUserId, id, revision, purpose: "config" }, this.keys);
        // `created_by` is written by the insert only: an edit keeps the first author.
        const result = await tx.query<McpRow>(`INSERT INTO organization_extensions(id,org_id,owner_user_id,kind,repository,revision,config,secret_names,secret_envelope,oauth_binding,repository_id,repository_identity_revision,created_by)
          VALUES($1,$2,$3,'mcp',$4,$5,$6,$7,$8,$9,$10,CASE WHEN $10::bigint IS NOT NULL THEN $5::integer END,$11)
          ON CONFLICT(id) DO UPDATE SET owner_user_id=excluded.owner_user_id,repository=excluded.repository,repository_id=excluded.repository_id,
            repository_identity_revision=excluded.repository_identity_revision,revision=excluded.revision,
            config=excluded.config,secret_names=excluded.secret_names,secret_envelope=excluded.secret_envelope,oauth_binding=excluded.oauth_binding,updated_at=clock_timestamp()
          RETURNING *`, [id, organizationId, ownerUserId, input.repository, revision, next.config, names, envelope, binding, repositoryId, userId]);
        const row = result.rows[0]!;
        // In the same transaction as the server, so it is never live in a repository it leaves out.
        if (excluded?.length) await this.insertCreateExclusions(tx, row, userId, excluded, excludedAdmissions);
        if (existing && (existing.oauth_binding !== binding || existing.owner_user_id !== ownerUserId ||
          existing.repository_id !== repositoryId || (!repositoryId && existing.repository !== input.repository))) {
          await tx.query("DELETE FROM organization_mcp_oauth WHERE extension_id=$1", [id]);
          await tx.query("DELETE FROM organization_mcp_account_grants WHERE extension_id=$1", [id]);
        }
        if (input.oauthAttemptId) {
          if (!this.attachOAuth) throw new HttpError(409, "mcp_auth_unavailable", "OAuth is unavailable");
          await this.attachOAuth(tx, organizationId, userId, input.oauthAttemptId, row);
        }
        return this.present(tx, row, userId, role);
      });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "23505")
        throw new HttpError(409, "mcp_name_conflict", "That owner and project already have an MCP server with this name");
      throw error;
    }
  }
  /** Share's Used in (D45) on a Cloud GitHub placement: each repository
   * admitted as `put` admits one, before the mutation transaction. */
  private async admitCloudRepositories(organizationId: string, userId: string, excluded: readonly McpCreateExclusion[]) {
    if (!this.cloudRepositoryAdmission) throw new HttpError(503, "cloud_github_unavailable", "Cloud GitHub is unavailable.");
    const admit = this.cloudRepositoryAdmission, admissions = new Map<string, Awaited<ReturnType<CloudMcpRepositoryAdmission>>>();
    for (let start = 0; start < excluded.length; start += 16)
      for (const [repository, admission] of await Promise.all(excluded.slice(start, start + 16)
        .map(async entry => [entry.repository, await admit(organizationId, userId, entry.repository)] as const))) admissions.set(repository, admission);
    return admissions;
  }
  /** Records Share's exclusions by each repository's admitted GitHub ID. The
   * ID the caller's list showed must still be that repository's: a repository
   * renamed or replaced since then is refused rather than another one left out. */
  private async insertCreateExclusions(tx: Tx, row: McpRow, userId: string, excluded: readonly McpCreateExclusion[],
    cloud: ReadonlyMap<string, Awaited<ReturnType<CloudMcpRepositoryAdmission>>> | undefined): Promise<void> {
    const catalog = cloud ? null : new Map(((await this.repositories(row.org_id, userId, tx)) ?? [])
      .map(entry => typeof entry === "string" ? { repository: entry } : entry).map(entry => [entry.repository.toLowerCase(), entry]));
    for (const entry of excluded) {
      let repositoryId: string | null;
      if (cloud) {
        const admission = cloud.get(entry.repository)!;
        await admission.assertCurrent(tx);
        repositoryId = McpRepositoryIdSchema.parse(admission.repositoryId);
      } else {
        const admitted = catalog!.get(entry.repository);
        if (!admitted) throw new HttpError(404, "repository_not_found", "Select a repository available to this organization");
        repositoryId = admitted.repositoryId ? McpRepositoryIdSchema.parse(admitted.repositoryId) : null;
      }
      if (entry.repositoryId && repositoryId && entry.repositoryId !== repositoryId)
        throw new HttpError(409, "mcp_repository_changed", "A repository changed. Choose where this server is used again.");
      await tx.query(`INSERT INTO organization_mcp_repository_exclusions(extension_id,repository,repository_id) VALUES($1,$2,$3)
        ON CONFLICT DO NOTHING`, [row.id, entry.repository, repositoryId]);
    }
  }
  /** Adds an account of the caller's on an OAuth server; it needs sign-in.
   * The first becomes the Default; a sign-in an older replica saved without
   * an account is adopted as the Default before another is added. */
  async addAccount(organizationId: string, userId: string, id: string, raw: unknown): Promise<McpAccount> {
    const parsed = McpAccountInputSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
    return withSystemTx(this.pool, async tx => {
      const row = await this.accountServer(tx, organizationId, userId, id);
      userId = uuid(userId);
      const existing = (await tx.query<{ count: number; grants: number }>(`SELECT
          (SELECT count(*)::int FROM organization_mcp_accounts WHERE extension_id=$1 AND owner_user_id=$2) AS count,
          (SELECT count(*)::int FROM organization_mcp_oauth WHERE extension_id=$1 AND owner_user_id=$2) AS grants`, [row.id, userId])).rows[0]!;
      if (existing.count >= MCP_ACCOUNT_LIMIT) throw mcpAccountLimit();
      let account: string;
      if (!existing.count && !existing.grants) account = await defaultMcpAccount(tx, row.id, row.org_id, userId);
      else {
        await defaultMcpAccount(tx, row.id, row.org_id, userId);
        account = randomUUID();
        await tx.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default) VALUES($1,$2,$3,$4,false)",
          [account, row.id, row.org_id, userId]);
      }
      if (parsed.data.label !== undefined) await tx.query("UPDATE organization_mcp_accounts SET label=$2 WHERE id=$1", [account, parsed.data.label]);
      return (await mcpAccounts(tx, userId, [row.id])).get(row.id)!.find(value => value.id === account)!;
    });
  }
  /** Renames one of the caller's accounts (`label: null` clears it), or makes
   * it the Default. A new Default applies to repositories without their own
   * account from the next turn: a running cloud turn keeps the account it
   * started with (D86). Nothing here writes a server or a grant. */
  async updateAccount(organizationId: string, userId: string, id: string, accountId: string, raw: unknown): Promise<McpAccount[]> {
    const parsed = McpAccountPatchSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
    return withSystemTx(this.pool, async tx => {
      const row = await this.accountServer(tx, organizationId, userId, id), account = await this.ownAccount(tx, row, userId, accountId);
      userId = uuid(userId);
      if (parsed.data.label !== undefined) await tx.query("UPDATE organization_mcp_accounts SET label=$2 WHERE id=$1", [account, parsed.data.label]);
      if (parsed.data.isDefault) {
        // Adopt an older replica's grant into the current Default before the Default moves.
        await defaultMcpAccount(tx, row.id, row.org_id, userId);
        await tx.query("UPDATE organization_mcp_accounts SET is_default=false WHERE extension_id=$1 AND owner_user_id=$2 AND is_default AND id<>$3", [row.id, userId, account]);
        await tx.query("UPDATE organization_mcp_accounts SET is_default=true WHERE id=$1", [account]);
      }
      return (await mcpAccounts(tx, userId, [row.id])).get(row.id)!;
    });
  }
  /** Removes one of the caller's accounts with its sign-in and the
   * repositories that used it, which then use the Default. Removing the
   * Default makes the oldest other account the Default. The only account is
   * refused (`mcp_account_only`): sign out of it instead, so the server keeps
   * an account to sign in to again. */
  async removeAccount(organizationId: string, userId: string, id: string, accountId: string): Promise<McpAccount[]> {
    return withSystemTx(this.pool, async tx => {
      const row = await this.accountServer(tx, organizationId, userId, id), account = await this.ownAccount(tx, row, userId, accountId);
      userId = uuid(userId);
      await defaultMcpAccount(tx, row.id, row.org_id, userId);
      const others = (await tx.query<{ id: string }>(`SELECT id FROM organization_mcp_accounts WHERE extension_id=$1 AND owner_user_id=$2 AND id<>$3
        ORDER BY is_default DESC,created_at,id`, [row.id, userId, account])).rows;
      if (!others.length) throw mcpAccountOnly();
      const removed = await tx.query<{ is_default: boolean }>("DELETE FROM organization_mcp_accounts WHERE id=$1 RETURNING is_default", [account]);
      if (removed.rows[0]?.is_default) await tx.query("UPDATE organization_mcp_accounts SET is_default=true WHERE id=$1", [others[0]!.id]);
      return (await mcpAccounts(tx, userId, [row.id])).get(row.id)!;
    });
  }
  /** Signs one of the caller's accounts out: its grant is deleted and the
   * account stays, needing sign-in. Its sign-ins still finishing (the
   * Default's include those started without an account) are deleted too, so
   * none can bring the grant back. */
  async signOutAccount(organizationId: string, userId: string, id: string, accountId: string): Promise<McpAccount[]> {
    return withSystemTx(this.pool, async tx => {
      const row = await this.accountServer(tx, organizationId, userId, id), account = await this.ownAccount(tx, row, userId, accountId);
      userId = uuid(userId);
      const fallback = await defaultMcpAccount(tx, row.id, row.org_id, userId);
      await tx.query(`DELETE FROM organization_mcp_oauth_attempts WHERE extension_id=$1 AND owner_user_id=$2
        AND (account_id=$3 OR (account_id IS NULL AND $3=$4::uuid))`, [row.id, userId, account, fallback]);
      await tx.query("DELETE FROM organization_mcp_account_grants WHERE extension_id=$1 AND account_id=$2", [row.id, account]);
      await tx.query("DELETE FROM organization_mcp_oauth WHERE extension_id=$1 AND owner_user_id=$2 AND account_id=$3", [row.id, userId, account]);
      return (await mcpAccounts(tx, userId, [row.id])).get(row.id)!;
    });
  }
  /** An OAuth server the caller can see, under the organization's MCP lock. */
  private async accountServer(tx: Tx, organizationId: string, userId: string, id: string): Promise<McpRow> {
    await this.mutation(tx, organizationId, userId);
    const row = await this.read(tx, organizationId, userId, id);
    const config = McpConfigSchema.parse(row.config);
    if (config.transport === "stdio" || config.auth !== "oauth") throw new HttpError(422, "mcp_accounts_unsupported", "This MCP server does not use sign-in accounts");
    return row;
  }
  private async ownAccount(tx: Tx, row: McpRow, userId: string, accountId: string): Promise<string> {
    const parsed = McpUuidSchema.safeParse(accountId);
    if (!parsed.success) throw mcpAccountNotFound();
    const account = parsed.data.toLowerCase();
    if (!(await tx.query("SELECT 1 FROM organization_mcp_accounts WHERE id=$1 AND extension_id=$2 AND owner_user_id=$3 FOR UPDATE",
      [account, row.id, uuid(userId)])).rowCount) throw mcpAccountNotFound();
    return account;
  }
  /** D5: the caller turns an organization-shared server off, or back on, for
   * themselves alone. A personal server is changed or removed instead. */
  /** Sign out (Cust-MCP-Accounts #2): forget the caller's own sign-in to a
   * server they can see. The server and its accounts stay, now needing
   * sign-in; other members' sign-ins are untouched. Deleting the grant fires
   * the sign-in trigger, as a new sign-in does. */
  async signOut(organizationId: string, userId: string, id: string): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      await this.mutation(tx, organizationId, userId);
      const row = await this.read(tx, organizationId, userId, id);
      // The caller's sign-in attempts for it go too: one still finishing can't
      // bring the sign-in back, and a finished one keeps no tokens.
      await tx.query("DELETE FROM organization_mcp_oauth_attempts WHERE extension_id=$1 AND owner_user_id=$2", [row.id, uuid(userId)]);
      // Every one of the caller's accounts: each grant lives in one of the two tables.
      await tx.query(`DELETE FROM organization_mcp_account_grants g USING organization_mcp_accounts a
        WHERE g.extension_id=$1 AND g.account_id=a.id AND a.owner_user_id=$2`, [row.id, uuid(userId)]);
      await tx.query("DELETE FROM organization_mcp_oauth WHERE extension_id=$1 AND owner_user_id=$2", [row.id, uuid(userId)]);
    });
  }
  async setUse(organizationId: string, userId: string, id: string, raw: unknown): Promise<McpChoices> {
    const parsed = z.object({ use: z.boolean() }).strict().safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
    return withSystemTx(this.pool, async tx => {
      await this.mutation(tx, organizationId, userId);
      const row = await this.read(tx, organizationId, userId, id);
      if (row.owner_user_id !== null) throw new HttpError(422, "mcp_use_unsupported", "Only a server your organization shares can be turned off for yourself");
      userId = uuid(userId);
      // D81: a required server stays on for everyone, its admins included.
      if (!parsed.data.use && (await tx.query<{ required: boolean }>(`SELECT ${mcpRequired("$1")} AS required`, [row.id])).rows[0]!.required)
        throw mcpServerRequired();
      const changed = parsed.data.use ? await tx.query("DELETE FROM organization_mcp_member_off WHERE extension_id=$1 AND user_id=$2", [row.id, userId])
        : await tx.query("INSERT INTO organization_mcp_member_off(extension_id,org_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [row.id, row.org_id, userId]);
      if (changed.rowCount) await reloadCreatorWorkspaces(tx, row.org_id, userId);
      return this.choicesOf(tx, row, userId);
    });
  }
  /** U9: the caller's own tool rules for an organization-shared server, which
   * can only make it stricter for them: each tool runs at the stricter of the
   * admin's mode and theirs. Any member may keep them, admins included; null
   * (or rules that add nothing) removes them. The server row is never written. */
  async setMemberToolRules(organizationId: string, userId: string, id: string, raw: unknown): Promise<{ memberToolPermissions: McpToolPermissions | null }> {
    const parsed = z.object({ toolPermissions: McpToolPermissionsSchema.nullable() }).strict().safeParse(raw);
    if (!parsed.success && parsed.error.issues.some(issue => issue.message === TOO_MANY_MCP_TOOLS)) throw tooManyMcpTools();
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
    const rules = parsed.data.toolPermissions ? memberToolPermissionsFrom(parsed.data.toolPermissions) : null;
    return withSystemTx(this.pool, async tx => {
      await this.mutation(tx, organizationId, userId);
      const row = await this.read(tx, organizationId, userId, id);
      if (row.owner_user_id !== null) throw new HttpError(422, "mcp_tool_rules_unsupported", "Only a server your organization shares takes your own tool rules");
      userId = uuid(userId);
      const changed = rules
        ? await tx.query(`INSERT INTO organization_mcp_member_tool_rules(extension_id,org_id,user_id,rules) VALUES($1,$2,$3,$4)
            ON CONFLICT (extension_id,user_id) DO UPDATE SET rules=excluded.rules,updated_at=clock_timestamp()
            WHERE organization_mcp_member_tool_rules.rules IS DISTINCT FROM excluded.rules`, [row.id, row.org_id, userId, rules])
        : await tx.query("DELETE FROM organization_mcp_member_tool_rules WHERE extension_id=$1 AND user_id=$2", [row.id, userId]);
      // An older one-per-person workspace gets its rules in its configuration (D87).
      if (changed.rowCount) await reloadCreatorWorkspaces(tx, row.org_id, userId);
      return { memberToolPermissions: rules };
    });
  }
  /** Always allow, from a chat's Ask card (Cust-MCP-Chat #1): sets one tool of
   * the server to Allow in its own tool rules, as the drawer's per-tool Allow
   * does through `put`. Only whoever may change those rules: the owner of a
   * Myself server, an admin or owner for an organization server; a member's
   * own rules can only be stricter. A tool that is Off stays Off, so a stale
   * card can't turn one on. `readOnly`, the tool's group as the chat listed it,
   * only picks the default for a tool without its own rule (unknown: the
   * stricter). A tool already allowed writes nothing; otherwise the server is
   * written at its next revision. Running cloud turns that use it keep going
   * (0331): this write vouches, for this row at this revision only, that it
   * re-seals the same secrets, and the fence then checks that nothing else
   * changed and that each rule only moved from Ask to Allow. They keep the
   * stricter rule they started with until their next turn. */
  async allowTool(organizationId: string, userId: string, id: string, raw: unknown): Promise<{ revision: number; toolPermissions: McpToolPermissions }> {
    const parsed = z.object({ tool: z.string().min(1).max(256).refine(tool => tool !== "__proto__"), readOnly: z.boolean().optional() }).strict().safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
    const { tool, readOnly } = parsed.data;
    organizationId = uuid(organizationId); userId = uuid(userId);
    return withSystemTx(this.pool, async tx => {
      const role = await this.mutation(tx, organizationId, userId), row = await this.read(tx, organizationId, userId, id, true);
      if (row.owner_user_id === null ? !roleAtLeast(role, "admin") : row.owner_user_id !== userId)
        throw new HttpError(403, "forbidden", "Only an admin can change this server's tool rules");
      const config = McpConfigSchema.parse(row.config), permissions = toolPermissionsOf(config);
      const mode = mcpToolModeOf(permissions, tool, readOnly);
      if (mode === "allow") return { revision: row.revision, toolPermissions: permissions };
      if (mode === "off") throw new HttpError(409, "mcp_tool_off", "This tool is off. Turn it on in Customize.");
      const next = reconcileToolPermissions({ ...config, tool_permissions: { ...permissions, tools: { ...permissions.tools, [tool]: "allow" } } }, config);
      const revision = row.revision + 1;
      // The same secrets, sealed to the next revision as `put` seals them; sign-ins keep their binding.
      const envelope = sealMcpMaterial(this.secrets(row), { organizationId, ownerUserId: row.owner_user_id, id: row.id, revision, purpose: "config" }, this.keys);
      await tx.query("SELECT set_config('app.mcp_tool_rules_loosened',$1,true)", [`${row.id}:${revision}`]);
      await tx.query(`UPDATE organization_extensions SET revision=$2,config=$3,secret_envelope=$4,
          repository_identity_revision=CASE WHEN repository_identity_revision=revision THEN $2 ELSE repository_identity_revision END,
          updated_at=clock_timestamp() WHERE id=$1`, [row.id, revision, next, envelope]);
      return { revision, toolPermissions: toolPermissionsOf(next) };
    });
  }
  /** The logo the server shows (Cust-MCP-Add-flows #2), or null to show the
   * one the desktop finds again (Reset). Whoever can edit the server sets it:
   * its owner, or an admin for a shared server. Only a small PNG is kept
   * (isMcpLogo); the server row is never written, so running turns go on. */
  async setLogo(organizationId: string, userId: string, id: string, raw: unknown): Promise<{ logo: string | null }> {
    const parsed = z.object({ logo: z.string().nullable() }).strict().safeParse(raw);
    if (!parsed.success || (parsed.data.logo !== null && !isMcpLogo(parsed.data.logo)))
      throw new HttpError(422, "invalid_mcp_logo", "Use a PNG logo up to 256 pixels square");
    const { logo } = parsed.data;
    return withSystemTx(this.pool, async tx => {
      const role = await this.mutation(tx, organizationId, userId), row = await this.read(tx, organizationId, userId, id);
      if (row.owner_user_id === null && !roleAtLeast(role, "admin")) throw new HttpError(403, "forbidden", "Requires admin role");
      if (logo === null) await tx.query("DELETE FROM organization_mcp_logos WHERE extension_id=$1", [row.id]);
      else await tx.query(`INSERT INTO organization_mcp_logos(extension_id,org_id,logo,updated_by) VALUES($1,$2,$3,$4)
        ON CONFLICT (extension_id) DO UPDATE SET logo=excluded.logo,updated_by=excluded.updated_by,updated_at=clock_timestamp()`,
      [row.id, row.org_id, logo, uuid(userId)]);
      return { logo };
    });
  }
  /** D81: an organization admin requires a shared server ("Members can turn
   * it off" off), or lets members turn it off again. Members' turn-offs are
   * kept and ignored while it is required, so they return when it is not. */
  async setRequired(organizationId: string, userId: string, id: string, raw: unknown): Promise<McpChoices> {
    const parsed = z.object({ required: z.boolean() }).strict().safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
    return withSystemTx(this.pool, async tx => {
      const role = await this.mutation(tx, organizationId, userId), row = await this.read(tx, organizationId, userId, id);
      if (row.owner_user_id !== null) throw new HttpError(422, "mcp_required_unsupported", "Only a server your organization shares can be required");
      if (!roleAtLeast(role, "admin")) throw new HttpError(403, "forbidden", "Requires admin role");
      const changed = parsed.data.required
        ? await tx.query("INSERT INTO organization_mcp_required(extension_id) VALUES($1) ON CONFLICT DO NOTHING", [row.id])
        : await tx.query("DELETE FROM organization_mcp_required WHERE extension_id=$1", [row.id]);
      if (changed.rowCount) await reloadCreatorWorkspaces(tx, row.org_id, null);
      return this.choicesOf(tx, row, uuid(userId));
    });
  }
  /** D45 Used in: whoever can edit the server includes it in, or excludes it
   * from, one repository for everyone it reaches. With `newRepositories`
   * instead (migration 0328), whether repositories nobody has chosen for yet
   * use it: false keeps it in the `repositories` the caller's list shows as
   * used, and leaves it out of any added later; true uses it in those again. */
  async setUsedIn(organizationId: string, userId: string, id: string, raw: unknown, githubPlacement: "local" | "cloud" = "local"): Promise<McpChoices> {
    const newRepositories = McpUsedInNewSchema.safeParse(raw);
    if (newRepositories.success) return this.setUsedInNew(organizationId, userId, id, newRepositories.data);
    const parsed = z.object({ repository: McpRepositorySchema, used: z.boolean() }).strict().safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
    const { repository, used } = parsed.data;
    await this.requireMember(organizationId, userId);
    const target = await this.choiceRepository(organizationId, userId, repository, githubPlacement, used);
    return withSystemTx(this.pool, async tx => {
      const role = await this.mutation(tx, organizationId, userId), row = await this.read(tx, organizationId, userId, id);
      if (row.owner_user_id === null && !roleAtLeast(role, "admin")) throw new HttpError(403, "forbidden", "Requires admin role");
      const admitted = await target(tx);
      const recorded = await this.recordedRepositoryIds(tx, row, uuid(userId), repository, admitted.repositoryId);
      // Including again removes this repository's rows, so a repository
      // excluded under a former name is included too; another repository's
      // row under this name stays.
      const removed = (await tx.query(`DELETE FROM organization_mcp_repository_exclusions x WHERE x.extension_id=$1 AND ${mcpRepositoryChoiceTarget("x", "$2", "$3", "$4")}`,
        [row.id, repository, admitted.repositoryId, recorded])).rowCount ?? 0;
      if (!used) await tx.query("INSERT INTO organization_mcp_repository_exclusions(extension_id,repository,repository_id) VALUES($1,$2,$3)",
        [row.id, repository, admitted.repositoryId]);
      // While new repositories are off, an included repository is named; an
      // excluded one is not, so turning new repositories on again leaves it out.
      const newOff = !!(await tx.query("SELECT 1 FROM organization_mcp_new_repositories_off WHERE extension_id=$1", [row.id])).rowCount;
      const unnamed = (await tx.query(`DELETE FROM organization_mcp_repository_inclusions i WHERE i.extension_id=$1 AND ${mcpRepositoryChoiceTarget("i", "$2", "$3", "$4")}`,
        [row.id, repository, admitted.repositoryId, recorded])).rowCount ?? 0;
      if (used && newOff) await tx.query("INSERT INTO organization_mcp_repository_inclusions(extension_id,repository,repository_id) VALUES($1,$2,$3)",
        [row.id, repository, admitted.repositoryId]);
      // Only a choice that changes: a repeated one (a retry) publishes nothing.
      const changed = used ? removed > 0 || (newOff && unnamed === 0) : removed === 0 || unnamed > 0;
      if (changed) await reloadCreatorWorkspaces(tx, row.org_id, row.owner_user_id);
      return (await mcpChoices(tx, uuid(userId), [row.id])).get(row.id)!;
    });
  }
  private async setUsedInNew(organizationId: string, userId: string, id: string, input: z.infer<typeof McpUsedInNewSchema>): Promise<McpChoices> {
    await this.requireMember(organizationId, userId);
    // Repositories the caller's GitHub connection admitted record their
    // immutable ID, as a single choice does; this reads no provider. Others
    // are kept by name, like a choice about a repository no longer available.
    const catalog = input.newRepositories ? [] : await this.repositories(organizationId, userId).catch(() => []) ?? [];
    const ids = new Map(catalog.map(entry => typeof entry === "string" ? [entry.toLowerCase(), null] as const
      : [entry.repository.toLowerCase(), entry.repositoryId ? McpRepositoryIdSchema.parse(entry.repositoryId) : null] as const));
    return withSystemTx(this.pool, async tx => {
      const role = await this.mutation(tx, organizationId, userId), row = await this.read(tx, organizationId, userId, id);
      if (row.owner_user_id === null && !roleAtLeast(role, "admin")) throw new HttpError(403, "forbidden", "Requires admin role");
      // A server for one repository is used only there already.
      if (row.repository !== null) throw new HttpError(422, "mcp_used_in_unsupported", "This server is for one repository");
      let changed: boolean;
      if (input.newRepositories) {
        changed = !!(await tx.query("DELETE FROM organization_mcp_new_repositories_off WHERE extension_id=$1", [row.id])).rowCount;
        await tx.query("DELETE FROM organization_mcp_repository_inclusions WHERE extension_id=$1", [row.id]);
      } else {
        changed = !!(await tx.query("INSERT INTO organization_mcp_new_repositories_off(extension_id) VALUES($1) ON CONFLICT DO NOTHING", [row.id])).rowCount;
        // Named once, under its ID when known; an excluded one stays out.
        if (changed) await tx.query(`INSERT INTO organization_mcp_repository_inclusions(extension_id,repository,repository_id)
          SELECT $1,r.repository,r.repository_id FROM jsonb_to_recordset($2::jsonb) r(repository text,repository_id bigint)
          WHERE NOT EXISTS(SELECT 1 FROM organization_mcp_repository_exclusions x WHERE x.extension_id=$1
            AND ${mcpRepositoryChoice("x", "r.repository", "r.repository_id")})
          ON CONFLICT DO NOTHING`, [row.id, JSON.stringify([...new Set(input.repositories)].map(repository =>
          ({ repository, repository_id: ids.get(repository) ?? null })))]);
      }
      if (changed) await reloadCreatorWorkspaces(tx, row.org_id, row.owner_user_id);
      return (await mcpChoices(tx, uuid(userId), [row.id])).get(row.id)!;
    });
  }
  /** D21/D22 Use for repositories: the caller's account that signs in to this
   * server in one repository. `accountId: null` returns it to the Default. */
  async setAccountRepository(organizationId: string, userId: string, id: string, raw: unknown, githubPlacement: "local" | "cloud" = "local"): Promise<McpChoices> {
    const parsed = z.object({ repository: McpRepositorySchema, accountId: McpUuidSchema.nullable() }).strict().safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
    const { repository } = parsed.data, accountId = parsed.data.accountId?.toLowerCase() ?? null;
    await this.requireMember(organizationId, userId);
    const target = await this.choiceRepository(organizationId, userId, repository, githubPlacement, accountId === null);
    return withSystemTx(this.pool, async tx => {
      await this.mutation(tx, organizationId, userId);
      const row = await this.read(tx, organizationId, userId, id);
      userId = uuid(userId);
      if (accountId && !(await tx.query("SELECT 1 FROM organization_mcp_accounts WHERE id=$1 AND extension_id=$2 AND owner_user_id=$3",
        [accountId, row.id, userId])).rowCount) throw new HttpError(404, "mcp_account_not_found", "MCP account not found");
      const admitted = await target(tx);
      await tx.query(`DELETE FROM organization_mcp_account_repositories m WHERE m.extension_id=$1 AND m.owner_user_id=$2
        AND ${mcpRepositoryChoiceTarget("m", "$3", "$4", "$5")}`,
      [row.id, userId, repository, admitted.repositoryId, await this.recordedRepositoryIds(tx, row, userId, repository, admitted.repositoryId)]);
      if (accountId) await tx.query(`INSERT INTO organization_mcp_account_repositories(extension_id,owner_user_id,repository,repository_id,account_id)
        VALUES($1,$2,$3,$4,$5)`, [row.id, userId, repository, admitted.repositoryId, accountId]);
      return (await mcpChoices(tx, userId, [row.id])).get(row.id)!;
    });
  }
  /** GitHub IDs this organization's saved MCP rows recorded for `repository`
   * when it was admitted: this server's choices and the organization's
   * repository servers. A choice saved under a former name carries the same ID,
   * so changing or clearing it by the current name reaches that row even when
   * the repository can no longer be admitted. An admitted repository's own ID
   * decides instead: an ID recorded for its name may be a different
   * repository's that held the name before. */
  private async recordedRepositoryIds(tx: Tx, row: McpRow, userId: string, repository: string, admitted: string | null): Promise<string[]> {
    if (admitted) return [];
    return (await tx.query<{ repository_id: string }>(
      `SELECT repository_id FROM organization_mcp_repository_exclusions WHERE extension_id=$1 AND repository=$3 AND repository_id IS NOT NULL
       UNION SELECT repository_id FROM organization_mcp_repository_inclusions WHERE extension_id=$1 AND repository=$3 AND repository_id IS NOT NULL
       UNION SELECT repository_id FROM organization_mcp_account_repositories WHERE extension_id=$1 AND owner_user_id=$4 AND repository=$3 AND repository_id IS NOT NULL
       UNION SELECT repository_id FROM organization_extensions WHERE org_id=$2 AND kind='mcp' AND lower(repository)=$3 AND repository_id IS NOT NULL
         AND (owner_user_id IS NULL OR owner_user_id=$4)`, [row.id, row.org_id, repository, userId])).rows.map(result => String(result.repository_id));
  }
  /** A repository a choice names, admitted as `put` admits one so its
   * immutable ID is recorded. Provider I/O finishes before the mutation
   * transaction. Clearing a choice (`clearing`) needs no admission: an
   * unavailable repository falls back to its name alone. */
  private async choiceRepository(organizationId: string, userId: string, repository: string, githubPlacement: "local" | "cloud", clearing: boolean):
    Promise<(tx: Tx) => Promise<{ repositoryId: string | null }>> {
    const unavailable = (error: unknown) => { if (clearing && error instanceof HttpError) return { repositoryId: null }; throw error; };
    if (githubPlacement === "cloud") {
      if (!this.cloudRepositoryAdmission) return async () => unavailable(new HttpError(503, "cloud_github_unavailable", "Cloud GitHub is unavailable."));
      const admission = await this.cloudRepositoryAdmission(organizationId, userId, repository).catch(error => { unavailable(error); return undefined; });
      return async tx => {
        if (!admission) return { repositoryId: null };
        try { await admission.assertCurrent(tx); } catch (error) { return unavailable(error); }
        return { repositoryId: McpRepositoryIdSchema.parse(admission.repositoryId) };
      };
    }
    return async tx => {
      try {
        const admitted = await this.requireRepository(organizationId, userId, repository, tx);
        return { repositoryId: admitted.repositoryId ? McpRepositoryIdSchema.parse(admitted.repositoryId) : null };
      } catch (error) { return unavailable(error); }
    };
  }
  /** Removes a server from every list, resolve, sign-in and cloud delivery at
   * once, keeping it with its keys, sign-ins, accounts and choices for
   * MCP_RESTORE_DAYS so `restore` can bring it back. */
  async remove(organizationId: string, userId: string, id: string, revision: number): Promise<{ restorableUntil: string }> {
    return withSystemTx(this.pool, async tx => {
      const role = await this.mutation(tx, organizationId, userId), row = await this.read(tx, organizationId, userId, id, true);
      if (row.owner_user_id === null && !roleAtLeast(role, "admin")) throw new HttpError(403, "forbidden", "Requires admin role");
      if (row.revision !== revision) throw mcpConflict();
      // A server added again under a removed one's id and removed once more replaces that earlier removal.
      await tx.query("DELETE FROM organization_mcp_removed WHERE id=$1 AND org_id=$2 AND owner_user_id IS NOT DISTINCT FROM $3::uuid",
        [row.id, row.org_id, row.owner_user_id]);
      const removed = await tx.query<{ removed_at: Date }>(`INSERT INTO organization_mcp_removed(id,org_id,owner_user_id,server,exclusions,required,removed_by,
          inclusions,new_repositories_off)
        SELECT e.id,e.org_id,e.owner_user_id,to_jsonb(e),coalesce((SELECT jsonb_agg(to_jsonb(x)) FROM organization_mcp_repository_exclusions x
          WHERE x.extension_id=e.id),'[]'::jsonb),EXISTS(SELECT 1 FROM organization_mcp_required r WHERE r.extension_id=e.id),$2::uuid,
          coalesce((SELECT jsonb_agg(to_jsonb(i)) FROM organization_mcp_repository_inclusions i WHERE i.extension_id=e.id),'[]'::jsonb),
          EXISTS(SELECT 1 FROM organization_mcp_new_repositories_off n WHERE n.extension_id=e.id)
        FROM organization_extensions e WHERE e.id=$1 RETURNING removed_at`, [row.id, uuid(userId)]);
      await tx.query(`INSERT INTO organization_mcp_removed_members(server_id,org_id,user_id,accounts,oauth,account_grants,account_repositories,member_off,member_tool_rules)
        SELECT $1,$2,u.user_id,
          coalesce((SELECT jsonb_agg(to_jsonb(a)) FROM organization_mcp_accounts a WHERE a.extension_id=$1 AND a.owner_user_id=u.user_id),'[]'::jsonb),
          coalesce((SELECT jsonb_agg(to_jsonb(g)) FROM organization_mcp_oauth g WHERE g.extension_id=$1 AND g.owner_user_id=u.user_id),'[]'::jsonb),
          coalesce((SELECT jsonb_agg(to_jsonb(n)) FROM organization_mcp_account_grants n WHERE n.extension_id=$1 AND n.owner_user_id=u.user_id),'[]'::jsonb),
          coalesce((SELECT jsonb_agg(to_jsonb(m)) FROM organization_mcp_account_repositories m WHERE m.extension_id=$1 AND m.owner_user_id=u.user_id),'[]'::jsonb),
          coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM organization_mcp_member_off o WHERE o.extension_id=$1 AND o.user_id=u.user_id),'[]'::jsonb),
          coalesce((SELECT jsonb_agg(to_jsonb(t)) FROM organization_mcp_member_tool_rules t WHERE t.extension_id=$1 AND t.user_id=u.user_id),'[]'::jsonb)
        FROM (SELECT owner_user_id AS user_id FROM organization_mcp_accounts WHERE extension_id=$1
          UNION SELECT owner_user_id FROM organization_mcp_oauth WHERE extension_id=$1
          UNION SELECT owner_user_id FROM organization_mcp_account_grants WHERE extension_id=$1
          UNION SELECT owner_user_id FROM organization_mcp_account_repositories WHERE extension_id=$1
          UNION SELECT user_id FROM organization_mcp_member_off WHERE extension_id=$1
          UNION SELECT user_id FROM organization_mcp_member_tool_rules WHERE extension_id=$1) u`, [row.id, row.org_id]);
      await tx.query("DELETE FROM organization_extensions WHERE id=$1", [row.id]);
      await purgeRemovedMcp(tx);
      return { restorableUntil: new Date(removed.rows[0]!.removed_at.getTime() + MCP_RESTORE_DAYS * 86_400_000).toISOString() };
    });
  }
  /** Keeps a check of a saved server's definition as the caller's last check:
   * only with its id and current revision, no new secret values and the saved
   * connection fields. A draft is never recorded. Writes only
   * organization_mcp_checks, never the server row. */
  async recordCheck(organizationId: string, userId: string, input: McpDraft, result: { status: McpLastCheck["status"]; stages: { stage: NonNullable<McpLastCheck["failedStage"]>; status: string }[]; toolCount?: number }): Promise<void> {
    if (!input.extensionId || input.expectedRevision === undefined || input.oauthAttemptId) return;
    const patch = input.secrets ?? {};
    if (Object.keys(patch.env ?? {}).length || Object.keys(patch.headers ?? {}).length || patch.oauthClientSecret !== undefined) return;
    const extensionId = input.extensionId, revision = input.expectedRevision;
    await withSystemTx(this.pool, async tx => {
      await this.member(tx, organizationId, userId);
      const row = (await tx.query<McpRow>(`SELECT * FROM organization_extensions WHERE id=$1 AND org_id=$2 AND (owner_user_id IS NULL OR owner_user_id=$3)`,
        [uuid(extensionId), uuid(organizationId), uuid(userId)])).rows[0];
      if (!row || row.revision !== revision || connectionOf(McpConfigSchema.parse(row.config)) !== connectionOf(input.config)) return;
      const failed = result.stages.find(stage => stage.status !== "passed")?.stage ?? null;
      const tools = result.status === "connected" && result.toolCount !== undefined ? Math.min(result.toolCount, 1024) : null;
      await tx.query(`INSERT INTO organization_mcp_checks(extension_id,org_id,user_id,revision,status,failed_stage,tool_count) VALUES($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (extension_id,user_id) DO UPDATE SET revision=excluded.revision,status=excluded.status,failed_stage=excluded.failed_stage,
          tool_count=excluded.tool_count,checked_at=clock_timestamp()`,
      [row.id, row.org_id, uuid(userId), revision, result.status, failed, tools]);
    });
  }
  /** Who removed a server the caller could see, and when, while it can be
   * restored: the drawer of a server removed while it was open says so. */
  async removal(organizationId: string, userId: string, id: string): Promise<{ removedAt: string; removedBy: McpAuthor | null }> {
    return withSystemTx(this.pool, async tx => {
      await this.member(tx, organizationId, userId);
      const row = (await tx.query<{ removed_at: Date; removed_by: string | null; name: string | null }>(`SELECT r.removed_at,r.removed_by,
          (SELECT u.display_name FROM users u WHERE u.id=r.removed_by AND u.deleted_at IS NULL) AS name
        FROM organization_mcp_removed r WHERE r.id=$1 AND r.org_id=$2 AND (r.owner_user_id IS NULL OR r.owner_user_id=$3)
          AND r.removed_at>clock_timestamp()-make_interval(days=>$4)`, [uuid(id), uuid(organizationId), uuid(userId), MCP_RESTORE_DAYS])).rows[0];
      if (!row) throw mcpNotFound();
      return { removedAt: row.removed_at.toISOString(), removedBy: row.removed_by ? { you: row.removed_by === uuid(userId), name: row.name } : null };
    });
  }
  /** Brings a removed server back as it was: the same id, keys, sign-ins,
   * accounts and choices, at the next revision, as an edit would save it.
   * Cloud workspaces receive it from their next configuration, as a re-add. */
  async restore(organizationId: string, userId: string, id: string): Promise<McpExtension> {
    organizationId = uuid(organizationId); userId = uuid(userId); id = uuid(id);
    try {
      return await withSystemTx(this.pool, async tx => {
        const role = await this.mutation(tx, organizationId, userId);
        const removed = (await tx.query<{ server: Record<string, unknown> & { org_id: string; owner_user_id: string | null; revision: number; repository_identity_revision: number | null }; exclusions: unknown[]; required: boolean;
          inclusions: unknown[]; new_repositories_off: boolean }>(
          `SELECT server,exclusions,required,inclusions,new_repositories_off FROM organization_mcp_removed WHERE id=$1 AND org_id=$2 AND (owner_user_id IS NULL OR owner_user_id=$3)
           AND removed_at>clock_timestamp()-make_interval(days=>$4) FOR UPDATE`, [id, organizationId, userId, MCP_RESTORE_DAYS])).rows[0];
        if (!removed) throw new HttpError(404, "mcp_restore_unavailable", "This MCP server can no longer be restored");
        const { server } = removed;
        if (server.owner_user_id === null && !roleAtLeast(role, "admin")) throw new HttpError(403, "forbidden", "Requires admin role");
        if ((await tx.query("SELECT 1 FROM organization_extensions WHERE id=$1", [id])).rowCount)
          throw new HttpError(409, "mcp_restore_conflict", "This MCP server was added again. Remove that copy to restore this one.");
        const count = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM organization_extensions
          WHERE org_id=$1 AND owner_user_id IS NOT DISTINCT FROM $2::uuid`, [organizationId, server.owner_user_id]);
        if (count.rows[0]!.count >= 64) throw new HttpError(409, "mcp_limit", "This owner already has 64 MCP configurations");
        // The key envelope is sealed to its revision; sign-ins are sealed to
        // their own grant or account, so they return as they were.
        const previous = server as unknown as McpRow, revision = server.revision + 1;
        const envelope = sealMcpMaterial(this.secrets(previous), { ...this.binding(previous), revision }, this.keys);
        const identity = server.repository_identity_revision === server.revision ? revision : server.repository_identity_revision;
        const restored = (await insertSnapshot<McpRow>(tx, "organization_extensions",
          [{ ...server, revision, secret_envelope: envelope, repository_identity_revision: identity, updated_at: new Date().toISOString() }])).rows[0]!;
        const children = async (column: string, table: string, patch: Record<string, unknown> = {}) => {
          const rows = (await tx.query<{ value: Record<string, unknown> }>(`SELECT value FROM organization_mcp_removed_members m,
            jsonb_array_elements(m.${column}) WHERE m.server_id=$1`, [id])).rows.map(r => ({ ...r.value, ...patch }));
          if (rows.length) await insertSnapshot(tx, table, rows);
        };
        await children("accounts", "organization_mcp_accounts");
        // A renewal that was under way when the server was removed never finished.
        await children("oauth", "organization_mcp_oauth", { refresh_claim: null, refresh_started_at: null });
        await children("account_grants", "organization_mcp_account_grants", { refresh_claim: null, refresh_started_at: null });
        await children("account_repositories", "organization_mcp_account_repositories");
        await children("member_off", "organization_mcp_member_off");
        await children("member_tool_rules", "organization_mcp_member_tool_rules");
        if (removed.required) await tx.query("INSERT INTO organization_mcp_required(extension_id) VALUES($1)", [id]);
        if (removed.exclusions.length) await insertSnapshot(tx, "organization_mcp_repository_exclusions", removed.exclusions as Record<string, unknown>[]);
        if (removed.inclusions.length) await insertSnapshot(tx, "organization_mcp_repository_inclusions", removed.inclusions as Record<string, unknown>[]);
        if (removed.new_repositories_off) await tx.query("INSERT INTO organization_mcp_new_repositories_off(extension_id) VALUES($1)", [id]);
        await tx.query("DELETE FROM organization_mcp_removed WHERE id=$1 AND org_id=$2", [id, organizationId]);
        return this.present(tx, restored, userId, role);
      });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      if (code === "23505" && "constraint" in (error as object) && String((error as { constraint?: unknown }).constraint ?? "").includes("name"))
        throw new HttpError(409, "mcp_name_conflict", "That owner and project already have an MCP server with this name");
      // A column added since the removal that needs a value it has no default for,
      // or a row it pointed at that is gone: restoring would invent data, so refuse.
      if (code === "23505" || code === "23502" || code === "23503" || code === "23514")
        throw new HttpError(409, "mcp_restore_unavailable", "This MCP server can no longer be restored");
      throw error;
    }
  }
  /** A saved row as the caller sees it, with their sign-in, accounts and choices. */
  private async present(tx: Tx, row: McpRow, userId: string, role: OrganizationRole): Promise<McpExtension> {
    const id = row.id;
    const extra = (await tx.query<Pick<McpRow, "created_by_name" | "last_check" | "logo">>(`SELECT ${AUTHOR_NAME}, ${lastCheckSql("$2")}, ${LOGO}
      FROM organization_extensions e WHERE e.id=$1`, [id, userId])).rows[0];
    row.created_by_name = extra?.created_by_name ?? null;
    row.last_check = extra?.last_check ?? null;
    row.logo = extra?.logo ?? null;
    row.connected = (await tx.query<{ connected: boolean }>(`SELECT EXISTS(SELECT 1 FROM organization_mcp_oauth g
      WHERE g.extension_id=$1 AND g.owner_user_id=$2 AND g.binding=$3 AND ${connected}) AS connected`, [id, userId, row.oauth_binding])).rows[0]!.connected;
    row.sign_in_reason = (await tx.query<{ sign_in_reason: McpSignInReason | null }>(`SELECT ${MCP_SIGN_IN_REASON} AS sign_in_reason
      FROM (SELECT $1::uuid AS id, $3::text AS oauth_binding) e`, [id, userId, row.oauth_binding])).rows[0]!.sign_in_reason;
    // As in list: a sign-in an older replica saved has no account yet.
    if ((await tx.query("SELECT 1 FROM organization_mcp_oauth WHERE extension_id=$1 AND owner_user_id=$2 AND account_id IS NULL", [id, userId])).rowCount)
      await defaultMcpAccount(tx, id, row.org_id, userId);
    return publicRow(row, userId, role, (await mcpAccounts(tx, userId, [id])).get(id) ?? [], (await mcpChoices(tx, userId, [id])).get(id) ?? noMcpChoices(),
      await mcpMemberToolRules(tx, userId, [id]));
  }
  async draft(organizationId: string, userId: string, raw: unknown): Promise<{ input: McpDraft; config: McpConfig; secrets: McpSecrets; binding: string }> {
    const parsed = McpDraftSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(422, "invalid_mcp_config", "Invalid MCP configuration");
    const input = parsed.data;
    return withSystemTx(this.pool, async tx => {
      const role = await this.member(tx, organizationId, userId);
      const row = input.extensionId ? await this.read(tx, organizationId, userId, input.extensionId) : undefined;
      if (row && row.revision !== input.expectedRevision) throw mcpConflict();
      const previous = row ? this.secrets(row) : {}, next = mergeMcpSecrets(input.config, input.secrets ?? {}, previous);
      const retainedBinding = row && sameOAuthIdentity({ config: row.config, secrets: previous }, next) ? row.oauth_binding : undefined;
      // Members can sign in to the shared definition. Redirecting its retained
      // credentials or changing its OAuth identity requires edit authority.
      if (row?.owner_user_id === null && !roleAtLeast(role, "admin") && !retainedBinding)
        throw new HttpError(403, "forbidden", "Requires admin role to change this shared server");
      const binding = input.oauthAttemptId ? await this.attemptBinding(tx, organizationId, userId, input.oauthAttemptId,
        { extensionId: row?.id, expectedRevision: input.expectedRevision, ...next, retainedBinding }) : retainedBinding ?? newOAuthBinding();
      return { input, ...next, binding };
    });
  }
  async resolve(organizationId: string, userId: string, repository: string, admittedWorkspace?: CloudMcpRepositoryTarget, transaction?: Tx,
    delivery: McpResolutionOptions = {}): Promise<RuntimeMcpServer[]> {
    return (await this.resolution(organizationId, userId, repository, admittedWorkspace, transaction, delivery)).servers;
  }
  async resolution(organizationId: string, userId: string, repository: string, admittedWorkspace?: CloudMcpRepositoryTarget, transaction?: Tx,
    delivery: McpResolutionOptions = {}): Promise<McpResolution> {
    if (!transaction) await this.requireMember(organizationId, userId);
    repository = McpRepositorySchema.parse(repository);
    // A cloud caller supplies its admitted workspace's immutable source ID.
    // Name-only legacy definitions remain available to Local, but cannot prove
    // cloud provenance; saving them with verified access records their identity.
    const read = async (tx: Tx) => {
      const role = await this.member(tx, organizationId, userId);
      const admitted = admittedWorkspace ?? await this.requireRepository(organizationId, userId, repository, tx);
      const repositoryId = admitted.repositoryId ? McpRepositoryIdSchema.parse(admitted.repositoryId) : null;
      if (admittedWorkspace && !repositoryId)
        throw new HttpError(409, "mcp_repository_identity_required", "Verify this workspace's original repository before loading its tools.");
      const rows = (await tx.query<McpRow>(`SELECT e.*,
          (e.owner_user_id IS NULL AND EXISTS(SELECT 1 FROM organization_mcp_member_off o WHERE o.extension_id=e.id AND o.user_id=$2)
            AND NOT ${mcpRequired("e.id")}) AS turned_off,
          (e.owner_user_id IS NULL AND ${mcpRequired("e.id")}) AS required,
          ${mcpExcludedIn("e.id", "$3", "$4")} AS excluded,
          (SELECT m.account_id FROM organization_mcp_account_repositories m WHERE m.extension_id=e.id AND m.owner_user_id=$2
            AND ${mcpRepositoryChoice("m", "$3", "$4")} ORDER BY m.repository=$3 DESC,m.created_at DESC LIMIT 1) AS chosen_account_id,
          (SELECT a.id FROM organization_mcp_accounts a WHERE a.extension_id=e.id AND a.owner_user_id=$2 AND a.is_default) AS default_account_id,
          (SELECT t.rules FROM organization_mcp_member_tool_rules t WHERE t.extension_id=e.id AND t.user_id=$2 AND e.owner_user_id IS NULL) AS member_tool_rules
        FROM organization_extensions e WHERE e.org_id=$1
        AND (e.owner_user_id IS NULL OR e.owner_user_id=$2) AND (e.repository IS NULL OR (e.repository_id=$4::bigint AND e.repository_identity_revision=e.revision)
          OR ($5::boolean AND e.repository_id IS NULL AND e.repository=$3))
        ORDER BY e.id LIMIT 129`, [organizationId, userId, repository, repositoryId, !admittedWorkspace])).rows;
      if (rows.length > 128) throw new HttpError(409, "mcp_limit", "Too many MCP configurations");
      // All scoped rows above already match the admitted identity. Normalize
      // only this selection view so renamed repositories retain override order.
      // A server the caller's choices leave out still takes its name, as a
      // disabled one does: turning off an override never brings back the
      // server it overrides. Both run claims names within each owner instead.
      const view = rows.map(row => ({ ...row, ownerUserId: row.owner_user_id, repository: row.repository === null ? null : repository }));
      const bothRun = this.bothRun && delivery.bothRun === true;
      const { entries: selected, offByCopy } = bothRun ? selectMcpEntriesByOwner(view, userId, repository, delivery.inventoryOnly)
        : { entries: selectMcpEntries(withoutCopiesOfRequired(view, userId, repository), userId, repository, delivery.inventoryOnly), offByCopy: new Set<string>() };
      const result: McpResolution = { servers: [], accounts: new Map(), omitted: [], labels: new Map(), mine: new Set(), editable: new Set() };
      // D21: the organization's copy is named by its owner.
      const organizationName = bothRun ? (await tx.query<{ name: string }>("SELECT name FROM organizations WHERE id=$1",
        [organizationId])).rows[0]?.name : undefined;
      const suffix = bothRun ? mcpOrganizationNameSuffix(organizationName) : MCP_ORGANIZATION_NAME_SUFFIX;
      const owners = new Map<string, "user" | "organization">();
      for (const row of selected) {
        if (delivery.inventoryOnly && row.config.enabled === false) {
          result.omitted.push({ id: row.id, name: row.config.name, reason: "turned_off" });
          continue;
        }
        // D57 needs no stored conversion: the own copy that is off is read
        // here, so nothing writes organization_extensions or the member's
        // choices, and switching the copy on or removing it lets both run.
        // D81: a required server ignores the caller's turn-off and own off copy; Used in still applies.
        const reason = row.turned_off || (offByCopy.has(row.id) && !row.required) ? "turned_off" : row.excluded ? "excluded" : undefined;
        if (reason && !delivery.startedWith?.has(row.id)) { result.omitted.push({ id: row.id, name: McpConfigSchema.parse(row.config).name, reason }); continue; }
        result.servers.push(this.runtime(row, delivery, delivery.inventoryOnly));
        owners.set(row.id, row.owner_user_id ? "user" : "organization");
        if (row.owner_user_id) result.mine.add(row.id);
        if (row.owner_user_id ? row.owner_user_id === userId : roleAtLeast(role, "admin")) result.editable.add(row.id);
        // D86: a turn records its Default too, so making another account the
        // Default applies from the next turn, like a repository's own choice.
        const account = row.chosen_account_id ?? row.default_account_id;
        if (account) result.accounts.set(row.id, account);
      }
      if (bothRun) {
        const names = mcpBothRunNames(result.servers.map(server => ({ id: server.id, name: server.name, owner: owners.get(server.id)! })), suffix);
        result.servers = result.servers.map(server => names.has(server.id) ? withMcpGeneratedName(server, names.get(server.id)!, suffix) : server);
        const owner = organizationName?.trim();
        for (const server of result.servers) {
          const configured = mcpConfiguredName(server);
          if (configured && owner) result.labels.set(server.id, `${configured} · ${owner}`.slice(0, 256));
        }
      }
      if (delivery.accountNames) result.servers = await withMcpAccountNames(tx, userId, result.servers, Object.fromEntries(result.accounts)) ?? result.servers;
      return result;
    };
    return transaction ? read(transaction) : withSystemTx(this.pool, read);
  }
  /** Same revision and visibility as the settings list. No grant refresh or Default account creation. */
  async inventoryChecks(tx: Tx, userId: string, selections: ReadonlyMap<string, string | null>) {
    // As in OAuth authorization, a legacy grant without an account belongs only to the Default.
    // A refresh in progress cannot establish that another sign-in is needed.
    const { rows } = await tx.query<Pick<McpRow, "id" | "last_check"> & { needs_auth: boolean }>(
      `SELECT e.id, ${lastCheckSql("$2")}, g.revision IS NULL OR NOT (
         ${connected} OR (g.refresh_claim IS NOT NULL AND
           (g.refresh_started_at IS NULL OR g.refresh_started_at >= statement_timestamp()-$4*interval '1 millisecond'))
       ) AS needs_auth
       FROM unnest($1::uuid[], $3::uuid[]) AS chosen(id,account_id)
       JOIN organization_extensions e ON e.id=chosen.id
       LEFT JOIN LATERAL (
         SELECT revision,refresh_claim,refresh_started_at,access_expires_at,refreshable FROM (
           SELECT revision,refresh_claim,refresh_started_at,access_expires_at,refreshable,account_id,0 AS priority
           FROM organization_mcp_oauth WHERE extension_id=e.id AND owner_user_id=$2 AND binding=e.oauth_binding
             AND (account_id=chosen.account_id OR (account_id IS NULL AND (chosen.account_id IS NULL OR EXISTS (
               SELECT 1 FROM organization_mcp_accounts a WHERE a.id=chosen.account_id AND a.is_default AND a.owner_user_id=$2 AND a.extension_id=e.id))))
           UNION ALL
           SELECT revision,refresh_claim,refresh_started_at,access_expires_at,refreshable,account_id,1 AS priority
           FROM organization_mcp_account_grants WHERE extension_id=e.id AND owner_user_id=$2 AND binding=e.oauth_binding AND account_id=chosen.account_id
         ) grants ORDER BY account_id IS NULL,priority LIMIT 1
       ) g ON true WHERE e.owner_user_id IS NULL OR e.owner_user_id=$2`,
    [[...selections.keys()], userId, [...selections.values()], MCP_REFRESH_CLAIM_MS]);
    return new Map(rows.map(row => [row.id, { check: lastCheckOf(row), needsAuth: row.needs_auth }]));
  }

  runtime(row: McpRow, delivery: McpRuntimeDelivery = {}, inventoryOnly = false): RuntimeMcpServer {
    const parsed = McpConfigSchema.parse(row.config);
    const config = inventoryOnly ? parsed : materializeMcp(parsed, this.secrets(row)), permissions = toolPermissionsOf(config);
    // U9: the caller's own rules travel beside the admin's; each delivery
    // boundary folds them in for a consumer that cannot apply both.
    const member = row.owner_user_id === null ? memberRulesOf(row.member_tool_rules) : undefined;
    const toolPermissions = { tool_permissions: permissions, ...(member ? { member_tool_permissions: member } : {}) };
    if (config.transport === "stdio") return { id: row.id, name: config.name, transport: "stdio", command: config.command,
      ...(config.args ? { args: config.args } : {}), ...(config.cwd ? { cwd: config.cwd } : {}),
      ...(config.env ? { env: config.env } : {}), ...(config.listen_url ? { listen_url: config.listen_url } : {}), ...toolPermissions };
    // Stored `disabled_tools` already lists Off and Ask tools; a desktop that
    // can prompt receives Ask through `tool_permissions` alone.
    const ask = new Set(Object.entries(permissions.tools ?? {}).filter(([, mode]) => mode === "ask").map(([tool]) => tool));
    const disabled = [...new Set([...config.disabled_tools ?? [], ...unpromptedOffTools(permissions)])]
      .filter(tool => !delivery.toolPermissions || !ask.has(tool));
    return { id: row.id, name: config.name, transport: config.transport, url: config.url, auth: config.auth ?? "none",
      ...(config.headers ? { headers: config.headers } : {}), ...(disabled.length ? { disabled_tools: disabled } : {}), ...toolPermissions };
  }
}
