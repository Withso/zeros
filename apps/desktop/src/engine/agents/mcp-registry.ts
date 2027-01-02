import { mcpAccountKey, mcpCredentialKey } from "./gateway/credential-key";
import { isLoopbackHost } from "./gateway/oauth-url";
import { mcpUrlHasSealedParams } from "./gateway/resource-headers";
import { cloudToolPermissions, type GatewayToolPermissions } from "./gateway/tool-permissions";
// ──────────────────────────────────────────────────────────
// MCP registry helpers — normalize before handing to adapters.
// ──────────────────────────────────────────────────────────
//
// The gateway holds one MCP server registry (AgentGateway.mcpServers) and
// fans it out to all three agent adapters. Before that fan-out we collapse
// duplicates so nothing double-loads — a repeated endpoint would offer its
// tools twice, and the agents key their injected MCP maps by name (a second
// same-name entry would silently overwrite the first on Claude/Cursor, or
// deep-merge oddly on Codex).

import { stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  personalRepoRoot,
  personalWorkspaceRoot,
  workspaceSettingsPath,
  assertRegularSettingsPath,
} from "../settings/personal-repo";

import { runFile } from "../git/git-exec";
import {
  managedSettingsPath,
  readSettingsFile,
  repoLocalSettingsPath,
  userSettingsPath,
} from "../settings/files";
import {
  mcpServerSchema,
  sanitizeLayer,
  type McpSettingsServer,
  type RawSettingsDoc,
  type SettingsLayerName,
} from "../settings/schema";
import { projectIdForRoot } from "../db/projects";
import { listMcpServers, mcpAccountForRepo, mcpServerIdsOffInRepo, type McpServerRecord } from "../db/mcp-servers";
import { mcpLocalStoreActive } from "../settings/mcp-local-store";
import type { McpServerRegistration } from "./types";
import { INVALID_SAVED_VARIABLE_NAME, type UnavailableMcpServer } from "./mcp-registration";
import { mcpSecretEnvAlias } from "@zeros/protocol/mcp-secrets";

/** De-duplicate the MCP registry, FIRST-WINS (registry order = precedence,
 *  so a Zeros "shared" entry placed ahead of a later dupe wins). Two kinds
 *  of duplicate are dropped:
 *   - same `name` — agents key by name; a duplicate would clobber/merge.
 *   - same endpoint (`url`) under a different name — would connect to the
 *     same server twice, doubling its tools.
 *
 *  Scope note: this deduplicates the Zeros registry against itself. Native
 *  pass-through agent configuration remains outside this registry.
 *  `endpoints: false` keeps same-endpoint entries under different names:
 *  both run (D49) runs This computer's server beside a Zeros one at the
 *  same address. */
export function dedupeMcpServers(
  servers: readonly McpServerRegistration[],
  { endpoints = true }: { endpoints?: boolean } = {},
): McpServerRegistration[] {
  const seenNames = new Set<string>();
  const seenTargets = new Set<string>();
  const out: McpServerRegistration[] = [];
  for (const s of servers) {
    // Endpoint identity: the URL for http, the command line for stdio — two
    // entries pointing at the same server (under different names) are dupes.
    const target =
      s.transport !== "stdio"
        ? `${s.transport}:${s.url}`
        : `stdio:${JSON.stringify([s.command, s.args ?? [], s.cwd ?? ""])}`;
    if (seenNames.has(s.name) || (endpoints && seenTargets.has(target))) continue;
    seenNames.add(s.name);
    seenTargets.add(target);
    out.push(s);
  }
  return out;
}

/** Sentinel an `env`/`headers` VALUE carries when its real value lives in the OS
 *  Keychain, not the settings file. The engine STRIPS these from the registry by
 *  construction (below), so a secret can never reach an adapter's MCP config —
 *  which for Codex would land on the `-c mcp_servers.x.env=…` command line (a
 *  `ps` leak). The renderer instead couriers the real value into the agent's
 *  PROCESS env; an stdio server inherits it (headers can't inherit → http
 *  secrets wait for the gateway). MUST match the renderer's copy
 *  (apps/desktop/src/renderer/features/agent/mcp-secrets.ts). */
export const MCP_SECRET_SENTINEL = "${zeros.secret}";

