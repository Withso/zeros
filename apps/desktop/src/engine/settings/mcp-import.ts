import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { openZerosDb } from "../db/database";
import { projectIdForRoot } from "../db/projects";
import {
  addMcpAccount,
  assertNoMcpSecretValues,
  getMcpServer,
  insertMcpServer,
  listMcpServers,
  McpStoreError,
  setMcpServerUsedInRepo,
  type McpServerInput,
  type McpToolPermissions,
} from "../db/mcp-servers";
import { trustedRepoLocalFile } from "../agents/mcp-registry";
import { mcpAccountKey, mcpCredentialKey } from "../agents/gateway/credential-key";
import type { OAuthVault } from "../agents/gateway/oauth-provider";
import type { VaultSnapshot } from "../agents/gateway/vault-persist";
import { readSettingsFile, userSettingsPath } from "./files";
import { MCP_SETTINGS_LOCK } from "./mcp-configuration";
import { mcpLocalStoreEnabled, MCP_TOML_IMPORT_FLAG, readLocalFlag } from "./mcp-local-store";
import { personalRepoRoot, personalWorkspaceRoot } from "./personal-repo";
import { mcpServerSchema, sanitizeLayer, type McpSettingsServer } from "./schema";

export type McpImportLayer = "user" | "repo-local" | "workspace-local";

export interface McpImportNote {
  layer: McpImportLayer;
  /** Repository or workspace folder; absent for the user layer. Never logged. */
  root?: string;
  name: string;
  reason: "invalid" | "duplicate" | "repository-has-server" | "renamed" | "excluded";
  /** For "renamed": the name the row was stored under. */
  storedAs?: string;
}

/** A settings value the store refuses to hold because its name looks secret. Never carries the value. */
export interface McpImportSecretName {
  layer: McpImportLayer;
  server: string;
  kind: "env" | "header";
  key: string;
}

export interface McpImportReport {
  status: "disabled" | "already" | "blocked" | "imported";
  servers: number;
  accounts: number;
  exclusions: number;
  vaultCopies: number;
  /** Account copies refreshed after the gateways moved, because the old key rotated meanwhile. */
  vaultRecopies: number;
  /** The rows committed, but a refresh that landed on an old key could not be persisted to its account. */
  vaultRecopyFailed?: boolean;
  notes: McpImportNote[];
  /** Names that keep the import waiting until their values move to the vault. */
  secretNames: McpImportSecretName[];
  /** Files the resolver would not read (untracked/ignored gate) or that need attention first. */
  warnings: string[];
  /** Why the import cannot run yet; TOML stays the source until these are fixed. */
  blocked: string[];
}

interface PlannedServer {
  input: McpServerInput & { id: string };
  accountId?: string;
  /** The vault key this server's credentials live under today. */
  oldKey?: string;
}

export interface McpImportPlan {
  servers: PlannedServer[];
  exclusions: Array<{ serverId: string; repoId: string }>;
  notes: McpImportNote[];
  secretNames: McpImportSecretName[];
  warnings: string[];
  blocked: string[];
}

