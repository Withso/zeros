// MCP servers configured in Zeros for a workspace of several repositories: each
// repository's servers, resolved exactly as for a workspace of one, delivered
// together. An organization-wide server resolves the same for every repository
// and appears once. The same server name configured differently in two
// repositories keeps the first repository's (in the workspace's order) and says
// so in the log, by name only. Sign-in for a server uses the repository that
// delivered it, so a server only a later repository has still signs in.
// With both run, one server can be renamed in one repository and not in
// another, so a server already delivered under another name is not repeated.
// A name configured in any of the repositories wins over a name both run
// generated in another: the generated one moves on to its next free name.
import { withSystemTx, type Tx } from "../db.js";
import { mcpAccounts, withMcpAccountNames } from "../mcp/accounts.js";
import { mcpNameNamespace, mcpOrganizationAlias } from "../mcp/model.js";
import type { McpAuthorization, McpOAuth } from "../mcp/oauth.js";
import { mcpConfiguredName, mcpGeneratedSuffix, mcpNotFound, uuid, withMcpGeneratedName, type CloudMcpRepositoryTarget, type McpStore } from "../mcp/store.js";
import type { RuntimeMcpServer } from "./contract.js";
import type { CloudV2Workspace } from "./store.js";
import { otherRepositories } from "./workspace-repositories.js";

const LIMIT = 128;
/** The worker keys each server by its name and ID and names no features, so
 * MCP_BOTH_RUN alone decides both-run for cloud turns and their sign-ins. */
const CLOUD_DELIVERY = { bothRun: true } as const;

type RepositoryServers = { repository: string; admitted: CloudMcpRepositoryTarget | undefined; servers: readonly RuntimeMcpServer[] };

function merged<T extends Pick<RepositoryServers, "repository" | "servers">>(perRepository: readonly T[], log: (line: string) => void) {
  const configured = new Set(perRepository.flatMap(source => source.servers)
    .filter(server => mcpConfiguredName(server) === undefined).map(server => mcpNameNamespace(server.name)));
  const byName = new Map<string, { server: RuntimeMcpServer; source: T }>(), ids = new Set<string>();
  for (const source of perRepository) for (let server of source.servers) {
    const original = mcpConfiguredName(server);
    if (original !== undefined && !ids.has(server.id)) {
      const taken = new Set([...configured, ...[...byName.keys()].map(mcpNameNamespace)]);
      if (taken.has(mcpNameNamespace(server.name)))
        server = withMcpGeneratedName(server, mcpOrganizationAlias(original, server.id, taken, mcpGeneratedSuffix(server)));
    }
    const kept = byName.get(server.name);
    if (!kept) {
      if (!ids.has(server.id)) { byName.set(server.name, { server, source }); ids.add(server.id); }
      continue;
    }
    if (kept.server.id !== server.id)
      log(`[cloud-v2] mcp server "${server.name}" is configured differently for ${source.repository}; ${kept.source.repository}'s is used`);
  }
  const entries = [...byName.values()];
  if (entries.length > LIMIT) log(`[cloud-v2] mcp servers over ${LIMIT} across the workspace's repositories; the first ${LIMIT} are used`);
  return entries.slice(0, LIMIT);
}

export function mergeRepositoryMcpServers(perRepository: readonly { repository: string; servers: readonly RuntimeMcpServer[] }[],
  log: (line: string) => void = () => {}): RuntimeMcpServer[] {
  return merged(perRepository, log).map(entry => entry.server);
}

/** The first repository with its admitted identity, then every later one with its own. */
async function repositoryServers(store: Pick<McpStore, "resolve">, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget | undefined, startedWith?: ReadonlySet<string>): Promise<RepositoryServers[]> {
  const delivery = startedWith ? { ...CLOUD_DELIVERY, startedWith } : CLOUD_DELIVERY;
  const servers: RepositoryServers[] = [{ repository: workspace.repository, admitted: first,
    servers: await store.resolve(workspace.organizationId, userId, workspace.repository, first, tx, delivery) }];
  for (const other of await otherRepositories(tx, workspace)) {
    const admitted = { repositoryId: other.repositoryId };
    servers.push({ repository: other.repository, admitted, servers: await store.resolve(workspace.organizationId, userId, other.repository, admitted, tx, delivery) });
  }
  return servers;
}

export async function resolveWorkspaceMcpServers(store: Pick<McpStore, "resolve">, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget | undefined, log?: (line: string) => void): Promise<RuntimeMcpServer[]> {
  const servers = await repositoryServers(store, tx, workspace, userId, first);
  return servers.length === 1 ? servers[0]!.servers.slice() : mergeRepositoryMcpServers(servers, log);
}

/** An older one-per-person workspace's configuration (D87): its servers, as
 * resolveWorkspaceMcpServers delivers them, and `leftOut`, the servers the
 * person's choices (turn-off, D57 off copy, Used in) leave out of every
 * repository. A turn already running may keep calling one of those; any other
 * server the configuration leaves out goes at once. `offHere` (U6): by name,
 * those Used in leaves out, for the chat's Tools list; a name the workspace
 * delivers is not listed. */