/** Drop any entry whose value is the Keychain sentinel — those are provided via
 *  the agent's process env (the renderer's courier), never written into config
 *  we hand an agent. Returns undefined when nothing survives. */
function stripSecretSentinels(
  map: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!map) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    if (v === MCP_SECRET_SENTINEL) continue;
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Map one validated settings entry to a gateway registration: drop the
 *  `enabled`/`transport` bookkeeping into the discriminated shape, strip any
 *  Keychain-sentinel secrets (never put a secret in MCP config — see above),
 *  omit empty optionals. */
function toRegistration(s: McpSettingsServer, repoRoot?: string, credentialKey?: string): McpServerRegistration {
  if (s.transport === "stdio") {
    const env = stripSecretSentinels(s.env);
    const envFromEnv = s.credential_id ? Object.fromEntries(Object.entries(s.env ?? {}).filter(([, value]) => value === MCP_SECRET_SENTINEL)
      .map(([name]) => [name, mcpSecretEnvAlias(s.credential_id!, name)])) : {};
    return {
      name: s.name,
      transport: "stdio",
      command: s.command,
      ...(s.cwd ? { cwd: s.cwd } : {}),
      ...(s.args ? { args: s.args } : {}),
      ...(env ? { env } : {}),
      ...(Object.keys(envFromEnv).length ? { envFromEnv, credentialKey: credentialKey ?? mcpCredentialKey(s.credential_id, undefined, repoRoot) } : {}),
      ...(s.listen_url ? { listenUrl: s.listen_url } : {}),
    };
  }
  const headers = stripSecretSentinels(s.headers);
  return {
    name: s.name,
    transport: s.transport,
    url: s.url,
    ...(headers ? { headers } : {}),
  };
}

/** Project a single resolved/merged settings doc's `[[mcp.servers]]` into the
 *  registry shape. Each entry is re-validated against the same zod union the
 *  sanitizer used — cheap, and safe for any caller (a raw doc, a test fixture).
 *  An `enabled: false` entry is kept in the file but DROPPED here. Reads the
 *  MERGED doc, so for layered composition use `resolveMcpServers` instead
 *  (arrays replace whole on merge — the merged doc only has the top layer's). */
export function mcpServersFromSettings(
  effective:
    | RawSettingsDoc
    | { mcp?: { servers?: unknown } }
    | null
    | undefined,
): McpServerRegistration[] {
  const raw = (effective as { mcp?: { servers?: unknown } } | null | undefined)
    ?.mcp?.servers;
  if (!Array.isArray(raw)) return [];
  const out: McpServerRegistration[] = [];
  for (const entry of raw) {
    const parsed = mcpServerSchema.safeParse(entry);
    if (!parsed.success || parsed.data.enabled === false) continue;
    // Gateway-managed (auth:"oauth"|"header") servers are fronted by the gateway,
    // not injected directly — keep them out of the direct registry (mirrors the
    // resolveMcpServers partition).
    if (
      parsed.data.transport !== "stdio" &&
      (parsed.data.auth === "oauth" || parsed.data.auth === "header" || mcpUrlHasSealedParams(parsed.data.url))
    ) {
      continue;
    }
    out.push(toRegistration(parsed.data));
  }
  return out;
}

/** Layers that may declare MCP servers, HIGHEST precedence FIRST. Dedup is
 *  first-wins, so a server managed policy defines overrides a same-named one
 *  from the repo or user file, and a repo-local server overrides a same-named
 *  user one (the more specific scope wins — matching the settings resolver).
 *  `repo-local` only contributes when the caller passes a repoRoot (a
 *  per-session resolve). Workspace-local overrides use the same ignored and
 *  untracked file gate. The retired committed settings file never contributes. */
const MCP_LAYER_PRECEDENCE: readonly SettingsLayerName[] = [
  "managed",
  "workspace-local",
  "repo-local",
  "user",
];

/** A server routed through the Zeros MCP gateway (auth:"oauth") rather than
 *  injected directly — the gateway brokers OAuth 2.1 once + holds the token +
 *  fronts the server's tools on localhost. Consumed by the gateway host and
 *  surfaced here so the partition stays stable and testable. */
