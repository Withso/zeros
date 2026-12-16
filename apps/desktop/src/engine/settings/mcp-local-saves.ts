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
  mcpServerIdsExcludedInRepo,
  McpStoreError,
  purgeRemovedMcpServer,
  restoreMcpServer,
  setMcpServerUsedInRepo,
  softDeleteMcpServer,
  updateMcpServer,
  type McpAccountRecord,
  type McpServerPatch,
  type McpServerRecord,
  type McpToolPermissions,
} from "../db/mcp-servers";
import { mcpAccountKey } from "../agents/gateway/credential-key";
import type { BackendCredentials, OAuthVault } from "../agents/gateway/oauth-provider";
import type { VaultSnapshot } from "../agents/gateway/vault-persist";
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
export type McpStoredSaveResult = McpSettingsWrite & { savedId?: string; mcpServersAddedAt?: Record<string, string> };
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
/** zeros.db keeps UTC as `YYYY-MM-DD HH:MM:SS`; the wire carries ISO 8601. */
function isoFromStore(at: string): string {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ? `${at.replace(" ", "T")}Z` : at;
}

/** A stored layer as settings.read shows it: its servers in the doc, and when each was added (the drawer's Source
 *  line), by lowercase name, which is unique per layer. Kept beside the doc so the editor never saves it back. */
function storedLayer(doc: RawSettingsDoc, repoId: string | null): { doc: RawSettingsDoc; mcpServersAddedAt: Record<string, string> } {
  const mcp = doc.mcp && typeof doc.mcp === "object" && !Array.isArray(doc.mcp) ? (doc.mcp as Record<string, unknown>) : {};
  const rows = scopeRows(repoId);
  return {
    doc: { ...doc, mcp: { ...mcp, servers: rows.map(settingsEntry) } },
    mcpServersAddedAt: Object.fromEntries(rows.map((row) => [row.name.toLowerCase(), isoFromStore(row.createdAt)])),
  };
}

/** Marked as settings.read marks it, so a write's result primes the same read: Customize offers Undo and moving
 *  to Zeros by it. */
function storedLayerResult(scope: StoreScope): McpSettingsWrite & { mcpServersInLocalStore: true; mcpServersAddedAt: Record<string, string> } {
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
export function withStoredMcpServers(result: SettingsReadOpResult, repoRoot: string | undefined): SettingsReadOpResult & { mcpServersInLocalStore?: true; mcpServersAddedAt?: Record<string, string> } {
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
  return { result: { ...storedLayerResult(scope), savedId: id }, credentials: vaultBacked };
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
  return routeWrite<McpStoredSaveResult>(writers, (commit, serialize) => opMcpSaveServer(input, commit, serialize), (store) => {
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

export const mcpSetUsedInInputSchema = z
  .object({ name: z.string().trim().min(1).max(256), repoRoots: usedInRoots.min(1).max(64), used: z.boolean() })
  .strict();

export interface McpUsedInResult {
  /** False while This computer servers still come from settings files: Used in needs the local store. */
  available: boolean;
  /** Per folder asked for: the servers for every repository that are off there, by name. */
  repositories: Array<{ repoRoot: string; off: string[] }>;
}

const USED_IN_UNAVAILABLE = "Turning a server off for one repository needs the new settings storage on this computer.";

/** Where each server for every repository is off, by the folders Customize lists. A folder reads by its
 *  repository's id, as the registry does, so a worktree reads its main checkout's choices. */
export function listStoredMcpUsedIn(input: z.infer<typeof mcpUsedInInputSchema>): McpUsedInResult {
  if (!mcpLocalStoreActive()) return { available: false, repositories: [] };
  const names = new Map(scopeRows(null).map((row) => [row.id, row.name]));
  return {
    available: true,
    repositories: input.repoRoots.map((repoRoot) => ({
      repoRoot,
      off: mcpServerIdsExcludedInRepo(storedRepoId(repoRoot)).flatMap((id) => {
        const name = names.get(id);
        return name === undefined ? [] : [name];
      }),
    })),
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
    openZerosDb().transaction(() => {
      for (const repoId of repoIds) setMcpServerUsedInRepo(row.id, repoId, input.used);
    })();
  });
  store.afterWrite?.({ credentials: false });
  return { ok: true };
}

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

const MOVE_TOOLS_UNSUPPORTED = "This server’s tool permissions can’t move to Zeros yet.";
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
  const tools = Object.entries(row.toolPermissions.tools ?? {});
  // The control plane accepts only allowed defaults, and no limits on a command server.
  if (Object.values(row.toolPermissions.defaults ?? {}).some((mode) => mode !== "allow")
    || (row.transport === "stdio" && tools.some(([, mode]) => mode !== "allow"))) throw new Error(MOVE_TOOLS_UNSUPPORTED);
  const config: Record<string, unknown> = mcpStoredServerSettings(row, false);
  if (tools.some(([, mode]) => mode === "ask")) config.tool_permissions = { v: 1, tools: Object.fromEntries(tools) };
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
