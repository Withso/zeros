import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { openZerosDb } from "../db/database";
import { projectIdForRoot } from "../db/projects";
import {
  addMcpAccount,
  clearMcpAccountForRepo,
  clearMcpServerCheck,
  getMcpServer,
  insertMcpServer,
  listMcpAccountRepos,
  listMcpAccounts,
  mcpAccountServerId,
  listMcpServers,
  mcpServerIdsOffInRepo,
  mcpServerIdsWithNewReposOff,
  mcpServerChecks,
  mcpServerConnection,
  recordMcpServerCheck,
  setMcpServerNewReposUsed,
  McpStoreError,
  purgeRemovedMcpServer,
  removeMcpAccount,
  restoreMcpServer,
  setDefaultMcpAccount,
  setMcpAccountForRepo,
  setMcpServerUsedInRepo,
  softDeleteMcpServer,
  updateMcpAccount,
  updateMcpServer,
  type McpAccountRecord,
  type McpServerCheck,
  type McpServerPatch,
  type McpServerRecord,
  type McpToolPermissions,
} from "../db/mcp-servers";
import { mcpAccountKey } from "../agents/gateway/credential-key";
import type { BackendCredentials, OAuthVault } from "../agents/gateway/oauth-provider";
import type { McpProbeResult } from "../agents/gateway/probe";
import type { GatewayAccountSignIn } from "../agents/gateway/server";
import type { VaultSnapshot } from "../agents/gateway/vault-persist";
import { gatewayToolPermissionsFromCloud, needsToolPermissions } from "../agents/gateway/tool-permissions";
import { MCP_SECRET_SENTINEL, mcpStoredServerSettings } from "../agents/mcp-registry";
import { GitError } from "../git/errors";
import {
  MCP_SERVER_CHANGED_MESSAGE,
  MCP_SERVER_NAME_TAKEN_MESSAGE,
  MCP_SETTINGS_FILE_MOVED_MESSAGE,
  MCP_SETTINGS_LOCK,
  mcpDeleteInputSchema,
  opMcpDeleteServer,
  opMcpSaveServer,
  sameSavedValue,
  sealMcpCredentials,
  type McpGatewaySecretChanges,
  type McpSaveInput,
  type McpSettingsCommit,
  type McpSettingsSerialize,
  type McpSettingsWrite,
} from "./mcp-configuration";
import { mcpLocalStoreActive, mcpLocalStoreEnabled } from "./mcp-local-store";
import { opSettingsRead, type SettingsReadOpResult } from "./ops";
import { personalRepoRoot } from "./personal-repo";
import { mcpServerSchema, type McpSettingsServer, type RawSettingsDoc } from "./schema";
import { mcpMacOnlyCommand, type McpMacOnlyCommand } from "../../../shared/mcp-mac-only-command";
import { isMcpCustomLogo, MCP_CUSTOM_LOGO_MAX_CHARS, mcpCustomLogoOf } from "../../../shared/mcp-custom-logo";

/** Undo keeps a removed server restorable for this long, with its vault entry; after it, purgeExpiredMcpServers deletes both. */
export const MCP_RESTORE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SERVERS_PER_SCOPE = 128;

export interface McpLocalStoreDeps {
  vault: () => OAuthVault;
  /** Acknowledged durable write of a whole vault snapshot. */
  persist?: (snapshot: VaultSnapshot) => Promise<void>;
  /** Hold background vault persists while a staged snapshot is in flight; returns the release. */
  holdVaultPersist?: () => () => void;
  /** After a committed store write: reload the registry and gateways as a settings-file change does.
   *  `credentials` is true when the vault changed or the server signs in through the gateway. */
  afterWrite?: (change: { credentials: boolean }) => void;
  /** The signed-in account's Zeros servers, reached over the private host pipe (move to Zeros). */
  cloud?: McpCloudUpload;
}

/** Secret values a move uploads, by the names the definition marks as secret. */
export interface McpCloudSecrets {
  env?: Record<string, string>;
  headers?: Record<string, string>;
  oauthClientSecret?: string;
}

export interface McpCloudUpload {
  /** Creates a Myself server (owner user, no repository) with this id; answers its id and revision. */
  save(input: { organizationId: string; serverId: string; config: Record<string, unknown>; secrets: McpCloudSecrets }): Promise<{ id: string; revision: number }>;
  remove(input: { organizationId: string; serverId: string; expectedRevision: number }): Promise<void>;
}

export interface McpSettingsWriters {
  commit?: McpSettingsCommit;
  serialize?: McpSettingsSerialize;
  store?: McpLocalStoreDeps;
}

type DeleteInput = z.infer<typeof mcpDeleteInputSchema>;
/** `savedId`: the credential_id the saved server reads back with. It differs from the one the editor sent when a
 *  legacy row keeps its id or a minted id was already taken; the editor finds and edits the server by it.
 *  `mcpServersAddedAt`: as withStoredMcpServers reads it, when the layer lives in zeros.db. */
export type McpStoredSaveResult = McpSettingsWrite & { savedId?: string } & Partial<StoredLayerFacts>;
export type McpStoredDeleteResult = McpSettingsWrite & { removedId?: string };

interface StoreScope {
  layer: "user" | "repo-local";
  repoRoot?: string;
  repoId: string | null;
}

interface StoredOutcome<T> {
  result: T;
  credentials: boolean;
}

/** The id the registry reads a folder's repository servers by: a worktree's are its main checkout's. */
function storedRepoId(repoRoot: string): string {
  return projectIdForRoot(personalRepoRoot(repoRoot));
}

function scopeOf(input: { layer: "user" | "repo-local"; repoRoot?: string }): StoreScope {
  if (input.layer === "user") return { layer: "user", repoId: null };
  if (!input.repoRoot) throw new Error("Choose a project before saving.");
  return { layer: "repo-local", repoRoot: input.repoRoot, repoId: storedRepoId(input.repoRoot) };
}

function scopeRows(repoId: string | null): McpServerRecord[] {
  return listMcpServers({ repoId, order: "created" }).filter((row) => row.repoId === repoId);
}