export interface GatewayBackend {
  /** What a session's list of tools names it by: its zeros.db row or its
   *  control-plane id. Absent for a settings-file server, which goes by name. */
  serverId?: string;
  /** Native organisation broker; tokens remain in the control plane. The
   * identity fences gateway reuse across account and workspace admissions. */
  authorizationKey?: string;
  authorization?: (force: boolean, signal?: AbortSignal) => Promise<Record<string, string>>;
  credentialKey?: string;
  headerNames?: string[];
  variables?: Record<string, string>;
  sealedHeaders?: string[];
  clientMode?: "auto" | "metadata" | "dynamic" | "custom";
  /** A personal backend on this machine may use loopback HTTP, as its
   *  connection check does. Organisation backends never set it. */
  allowLoopback?: boolean;
  name: string;
  /** Omitted by older callers: Streamable HTTP. */
  transport?: "http" | "sse";
  url: string;
  /** "oauth" = the gateway brokers OAuth 2.1; "header" = the gateway adds a static
   *  auth header whose VALUE lives in the engine vault (never in settings). */
  auth: "oauth" | "header";
  /** For auth:"header": the header name (e.g. "Authorization"). The value is held
   *  by the gateway vault, keyed by the backend's canonical resource URI. */
  headerName?: string;
  /** For auth:"header": any NON-secret plain headers to also send (e.g. a custom
   *  header alongside the brokered auth one — kept in settings, never secret). */
  headers?: Record<string, string>;
  /** For auth:"oauth": a pre-registered client_id (no-DCR providers). Non-secret. */
  clientId?: string;
  scopes?: string[];
  /** Tool NAMES the user turned off. The gateway filters these out of the
   *  aggregated set it serves. */
  disabledTools?: string[];
  /** Off, Ask and Allow per tool and per group (gateway/tool-permissions.ts).
   *  Off hides a tool; Ask waits for the person in the calling chat. */
  toolPermissions?: GatewayToolPermissions;
  /** An organization server: the person's own rules (U9), applied beside
   *  `toolPermissions`, the stricter mode winning for each tool. */
  memberToolPermissions?: GatewayToolPermissions;
  /** The zeros.db row of a This computer server, so "Always allow" can be saved. */
  storeId?: string;
  /** A Zeros server (Myself, or the organization's) whose tool rules the
   *  person may change: saves Always allow in the control plane, which checks
   *  that authority again. Absent: the card offers no Always allow. */
  alwaysAllow?: (tool: string, readOnly: boolean) => Promise<void>;
  /** The account it signs in as, by its address or name: an Ask card says
   * "· as ada@acme.example" (Cust-MCP-Chat #1). Display only. */
  account?: string;
  source: SettingsLayerName;
}

export interface ResolvedMcpRegistry {
  /** Directly-injected servers (everything except auth:"oauth"). */
  servers: McpServerRegistration[];
  /** Parallel to `servers`: the layer each surviving server came from (badges). */
  sources: SettingsLayerName[];
  /** Gateway-managed (auth:"oauth") servers, partitioned out of direct injection. */
  gatewayBackends: GatewayBackend[];
  /** Enabled servers whose saved entry cannot be used as written (a
   *  hand-edited variable name). Chats start without them and list them. */
  unavailable: UnavailableMcpServer[];
  /** Names turned off here (`enabled: false`) that no more specific entry
   *  runs. Each shadows that name in less specific sources, organization
   *  and Myself servers included (D91). */
  disabled?: string[];
  /** Human-readable notes (e.g. a committed-repo stdio server that was gated). */
  warnings: string[];
  /** Tools turned Off, by direct server name. Only a gateway route can apply
   *  them; a direct registration cannot hide a tool. */
  directDisabledTools?: Record<string, string[]>;
  /** This computer servers for every repository that Used in leaves out of
   *  this one, by name, unless another source runs or turns off that name.
   *  The chat's Tools list shows them as Off for this repository (U6). */
  offHere?: string[];
}

/** Read a settings file's parsed doc for resolution — a malformed layer
 *  contributes no servers (never fail the whole resolve / an agent spawn). */
function readLayerDoc(filePath: string): unknown {
  const r = readSettingsFile(filePath);
  return r.error ? undefined : r.doc;
}

/** Cache Git's personal-file verdict only while the file, index, and local
 * ignore inputs are unchanged. Checks remain asynchronous; a forced add or
 * ignore-file edit revokes a previous verdict before the next session. */