export async function resolveWorkspaceMcpConfiguration(store: Pick<McpStore, "resolution">, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget | undefined, log?: (line: string) => void): Promise<{ servers: RuntimeMcpServer[]; leftOut: string[]; offHere: string[] }> {
  const perRepository = [{ repository: workspace.repository,
    ...await store.resolution(workspace.organizationId, userId, workspace.repository, first, tx, CLOUD_DELIVERY) }];
  for (const other of await otherRepositories(tx, workspace))
    perRepository.push({ repository: other.repository,
      ...await store.resolution(workspace.organizationId, userId, other.repository, { repositoryId: other.repositoryId }, tx, CLOUD_DELIVERY) });
  const entries = perRepository.length === 1 ? perRepository[0]!.servers.map(server => ({ server, source: perRepository[0]! })) : merged(perRepository, log ?? (() => {}));
  // mcp-tool-account-v1: each server names the creator's account its delivering repository signs in with.
  const servers = await withMcpAccountNames(tx, userId, entries.map(entry => entry.server), accountsOf(entries)) ?? entries.map(entry => entry.server);
  const delivered = new Set(servers.map(server => server.id));
  const leftOut = [...new Set(perRepository.flatMap(source => source.omitted.map(entry => entry.id)))].filter(id => !delivered.has(id));
  const running = new Set(servers.map(server => server.name.toLowerCase()));
  const offHere = [...new Map(perRepository.flatMap(source => source.omitted)
    .filter(entry => entry.reason === "excluded" && !delivered.has(entry.id) && !running.has(entry.name.toLowerCase()))
    .map(entry => [entry.name.toLowerCase(), entry.name])).values()].sort((a, b) => a.localeCompare(b));
  return { servers, leftOut: leftOut.slice(0, LIMIT), offHere: offHere.slice(0, LIMIT) };
}

/** A turn's servers, as resolveWorkspaceMcpServers delivers them, with the
 * account each signs in with: the account its delivering repository chose,
 * absent for the Default. The turn keeps these accounts (D86). */
export async function resolveWorkspaceMcpTurn(store: Pick<McpStore, "resolution">, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget | undefined, log?: (line: string) => void): Promise<{ servers: RuntimeMcpServer[]; accounts: Record<string, string> }> {
  const { entries } = await selectWorkspaceMcp(store, tx, workspace, userId, first, CLOUD_DELIVERY, log);
  return { servers: entries.map(entry => entry.server), accounts: accountsOf(entries) };
}

async function selectWorkspaceMcp(store: Pick<McpStore, "resolution">, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget | undefined, delivery: typeof CLOUD_DELIVERY & { inventoryOnly?: true }, log?: (line: string) => void) {
  const perRepository = [{ repository: workspace.repository,
    ...await store.resolution(workspace.organizationId, userId, workspace.repository, first, tx, delivery) }];
  for (const other of await otherRepositories(tx, workspace))
    perRepository.push({ repository: other.repository,
      ...await store.resolution(workspace.organizationId, userId, other.repository, { repositoryId: other.repositoryId }, tx, delivery) });
  const entries = perRepository.length === 1 ? perRepository[0]!.servers.map(server => ({ server, source: perRepository[0]! })) : merged(perRepository, log ?? (() => {}));
  return { entries, perRepository };
}

export type ChatTool = {
  id: string; name: string; enabled: boolean; canToggle: false; canRetry: false;
  state: "off" | "unknown" | "needs-auth" | "stale";
  observedAt: number | null; lastState?: "connected" | "needs-auth" | "failed";
};