function defaultAccount(serverId: string): McpAccountRecord | null {
  return listMcpAccounts(serverId).find((account) => account.isDefault) ?? null;
}

/** A command server with no account whose env still names legacy Keychain values: the editor moves those values
 *  into the vault on its first save, and it decides that by the entry having no credential_id. */
function legacyKeychainRow(row: McpServerRecord): boolean {
  return row.transport === "stdio" && Object.values(row.env ?? {}).includes(MCP_SECRET_SENTINEL);
}

/** The `[[mcp.servers]]` entry Customize shows and edits for a stored row. Every row carries its id as
 *  credential_id, so the editor saves under the stable id instead of minting one, except a legacy Keychain row
 *  without an account (see legacyKeychainRow): its save reports the id it kept as `savedId`. */
function settingsEntry(row: McpServerRecord): Record<string, unknown> {
  const hasAccount = defaultAccount(row.id) !== null;
  return mcpStoredServerSettings(row, hasAccount || !legacyKeychainRow(row));
}

function tooMany(): Error {
  return new Error(`Use up to ${MAX_SERVERS_PER_SCOPE} MCP servers per project.`);
}

function changed(): GitError {
  return new GitError({ code: "MCP_SERVER_CHANGED", message: MCP_SERVER_CHANGED_MESSAGE });
}

function nameTaken(): GitError {
  return new GitError({ code: "MCP_SERVER_NAME_TAKEN", message: MCP_SERVER_NAME_TAKEN_MESSAGE });
}

/** Store errors in the words the TOML path uses, so Customize shows the same messages. Names, never values. */
function storeError(error: unknown): unknown {
  if (!(error instanceof McpStoreError)) return error;
  if (error.code === "STALE_VERSION" || error.code === "NOT_FOUND") return changed();
  if (error.code === "NAME_TAKEN") return nameTaken();
  return new Error(error.message);
}

/** The row `previous` was read from, by the same identity TOML uses; it must still read exactly as the editor saw it. */
function matchPrevious(rows: readonly McpServerRecord[], previous: Record<string, unknown>): McpServerRecord {
  const id = typeof previous.credential_id === "string" ? previous.credential_id : undefined;
  const row = id ? rows.find((entry) => entry.id === id) : rows.find((entry) => entry.name === previous.name);
  if (!row) throw changed();
  // A caller that never read `tool_permissions` (an import, an older editor) compares the rest.
  const saved = settingsEntry(row);
  if (!("tool_permissions" in previous)) delete saved.tool_permissions;
  if (!sameSavedValue(saved, previous)) throw changed();
  return row;
}

/** The editable columns a settings entry maps to. Tool choices other than Off, the logo and the
 *  repository survive an edit; a command server keeps its tool choices as they were. */
function rowFields(server: McpSettingsServer, existing: McpServerRecord | null, edited?: McpSaveInput["toolPermissions"]): McpServerPatch {
  const remote = server.transport !== "stdio" ? server : null;
  let toolPermissions: McpToolPermissions = existing?.toolPermissions ?? {};
  if (edited) toolPermissions = gatewayToolPermissionsFromCloud(edited) ?? {};
  else if (remote) {
    const tools = Object.fromEntries(Object.entries(toolPermissions.tools ?? {}).filter(([, value]) => value !== "off"));
    for (const tool of remote.disabled_tools ?? []) tools[tool] = "off";
    toolPermissions = {
      ...(toolPermissions.defaults ? { defaults: toolPermissions.defaults } : {}),
      ...(Object.keys(tools).length ? { tools } : {}),
    };
  }
  return {
    name: server.name,
    transport: server.transport,
    url: remote?.url ?? null,
    command: server.transport === "stdio" ? server.command : null,
    args: server.transport === "stdio" ? (server.args ?? null) : null,
    cwd: server.transport === "stdio" ? (server.cwd ?? null) : null,
    listenUrl: server.transport === "stdio" ? (server.listen_url ?? null) : null,
    env: server.env ?? null,
    headers: remote?.headers ?? null,
    auth: remote?.auth ?? "none",
    headerName: remote?.header_name ?? null,
    headerNames: remote?.header_names ?? null,
    oauthClientId: remote?.oauth_client_id ?? null,
    oauthScopes: remote?.oauth_scopes ?? null,
    oauthClientMode: remote?.oauth_client_mode ?? null,
    enabled: server.enabled !== false,
    toolPermissions,
  };
}

/** The layer as Customize reads it, with its servers from the store. The rest of the file is unchanged. */
/** zeros.db keeps UTC as `YYYY-MM-DD HH:MM:SS`; the wire carries ISO 8601. */
function isoFromStore(at: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ? `${at.replace(" ", "T")}Z` : at;
}

/** What a stored layer's read carries beside its doc, by lowercase name (unique per layer). */
interface StoredLayerFacts {
  mcpServersAddedAt: Record<string, string>;
  mcpServersImportedFrom: Record<string, string>;
  /** Each server's last connection check, while it has the address and sign-in that were checked. */
  mcpServersLastCheck: Record<string, McpServerCheck>;
  /** The logo chosen for a server (Cust-MCP-Add-flows #2), a small PNG data URL; servers without one are left out. */
  mcpServersLogo: Record<string, string>;
}

/** A stored layer as settings.read shows it: its servers in the doc, and when each was added (the drawer's Source
 *  line), by lowercase name, which is unique per layer. Kept beside the doc so the editor never saves it back. */