interface RepoLocalTrustVerdict {
  signature: string;
  trusted: boolean;
  checkedAt: number;
}
const repoLocalTrustCache = new Map<string, RepoLocalTrustVerdict>();
const UNTRUSTED_VERDICT_TTL_MS = 30_000;
/** Repos-with-repo-local-settings count is tiny in practice; the cap only
 *  bounds a pathological long-lived engine. Eviction is oldest-insert. */
const TRUST_CACHE_MAX_ENTRIES = 256;

async function personalTrustSignature(
  root: string,
  relative: string,
): Promise<string | null> {
  // Submodules and unusual external Git directories recheck asynchronously;
  // only ordinary main checkouts have all verdict inputs at these paths.
  if (!(await stat(path.join(root, ".git")).catch(() => null))?.isDirectory())
    return null;
  const signatures = await Promise.all(
    [
      relative,
      ".git/index",
      ".git/info/exclude",
      ".gitignore",
      ".zeros/.gitignore",
    ].map(async (name) => {
      const value = await stat(path.join(root, name)).catch(() => null);
      return value
        ? [value.dev, value.ino, value.mtimeMs, value.ctimeMs, value.size]
        : null;
    }),
  );
  return JSON.stringify(signatures);
}

/** Run `git check-ignore` off the event loop. Exit 0 = trusted; any failure
 *  (exit 1 "not ignored", exit 128, timeout, missing git) = fail closed. */
async function gitConfirmsIgnoredUntracked(
  repoRoot: string,
  relative: string,
): Promise<boolean> {
  try {
    await runFile(
      "git",
      ["-C", repoRoot, "check-ignore", "--quiet", "--", relative],
      { timeoutMs: 2_000 },
    );
    return true;
  } catch {
    return false;
  }
}

/** Read repo-local MCP only when Git confirms the file is personal state.
 * `.gitignore` cannot make an already-tracked file safe: `git check-ignore`
 * deliberately omits tracked paths, so status 0 proves both properties needed
 * here (ignored and not tracked). Fail closed when Git cannot establish that
 * trust boundary. Async on purpose: the engine is single-threaded under Bun,
 * and the old spawnSync here blocked ALL HTTP/WS handling for the duration of
 * a git subprocess on every agent-session spawn. */
async function readTrustedRepoLocalDoc(
  repoRoot: string,
  warnings: string[],
  workspace = false,
): Promise<unknown> {
  const filePath = await trustedRepoLocalFile(repoRoot, warnings, workspace);
  return filePath === undefined ? undefined : readLayerDoc(filePath);
}

/** The personal settings file the resolver would read for this checkout, or
 * undefined when there is none or Git does not confirm it (with a warning).
 * The one-time zeros.db import uses the same gate. */
export async function trustedRepoLocalFile(
  repoRoot: string,
  warnings: string[],
  workspace = false,
): Promise<string | undefined> {
  const legacy = repoLocalSettingsPath(repoRoot);
  let filePath = workspace ? workspaceSettingsPath(repoRoot) : legacy;
  if (workspace && filePath !== legacy && existsSync(legacy)) {
    if (existsSync(filePath)) {
      warnings.push(
        "mcp.servers: both workspace settings filenames exist; consolidate the private overrides first",
      );
      return undefined;
    }
    filePath = legacy; // compatibility until the settings reader renames it
  }
  const relative = path.relative(repoRoot, filePath);
  try {
    assertRegularSettingsPath(
      repoRoot,
      relative as ".zeros/settings.toml" | ".zeros/settings.local.toml",
    );
    await stat(filePath);
  } catch {
    return undefined; // no repo-local file — the common case; no git needed
  }

  const cached = repoLocalTrustCache.get(filePath);
  const signature = await personalTrustSignature(repoRoot, relative);
  let trusted: boolean;
  if (
    cached &&
    signature !== null &&
    cached.signature === signature &&
    (cached.trusted || Date.now() - cached.checkedAt < UNTRUSTED_VERDICT_TTL_MS)
  ) {
    trusted = cached.trusted;
  } else {
    trusted = await gitConfirmsIgnoredUntracked(repoRoot, relative);
    if (repoLocalTrustCache.size >= TRUST_CACHE_MAX_ENTRIES) {
      const oldest = repoLocalTrustCache.keys().next().value;
      if (oldest !== undefined) repoLocalTrustCache.delete(oldest);
    }
    if (signature !== null)
      repoLocalTrustCache.set(filePath, {
        signature,
        trusted,
        checkedAt: Date.now(),
      });
  }

  if (!trusted) {
    warnings.push(
      `mcp.servers: ignored ${relative} because Git does not confirm it as an untracked, ignored personal settings file`,
    );
    return undefined;
  }
  return filePath;
}

