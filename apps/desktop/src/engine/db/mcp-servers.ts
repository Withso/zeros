// This computer MCP servers (zeros.db v51). Local-only state: these rows carry
// no sync revision and are never exported to relay clients or cloud replicas.
// Secrets never enter the database; env and headers hold non-secret values and
// the vault marker only.

import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { openZerosDb } from "./index";
import { isSecretEnvName } from "../settings/env-names";
import { SECRET_VALUE_MARKER } from "../settings/store";
import { mcpReferenceOnlyNames } from "../agents/gateway/resource-headers";
import { isMcpCustomLogo } from "../../../shared/mcp-custom-logo";

export type McpTransport = "stdio" | "http" | "sse";
export type McpServerAuth = "none" | "oauth" | "header";
export type McpOAuthClientMode = "auto" | "metadata" | "dynamic" | "custom";
export type McpToolPermission = "off" | "ask" | "allow";
export type McpServerSource =
  | "added"
  | "imported:user"
  | "imported:repo-local"
  | "imported:workspace-local"
  /** Imported from another tool's configuration, by the tool's name. */
  | `imported:tool:${string}`
  | "plugin";
export type McpChatNoticeReason = "sign-in-expired" | "sign-in-needed" | "key-rejected" | "failed" | "removed" | "account-changed";

const permission = z.enum(["off", "ask", "allow"]);
const toolPermissionsSchema = z
  .object({
    defaults: z.object({ read: permission.optional(), write: permission.optional() }).strict().optional(),
    tools: z.record(z.string().min(1), permission).optional(),
  })
  .strict();
export type McpToolPermissions = z.infer<typeof toolPermissionsSchema>;