function storedLayer(doc: RawSettingsDoc, repoId: string | null): { doc: RawSettingsDoc } & StoredLayerFacts {
  const mcp = doc.mcp && typeof doc.mcp === "object" && !Array.isArray(doc.mcp) ? (doc.mcp as Record<string, unknown>) : {};
  const rows = scopeRows(repoId);
  const checks = mcpServerChecks(rows);
  return {
    doc: { ...doc, mcp: { ...mcp, servers: rows.map(settingsEntry) } },
    mcpServersAddedAt: Object.fromEntries(rows.map((row) => [row.name.toLowerCase(), isoFromStore(row.createdAt)])),
    // The tool each imported server came from; a settings.toml move was the person's own, so it isn't named.
    mcpServersImportedFrom: Object.fromEntries(rows.flatMap((row) => row.source.startsWith(IMPORTED_TOOL)
      ? [[row.name.toLowerCase(), row.source.slice(IMPORTED_TOOL.length)]] : [])),
    mcpServersLastCheck: Object.fromEntries(rows.flatMap((row) => {
      const check = checks.get(row.id);
      return check ? [[row.name.toLowerCase(), { ...check, checkedAt: isoFromStore(check.checkedAt) }]] : [];
    })),
    mcpServersLogo: Object.fromEntries(rows.flatMap((row) => {
      const logo = mcpCustomLogoOf(row.logo);
      return logo ? [[row.name.toLowerCase(), logo]] : [];
    })),
  };
}
const IMPORTED_TOOL = "imported:tool:";

/** Marked as settings.read marks it, so a write's result primes the same read: Customize offers Undo and moving
 *  to Zeros by it. */
function storedLayerResult(scope: StoreScope): McpSettingsWrite & StoredLayerFacts & { mcpServersInLocalStore: true } {
  const read = opSettingsRead(scope.layer, scope.repoRoot);
  return { layer: scope.layer, path: read.path, ...storedLayer(read.doc, scope.repoId), warnings: [], mcpServersInLocalStore: true };
}

/** The layers whose This computer servers live in zeros.db once the store is active. */
function isStoredLayer(layer: string, repoRoot: string | undefined): boolean {
  return (layer === "user" || (layer === "repo-local" && !!repoRoot)) && mcpLocalStoreActive();
}

/** settings.read for the user and repository layers: with the store active their servers come from zeros.db,
 *  as the registry reads them, and `mcpServersInLocalStore` marks the layer's file as no longer the source for its
 *  MCP servers. The read carries no raw `text`: the layer lives in zeros.db, and its `path` names it there.
 *  Otherwise the read is returned untouched. */
export function withStoredMcpServers(result: SettingsReadOpResult, repoRoot: string | undefined): SettingsReadOpResult & { mcpServersInLocalStore?: true } & Partial<StoredLayerFacts> {
  if (!isStoredLayer(result.layer, repoRoot)) return result;
  return {
    ...result,
    ...storedLayer(result.doc, result.layer === "user" ? null : storedRepoId(repoRoot!)),
    mcpServersInLocalStore: true,
  };
}

function mcpServersOf(doc: unknown): unknown {
  if (!doc || typeof doc !== "object") return undefined;
  const mcp = (doc as { mcp?: unknown }).mcp;
  return mcp && typeof mcp === "object" && !Array.isArray(mcp) ? (mcp as { servers?: unknown }).servers : undefined;
}

function movedError(): GitError {
  return new GitError({ code: "MCP_SETTINGS_MOVING", message: MCP_SETTINGS_FILE_MOVED_MESSAGE });
}

/** settings.writeRaw with the store active: the file's MCP servers are no longer read, so a raw save that changes
 *  them would go nowhere. It may carry them through unchanged; any change is refused with the typed error. */
export function assertRawMcpServersUnchanged(layer: string, repoRoot: string | undefined, next: unknown): void {
  if (!isStoredLayer(layer, repoRoot)) return;
  const current = opSettingsRead(layer as "user" | "repo-local", repoRoot);
  if (!sameSavedValue(mcpServersOf(current.doc), mcpServersOf(next))) throw movedError();
}

/** settings.write with the store active: a patch may not set the user or repository layer's MCP servers. */
export function assertPatchLeavesMcpServers(layer: string, repoRoot: string | undefined, patch: unknown): void {
  const touches = !!patch && typeof patch === "object" && Object.hasOwn(patch, "mcp")
    && ((patch as { mcp: unknown }).mcp === null || mcpServersOf(patch) !== undefined);
  if (touches && isStoredLayer(layer, repoRoot)) throw movedError();
}

/** Stages each key's next vault entry durably, runs `write`, then publishes the entries. `next(key)` returns the entry
 *  a key gets, or undefined to delete it. Each key fences OAuth refresh on its account while it is staged. */
async function stageEntries<T>(store: McpLocalStoreDeps, keys: readonly string[], next: (key: string, saved: BackendCredentials | undefined) => BackendCredentials | undefined,
  write: () => T): Promise<T> {
  const vault = store.vault();
  const sorted = [...new Set(keys)].sort();
  const run = async () => {
    const release = store.holdVaultPersist?.();
    try {
      const entries = new Map(sorted.map((key) => [key, next(key, vault.readEntry(key))]));
      const snapshot = vault.snapshot();
      for (const [key, value] of entries) { if (value === undefined) delete snapshot[key]; else snapshot[key] = value; }
      await store.persist?.(snapshot);
      try {
        const result = write();
        for (const [key, value] of entries) vault.replaceEntry(key, value);
        return result;
      } catch (error) {
        // Restore the confirmed vault, including unrelated refreshes, not the staged snapshot.
        await store.persist?.(vault.snapshot());
        throw error;
      }
    } finally {
      release?.();
    }
  };
  return sorted.reduceRight<() => Promise<T>>((inner, key) => () => vault.exclusive(key, inner), run)();
}

/** A server's secrets live in each of its accounts' vault entries: a save seals the change into every one. */
function stageAndWrite<T>(store: McpLocalStoreDeps, keys: readonly string[], server: McpSettingsServer, changes: McpGatewaySecretChanges, write: () => T): Promise<T> {
  return stageEntries(store, keys, (_key, saved) => sealMcpCredentials(saved, server, changes), write);
}

/** A This computer save into zeros.db. Runs under MCP_SETTINGS_LOCK. Secrets go to the vault under the server's
 *  account key, durably, before the row commits; the row holds markers only. */