/** Retries after a failed persist or crash produce the same ids, so vault copies land on the same keys. */
function stableUuid(...parts: string[]): string {
  const h = createHash("sha256").update(JSON.stringify(["zeros-mcp-import", ...parts])).digest("hex");
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function serverEntries(doc: unknown, layer: McpImportLayer): unknown[] {
  const { doc: sanitized } = sanitizeLayer(doc, layer);
  const list = (sanitized.mcp as { servers?: unknown } | undefined)?.servers;
  return Array.isArray(list) ? list : [];
}

function rawName(raw: unknown): string {
  const name = (raw as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : "";
}

function toolPermissions(server: McpSettingsServer): McpToolPermissions {
  const off = server.transport === "stdio" ? [] : (server.disabled_tools ?? []);
  return {
    defaults: { read: "allow", write: "allow" },
    ...(off.length ? { tools: Object.fromEntries(off.map((tool) => [tool, "off" as const])) } : {}),
  };
}

interface KnownTargets {
  roots: string[];
  workspaces: string[];
}

/** Repositories and Personal Local workspaces on this Mac. Cloud checkouts live in a VM, and organisation
 * workspaces never read these files for MCP, so neither contributes. */
function knownTargets(): KnownTargets {
  const db = openZerosDb();
  const roots = new Set<string>();
  for (const { root_path } of db
    .prepare("SELECT root_path FROM repos WHERE root_path IS NOT NULL AND root_path <> '' ORDER BY rowid")
    .all() as Array<{ root_path: string }>)
    roots.add(personalRepoRoot(root_path));
  const rows = db
    .prepare(
      `SELECT repo_root, path FROM workspaces
        WHERE placement <> 'cloud' AND organization_id IS NULL AND path IS NOT NULL AND path <> '' ORDER BY rowid`,
    )
    .all() as Array<{ repo_root: string | null; path: string }>;
  for (const row of rows) if (row.repo_root) roots.add(personalRepoRoot(row.repo_root));
  return { roots: [...roots], workspaces: [...new Set(rows.map((row) => personalWorkspaceRoot(row.path)))] };
}

/** Reads the same inputs, through the same trust gate, that `resolveMcpServersForRepo` reads today. Writes nothing. */
export async function planMcpTomlImport(): Promise<McpImportPlan> {
  const plan: McpImportPlan = { servers: [], exclusions: [], notes: [], secretNames: [], warnings: [], blocked: [] };
  /** Live names per scope ("" = every repository), case-insensitive like the store's unique index. */
  const taken = new Map<string, Set<string>>();
  const scopeNames = (repoId: string | null) => {
    const key = repoId ?? "";
    let names = taken.get(key);
    if (!names) taken.set(key, (names = new Set()));
    return names;
  };
  for (const row of listMcpServers()) scopeNames(row.repoId).add(row.name.trim().toLowerCase());
  const usedIds = new Set<string>();
  /** User servers by their exact settings name: a repository entry with enabled = false shadows them by that name. */
  const userByName = new Map<string, PlannedServer>();
  const workspaceRows: PlannedServer[] = [];
  const repoRows: PlannedServer[] = [];

  const add = (
    layer: McpImportLayer,
    entries: unknown[],
    out: PlannedServer[],
    scope: { repoId: string | null; root?: string; secretRoot?: string },
  ) => {
    const names = scopeNames(scope.repoId);
    const fromThisFile = new Set<string>();
    const note = (name: string, reason: McpImportNote["reason"], storedAs?: string) =>
      plan.notes.push({ layer, ...(scope.root ? { root: scope.root } : {}), name, reason, ...(storedAs ? { storedAs } : {}) });
    entries.forEach((raw, index) => {
      const parsed = mcpServerSchema.safeParse(raw);
      if (!parsed.success || !parsed.data.name.trim()) return note(rawName(raw), "invalid");
      const s = parsed.data;
      // First wins inside one file, exactly as the resolver reads it.
      if (fromThisFile.has(s.name)) return note(s.name, "duplicate");
      fromThisFile.add(s.name);
      const lower = s.name.trim().toLowerCase();
      // Repository is the smallest unit: a workspace file adds only names its repository lacks.
      if (layer === "workspace-local" && names.has(lower)) return note(s.name, "repository-has-server");
      if (layer !== "user" && s.enabled === false && scope.repoId) {
        const shadowed = userByName.get(s.name);
        if (shadowed) {
          if (!plan.exclusions.some((e) => e.serverId === shadowed.input.id && e.repoId === scope.repoId))
            plan.exclusions.push({ serverId: shadowed.input.id, repoId: scope.repoId });
          return note(s.name, "excluded");
        }
      }
      // Each value goes through the store's own guard on its own, so every name it refuses is reported.
      const headerName = s.transport === "stdio" ? null : (s.header_name ?? null);
      const headerNames = s.transport === "stdio" ? null : (s.header_names ?? null);
      const values = [
        ...Object.entries(s.env ?? {}).map(([key, value]) => ({ kind: "env" as const, key, value })),
        ...Object.entries(s.transport === "stdio" ? {} : (s.headers ?? {})).map(([key, value]) => ({ kind: "header" as const, key, value })),
      ];
      let refused = false;
      for (const { kind, key, value } of values) {
        try {
          assertNoMcpSecretValues({
            env: kind === "env" ? { [key]: value } : null,
            headers: kind === "header" ? { [key]: value } : null,
            headerName,
            headerNames,
          });
        } catch (error) {
          if (!(error instanceof McpStoreError) || error.code !== "SECRET_VALUE") throw error;
          refused = true;
          plan.secretNames.push({ layer, server: s.name, kind, key });
          plan.blocked.push(`${layer} MCP server ${s.name}: ${error.message}`);
        }
      }
      if (refused) return;
      let name = s.name.trim();
      if (names.has(lower)) {
        let n = 2;
        while (names.has(`${lower}-${n}`)) n += 1;
        name = `${name}-${n}`;
        note(s.name, "renamed", name);
      }
      names.add(name.toLowerCase());
      const id =
        s.credential_id && !usedIds.has(s.credential_id) && !getMcpServer(s.credential_id, { includeDeleted: true })
          ? s.credential_id
          : stableUuid("server", layer, scope.root ?? "", s.name, String(index));
      usedIds.add(id);
      const remote = s.transport !== "stdio" ? s : null;
      const vaultBacked = !!s.credential_id || remote?.auth === "oauth" || remote?.auth === "header";
      const planned: PlannedServer = {
        input: {
          id,
          name,
          transport: s.transport,
          source: `imported:${layer}`,
          url: remote?.url ?? null,
          command: s.transport === "stdio" ? s.command : null,
          args: s.transport === "stdio" ? (s.args ?? null) : null,
          cwd: s.transport === "stdio" ? (s.cwd ?? null) : null,
          listenUrl: s.transport === "stdio" ? (s.listen_url ?? null) : null,
          env: s.env ?? null,
          headers: remote?.headers ?? null,
          auth: remote?.auth ?? "none",
          headerName: remote?.header_name ?? null,
          headerNames: remote?.header_names ?? null,
          oauthClientId: remote?.oauth_client_id ?? null,
          oauthScopes: remote?.oauth_scopes ?? null,
          oauthClientMode: remote?.oauth_client_mode ?? null,
          repoId: scope.repoId,
          enabled: s.enabled !== false,
          toolPermissions: toolPermissions(s),
        },
        ...(vaultBacked
          ? {
              accountId: stableUuid("account", id),
              oldKey: mcpCredentialKey(s.credential_id, remote?.url, scope.secretRoot),
            }
          : {}),
      };
      if (layer === "user") userByName.set(s.name, planned);
      out.push(planned);
    });
  };

  const user = readSettingsFile(userSettingsPath());
  if (user.error) plan.blocked.push(`user settings file is unreadable: ${user.error}`);
  else add("user", serverEntries(user.doc, "user"), plan.servers, { repoId: null });

  const targets = knownTargets();
  for (const root of targets.roots) {
    const file = await trustedRepoLocalFile(root, plan.warnings);
    if (file === undefined) continue;
    const read = readSettingsFile(file);
    if (read.error) {
      plan.blocked.push(`repository settings file is unreadable: ${read.error}`);
      continue;
    }
    add("repo-local", serverEntries(read.doc, "repo-local"), repoRows, { repoId: projectIdForRoot(root), root, secretRoot: root });
  }
  for (const checkout of targets.workspaces) {
    const main = personalRepoRoot(checkout);
    if (checkout === main) continue;
    const file = await trustedRepoLocalFile(checkout, plan.warnings, true);
    if (file === undefined) continue;
    const read = readSettingsFile(file);
    if (read.error) {
      plan.blocked.push(`workspace settings file is unreadable: ${read.error}`);
      continue;
    }
    add("workspace-local", serverEntries(read.doc, "workspace-local"), workspaceRows, {
      repoId: projectIdForRoot(main),
      root: checkout,
      secretRoot: checkout,
    });
  }
  // Workspace entries resolved ahead of repository entries; creation order keeps that for endpoint de-duplication.
  plan.servers.push(...workspaceRows, ...repoRows);
  return plan;
}

export interface McpImportDeps {
  vault: OAuthVault;
  /** Resolves once the host's durable vault has been restored; copying earlier would persist over it. */
  vaultSeeded: () => Promise<void>;
  /** Acknowledged durable write of a whole vault snapshot. */
  persist: (snapshot: VaultSnapshot) => Promise<void>;
  /** Hold background vault persists while a staged snapshot is in flight; returns the release. */
  holdVaultPersist?: () => () => void;
  /** After the rows commit: move sessions and gateways onto the store, resolving once every gateway reloaded.
   *  Runs outside the vault locks so calls already queued on an old key can finish first. */
  afterImport?: () => Promise<void>;
}

function emptyReport(status: McpImportReport["status"]): McpImportReport {
  return {
    status,
    servers: 0,
    accounts: 0,
    exclusions: 0,
    vaultCopies: 0,
    vaultRecopies: 0,
    notes: [],
    secretNames: [],
    warnings: [],
    blocked: [],
  };
}

interface VaultCopy {
  oldKey: string;
  accountKey: string;
  copied: VaultSnapshot[string];
}

async function withPersistHeld<T>(deps: McpImportDeps, run: () => Promise<T>): Promise<T> {
  const release = deps.holdVaultPersist?.();
  try {
    return await run();
  } finally {
    release?.();
  }
}

/** Keys are taken in sorted order inside the settings lock, the order every credential transaction uses. */
function withKeys<T>(vault: OAuthVault, keys: readonly string[], run: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(keys)].sort();
  return sorted.reduceRight<() => Promise<T>>((inner, key) => () => vault.exclusive(key, inner), run)();
}

/**
 * One-time import of today's TOML MCP servers into zeros.db. The TOML files are only read, so an older app keeps
 * working from them. The plan is read inside the settings lock, after the host's vault has been restored, so a
 * concurrent save is either in it or sees the store active and is refused. Credentials are copied (never moved: a
 * legacy URI key may serve two servers) to each new account's key and durably persisted before the rows and the
 * completion flag commit in one transaction; a refused persist leaves nothing behind and the next boot retries with
 * the same ids.
 */
export async function importMcpServersFromToml(deps: McpImportDeps): Promise<McpImportReport> {
  if (!mcpLocalStoreEnabled()) return emptyReport("disabled");
  if (readLocalFlag(MCP_TOML_IMPORT_FLAG) !== null) return emptyReport("already");
  const { vault } = deps;
  let seeded = false;
  const seed = deps.vaultSeeded().then(() => {
    seeded = true;
  });
  const copies: VaultCopy[] = [];

  const attempt = (): Promise<McpImportReport | "needs-seed"> =>
    vault.exclusive(MCP_SETTINGS_LOCK, async () => {
      if (readLocalFlag(MCP_TOML_IMPORT_FLAG) !== null) return emptyReport("already");
      const plan = await planMcpTomlImport();
      const report: McpImportReport = {
        ...emptyReport("blocked"),
        notes: plan.notes,
        secretNames: plan.secretNames,
        warnings: plan.warnings,
        blocked: plan.blocked,
      };
      if (plan.blocked.length) return report;
      const withAccounts = plan.servers.filter((server) => server.accountId);
      // Never wait for the seed while holding the settings lock: an unreadable host vault never sends one.
      if (withAccounts.length && !seeded) return "needs-seed";
      // Each old key fences OAuth refresh of the entry being copied.
      return withKeys(vault, withAccounts.map((server) => server.oldKey!), () =>
        withPersistHeld(deps, async () => {
          const staged = vault.snapshot();
          const planned: VaultCopy[] = [];
          for (const server of withAccounts) {
            const saved = staged[server.oldKey!];
            // oauthConfig travels unchanged so bindOAuth keeps the tokens.
            if (saved) planned.push({ oldKey: server.oldKey!, accountKey: mcpAccountKey(server.accountId!), copied: structuredClone(saved) });
          }
          if (planned.length) {
            for (const { accountKey, copied } of planned) staged[accountKey] = structuredClone(copied);
            await deps.persist(staged);
          }
          const db = openZerosDb();
          const done = db.transaction(() => {
            if (readLocalFlag(MCP_TOML_IMPORT_FLAG) !== null) return false;
            for (const server of plan.servers) {
              insertMcpServer(server.input);
              if (server.accountId) addMcpAccount(server.input.id, { id: server.accountId });
            }
            for (const { serverId, repoId } of plan.exclusions) setMcpServerUsedInRepo(serverId, repoId, false);
            db.prepare(
              `INSERT INTO settings (key, value, scope, version, created_at, updated_at)
               VALUES (?, '1', 'local', 1, datetime('now'), datetime('now'))`,
            ).run(MCP_TOML_IMPORT_FLAG);
            return true;
          })();
          if (!done) return emptyReport("already");
          for (const { accountKey, copied } of planned) vault.replaceEntry(accountKey, copied);
          copies.push(...planned);
          return {
            ...report,
            status: "imported" as const,
            servers: plan.servers.length,
            accounts: withAccounts.length,
            exclusions: plan.exclusions.length,
            vaultCopies: planned.length,
          };
        }),
      );
    });

  let result = await attempt();
  while (result === "needs-seed") {
    await seed;
    result = await attempt();
  }
  if (result.status !== "imported") return result;
  await deps.afterImport?.();
  try {
    return { ...result, vaultRecopies: await recopyRotatedCredentials(deps, copies) };
  } catch {
    // The rows are committed; only a sign-in refreshed mid-import may need repeating.
    return { ...result, vaultRecopyFailed: true };
  }
}

/**
 * A call queued on an old key before the gateways moved can still refresh there after the import, rotating the
 * refresh token the account copy holds. Once every gateway uses the account keys, carry such changes across, under
 * the same locks and with an acknowledged persist. An account the new gateways already refreshed keeps its tokens.
 */
async function recopyRotatedCredentials(deps: McpImportDeps, copies: readonly VaultCopy[]): Promise<number> {
  if (!copies.length) return 0;
  const { vault } = deps;
  return vault.exclusive(MCP_SETTINGS_LOCK, () =>
    withKeys(vault, copies.flatMap(({ oldKey, accountKey }) => [oldKey, accountKey]), () =>
      withPersistHeld(deps, async () => {
        const updates: Array<[string, VaultSnapshot[string]]> = [];
        for (const { oldKey, accountKey, copied } of copies) {
          const current = vault.readEntry(oldKey);
          if (!current || isDeepStrictEqual(current, copied)) continue;
          const account = vault.readEntry(accountKey);
          if (account && !isDeepStrictEqual(account, copied) && account.tokens) continue;
          updates.push([accountKey, current]);
        }
        if (!updates.length) return 0;
        const staged = vault.snapshot();
        for (const [key, value] of updates) staged[key] = structuredClone(value);
        await deps.persist(staged);
        for (const [key, value] of updates) vault.replaceEntry(key, value);
        return updates.length;
      }),
    ),
  );
}
