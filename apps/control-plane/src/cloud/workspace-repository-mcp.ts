// MCP servers configured in Zeros for a workspace of several repositories: each
// repository's servers, resolved exactly as for a workspace of one, delivered
// together. An organization-wide server resolves the same for every repository
// and appears once. The same server name configured differently in two
// repositories keeps the first repository's (in the workspace's order) and says
// so in the log, by name only. Sign-in for a server uses the repository that
// delivered it, so a server only a later repository has still signs in.
// With both run, one server can be renamed in one repository and not in
// another, so a server already delivered under another name is not repeated.
import { withSystemTx, type Tx } from "../db.js";
import type { McpAuthorization, McpOAuth } from "../mcp/oauth.js";
import { mcpNotFound, uuid, type CloudMcpRepositoryTarget, type McpStore } from "../mcp/store.js";
import type { RuntimeMcpServer } from "./contract.js";
import type { CloudV2Workspace } from "./store.js";
import { otherRepositories } from "./workspace-repositories.js";

const LIMIT = 128;
/** The worker keys each server by its name and ID and names no features, so
 * MCP_BOTH_RUN alone decides both-run for cloud turns and their sign-ins. */
const CLOUD_DELIVERY = { bothRun: true } as const;

type RepositoryServers = { repository: string; admitted: CloudMcpRepositoryTarget | undefined; servers: readonly RuntimeMcpServer[] };

function merged<T extends Pick<RepositoryServers, "repository" | "servers">>(perRepository: readonly T[], log: (line: string) => void) {
  const byName = new Map<string, { server: RuntimeMcpServer; source: T }>(), ids = new Set<string>();
  for (const source of perRepository) for (const server of source.servers) {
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
  first: CloudMcpRepositoryTarget | undefined, startedWith?: ReadonlySet<string>, keepChosen?: boolean): Promise<RepositoryServers[]> {
  const delivery = { ...CLOUD_DELIVERY, ...(startedWith ? { startedWith } : {}), ...(keepChosen ? { keepChosen: true } : {}) };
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

/** A turn's servers, as resolveWorkspaceMcpServers delivers them, with the
 * account each signs in with: the account its delivering repository chose,
 * absent for the Default. The turn keeps these accounts (D86). */
export async function resolveWorkspaceMcpTurn(store: Pick<McpStore, "resolution">, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget | undefined, log?: (line: string) => void): Promise<{ servers: RuntimeMcpServer[]; accounts: Record<string, string> }> {
  const perRepository = [{ repository: workspace.repository,
    ...await store.resolution(workspace.organizationId, userId, workspace.repository, first, tx, CLOUD_DELIVERY) }];
  for (const other of await otherRepositories(tx, workspace))
    perRepository.push({ repository: other.repository,
      ...await store.resolution(workspace.organizationId, userId, other.repository, { repositoryId: other.repositoryId }, tx, CLOUD_DELIVERY) });
  const entries = perRepository.length === 1 ? perRepository[0]!.servers.map(server => ({ server, source: perRepository[0]! })) : merged(perRepository, log ?? (() => {}));
  const accounts: Record<string, string> = {};
  for (const { server, source } of entries) {
    const account = source.accounts.get(server.id);
    if (account) accounts[server.id] = account;
  }
  return { servers: entries.map(entry => entry.server), accounts };
}

/** The repository whose server `id` resolveWorkspaceMcpServers delivers, or none when it does not deliver it.
 * `startedWith`: a running turn's servers (McpResolutionOptions). */
export async function workspaceMcpServerSource(store: Pick<McpStore, "resolve">, tx: Tx, workspace: CloudV2Workspace, userId: string,
  first: CloudMcpRepositoryTarget | undefined, id: string, startedWith?: ReadonlySet<string>, keepChosen?: boolean): Promise<{ repository: string; admitted: CloudMcpRepositoryTarget | undefined } | undefined> {
  const servers = await repositoryServers(store, tx, workspace, userId, first, startedWith, keepChosen);
  const source = servers.length === 1 ? servers[0]!.servers.some(server => server.id === id) ? servers[0] : undefined
    : merged(servers, () => {}).find(entry => entry.server.id === id)?.source;
  return source && { repository: source.repository, admitted: source.admitted };
}

/** Sign-in for one of the servers the workspace delivers, through the repository that delivers it.
 * `startedWith`: the servers of the running turn that asks, which its person's
 * turn-off and Used in choices since then do not take away (D71).
 * `turn.account`: the account that turn started with for this server, null
 * for the Default (D86). `turn.keepChosen`: an older one-per-person
 * workspace's worker, which keeps its servers until idle (D87). */
export async function authorizeWorkspaceMcpServer(mcp: { store: Pick<McpStore, "resolve" | "pool">; oauth: Pick<McpOAuth, "authorizationForRepository"> },
  workspace: CloudV2Workspace, userId: string, first: CloudMcpRepositoryTarget | undefined, id: string, force?: boolean,
  startedWith?: ReadonlySet<string>, turn: { account?: string | null; keepChosen?: boolean } = {}): Promise<McpAuthorization> {
  id = uuid(id);
  const source = await withSystemTx(mcp.store.pool, tx => workspaceMcpServerSource(mcp.store, tx, workspace, userId, first, id, startedWith, turn.keepChosen));
  if (!source) throw mcpNotFound();
  // authorizationForRepository checks the server is still that repository's before and after sign-in.
  return mcp.oauth.authorizationForRepository(workspace.organizationId, userId, source.repository, id, force, source.admitted,
    { ...CLOUD_DELIVERY, ...(startedWith ? { startedWith } : {}), ...(turn.keepChosen ? { keepChosen: true } : {}),
      ...(turn.account !== undefined ? { account: turn.account } : {}) });
}