async function saveStored(input: McpSaveInput, server: McpSettingsServer, store: McpLocalStoreDeps): Promise<StoredOutcome<McpStoredSaveResult>> {
  const scope = scopeOf(input);
  const rows = scopeRows(scope.repoId);
  const current = input.previous ? matchPrevious(rows, input.previous) : null;
  const lower = server.name.trim().toLowerCase();
  if (rows.some((row) => row.id !== current?.id && row.name.trim().toLowerCase() === lower)) throw nameTaken();
  if (!current && rows.length >= MAX_SERVERS_PER_SCOPE) throw tooMany();
  const account = current ? defaultAccount(current.id) : null;
  const vaultBacked = !!server.credential_id || !!account || (server.transport !== "stdio" && (server.auth === "oauth" || server.auth === "header"));
  // A new server keeps the id the editor minted, so the saved entry is found again by credential_id.
  const id = current?.id ?? (server.credential_id && !getMcpServer(server.credential_id, { includeDeleted: true }) ? server.credential_id : randomUUID());
  const accountId = account?.id ?? (vaultBacked ? randomUUID() : undefined);
  const fields = rowFields(server, current, input.toolPermissions);
  const db = openZerosDb();
  const write = () => {
    try {
      db.transaction(() => {
        if (current) {
          updateMcpServer(current.id, current.version, fields);
          // A new address, sign-in or key makes the last check another server's answer.
          if (secretsChange(input.secrets) || mcpServerConnection(current) !== mcpServerConnection({ ...current, ...fields })) clearMcpServerCheck(current.id);
        }
        else insertMcpServer({ ...fields, name: server.name, transport: server.transport, id, repoId: scope.repoId,
          source: input.importedFrom ? `imported:tool:${input.importedFrom}` : "added" });
        if (accountId && !account) addMcpAccount(id, { id: accountId });
      })();
    } catch (error) {
      throw storeError(error);
    }
  };
  // Every account of the server keeps the same keys; each keeps its own sign-in.
  const accountKeys = current ? listMcpAccounts(current.id).map((row) => mcpAccountKey(row.id)) : [];
  if (accountId) await stageAndWrite(store, [mcpAccountKey(accountId), ...accountKeys], server, input.secrets ?? {}, write);
  else write();
  return { result: { ...storedLayerResult(scope), savedId: id }, credentials: vaultBacked };
}

function secretsChange(secrets: McpSaveInput["secrets"]): boolean {
  return Object.values(secrets ?? {}).some((value) => value !== undefined && (value === null || typeof value !== "object" || Object.keys(value).length > 0));
}

/** Keeps a connection check of a saved This computer server (zeros.db v55), so Customize shows it after a restart.
 *  Only the saved definition, checked with its saved secrets, in the scope it was checked for; a draft, a command
 *  server or a check with typed secrets records nothing. Returns whether it was kept. */
export function recordStoredMcpCheck(raw: unknown, secrets: McpSaveInput["secrets"], repoRoot: string | undefined, result: McpProbeResult): boolean {
  if (!mcpLocalStoreActive() || secretsChange(secrets)) return false;
  const parsed = mcpServerSchema.safeParse(raw);
  if (!parsed.success || parsed.data.transport === "stdio" || !parsed.data.credential_id) return false;
  const row = getMcpServer(parsed.data.credential_id);
  if (!row || row.repoId !== (repoRoot ? storedRepoId(repoRoot) : null)) return false;
  const connection = mcpServerConnection(row);
  if (connection !== mcpServerConnection({ ...row, ...rowFields(parsed.data, row) })) return false;
  const failedStage = result.stages.find((stage) => stage.status === "failed")?.stage;
  recordMcpServerCheck(row.id, connection, {
    status: result.status,
    ...(result.status === "connected" && result.toolCount !== undefined ? { toolCount: result.toolCount } : {}),
    ...(result.status === "failed" && failedStage ? { failedStage } : {}),
  });
  return true;
}

/** Soft delete: the row leaves the registry now; its account and vault entry stay so Undo can restore it.
 *  `expectedVersion` also refuses a row saved since it was read, such as a secret-only change. */
function deleteStored(input: DeleteInput, expectedVersion?: number): StoredOutcome<McpStoredDeleteResult> {
  const scope = scopeOf(input);
  const current = matchPrevious(scopeRows(scope.repoId), input.previous);
  if (expectedVersion !== undefined && current.version !== expectedVersion) throw changed();
  try {
    softDeleteMcpServer(current.id, current.version);
  } catch (error) {
    throw storeError(error);
  }
  return { result: { ...storedLayerResult(scope), removedId: current.id }, credentials: defaultAccount(current.id) !== null };
}

/** With the local store enabled, every This computer write takes the settings lock first and decides there,
 *  where the one-time import also commits: before the import a write lands in TOML (and the import reads it),
 *  after it the write lands in zeros.db and TOML is never touched. Flag off: the settings-file path, unchanged. */
async function routeWrite<T>(
  writers: McpSettingsWriters,
  toml: (commit: McpSettingsCommit | undefined, serialize: McpSettingsSerialize | undefined) => Promise<T>,
  stored: (store: McpLocalStoreDeps) => Promise<StoredOutcome<T>> | StoredOutcome<T>,
): Promise<T> {
  const { store, commit, serialize } = writers;
  if (!store || !mcpLocalStoreEnabled()) return toml(commit, serialize);
  const done: { outcome?: StoredOutcome<T> } = {};
  const result = await store.vault().exclusive(MCP_SETTINGS_LOCK, async () => {
    if (!mcpLocalStoreActive()) {
      const locked: McpSettingsCommit | undefined = commit && ((server, changes, root, write, previous) => commit(server, changes, root, write, previous, true));
      return toml(locked, undefined);
    }
    done.outcome = await stored(store);
    return done.outcome.result;
  });
  if (done.outcome) store.afterWrite?.({ credentials: done.outcome.credentials });
  return result;
}