/** Resolve the effective MCP registry from the USER file plus MANAGED policy
 *  — the boot/global view (engine boot-load, gateway backends, Customize tab).
 *  No repo layer, so no git subprocess: stays synchronous for its callers
 *  (engine index, workspace service). For a per-session resolve that also
 *  composes the repo's PERSONAL repo-local file, use
 *  `resolveMcpServersForRepo` — async, because establishing the repo-local
 *  trust boundary shells git. */
export function resolveMcpServers(): ResolvedMcpRegistry {
  const stored = resolveStoredMcpServers();
  if (stored) return stored;
  return composeMcpRegistry(
    {
      user: readLayerDoc(userSettingsPath()),
      managed: readLayerDoc(managedSettingsPath()),
    },
    [],
  );
}

/** Resolve the effective MCP registry for one session: USER + MANAGED plus the
 *  repo's PERSONAL `.zeros/settings.local.toml`. Async on purpose — the
 *  repo-local trust check shells `git check-ignore` (cached, see
 *  `repoLocalTrustCache`), and the engine's single Bun thread must never block
 *  on a subprocess during an agent spawn. */
export async function resolveMcpServersForRepo(
  repoRoot: string,
): Promise<ResolvedMcpRegistry> {
  const stored = resolveStoredMcpServers(repoRoot);
  if (stored) return stored;
  const warnings: string[] = [];
  const main = personalRepoRoot(repoRoot);
  const checkout = personalWorkspaceRoot(repoRoot);
  const [repoLocal, workspaceLocal] = await Promise.all([
    readTrustedRepoLocalDoc(main, warnings),
    checkout !== main
      ? readTrustedRepoLocalDoc(checkout, warnings, true)
      : undefined,
  ]);
  return composeMcpRegistry(
    {
      user: readLayerDoc(userSettingsPath()),
      managed: readLayerDoc(managedSettingsPath()),
      "repo-local": repoLocal,
      "workspace-local": workspaceLocal,
    },
    warnings,
    main,
    checkout,
  );
}

function isLoopbackUrl(raw: string): boolean {
  try {
    return isLoopbackHost(new URL(raw).hostname);
  } catch {
    return false;
  }
}

/** Compose per-layer raw docs into the effective registry: highest precedence
 *  first, dedup first-wins. Unlike scalar/table settings, `mcp.servers` is an
 *  ARRAY that replaces whole on merge — so we read each layer's OWN array and
 *  concatenate.
 *
 *  The retired committed file never contributes. Repository and workspace
 *  files must be ignored and untracked before adding local servers. Gateway-managed
 *  (auth oauth/header) entries are USER/MANAGED-level only: the one global
 *  gateway boot-loads its backends without a repo context, so a repo-local
 *  gateway entry is skipped with a warning rather than silently never mounted.
 *  The per-layer file model is kept local here to isolate it from this
 *  security-sensitive resolver. */
/** With the local store on and imported, This computer servers come from
 *  zeros.db: the repository's rows, then rows for every repository minus those
 *  Used in leaves out there (excluded, or New repositories off and not named). Managed policy is still read live and wins. The
 *  user, repository and workspace TOML layers are not read. Null keeps TOML
 *  as the source, including when the database cannot be read. */
