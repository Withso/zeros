import { randomUUID } from "node:crypto";
import { z } from "zod";
import { openZerosDb } from "../db/database";
import { projectIdForRoot } from "../db/projects";
import {
  addMcpAccount,
  getMcpServer,
  insertMcpServer,
  listMcpAccounts,
  listMcpServers,
  McpStoreError,
  restoreMcpServer,
  softDeleteMcpServer,
  updateMcpServer,
  type McpAccountRecord,
  type McpServerPatch,
  type McpServerRecord,
  type McpToolPermissions,
} from "../db/mcp-servers";
import { mcpAccountKey } from "../agents/gateway/credential-key";
import type { OAuthVault } from "../agents/gateway/oauth-provider";
import type { VaultSnapshot } from "../agents/gateway/vault-persist";
import { mcpStoredServerSettings } from "../agents/mcp-registry";
import { GitError } from "../git/errors";
import {
  MCP_SERVER_CHANGED_MESSAGE,
  MCP_SERVER_NAME_TAKEN_MESSAGE,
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
import { mcpServerSchema, type McpSettingsServer, type RawSettingsDoc } from "./schema";

/** Undo keeps a removed server restorable for this long; its vault entry is kept as well. */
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
}

export interface McpSettingsWriters {
  commit?: McpSettingsCommit;
  serialize?: McpSettingsSerialize;
  store?: McpLocalStoreDeps;
}

type DeleteInput = z.infer<typeof mcpDeleteInputSchema>;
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

function scopeOf(input: { layer: "user" | "repo-local"; repoRoot?: string }): StoreScope {
  if (input.layer === "user") return { layer: "user", repoId: null };
  if (!input.repoRoot) throw new Error("Choose a project before saving.");
  return { layer: "repo-local", repoRoot: input.repoRoot, repoId: projectIdForRoot(input.repoRoot) };
}

function scopeRows(repoId: string | null): McpServerRecord[] {
  return listMcpServers({ repoId, order: "created" }).filter((row) => row.repoId === repoId);
}

function defaultAccount(serverId: string): McpAccountRecord | null {
  return listMcpAccounts(serverId).find((account) => account.isDefault) ?? null;
}

/** The `[[mcp.servers]]` entry Customize shows and edits for a stored row. */
function settingsEntry(row: McpServerRecord): Record<string, unknown> {
  return mcpStoredServerSettings(row, defaultAccount(row.id) !== null);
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
  if (!row || !sameSavedValue(settingsEntry(row), previous)) throw changed();
  return row;
}

/** The editable columns a settings entry maps to. Tool choices other than Off, the logo and the
 *  repository survive an edit; a command server keeps its tool choices as they were. */
function rowFields(server: McpSettingsServer, existing: McpServerRecord | null): McpServerPatch {
  const remote = server.transport !== "stdio" ? server : null;
  let toolPermissions: McpToolPermissions = existing?.toolPermissions ?? {};
  if (remote) {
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
function storedLayerDoc(doc: RawSettingsDoc, repoId: string | null): RawSettingsDoc {
  const mcp = doc.mcp && typeof doc.mcp === "object" && !Array.isArray(doc.mcp) ? (doc.mcp as Record<string, unknown>) : {};
  return { ...doc, mcp: { ...mcp, servers: scopeRows(repoId).map(settingsEntry) } };
}

function storedLayerResult(scope: StoreScope): McpSettingsWrite {
  const read = opSettingsRead(scope.layer, scope.repoRoot);
  return { layer: scope.layer, path: read.path, doc: storedLayerDoc(read.doc, scope.repoId), warnings: [] };
}

/** settings.read for the user and repository layers: with the store active their servers come from zeros.db,
 *  as the registry reads them. Otherwise the read is returned untouched. */
export function withStoredMcpServers(result: SettingsReadOpResult, repoRoot: string | undefined): SettingsReadOpResult {
  if (result.layer !== "user" && result.layer !== "repo-local") return result;
  if (result.layer === "repo-local" && !repoRoot) return result;
  if (!mcpLocalStoreActive()) return result;
  return { ...result, doc: storedLayerDoc(result.doc, result.layer === "user" ? null : projectIdForRoot(repoRoot!)) };
}

async function stageAndWrite<T>(store: McpLocalStoreDeps, key: string, server: McpSettingsServer, changes: McpGatewaySecretChanges, write: () => T): Promise<T> {
  const vault = store.vault();
  // Fences OAuth refresh on this account while its entry is staged, as the settings-file path does per key.
  return vault.exclusive(key, async () => {
    const release = store.holdVaultPersist?.();
    try {
      const next = sealMcpCredentials(vault.readEntry(key), server, changes);
      const snapshot = vault.snapshot();
      snapshot[key] = next;
      await store.persist?.(snapshot);
      try {
        const result = write();
        vault.replaceEntry(key, next);
        return result;
      } catch (error) {
        // Restore the confirmed vault, including unrelated refreshes, not the staged snapshot.
        await store.persist?.(vault.snapshot());
        throw error;
      }
    } finally {
      release?.();
    }
  });
}

/** A This computer save into zeros.db. Runs under MCP_SETTINGS_LOCK. Secrets go to the vault under the server's
 *  account key, durably, before the row commits; the row holds markers only. */
async function saveStored(input: McpSaveInput, server: McpSettingsServer, store: McpLocalStoreDeps): Promise<StoredOutcome<McpSettingsWrite>> {
  const scope = scopeOf(input);
  const rows = scopeRows(scope.repoId);
  const current = input.previous ? matchPrevious(rows, input.previous) : null;
  const lower = server.name.trim().toLowerCase();
  if (rows.some((row) => row.id !== current?.id && row.name.trim().toLowerCase() === lower)) throw nameTaken();
  if (!current && rows.length >= MAX_SERVERS_PER_SCOPE) throw new Error("Use up to 128 MCP servers per project.");
  const account = current ? defaultAccount(current.id) : null;
  const vaultBacked = !!server.credential_id || !!account || (server.transport !== "stdio" && (server.auth === "oauth" || server.auth === "header"));
  // A new server keeps the id the editor minted, so the saved entry is found again by credential_id.
  const id = current?.id ?? (server.credential_id && !getMcpServer(server.credential_id, { includeDeleted: true }) ? server.credential_id : randomUUID());
  const accountId = account?.id ?? (vaultBacked ? randomUUID() : undefined);
  const fields = rowFields(server, current);
  const db = openZerosDb();
  const write = () => {
    try {
      db.transaction(() => {
        if (current) updateMcpServer(current.id, current.version, fields);
        else insertMcpServer({ ...fields, name: server.name, transport: server.transport, id, repoId: scope.repoId, source: "added" });
        if (accountId && !account) addMcpAccount(id, { id: accountId });
      })();
    } catch (error) {
      throw storeError(error);
    }
  };
  if (accountId) await stageAndWrite(store, mcpAccountKey(accountId), server, input.secrets ?? {}, write);
  else write();
  return { result: storedLayerResult(scope), credentials: vaultBacked };
}

/** Soft delete: the row leaves the registry now; its account and vault entry stay so Undo can restore it. */
function deleteStored(input: DeleteInput): StoredOutcome<McpStoredDeleteResult> {
  const scope = scopeOf(input);
  const current = matchPrevious(scopeRows(scope.repoId), input.previous);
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

export function saveMcpServer(input: McpSaveInput, writers: McpSettingsWriters): Promise<McpSettingsWrite> {
  return routeWrite(writers, (commit, serialize) => opMcpSaveServer(input, commit, serialize), (store) => {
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