export function saveMcpServer(input: McpSaveInput, writers: McpSettingsWriters): Promise<McpStoredSaveResult> {
  return routeWrite<McpStoredSaveResult>(writers, (commit, serialize) => {
    // The settings file has no Ask or group rules. Customize only edits them on store rows, so the one
    // caller here is a new server's default (D4): it starts with Allow and Off like before.
    return opMcpSaveServer(input, commit, serialize);
  }, (store) => {
    const validated = mcpServerSchema.safeParse(input.server);
    if (!validated.success) throw new Error("Invalid MCP configuration. Review the server details.");
    return saveStored(input, validated.data, store);
  });
}

export function deleteMcpServer(input: DeleteInput, writers: McpSettingsWriters): Promise<McpStoredDeleteResult> {
  return routeWrite<McpStoredDeleteResult>(writers, (commit, serialize) => opMcpDeleteServer(input, commit, serialize), () => deleteStored(input));
}

export const mcpRestoreInputSchema = z
  .object({ id: z.uuid(), name: z.string().trim().min(1).max(256).optional() })
  .strict();

export interface McpRestoreResult {
  id: string;
  layer: "user" | "repo-local";
  /** Repository-only servers: the repository's folder, when it is still known. */
  repoRoot?: string;
  server: Record<string, unknown>;
}

function deletedAtMs(value: string): number {
  // SQLite datetime('now') is UTC without a zone.
  return Date.parse(`${value.replace(" ", "T")}Z`);
}

/** Undo a remove: the server, its account and its sign-in come back as they were. Pass `name` when another
 *  server took the name meanwhile. Only with the local store active, within MCP_RESTORE_WINDOW_MS. */
export async function restoreStoredMcpServer(
  input: z.infer<typeof mcpRestoreInputSchema>,
  store: McpLocalStoreDeps,
  now: () => number = Date.now,
): Promise<McpRestoreResult> {
  let credentials = false;
  const result = await store.vault().exclusive(MCP_SETTINGS_LOCK, async () => {
    if (!mcpLocalStoreActive()) throw new Error("Removed MCP servers can be restored only from the local store.");
    const row = getMcpServer(input.id, { includeDeleted: true });
    if (!row || row.deletedAt === null) throw new Error("This MCP server can’t be restored.");
    if (!(now() - deletedAtMs(row.deletedAt) <= MCP_RESTORE_WINDOW_MS)) throw new Error("This MCP server was removed too long ago to restore.");
    if (scopeRows(row.repoId).length >= MAX_SERVERS_PER_SCOPE) throw tooMany();
    let restored: McpServerRecord;
    try {
      restored = restoreMcpServer(row.id, input.name ? { name: input.name } : {});
    } catch (error) {
      throw storeError(error);
    }
    credentials = defaultAccount(restored.id) !== null;
    const repoRoot = restored.repoId
      ? (openZerosDb().prepare("SELECT root_path FROM repos WHERE id = ?").get(restored.repoId) as { root_path: string | null } | undefined)?.root_path ?? undefined
      : undefined;
    return {
      id: restored.id,
      layer: restored.repoId ? "repo-local" as const : "user" as const,
      ...(repoRoot ? { repoRoot } : {}),
      server: settingsEntry(restored),
    };
  });
  store.afterWrite?.({ credentials });
  return result;
}

// ── Used in (D45, D85) ──────────────────────────────────────────────────────

const usedInRoots = z.array(z.string().min(1).max(4096)).max(512);

export const mcpUsedInInputSchema = z.object({ repoRoots: usedInRoots }).strict();

export const mcpSetUsedInInputSchema = z.union([
  z.object({ name: z.string().trim().min(1).max(256), repoRoots: usedInRoots.min(1).max(64), used: z.boolean() }).strict(),
  // New repositories: off keeps the server in `repoRoots` (the folders Customize shows as used) and out of any
  // repository added later; on uses it in every repository but the excluded ones again.
  z.object({ name: z.string().trim().min(1).max(256), newRepositories: z.boolean(), repoRoots: usedInRoots.default([]) }).strict(),
]);

export interface McpUsedInResult {
  /** False while This computer servers still come from settings files: Used in needs the local store. */
  available: boolean;
  /** Per folder asked for: the servers for every repository that are off there, by name. */
  repositories: Array<{ repoRoot: string; off: string[] }>;
  /** The servers for every repository that new repositories don't use, by name. Engines before it send none. */
  newRepositoriesOff?: string[];
}

const USED_IN_UNAVAILABLE = "Turning a server off for one repository needs the new settings storage on this computer.";

/** Where each server for every repository is off, by the folders Customize lists. A folder reads by its
 *  repository's id, as the registry does, so a worktree reads its main checkout's choices. */
export function listStoredMcpUsedIn(input: z.infer<typeof mcpUsedInInputSchema>): McpUsedInResult {
  if (!mcpLocalStoreActive()) return { available: false, repositories: [] };
  const names = new Map(scopeRows(null).map((row) => [row.id, row.name]));
  const named = (ids: readonly string[]) => ids.flatMap((id) => {
    const name = names.get(id);
    return name === undefined ? [] : [name];
  });
  return {
    available: true,
    repositories: input.repoRoots.map((repoRoot) => ({ repoRoot, off: named(mcpServerIdsOffInRepo(storedRepoId(repoRoot))) })),
    newRepositoriesOff: named(mcpServerIdsWithNewReposOff()),
  };
}

/** Turn a This computer server for every repository on or off for these repositories only. The server is named
 *  as Customize shows it (names are unique for every repository, without case). Chats in those repositories get
 *  the change once the registry reloads. */
export async function setStoredMcpUsedIn(input: z.infer<typeof mcpSetUsedInInputSchema>, store: McpLocalStoreDeps): Promise<{ ok: true }> {
  await store.vault().exclusive(MCP_SETTINGS_LOCK, async () => {
    if (!mcpLocalStoreActive()) throw new Error(USED_IN_UNAVAILABLE);
    const wanted = input.name.trim().toLowerCase();
    const row = scopeRows(null).find((candidate) => candidate.name.trim().toLowerCase() === wanted);
    if (!row) throw new Error("This MCP server is no longer on this computer.");
    const repoIds = [...new Set(input.repoRoots.map(storedRepoId))];
    if ("newRepositories" in input) setMcpServerNewReposUsed(row.id, input.newRepositories, repoIds);
    else
      openZerosDb().transaction(() => {
        for (const repoId of repoIds) setMcpServerUsedInRepo(row.id, repoId, input.used);
      })();
  });
  store.afterWrite?.({ credentials: false });
  return { ok: true };
}