export interface McpServerRecord {
  id: string;
  name: string;
  transport: McpTransport;
  url: string | null;
  command: string | null;
  args: string[] | null;
  cwd: string | null;
  listenUrl: string | null;
  env: Record<string, string> | null;
  headers: Record<string, string> | null;
  auth: McpServerAuth;
  headerName: string | null;
  headerNames: string[] | null;
  oauthClientId: string | null;
  oauthScopes: string[] | null;
  oauthClientMode: McpOAuthClientMode | null;
  /** repos.id of a repository-only server; null for every repository on this computer. */
  repoId: string | null;
  logo: unknown;
  enabled: boolean;
  toolPermissions: McpToolPermissions;
  source: McpServerSource;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

type Editable = Omit<McpServerRecord, "id" | "version" | "createdAt" | "updatedAt" | "deletedAt">;
type Optional = Exclude<keyof Editable, "name" | "transport" | "source">;
/** `id` defaults to a new UUID; pass the old credential_id when importing so vault aliases keep resolving. */
export type McpServerInput = Pick<Editable, "name" | "transport" | "source"> &
  Partial<Pick<Editable, Optional>> & { id?: string };
export type McpServerPatch = Partial<Omit<Editable, "source">>;

export type McpStoreErrorCode =
  | "NOT_FOUND"
  | "NAME_TAKEN"
  | "STALE_VERSION"
  | "SECRET_VALUE"
  | "INVALID";

export class McpStoreError extends Error {
  constructor(
    readonly code: McpStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "McpStoreError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ServerRow {
  id: string;
  name: string;
  transport: McpTransport;
  url: string | null;
  command: string | null;
  args_json: string | null;
  cwd: string | null;
  listen_url: string | null;
  env_json: string | null;
  headers_json: string | null;
  auth: McpServerAuth;
  header_name: string | null;
  header_names_json: string | null;
  oauth_client_id: string | null;
  oauth_scopes_json: string | null;
  oauth_client_mode: McpOAuthClientMode | null;
  repo_id: string | null;
  logo_json: string | null;
  enabled: number;
  tool_permissions_json: string;
  source: McpServerSource;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function parseJson<T>(value: string | null): T | null {
  return value === null ? null : (JSON.parse(value) as T);
}

function json(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function toRecord(row: ServerRow): McpServerRecord {
  return {
    id: row.id,
    name: row.name,
    transport: row.transport,
    url: row.url,
    command: row.command,
    args: parseJson(row.args_json),
    cwd: row.cwd,
    listenUrl: row.listen_url,
    env: parseJson(row.env_json),
    headers: parseJson(row.headers_json),
    auth: row.auth,
    headerName: row.header_name,
    headerNames: parseJson(row.header_names_json),
    oauthClientId: row.oauth_client_id,
    oauthScopes: parseJson(row.oauth_scopes_json),
    oauthClientMode: row.oauth_client_mode,
    repoId: row.repo_id,
    logo: parseJson(row.logo_json),
    enabled: row.enabled === 1,
    toolPermissions: JSON.parse(row.tool_permissions_json) as McpToolPermissions,
    source: row.source,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

/** A value the vault must hold may only appear as the marker; errors name the key, never the value. */
export function assertNoMcpSecretValues(server: Pick<Editable, "env" | "headers" | "headerName" | "headerNames">): void {
  const sealed = new Set([...(server.headerNames ?? []), ...(server.headerName ? [server.headerName] : [])].map((n) => n.toLowerCase()));
  const check = (kind: string, values: Record<string, string> | null | undefined, sealedNames: Set<string>): void => {
    for (const [key, value] of Object.entries(values ?? {})) {
      if (typeof value !== "string") throw new McpStoreError("INVALID", `MCP ${kind} ${key} must be text`);
      if (value === SECRET_VALUE_MARKER) continue;
      if (sealedNames.has(key.toLowerCase())) throw new McpStoreError("SECRET_VALUE", `MCP ${kind} ${key} looks secret; its value belongs in the vault`);
      // Only references to variables (`Bearer ${GITHUB_TOKEN}`): no value to keep out of the database.
      if (isSecretEnvName(key) && !mcpReferenceOnlyNames(value))
        throw new McpStoreError("SECRET_VALUE", `MCP ${kind} ${key} looks secret; its value belongs in the vault`);
    }
  };
  check("env", server.env, new Set());
  check("header", server.headers, sealed);
}

function validate(server: Editable): void {
  if (!server.name.trim()) throw new McpStoreError("INVALID", "MCP server name is empty");
  if (server.transport === "stdio") {
    if (!server.command || server.url) throw new McpStoreError("INVALID", "A command server needs a command and no URL");
  } else if (!server.url || server.command) {
    throw new McpStoreError("INVALID", "A remote server needs a URL and no command");
  }
  if (!toolPermissionsSchema.safeParse(server.toolPermissions).success)
    throw new McpStoreError("INVALID", "MCP tool permissions are not Off, Ask or Allow");
  // A chosen logo (Cust-MCP-Add-flows #2) is `{ src }` holding a small PNG data URL, never SVG or an address.
  if (server.logo !== null && server.logo !== undefined && !isMcpCustomLogo((server.logo as { src?: unknown }).src))
    throw new McpStoreError("INVALID", "An MCP server logo must be a PNG up to 256 pixels square");
  assertNoMcpSecretValues(server);
}

function nameTaken(db: Database.Database, name: string, repoId: string | null, exceptId: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM mcp_servers
        WHERE deleted_at IS NULL AND lower(name) = lower(?) AND ifnull(repo_id, '') = ifnull(?, '') AND id <> ?`,
    )
    .get(name, repoId, exceptId);
}

function assertNameFree(db: Database.Database, name: string, repoId: string | null, exceptId: string): void {
  // Checked first for a clear error; the partial unique index is the backstop.
  if (nameTaken(db, name, repoId, exceptId))
    throw new McpStoreError("NAME_TAKEN", `An MCP server named ${name} already exists`);
}

function selectServer(db: Database.Database, id: string): ServerRow | undefined {
  return db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as ServerRow | undefined;
}

function columns(server: Editable): Record<string, unknown> {
  return {
    name: server.name.trim(),
    transport: server.transport,
    url: server.url ?? null,
    command: server.command ?? null,
    args_json: json(server.args),
    cwd: server.cwd ?? null,
    listen_url: server.listenUrl ?? null,
    env_json: json(server.env),
    headers_json: json(server.headers),
    auth: server.auth ?? "none",
    header_name: server.headerName ?? null,
    header_names_json: json(server.headerNames),
    oauth_client_id: server.oauthClientId ?? null,
    oauth_scopes_json: json(server.oauthScopes),
    oauth_client_mode: server.oauthClientMode ?? null,
    repo_id: server.repoId ?? null,
    logo_json: json(server.logo),
    enabled: server.enabled === false ? 0 : 1,
    tool_permissions_json: JSON.stringify(server.toolPermissions ?? {}),
    source: server.source,
  };
}

function editable(input: McpServerInput | McpServerRecord): Editable {
  return {
    name: input.name,
    transport: input.transport,
    source: input.source,
    url: input.url ?? null,
    command: input.command ?? null,
    args: input.args ?? null,
    cwd: input.cwd ?? null,
    listenUrl: input.listenUrl ?? null,
    env: input.env ?? null,
    headers: input.headers ?? null,
    auth: input.auth ?? "none",
    headerName: input.headerName ?? null,
    headerNames: input.headerNames ?? null,
    oauthClientId: input.oauthClientId ?? null,
    oauthScopes: input.oauthScopes ?? null,
    oauthClientMode: input.oauthClientMode ?? null,
    repoId: input.repoId ?? null,
    logo: input.logo ?? null,
    enabled: input.enabled ?? true,
    toolPermissions: input.toolPermissions ?? {},
  };
}

export interface ListMcpServersOptions {
  /** undefined: every row; null: This computer rows only; a repos.id: This computer rows plus that repository's. */
  repoId?: string | null;
  includeDeleted?: boolean;
  /** "created" keeps declaration order, which first-wins resolution depends on. Default "name". */
  order?: "name" | "created";
}

export function listMcpServers(options: ListMcpServersOptions = {}): McpServerRecord[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (!options.includeDeleted) where.push("deleted_at IS NULL");
  if (options.repoId === null) where.push("repo_id IS NULL");
  else if (options.repoId !== undefined) {
    where.push("(repo_id IS NULL OR repo_id = ?)");
    params.push(options.repoId);
  }
  const rows = openZerosDb()
    .prepare(
      `SELECT * FROM mcp_servers ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY ${options.order === "created" ? "created_at, rowid" : "lower(name), repo_id IS NOT NULL, created_at, rowid"}`,
    )
    .all(...params) as ServerRow[];
  return rows.map(toRecord);
}

export function getMcpServer(id: string, options: { includeDeleted?: boolean } = {}): McpServerRecord | null {
  const row = selectServer(openZerosDb(), id);
  if (!row || (row.deleted_at !== null && !options.includeDeleted)) return null;
  return toRecord(row);
}

export function insertMcpServer(input: McpServerInput): McpServerRecord {
  const id = input.id ?? randomUUID();
  if (!UUID_RE.test(id)) throw new McpStoreError("INVALID", "MCP server id must be a UUID");
  const server = editable(input);
  validate(server);
  const db = openZerosDb();
  return db.transaction(() => {
    assertNameFree(db, server.name.trim(), server.repoId, id);
    const values = { id, ...columns(server) };
    const keys = Object.keys(values);
    db.prepare(`INSERT INTO mcp_servers (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`).run(values);
    return toRecord(selectServer(db, id)!);
  })();
}

function liveRowAtVersion(db: Database.Database, id: string, expectedVersion: number | undefined): ServerRow {
  const row = selectServer(db, id);
  if (!row || row.deleted_at !== null) throw new McpStoreError("NOT_FOUND", "MCP server not found");
  if (expectedVersion !== undefined && row.version !== expectedVersion)
    throw new McpStoreError("STALE_VERSION", "MCP server changed since it was read");
  return row;
}

/** Replace the given fields when the row is still at `expectedVersion`. */
export function updateMcpServer(id: string, expectedVersion: number, patch: McpServerPatch): McpServerRecord {
  const db = openZerosDb();
  return db.transaction(() => {
    const current = toRecord(liveRowAtVersion(db, id, expectedVersion));
    const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const next = editable({ ...current, ...defined });
    validate(next);
    assertNameFree(db, next.name.trim(), next.repoId, id);
    const values = columns(next);
    const sets = Object.keys(values).map((k) => `${k} = @${k}`);
    db.prepare(
      `UPDATE mcp_servers SET ${sets.join(", ")}, version = version + 1, updated_at = datetime('now')
        WHERE id = @id AND version = @expected`,
    ).run({ ...values, id, expected: expectedVersion });
    return toRecord(selectServer(db, id)!);
  })();
}

/** Hide the server and free its name; accounts, repository choices and exclusions stay for Undo. */
export function softDeleteMcpServer(id: string, expectedVersion?: number): McpServerRecord {
  const db = openZerosDb();
  return db.transaction(() => {
    liveRowAtVersion(db, id, expectedVersion);
    db.prepare(
      `UPDATE mcp_servers SET deleted_at = datetime('now'), version = version + 1, updated_at = datetime('now') WHERE id = ?`,
    ).run(id);
    return toRecord(selectServer(db, id)!);
  })();
}

/** `name` when no other live server in the scope uses it, otherwise the first free `name-2`, `name-3`… (as the
 *  MCP import renames a clash). Case-insensitive, like the store's unique index. */
export function freeMcpServerName(name: string, repoId: string | null, exceptId = ""): string {
  const db = openZerosDb();
  const base = name.trim();
  if (!nameTaken(db, base, repoId, exceptId)) return base;
  let n = 2;
  while (nameTaken(db, `${base}-${n}`, repoId, exceptId)) n += 1;
  return `${base}-${n}`;
}

/** Undo a soft delete. When a live server took the name meanwhile, pass a new one. */
export function restoreMcpServer(id: string, options: { name?: string } = {}): McpServerRecord {
  const db = openZerosDb();
  return db.transaction(() => {
    const row = selectServer(db, id);
    if (!row || row.deleted_at === null) throw new McpStoreError("NOT_FOUND", "No removed MCP server to restore");
    const name = (options.name ?? row.name).trim();
    if (!name) throw new McpStoreError("INVALID", "MCP server name is empty");
    assertNameFree(db, name, row.repo_id, id);
    db.prepare(
      `UPDATE mcp_servers SET name = ?, deleted_at = NULL, version = version + 1, updated_at = datetime('now') WHERE id = ?`,
    ).run(name, id);
    return toRecord(selectServer(db, id)!);
  })();
}

/** Delete a removed server for good, with its accounts, repository choices and exclusions. Only while it is
 *  still the removal read at `deletedAt`: a server restored or removed again since is left alone. */
export function purgeRemovedMcpServer(id: string, deletedAt: string): boolean {
  return openZerosDb().prepare("DELETE FROM mcp_servers WHERE id = ? AND deleted_at = ?").run(id, deletedAt).changes > 0;
}

// ── Accounts ────────────────────────────────────────────────────────────────

export interface McpAccountRecord {
  id: string;
  serverId: string;
  label: string | null;
  identity: string | null;
  status: string;
  isDefault: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

interface AccountRow {
  id: string;
  server_id: string;
  label: string | null;
  identity: string | null;
  status: string;
  is_default: number;
  version: number;
  created_at: string;
  updated_at: string;
}

function toAccount(row: AccountRow): McpAccountRecord {
  return {
    id: row.id,
    serverId: row.server_id,
    label: row.label,
    identity: row.identity,
    status: row.status,
    isDefault: row.is_default === 1,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function selectAccount(db: Database.Database, id: string): AccountRow {
  const row = db.prepare("SELECT * FROM mcp_accounts WHERE id = ?").get(id) as AccountRow | undefined;
  if (!row) throw new McpStoreError("NOT_FOUND", "MCP account not found");
  return row;
}

function assertServerExists(db: Database.Database, serverId: string): void {
  if (!selectServer(db, serverId)) throw new McpStoreError("NOT_FOUND", "MCP server not found");
}

export function listMcpAccounts(serverId: string): McpAccountRecord[] {
  return (
    openZerosDb()
      .prepare("SELECT * FROM mcp_accounts WHERE server_id = ? ORDER BY created_at, rowid")
      .all(serverId) as AccountRow[]
  ).map(toAccount);
}

/** The server an account belongs to, or null when there is no such account. */
export function mcpAccountServerId(accountId: string): string | null {
  const row = openZerosDb().prepare("SELECT server_id FROM mcp_accounts WHERE id = ?").get(accountId) as { server_id: string } | undefined;
  return row?.server_id ?? null;
}

function makeDefault(db: Database.Database, account: AccountRow): void {
  // Clear first: the partial unique index allows one default at any moment.
  db.prepare(
    "UPDATE mcp_accounts SET is_default = 0, version = version + 1, updated_at = datetime('now') WHERE server_id = ? AND is_default = 1 AND id <> ?",
  ).run(account.server_id, account.id);
  db.prepare(
    "UPDATE mcp_accounts SET is_default = 1, version = version + 1, updated_at = datetime('now') WHERE id = ? AND is_default = 0",
  ).run(account.id);
}

/** A server's first account becomes its default. Tokens live in the vault under the account id. */
export function addMcpAccount(
  serverId: string,
  input: { id?: string; label?: string | null; identity?: string | null; status?: string; makeDefault?: boolean },
): McpAccountRecord {
  const id = input.id ?? randomUUID();
  if (!UUID_RE.test(id)) throw new McpStoreError("INVALID", "MCP account id must be a UUID");
  const db = openZerosDb();
  return db.transaction(() => {
    assertServerExists(db, serverId);
    const hasDefault = !!db.prepare("SELECT 1 FROM mcp_accounts WHERE server_id = ? AND is_default = 1").get(serverId);
    db.prepare(
      "INSERT INTO mcp_accounts (id, server_id, label, identity, status, is_default) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(id, serverId, input.label ?? null, input.identity ?? null, input.status ?? "unknown", hasDefault ? 0 : 1);
    if (hasDefault && input.makeDefault) makeDefault(db, selectAccount(db, id));
    return toAccount(selectAccount(db, id));
  })();
}

export function updateMcpAccount(
  accountId: string,
  patch: { label?: string | null; identity?: string | null; status?: string },
): McpAccountRecord {
  const db = openZerosDb();
  return db.transaction(() => {
    const row = selectAccount(db, accountId);
    db.prepare(
      "UPDATE mcp_accounts SET label = ?, identity = ?, status = ?, version = version + 1, updated_at = datetime('now') WHERE id = ?",
    ).run(
      patch.label !== undefined ? patch.label : row.label,
      patch.identity !== undefined ? patch.identity : row.identity,
      patch.status ?? row.status,
      accountId,
    );
    return toAccount(selectAccount(db, accountId));
  })();
}

export function setDefaultMcpAccount(accountId: string): McpAccountRecord {
  const db = openZerosDb();
  return db.transaction(() => {
    makeDefault(db, selectAccount(db, accountId));
    return toAccount(selectAccount(db, accountId));
  })();
}

/** Remove an account and its repository choices; the oldest remaining account becomes default if needed. */
export function removeMcpAccount(accountId: string): void {
  const db = openZerosDb();
  db.transaction(() => {
    const row = selectAccount(db, accountId);
    db.prepare("DELETE FROM mcp_accounts WHERE id = ?").run(accountId);
    if (row.is_default !== 1) return;
    const next = db
      .prepare("SELECT * FROM mcp_accounts WHERE server_id = ? ORDER BY created_at, rowid LIMIT 1")
      .get(row.server_id) as AccountRow | undefined;
    if (next) makeDefault(db, next);
  })();
}

// ── Account per repository ──────────────────────────────────────────────────

export interface McpAccountRepo {
  serverId: string;
  repoId: string;
  accountId: string;
}

/** Use this account for the repository, replacing any other account of the same server there. */
export function setMcpAccountForRepo(accountId: string, repoId: string): void {
  const db = openZerosDb();
  db.transaction(() => mapAccountToRepo(db, selectAccount(db, accountId), repoId))();
}

function mapAccountToRepo(db: Database.Database, account: AccountRow, repoId: string): void {
  // The (server_id, repo_id) key holds one account; taking a repository moves it off the server's other account.
  db.prepare(
    `INSERT INTO mcp_account_repos (server_id, repo_id, account_id) VALUES (?, ?, ?)
     ON CONFLICT(server_id, repo_id) DO UPDATE SET account_id = excluded.account_id, created_at = datetime('now')
     WHERE mcp_account_repos.account_id <> excluded.account_id`,
  ).run(account.server_id, repoId, account.id);
}

/** The repository goes back to the server's default account. */
export function clearMcpAccountForRepo(serverId: string, repoId: string): void {
  openZerosDb().prepare("DELETE FROM mcp_account_repos WHERE server_id = ? AND repo_id = ?").run(serverId, repoId);
}

/** "Use for repositories…": exactly these repositories use this account, taking them from the server's other accounts. */
export function setMcpAccountRepos(accountId: string, repoIds: readonly string[]): void {
  const db = openZerosDb();
  db.transaction(() => {
    const account = selectAccount(db, accountId);
    const wanted = new Set(repoIds);
    const current = db
      .prepare("SELECT repo_id FROM mcp_account_repos WHERE account_id = ?")
      .all(accountId) as { repo_id: string }[];
    const remove = db.prepare("DELETE FROM mcp_account_repos WHERE server_id = ? AND repo_id = ? AND account_id = ?");
    for (const { repo_id } of current) if (!wanted.has(repo_id)) remove.run(account.server_id, repo_id, accountId);
    for (const repoId of wanted) mapAccountToRepo(db, account, repoId);
  })();
}

export function listMcpAccountRepos(serverId: string): McpAccountRepo[] {
  return (
    openZerosDb()
      .prepare("SELECT server_id, repo_id, account_id FROM mcp_account_repos WHERE server_id = ? ORDER BY repo_id")
      .all(serverId) as { server_id: string; repo_id: string; account_id: string }[]
  ).map((row) => ({ serverId: row.server_id, repoId: row.repo_id, accountId: row.account_id }));
}

/** The account a chat in this repository uses: its own choice, otherwise the default. */
export function mcpAccountForRepo(serverId: string, repoId: string): McpAccountRecord | null {
  const row = openZerosDb()
    .prepare(
      `SELECT a.* FROM mcp_accounts a
        LEFT JOIN mcp_account_repos r ON r.account_id = a.id AND r.server_id = a.server_id AND r.repo_id = ?
        WHERE a.server_id = ? AND (r.repo_id IS NOT NULL OR a.is_default = 1)
        ORDER BY r.repo_id IS NULL LIMIT 1`,
    )
    .get(repoId, serverId) as AccountRow | undefined;
  return row ? toAccount(row) : null;
}

// ── Moved repositories ──────────────────────────────────────────────────────

export interface McpRepositoryMove {
  /** Live servers whose name the new id already used: removed as softDeleteMcpServer does and kept removed under the
   *  new id, so none is left on an id no folder reads. `mcp.restoreServer` can bring one back there under another name. */
  removed: Array<{ id: string; name: string }>;
}

/** A repository folder that moved: its repository-only servers, account choices and Used in choices follow its new
 *  id. Runs inside the caller's transaction (the settings adoption). The new id's own server keeps a clashing name,
 *  and the moved one is removed (see McpRepositoryMove); a choice the new id already has wins, and the old id's
 *  choice for that server is dropped: another checkout at the old path gets the old id and must not inherit it. */
export function moveMcpRepository(fromRepoId: string, toRepoId: string): McpRepositoryMove {
  if (fromRepoId === toRepoId) return { removed: [] };
  const db = openZerosDb();
  return db.transaction(() => {
    const removed = db
      .prepare(
        `SELECT id, name FROM mcp_servers
         WHERE repo_id = ? AND deleted_at IS NULL AND EXISTS (
           SELECT 1 FROM mcp_servers other
           WHERE other.repo_id = ? AND other.deleted_at IS NULL AND lower(other.name) = lower(mcp_servers.name))
         ORDER BY created_at, id`,
      )
      .all(fromRepoId, toRepoId) as Array<{ id: string; name: string }>;
    const softDelete = db.prepare(
      `UPDATE mcp_servers SET deleted_at = datetime('now'), version = version + 1, updated_at = datetime('now') WHERE id = ?`,
    );
    for (const row of removed) softDelete.run(row.id);
    // A new version, so a save read before the move fails its version check instead of writing the old id back.
    db.prepare("UPDATE mcp_servers SET repo_id = ?, version = version + 1, updated_at = datetime('now') WHERE repo_id = ?").run(
      toRepoId,
      fromRepoId,
    );
    db.prepare("UPDATE OR IGNORE mcp_account_repos SET repo_id = ? WHERE repo_id = ?").run(toRepoId, fromRepoId);
    db.prepare("DELETE FROM mcp_account_repos WHERE repo_id = ?").run(fromRepoId);
    db.prepare("UPDATE OR IGNORE mcp_server_repo_exclusions SET repo_id = ? WHERE repo_id = ?").run(toRepoId, fromRepoId);
    db.prepare("DELETE FROM mcp_server_repo_exclusions WHERE repo_id = ?").run(fromRepoId);
    db.prepare("UPDATE OR IGNORE mcp_server_repo_inclusions SET repo_id = ? WHERE repo_id = ?").run(toRepoId, fromRepoId);
    db.prepare("DELETE FROM mcp_server_repo_inclusions WHERE repo_id = ?").run(fromRepoId);
    return { removed };
  })();
}

// ── Used in ─────────────────────────────────────────────────────────────────

/** Used in: false turns the server off for that repository only. While new repositories are off, true also names
 *  the repository, which keeps it on there; false stops naming it, so turning new repositories on leaves it off. */
export function setMcpServerUsedInRepo(serverId: string, repoId: string, used: boolean): void {
  const db = openZerosDb();
  db.transaction(() => {
    assertServerExists(db, serverId);
    if (used) {
      db.prepare("DELETE FROM mcp_server_repo_exclusions WHERE server_id = ? AND repo_id = ?").run(serverId, repoId);
      if (db.prepare("SELECT 1 FROM mcp_server_new_repos_off WHERE server_id = ?").get(serverId))
        db.prepare("INSERT INTO mcp_server_repo_inclusions (server_id, repo_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(serverId, repoId);
    } else {
      db.prepare("DELETE FROM mcp_server_repo_inclusions WHERE server_id = ? AND repo_id = ?").run(serverId, repoId);
      db.prepare("INSERT INTO mcp_server_repo_exclusions (server_id, repo_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(
        serverId,
        repoId,
      );
    }
  })();
}

/** Used in's New repositories. Off keeps the server in `usedRepoIds` (those Customize shows as used, unless
 *  excluded) and out of every repository added later; on again clears those names, so every repository but the
 *  excluded ones uses it. Turning it off while already off changes nothing. */
export function setMcpServerNewReposUsed(serverId: string, used: boolean, usedRepoIds: readonly string[] = []): void {
  const db = openZerosDb();
  db.transaction(() => {
    assertServerExists(db, serverId);
    if (used) {
      db.prepare("DELETE FROM mcp_server_new_repos_off WHERE server_id = ?").run(serverId);
      db.prepare("DELETE FROM mcp_server_repo_inclusions WHERE server_id = ?").run(serverId);
      return;
    }
    if (!db.prepare("INSERT INTO mcp_server_new_repos_off (server_id) VALUES (?) ON CONFLICT DO NOTHING").run(serverId).changes) return;
    const name = db.prepare(
      `INSERT INTO mcp_server_repo_inclusions (server_id, repo_id) SELECT ?, ? WHERE NOT EXISTS (
         SELECT 1 FROM mcp_server_repo_exclusions WHERE server_id = ? AND repo_id = ?) ON CONFLICT DO NOTHING`,
    );
    for (const repoId of new Set(usedRepoIds)) name.run(serverId, repoId, serverId, repoId);
  })();
}

/** Servers whose New repositories is off. */
export function mcpServerIdsWithNewReposOff(): string[] {
  return (
    openZerosDb().prepare("SELECT server_id FROM mcp_server_new_repos_off ORDER BY server_id").all() as { server_id: string }[]
  ).map((row) => row.server_id);
}

/** Servers Used in leaves out of a repository: excluded there, or New repositories is off and nothing names it. */
export function mcpServerIdsOffInRepo(repoId: string): string[] {
  return (
    openZerosDb()
      .prepare(
        `SELECT server_id FROM mcp_server_repo_exclusions WHERE repo_id = ?
         UNION SELECT n.server_id FROM mcp_server_new_repos_off n WHERE NOT EXISTS (
           SELECT 1 FROM mcp_server_repo_inclusions i WHERE i.server_id = n.server_id AND i.repo_id = ?)
         ORDER BY server_id`,
      )
      .all(repoId, repoId) as { server_id: string }[]
  ).map((row) => row.server_id);
}

export function listMcpServerExclusions(serverId: string): string[] {
  return (
    openZerosDb()
      .prepare("SELECT repo_id FROM mcp_server_repo_exclusions WHERE server_id = ? ORDER BY repo_id")
      .all(serverId) as { repo_id: string }[]
  ).map((row) => row.repo_id);
}

export function mcpServerIdsExcludedInRepo(repoId: string): string[] {
  return (
    openZerosDb()
      .prepare("SELECT server_id FROM mcp_server_repo_exclusions WHERE repo_id = ? ORDER BY server_id")
      .all(repoId) as { server_id: string }[]
  ).map((row) => row.server_id);
}

// ── Last connection checks (v55) ────────────────────────────────────────────

export type McpCheckStage = "validation" | "transport" | "initialize" | "tools";
/** A server's last connection check as Customize lists it; the tool names stay in memory. */
export interface McpServerCheck {
  status: "connected" | "needs-auth" | "failed";
  toolCount?: number;
  failedStage?: McpCheckStage;
  /** UTC, as zeros.db keeps it. */
  checkedAt: string;
}

type ConnectionFields = Pick<McpServerRecord, "transport" | "url" | "headers" | "auth" | "headerName" | "headerNames" | "oauthClientId" | "oauthScopes" | "oauthClientMode">;

function sortedKeys(value: Record<string, string> | null | undefined): [string, string][] | null {
  return value ? Object.entries(value).sort(([a], [b]) => a.localeCompare(b)) : null;
}

/** What a connection check depends on: the address and how the server signs in. */
export function mcpServerConnection(server: ConnectionFields): string {
  return JSON.stringify([
    server.transport, server.url, server.auth, sortedKeys(server.headers), server.headerName ?? null,
    server.headerNames ?? null, server.oauthClientId ?? null, server.oauthScopes ?? null, server.oauthClientMode ?? null,
  ]);
}

export function recordMcpServerCheck(serverId: string, connection: string, check: Omit<McpServerCheck, "checkedAt">): void {
  openZerosDb()
    .prepare(
      `INSERT INTO mcp_server_checks (server_id, connection, status, tool_count, failed_stage, checked_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(server_id) DO UPDATE SET connection = excluded.connection, status = excluded.status,
         tool_count = excluded.tool_count, failed_stage = excluded.failed_stage, checked_at = excluded.checked_at`,
    )
    .run(serverId, connection, check.status, check.toolCount ?? null, check.failedStage ?? null);
}

export function clearMcpServerCheck(serverId: string): void {
  openZerosDb().prepare("DELETE FROM mcp_server_checks WHERE server_id = ?").run(serverId);
}

/** Each server's last check, only while it still has the connection that was checked. */
export function mcpServerChecks(servers: readonly McpServerRecord[]): Map<string, McpServerCheck> {
  const checks = new Map<string, McpServerCheck>();
  if (!servers.length) return checks;
  const rows = openZerosDb()
    .prepare(
      `SELECT server_id, connection, status, tool_count, failed_stage, checked_at FROM mcp_server_checks
        WHERE server_id IN (${servers.map(() => "?").join(", ")})`,
    )
    .all(...servers.map((server) => server.id)) as {
    server_id: string;
    connection: string;
    status: McpServerCheck["status"];
    tool_count: number | null;
    failed_stage: McpCheckStage | null;
    checked_at: string;
  }[];
  const byId = new Map(servers.map((server) => [server.id, server]));
  for (const row of rows) {
    const server = byId.get(row.server_id);
    if (!server || row.connection !== mcpServerConnection(server)) continue;
    checks.set(row.server_id, {
      status: row.status,
      ...(row.tool_count !== null ? { toolCount: row.tool_count } : {}),
      ...(row.failed_stage !== null ? { failedStage: row.failed_stage } : {}),
      checkedAt: row.checked_at,
    });
  }
  return checks;
}

// ── Chat notices ────────────────────────────────────────────────────────────

export interface McpChatNotice {
  chatId: string;
  serverKey: string;
  reason: McpChatNoticeReason;
  payload: unknown;
  createdAt: string;
}

/** True only the first time for this (chat, server), whatever the reason: at most one toast per server per
 *  chat (B17), never again in that chat. */
export function recordMcpChatNotice(notice: {
  chatId: string;
  serverKey: string;
  reason: McpChatNoticeReason;
  payload?: unknown;
}): boolean {
  const { changes } = openZerosDb()
    .prepare(
      `INSERT INTO mcp_chat_notices (chat_id, server_key, reason, payload_json)
       SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM mcp_chat_notices WHERE chat_id = ? AND server_key = ?)
       ON CONFLICT(chat_id, server_key, reason) DO NOTHING`,
    )
    .run(notice.chatId, notice.serverKey, notice.reason, json(notice.payload), notice.chatId, notice.serverKey);
  return changes > 0;
}

export function listPendingMcpChatNotices(chatId: string): McpChatNotice[] {
  return (
    openZerosDb()
      .prepare(
        `SELECT chat_id, server_key, reason, payload_json, created_at FROM mcp_chat_notices
          WHERE chat_id = ? AND state = 'pending' ORDER BY created_at, server_key, reason`,
      )
      .all(chatId) as {
      chat_id: string;
      server_key: string;
      reason: McpChatNoticeReason;
      payload_json: string | null;
      created_at: string;
    }[]
  ).map((row) => ({
    chatId: row.chat_id,
    serverKey: row.server_key,
    reason: row.reason,
    payload: parseJson(row.payload_json),
    createdAt: row.created_at,
  }));
}

/** Mark notices shown; without `keys`, every pending notice of the chat. Returns how many changed. */
export function ackMcpChatNotices(
  chatId: string,
  keys?: readonly { serverKey: string; reason: McpChatNoticeReason }[],
): number {
  const db = openZerosDb();
  if (!keys)
    return db
      .prepare("UPDATE mcp_chat_notices SET state = 'shown', shown_at = datetime('now') WHERE chat_id = ? AND state = 'pending'")
      .run(chatId).changes;
  const ack = db.prepare(
    "UPDATE mcp_chat_notices SET state = 'shown', shown_at = datetime('now') WHERE chat_id = ? AND server_key = ? AND reason = ? AND state = 'pending'",
  );
  return db.transaction(() => keys.reduce((count, key) => count + ack.run(chatId, key.serverKey, key.reason).changes, 0))();
}

/** Joins the transaction that deletes the chat. */
export function deleteMcpChatNotices(chatId: string): void {
  openZerosDb().prepare("DELETE FROM mcp_chat_notices WHERE chat_id = ?").run(chatId);
}