function resolveStoredMcpServers(repoRoot?: string): ResolvedMcpRegistry | null {
  if (!mcpLocalStoreActive()) return null;
  try {
    const repoId = repoRoot ? projectIdForRoot(personalRepoRoot(repoRoot)) : null;
    const rows = listMcpServers({ repoId, order: "created" });
    const excluded = new Set(repoId ? mcpServerIdsOffInRepo(repoId) : []);
    const stored = [
      ...rows.filter((row) => row.repoId !== null),
      ...rows.filter((row) => row.repoId === null && !excluded.has(row.id)),
    ].map((row) => storedEntry(row, repoId));
    const registry = composeEntries([...layerEntries("managed", readLayerDoc(managedSettingsPath())), ...stored], []);
    const offHere = excludedHere(rows.filter((row) => row.repoId === null && row.enabled && excluded.has(row.id)), registry);
    return offHere.length ? { ...registry, offHere } : registry;
  } catch (error) {
    console.warn("[agents] MCP store unavailable; reading settings files:", error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** The names of `rows` no resolved entry uses, once each. */
function excludedHere(rows: readonly McpServerRecord[], registry: ResolvedMcpRegistry): string[] {
  const used = new Set([
    ...registry.servers.map((server) => server.name), ...registry.gatewayBackends.map((backend) => backend.name),
    ...registry.unavailable.map((server) => server.name), ...(registry.disabled ?? []),
  ].map((name) => name.toLowerCase()));
  const names = new Map<string, string>();
  for (const row of rows) if (!used.has(row.name.toLowerCase()) && !names.has(row.name.toLowerCase())) names.set(row.name.toLowerCase(), row.name);
  return [...names.values()];
}

function storedSource(row: McpServerRecord): SettingsLayerName {
  switch (row.source) {
    case "imported:user":
      return "user";
    case "imported:repo-local":
      return "repo-local";
    case "imported:workspace-local":
      return "workspace-local";
    default:
      return row.repoId === null ? "user" : "repo-local";
  }
}

/** The settings-file shape of a stored row, so both sources share one resolver.
 *  A row with an account keeps its secrets in the vault under that account;
 *  one without (legacy Keychain values) only drops its markers, as before. */
function storedEntry(row: McpServerRecord, repoId: string | null): ComposeEntry {
  const account = mcpAccountForRepo(row.id, repoId ?? "");
  const toolPermissions = storedToolPermissions(row);
  const off = mcpOffTools(row);
  return {
    raw: mcpStoredServerSettings(row, !!account), layer: storedSource(row), serverId: row.id,
    ...(account ? { credentialKey: mcpAccountKey(account.id) } : {}),
    ...(account && (account.identity ?? account.label) ? { account: (account.identity ?? account.label)! } : {}),
    ...(off.length ? { offTools: off } : {}),
    // The row id lets an Ask card save Always allow; without Ask there is nothing to save.
    ...(toolPermissions ? { toolPermissions, storeId: row.id } : {}),
  };
}

/** The rules beyond Off, for the gateway. Off already travels as `disabled_tools`. */
function storedToolPermissions(row: McpServerRecord): GatewayToolPermissions | undefined {
  const tools = Object.fromEntries(Object.entries(row.toolPermissions.tools ?? {}).filter(([, mode]) => mode !== "off"));
  const defaults = row.toolPermissions.defaults && Object.values(row.toolPermissions.defaults).some((mode) => mode !== undefined && mode !== "allow")
    ? row.toolPermissions.defaults : undefined;
  if (!defaults && !Object.values(tools).includes("ask")) return undefined;
  return { ...(defaults ? { defaults } : {}), ...(Object.keys(tools).length ? { tools } : {}) };
}

/** Tools turned Off on a stored row, for every transport (the settings-file
 *  shape has no disabled_tools for a command server). */
function mcpOffTools(row: McpServerRecord): string[] {
  return Object.entries(row.toolPermissions.tools ?? {}).filter(([, value]) => value === "off").map(([tool]) => tool);
}

/** A stored row as a `[[mcp.servers]]` entry. Customize reads and edits this
 *  same shape, so a save compares against exactly what the registry runs. */
export function mcpStoredServerSettings(row: McpServerRecord, hasAccount: boolean): Record<string, unknown> {
  const off = mcpOffTools(row);
  // Customize edits Off, Ask and group defaults in the control plane's form.
  // Only stored rows carry it, which is how Customize knows a save keeps them.
  const permissions = { tool_permissions: cloudToolPermissions(row.toolPermissions) };
  const common = {
    ...(hasAccount ? { credential_id: row.id } : {}),
    name: row.name,
    ...(row.env ? { env: row.env } : {}),
    ...(row.enabled ? {} : { enabled: false }),
  };
  return row.transport === "stdio"
    ? {
        ...common,
        transport: "stdio",
        command: row.command,
        ...(row.cwd ? { cwd: row.cwd } : {}),
        ...(row.listenUrl ? { listen_url: row.listenUrl } : {}),
        ...(row.args ? { args: row.args } : {}),
        ...permissions,
      }
    : {
        ...common,
        transport: row.transport,
        url: row.url,
        ...(row.headers ? { headers: row.headers } : {}),
        ...(row.auth !== "none" ? { auth: row.auth } : {}),
        ...(row.headerName ? { header_name: row.headerName } : {}),
        ...(row.headerNames ? { header_names: row.headerNames } : {}),
        ...(row.oauthClientMode ? { oauth_client_mode: row.oauthClientMode } : {}),
        ...(row.oauthClientId ? { oauth_client_id: row.oauthClientId } : {}),
        ...(row.oauthScopes ? { oauth_scopes: row.oauthScopes } : {}),
        ...(off.length ? { disabled_tools: off } : {}),
        ...permissions,
      };
}

function layerEntries(layer: SettingsLayerName, raw: unknown, secretRoot?: string): ComposeEntry[] {
  if (raw === undefined) return [];
  const { doc } = sanitizeLayer(raw, layer);
  const list = (doc.mcp as { servers?: unknown } | undefined)?.servers;
  return Array.isArray(list) ? list.map((entry) => ({ raw: entry, layer, secretRoot })) : [];
}

function composeMcpRegistry(
  rawByLayer: Partial<Record<SettingsLayerName, unknown>>,
  warnings: string[],
  repoRoot?: string,
  workspaceRoot?: string,
): ResolvedMcpRegistry {
  const entries = MCP_LAYER_PRECEDENCE.flatMap((layer) =>
    layerEntries(layer, rawByLayer[layer], layer === "repo-local" ? repoRoot : layer === "workspace-local" ? workspaceRoot : undefined),
  );
  return composeEntries(entries, warnings);
}

/** One declared server in precedence order. Store rows carry their account's
 *  vault key, which replaces the key derived from the settings file. */
interface ComposeEntry {
  raw: unknown;
  layer: SettingsLayerName;
  serverId?: string;
  secretRoot?: string;
  credentialKey?: string;
  /** Store rows only: Ask and group rules, which the settings shape can't hold. */
  toolPermissions?: GatewayToolPermissions;
  storeId?: string;
  /** A stored row's tools turned Off (any transport). */
  offTools?: string[];
  /** A stored row's account, by its address or name, for the Ask card. */
  account?: string;
}

function composeEntries(entries: readonly ComposeEntry[], warnings: string[]): ResolvedMcpRegistry {
  const servers: McpServerRegistration[] = [];
  const sources: SettingsLayerName[] = [];
  const gatewayBackends: GatewayBackend[] = [];
  const unavailable: UnavailableMcpServer[] = [];
  const disabled: string[] = [];
  // Null prototype: any server name, "__proto__" too, is an ordinary key.
  const directDisabledTools: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  const seenNames = new Set<string>();
  const seenTargets = new Set<string>();
  /** Endpoints claimed by an entry without a key of its own: no other entry may use them. */
  const sharedTargets = new Set<string>();
  /** Endpoint plus key of each header sign-in, so two keys for one endpoint both run. */
  const keyedTargets = new Set<string>();

  for (const { raw: entry, layer, serverId, secretRoot, credentialKey, offTools, toolPermissions, storeId, account } of entries) {
    const parsed = mcpServerSchema.safeParse(entry);
    if (!parsed.success) continue;
    // A URL whose query keeps a value in the vault is only ever opened by the gateway, which adds the value;
    // agents never see it. Without other credentials it is a header backend with no headers of its own.
    const s: McpSettingsServer =
      parsed.data.transport !== "stdio" && (parsed.data.auth ?? "none") === "none" && mcpUrlHasSealedParams(parsed.data.url)
        ? {
            ...parsed.data,
            auth: "header",
            header_names: Object.entries(parsed.data.headers ?? {}).filter(([, value]) => value === MCP_SECRET_SENTINEL).map(([name]) => name),
          }
        : parsed.data;
    // Gateway-managed (auth:"oauth"|"header") servers are NOT injected
    // directly — the global gateway brokers auth + fronts them. Partition
    // them out (same name/url dedup namespace as direct servers, so a name
    // can't be both).
    if (
      s.transport !== "stdio" &&
      (s.auth === "oauth" || s.auth === "header")
    ) {
      if (s.enabled === false) {
        if (!seenNames.has(s.name)) disabled.push(s.name);
        seenNames.add(s.name);
        continue;
      }
      const target = `${s.transport}:${s.url}`;
      const key = credentialKey ?? (s.credential_id || secretRoot ? mcpCredentialKey(s.credential_id, s.url, secretRoot) : undefined);
      // A header sign-in with its own key (an account, or a server's saved values) is a different account on the
      // same endpoint: two servers that differ only by their key both run. OAuth binds to the URL and keeps it.
      const signIn = s.auth === "header" && key ? `${target}\0${key}` : null;
      if (seenNames.has(s.name) || (signIn ? sharedTargets.has(target) || keyedTargets.has(signIn) : seenTargets.has(target))) continue;
      seenNames.add(s.name);
      seenTargets.add(target);
      if (signIn) keyedTargets.add(signIn);
      else sharedTargets.add(target);
      gatewayBackends.push({
        name: s.name,
        ...(serverId ? { serverId } : {}),
        ...(key ? { credentialKey: key } : {}),
        ...(s.header_names ? { headerNames: s.header_names } : {}),
        ...(s.oauth_client_mode ? { clientMode: s.oauth_client_mode } : {}),
        ...(s.transport === "sse" ? { transport: "sse" as const } : {}),
        url: s.url,
        ...(isLoopbackUrl(s.url) ? { allowLoopback: true } : {}),
        auth: s.auth,
        ...(s.env ? { variables: s.env } : {}),
        ...(s.headers ? { sealedHeaders: Object.entries(s.headers).filter(([, value]) => value === MCP_SECRET_SENTINEL).map(([name]) => name) } : {}),
        ...(s.headers && Object.keys(s.headers).length ? { headers: stripSecretSentinels(s.headers) } : {}),
        ...(s.auth === "header"
          ? {
              headerName: s.header_name || "Authorization",
              ...(s.headers && Object.keys(s.headers).length
                ? { headers: stripSecretSentinels(s.headers) }
                : {}),
            }
          : {}),
        ...(s.auth === "oauth" && s.oauth_client_id
          ? { clientId: s.oauth_client_id }
          : {}),
        ...(s.auth === "oauth" && s.oauth_scopes?.length ? { scopes: s.oauth_scopes } : {}),
        ...(s.disabled_tools && s.disabled_tools.length
          ? { disabledTools: s.disabled_tools }
          : {}),
        ...(toolPermissions ? { toolPermissions } : {}),
        ...(storeId ? { storeId } : {}),
        ...(account ? { account } : {}),
        source: layer,
      });
      continue;
    }
    // A disabled entry shadows the same name in less specific layers.
    if (s.enabled === false) {
      if (!seenNames.has(s.name)) disabled.push(s.name);
      seenNames.add(s.name);
      continue;
    }
    const target =
      s.transport !== "stdio"
        ? `${s.transport}:${s.url}`
        : `stdio:${JSON.stringify([s.command, s.args ?? [], s.cwd ?? ""])}`;
    if (seenNames.has(s.name) || seenTargets.has(target)) continue; // first-wins = higher precedence
    seenNames.add(s.name);
    seenTargets.add(target);
    sharedTargets.add(target);
    let reg: McpServerRegistration;
    try {
      reg = toRegistration(s, secretRoot, credentialKey);
    } catch {
      // The entry keeps its name, so a less specific layer's server of the
      // same name cannot silently stand in for it.
      unavailable.push({ name: s.name, detail: INVALID_SAVED_VARIABLE_NAME });
      continue;
    }
    servers.push(reg);
    sources.push(layer);
    const off = offTools ?? (s.transport !== "stdio" ? s.disabled_tools : undefined);
    if (off?.length) directDisabledTools[s.name] = [...off];
  }
  return { servers, sources, gatewayBackends, unavailable, disabled, warnings,
    ...(Object.keys(directDisabledTools).length ? { directDisabledTools } : {}) };
}