export const mcpSetLogoInputSchema = z
  .object({
    layer: z.enum(["user", "repo-local"]),
    repoRoot: z.string().min(1).optional(),
    name: z.string().min(1).max(256),
    logo: z.string().max(MCP_CUSTOM_LOGO_MAX_CHARS).nullable(),
  })
  .strict();

/** The logo a This computer server shows (Cust-MCP-Add-flows #2), or null to show the one Customize finds again
 *  (Reset). The server is named as Customize shows it in its layer. Only the logo changes: the editor's entry and
 *  what the registry runs stay as they were, so nothing reloads. Answers with the layer as settings.read reads it. */
export async function setStoredMcpLogo(input: z.infer<typeof mcpSetLogoInputSchema>, store: McpLocalStoreDeps): Promise<McpSettingsWrite & StoredLayerFacts> {
  if (input.logo !== null && !isMcpCustomLogo(input.logo)) throw new Error("Use a PNG logo up to 256 pixels square.");
  const scope = scopeOf(input);
  const logo = input.logo === null ? null : { src: input.logo };
  // Under the settings lock, so a save that read this row's version never finds it changed.
  await store.vault().exclusive(MCP_SETTINGS_LOCK, async () => {
    if (!mcpLocalStoreActive()) throw new Error(LOGO_UNAVAILABLE);
    const wanted = input.name.trim().toLowerCase();
    const row = scopeRows(scope.repoId).find((candidate) => candidate.name.trim().toLowerCase() === wanted);
    if (!row) throw new Error("This MCP server is no longer on this computer.");
    try {
      updateMcpServer(row.id, row.version, { logo });
    } catch (error) {
      throw storeError(error);
    }
  });
  return storedLayerResult(scope);
}
const LOGO_UNAVAILABLE = "Changing a server's logo needs the new settings storage on this computer.";

/** D50: once the restore window has passed, a removed This computer server is deleted for good, and so are its
 *  accounts' saved keys and sign-ins in the vault. Runs under the settings lock, so no save or restore interleaves,
 *  and must run only after the host's vault has been restored. The vault without those entries is stored durably
 *  before the rows go: a refused write changes nothing and the next run tries again. Returns the ids deleted. */
export async function purgeExpiredMcpServers(store: McpLocalStoreDeps, now: () => number = Date.now): Promise<string[]> {
  const vault = store.vault();
  return vault.exclusive(MCP_SETTINGS_LOCK, async () => {
    const expired = listMcpServers({ includeDeleted: true }).filter(
      (row): row is McpServerRecord & { deletedAt: string } => row.deletedAt !== null && now() - deletedAtMs(row.deletedAt) > MCP_RESTORE_WINDOW_MS,
    );
    if (!expired.length) return [];
    const keys = [...new Set(expired.flatMap((row) => listMcpAccounts(row.id).map((account) => mcpAccountKey(account.id))))].sort();
    // Each key fences OAuth refresh of its entry while it is deleted.
    const locked = keys.reduceRight<() => Promise<string[]>>((inner, key) => () => vault.exclusive(key, inner), async () => {
      const saved = keys.filter((key) => vault.readEntry(key) !== undefined);
      if (saved.length) {
        const release = store.holdVaultPersist?.();
        try {
          const snapshot = vault.snapshot();
          for (const key of saved) delete snapshot[key];
          await store.persist?.(snapshot);
          for (const key of saved) vault.replaceEntry(key, undefined);
        } finally {
          release?.();
        }
      }
      const db = openZerosDb();
      return db.transaction(() => expired.filter((row) => purgeRemovedMcpServer(row.id, row.deletedAt)).map((row) => row.id))();
    });
    return locked();
  });
}

const MOVE_TOOLS_UNSUPPORTED = "This command server’s tool permissions can’t move to Zeros yet.";
/** The renderer locks these moves too; this refuses one from a stale view (D77). */
export const MCP_MAC_ONLY_MOVE_ERROR: Record<McpMacOnlyCommand, string> = {
  command: "This server’s command is a file on this Mac, so it stays on this computer.",
  cwd: "This server’s working folder is on this Mac, so it stays on this computer.",
};

function headerValue(saved: BackendCredentials | undefined, name: string): string | undefined {
  const lower = name.toLowerCase();
  const stored = Object.entries(saved?.headers ?? {}).find(([key]) => key.toLowerCase() === lower)?.[1];
  return stored ?? (saved?.header?.name.toLowerCase() === lower ? saved.header.value : undefined);
}

function requiredSecret(value: string | undefined, name: string): string {
  if (value === undefined) throw new Error(`Enter a value for ${name} before moving this server.`);
  return value;
}

/** A stored server in the control plane's shape, with the values of its secrets from its account's vault entry.
 *  Published-identity sign-in leaves the client id to the host, which names its own Zeros document. */