/** The reader's next-turn configuration. A settings check is never proof of a live chat connection. */
export async function workspaceChatTools(store: McpStore, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget): Promise<ChatTool[]> {
  const { entries, perRepository } = await selectWorkspaceMcp(store, tx, workspace, userId, first, { ...CLOUD_DELIVERY, inventoryOnly: true });
  const ids = entries.map(({ server }) => server.id);
  const checks = await store.inventoryChecks(tx, userId, ids);
  const accounts = await mcpAccounts(tx, userId, ids);
  const tools = new Map<string, ChatTool>();
  const readOnly = { canToggle: false, canRetry: false } as const;
  for (const { server, source } of entries) {
    const { id, name } = server, record = checks.get(id);
    const base = { ...readOnly, id, name, enabled: true, observedAt: null };
    if (server.transport !== "stdio" && server.auth === "oauth") {
      // Checks predate account selection. Do not attribute one account's check to another.
      const selected = source.accounts.get(id);
      const signedIn = selected ? accounts.get(id)?.some(account => account.id === selected && account.status === "connected") : record?.legacy;
      tools.set(id, { ...base, state: signedIn ? "unknown" : "needs-auth" });
    } else {
      const check = record?.check;
      tools.set(id, check ? { ...base, state: "stale", lastState: check.status, observedAt: Date.parse(check.checkedAt) }
        : { ...base, state: "unknown" });
    }
  }
  const names = new Set(entries.map(({ server }) => server.name.toLowerCase()));
  for (const source of perRepository) for (const { id, name } of source.omitted) {
    if (tools.size >= LIMIT || tools.has(id) || names.has(name.toLowerCase())) continue;
    tools.set(id, { ...readOnly, id, name, enabled: false, state: "off", observedAt: null });
    names.add(name.toLowerCase());
  }
  return [...tools.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** The account each delivered server signs in with, by server ID: its delivering repository's; absent for none. */
function accountsOf(entries: readonly { server: RuntimeMcpServer; source: { accounts: ReadonlyMap<string, string> } }[]): Record<string, string> {
  const accounts: Record<string, string> = {};
  for (const { server, source } of entries) {
    const account = source.accounts.get(server.id);
    if (account) accounts[server.id] = account;
  }
  return accounts;
}

/** The repository whose server `id` resolveWorkspaceMcpServers delivers, or none when it does not deliver it.
 * `startedWith`: a running turn's servers (McpResolutionOptions). */
export async function workspaceMcpServerSource(store: Pick<McpStore, "resolve">, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget | undefined, id: string, startedWith?: ReadonlySet<string>): Promise<{ repository: string; admitted: CloudMcpRepositoryTarget | undefined } | undefined> {
  const servers = await repositoryServers(store, tx, workspace, userId, first, startedWith);
  const source = servers.length === 1 ? servers[0]!.servers.some(server => server.id === id) ? servers[0] : undefined
    : merged(servers, () => {}).find(entry => entry.server.id === id)?.source;
  return source && { repository: source.repository, admitted: source.admitted };
}

/** Sign-in for one of the servers the workspace delivers, through the repository that delivers it.
 * `startedWith`: the servers of the running turn that asks, which its person's
 * turn-off and Used in choices since then do not take away (D71); for an
 * older one-per-person workspace, the servers its worker keeps for a running
 * turn (D87). `turn.account`: the account that turn started with for this
 * server, null for the Default (D86). */
export async function authorizeWorkspaceMcpServer(mcp: { store: Pick<McpStore, "resolve" | "pool">; oauth: Pick<McpOAuth, "authorizationForRepository"> },
  workspace: CloudV2Workspace, userId: string, first: CloudMcpRepositoryTarget | undefined, id: string, force?: boolean,
  startedWith?: ReadonlySet<string>, turn: { account?: string | null } = {}): Promise<McpAuthorization> {
  id = uuid(id);
  const source = await withSystemTx(mcp.store.pool, tx => workspaceMcpServerSource(mcp.store, tx, workspace, userId, first, id, startedWith));
  if (!source) throw mcpNotFound();
  // authorizationForRepository checks the server is still that repository's before and after sign-in.
  return mcp.oauth.authorizationForRepository(workspace.organizationId, userId, source.repository, id, force, source.admitted,
    { ...CLOUD_DELIVERY, ...(startedWith ? { startedWith } : {}), ...(turn.account !== undefined ? { account: turn.account } : {}) });
}

/** D87: the running-turn exemption for signing in to kept server `id`: only that
 * server, since a kept set can hold two same-name servers from successive
 * configurations, and the name merge would then pick the other one. */
export function keptForSignIn(kept: ReadonlySet<string>, id: string): ReadonlySet<string> | undefined {
  const key = id.toLowerCase();
  return kept.has(key) ? new Set([key]) : undefined;
}

/** D87: records the servers an older one-per-person workspace's configuration
 * delivers, and returns those of `leftOut` its worker may keep for a turn
 * already running: the ones an earlier configuration delivered, or let it
 * keep, since its worker last reported idle. Sorted. */
export async function recordWorkspaceMcpDelivery(tx: Tx, workspaceId: string, delivered: readonly string[], leftOut: readonly string[]): Promise<string[]> {
  const row = (await tx.query<{ kept: string[] }>(`INSERT INTO cloud_v2_workspace_mcp_servers AS d(workspace_id,delivered)
      SELECT $1,$2::uuid[] WHERE EXISTS(SELECT 1 FROM cloud_v2_workspaces WHERE id=$1)
    ON CONFLICT (workspace_id) DO UPDATE SET delivered=EXCLUDED.delivered,
      kept=ARRAY(SELECT id FROM (SELECT unnest($3::uuid[]) INTERSECT SELECT unnest(d.delivered || d.kept)) kept(id) ORDER BY id),
      updated_at=clock_timestamp()
    RETURNING kept::text[] AS kept`, [workspaceId, [...delivered], [...leftOut]])).rows[0];
  return row?.kept ?? [];
}

/** D87: the servers an older one-per-person workspace's worker may still sign in to for a running turn through its
 * person's choices since (recordWorkspaceMcpDelivery). */
export async function keptWorkspaceMcpServers(tx: Tx, workspaceId: string): Promise<ReadonlySet<string>> {
  return new Set((await tx.query<{ kept: string[] }>("SELECT kept::text[] AS kept FROM cloud_v2_workspace_mcp_servers WHERE workspace_id=$1",
    [workspaceId])).rows[0]?.kept ?? []);
}