export function mcpCloudMaterial(row: McpServerRecord, saved: BackendCredentials | undefined): { config: Record<string, unknown>; secrets: McpCloudSecrets } {
  // A command server with tool rules would stop running in this Mac's chats
  // (organization-runtime), which can't enforce them until the gateway starts it.
  if (row.transport === "stdio" && needsToolPermissions(row.transport, row.toolPermissions)) throw new Error(MOVE_TOOLS_UNSUPPORTED);
  // Carries `tool_permissions` in the control plane's form when it says more than `disabled_tools`.
  const config: Record<string, unknown> = mcpStoredServerSettings(row, false);
  if (!needsToolPermissions(row.transport, row.toolPermissions)) delete config.tool_permissions;
  if (row.oauthClientMode === "metadata") delete config.oauth_client_id;
  const secrets: McpCloudSecrets = {};
  const env = Object.keys(row.env ?? {}).filter((name) => row.env![name] === MCP_SECRET_SENTINEL);
  if (env.length) secrets.env = Object.fromEntries(env.map((name) => [name, requiredSecret(saved?.env?.[name], name)]));
  if (row.transport !== "stdio") {
    const names = new Set([
      ...Object.keys(row.headers ?? {}).filter((name) => row.headers![name] === MCP_SECRET_SENTINEL),
      ...[...(row.headerNames ?? []), ...(row.headerName ? [row.headerName] : [])].filter((name) => row.headers?.[name] === undefined),
    ]);
    if (names.size) secrets.headers = Object.fromEntries([...names].map((name) => [name, requiredSecret(headerValue(saved, name), name)]));
    if (row.auth === "oauth" && row.oauthClientId && saved?.oauthSecret?.clientId === row.oauthClientId) secrets.oauthClientSecret = saved.oauthSecret.value;
  }
  return { config, secrets };
}

/** A new name for a server Myself already has one of (D29): the rules every server name follows. */
const moveName = z.string().trim().min(1).max(128)
  .refine((value) => [...value].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127))
  .refine((value) => value !== "zeros-gateway");

export const mcpMoveToCloudInputSchema = z
  .object({ previous: z.record(z.string(), z.unknown()), organizationId: z.uuid(), serverId: z.uuid(), name: moveName.optional() })
  .strict();

export type McpMoveToCloudResult = McpStoredDeleteResult & { extension: { id: string; revision: number } };

/** This computer → Myself, under `name` when Myself already has one by its name (D29): the copy in Zeros is
 *  written first, then the server here is soft-deleted, so a failure
 *  leaves one copy. A failed removal here takes the Zeros copy back out; only if that also fails do both remain,
 *  and the error says so. The settings lock is not held across the upload; the removal checks `previous` again. */
export async function moveStoredMcpServerToCloud(
  input: z.infer<typeof mcpMoveToCloudInputSchema>,
  store: McpLocalStoreDeps,
): Promise<McpMoveToCloudResult> {
  const cloud = store.cloud;
  if (!cloud) throw new Error("Zeros is unavailable. Sign in and try again.");
  const vault = store.vault();
  const { version, material } = await vault.exclusive(MCP_SETTINGS_LOCK, async () => {
    if (!mcpLocalStoreActive()) throw new Error("This server can’t move to Zeros from here.");
    const current = matchPrevious(scopeRows(null), input.previous);
    const macOnly = mcpMacOnlyCommand(current);
    if (macOnly) throw new Error(MCP_MAC_ONLY_MOVE_ERROR[macOnly]);
    const account = defaultAccount(current.id);
    const material = mcpCloudMaterial(current, account ? vault.readEntry(mcpAccountKey(account.id)) : undefined);
    // Only the copy in Zeros takes the new name; the one here is removed.
    if (input.name !== undefined) material.config.name = input.name.trim();
    return { version: current.version, material };
  });
  const uploaded = await cloud.save({ organizationId: input.organizationId, serverId: input.serverId, ...material });
  let credentials = false;
  let result: McpStoredDeleteResult;
  try {
    result = await vault.exclusive(MCP_SETTINGS_LOCK, async () => {
      if (!mcpLocalStoreActive()) throw changed();
      // A save during the upload, even of a secret alone, means Zeros got stale values.
      const outcome = deleteStored({ layer: "user", previous: input.previous }, version);
      credentials = outcome.credentials;
      return outcome.result;
    });
  } catch (error) {
    const rolledBack = await cloud.remove({ organizationId: input.organizationId, serverId: uploaded.id, expectedRevision: uploaded.revision })
      .then(() => true, () => false);
    if (!rolledBack) throw new Error("This server is now in Zeros and still on this computer. Remove one of them.");
    throw error;
  }
  // Outside the rollback: the removal here has committed, so the Zeros copy is now the only one.
  store.afterWrite?.({ credentials });
  return { ...result, extension: uploaded };
}

/** "Always allow" from an Ask card: the tool becomes Allow on this This
 *  computer server everywhere. Leaves any other rule as it is; a server that
 *  is gone or since set to Off for that tool is left alone. */
export function allowStoredMcpTool(id: string, tool: string): McpServerRecord | null {
  const row = getMcpServer(id);
  if (!row || tool === "__proto__") return null;
  const tools = row.toolPermissions.tools ?? {};
  if (Object.hasOwn(tools, tool) && tools[tool] !== "ask") return null;
  return updateMcpServer(row.id, row.version, { toolPermissions: { ...row.toolPermissions, tools: { ...tools, [tool]: "allow" } } });
}

// ── Accounts (Cust-MCP-Accounts) ────────────────────────────────────────────

/** Most accounts one This computer server keeps. */
export const MCP_LOCAL_ACCOUNT_LIMIT = 16;
export const MCP_ACCOUNT_ONLY_MESSAGE = "This is the server’s only account. Sign out of it instead.";

export const mcpAccountsInputSchema = z.object({ id: z.uuid() }).strict();
const label = z.string().trim().min(1).max(128).refine((value) => [...value].every((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127));
export const mcpAccountInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), id: z.uuid(), label: label.optional() }).strict(),
  z.object({ action: z.literal("rename"), id: z.uuid(), accountId: z.uuid(), label: label.nullable() }).strict(),
  z.object({ action: z.literal("makeDefault"), id: z.uuid(), accountId: z.uuid() }).strict(),
  z.object({ action: z.literal("remove"), id: z.uuid(), accountId: z.uuid() }).strict(),
  z.object({ action: z.literal("signOut"), id: z.uuid(), accountId: z.uuid() }).strict(),
  z.object({ action: z.literal("repository"), id: z.uuid(), accountId: z.uuid(), repoId: z.string().min(1).max(256), use: z.boolean() }).strict(),
]);

/** A This computer server's accounts as Customize lists them: the same shape as a Zeros server's, with the repositories
 *  on this computer by id. `status` reads the vault: an account is connected while it holds a token. */
export interface McpLocalAccounts {
  accounts: Array<{ id: string; label: string | null; identity: string | null; isDefault: boolean; status: "connected" | "needs-auth" }>;
  accountRepositories: Array<{ repository: string; accountId: string }>;
  repositories: Array<{ value: string; label: string }>;
}

/** The vault entry a new account starts from: the server's keys, never another account's sign-in. */
function withoutSignIn(saved: BackendCredentials | undefined): BackendCredentials | undefined {
  if (!saved) return undefined;
  const { tokens: _tokens, client: _client, ...rest } = saved;
  return Object.keys(rest).length ? rest : undefined;
}

function signInServer(id: string): McpServerRecord {
  const row = getMcpServer(id);
  if (!row || row.deletedAt !== null) throw changed();
  if (row.transport === "stdio" || row.auth !== "oauth") throw new Error("This MCP server does not use sign-in accounts.");
  return row;
}

function localAccounts(row: McpServerRecord, vault: OAuthVault): McpLocalAccounts {
  const accounts = listMcpAccounts(row.id)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map((account) => ({
      id: account.id, label: account.label, identity: account.identity, isDefault: account.isDefault,
      status: vault.readEntry(mcpAccountKey(account.id))?.tokens?.access_token ? "connected" as const : "needs-auth" as const,
    }));
  const repositories = (openZerosDb().prepare("SELECT id, name, root_path FROM repos WHERE hidden = 0 AND root_path IS NOT NULL ORDER BY name, id")
    .all() as Array<{ id: string; name: string | null; root_path: string }>)
    .map((repo) => ({ value: repo.id, label: repo.name || path.basename(repo.root_path) }));
  return { accounts, accountRepositories: listMcpAccountRepos(row.id).map((choice) => ({ repository: choice.repoId, accountId: choice.accountId })), repositories };
}

/** mcp.accounts: the accounts of a This computer sign-in server. */
export async function listStoredMcpAccounts(input: z.infer<typeof mcpAccountsInputSchema>, store: McpLocalStoreDeps): Promise<McpLocalAccounts> {
  return store.vault().exclusive(MCP_SETTINGS_LOCK, async () => {
    if (!mcpLocalStoreActive()) throw new Error("MCP accounts are available only from the local store.");
    return localAccounts(signInServer(input.id), store.vault());
  });
}

/** mcp.account: add an account (it then signs in through the gateway), rename one, make it the Default, remove it with
 *  its sign-in and keys, sign it out, or use it in one repository (clearing returns the repository to the Default).
 *  The only account is refused with MCP_ACCOUNT_ONLY: sign out of it instead. Runs under the settings lock. */
export async function changeStoredMcpAccount(request: z.input<typeof mcpAccountInputSchema>, store: McpLocalStoreDeps): Promise<McpLocalAccounts & { accountId?: string }> {
  const input = mcpAccountInputSchema.parse(request);
  const vault = store.vault();
  let added: string | undefined;
  const result = await vault.exclusive(MCP_SETTINGS_LOCK, async () => {
    if (!mcpLocalStoreActive()) throw new Error("MCP accounts are available only from the local store.");
    const row = signInServer(input.id), accounts = listMcpAccounts(row.id);
    const account = input.action === "add" ? undefined : accounts.find((candidate) => candidate.id === input.accountId);
    if (input.action !== "add" && !account) throw changed();
    try {
      switch (input.action) {
        case "add": {
          if (accounts.length >= MCP_LOCAL_ACCOUNT_LIMIT) throw new Error(`You can keep up to ${MCP_LOCAL_ACCOUNT_LIMIT} accounts on one MCP server.`);
          const id = randomUUID(), fallback = accounts.find((candidate) => candidate.isDefault);
          const keys = fallback ? withoutSignIn(vault.readEntry(mcpAccountKey(fallback.id))) : undefined;
          const write = () => { addMcpAccount(row.id, { id, label: input.label ?? null }); };
          if (keys) await stageEntries(store, [mcpAccountKey(id)], () => keys, write);
          else write();
          added = id;
          break;
        }
        case "rename": updateMcpAccount(account!.id, { label: input.label }); break;
        case "makeDefault": setDefaultMcpAccount(account!.id); break;
        case "remove":
          if (accounts.length <= 1) throw new GitError({ code: "MCP_ACCOUNT_ONLY", message: MCP_ACCOUNT_ONLY_MESSAGE });
          await stageEntries(store, [mcpAccountKey(account!.id)], () => undefined, () => removeMcpAccount(account!.id));
          break;
        case "signOut":
          await stageEntries(store, [mcpAccountKey(account!.id)], (_key, saved) => withoutSignIn(saved), () => {});
          break;
        case "repository":
          if (input.use) setMcpAccountForRepo(account!.id, input.repoId);
          else if (listMcpAccountRepos(row.id).some((choice) => choice.repoId === input.repoId && choice.accountId === account!.id))
            clearMcpAccountForRepo(row.id, input.repoId);
          break;
      }
    } catch (error) {
      throw storeError(error);
    }
    return localAccounts(row, vault);
  });
  store.afterWrite?.({ credentials: true });
  return { ...result, ...(added ? { accountId: added } : {}) };
}

/** mcp.gateway.authorize / beginAuth with `accountId`: the vault entry that account signs in under, with its server's
 *  other accounts, so the gateway refuses a server name whose running account is not one of them. */
export function mcpAccountSignIn(accountId: string): GatewayAccountSignIn {
  if (!mcpLocalStoreActive()) throw new Error("MCP accounts are available only from the local store.");
  const serverId = mcpAccountServerId(z.uuid().parse(accountId));
  if (!serverId) throw changed();
  signInServer(serverId);
  return { credentialKey: mcpAccountKey(accountId), siblings: new Set(listMcpAccounts(serverId).map((account) => mcpAccountKey(account.id))) };
}
