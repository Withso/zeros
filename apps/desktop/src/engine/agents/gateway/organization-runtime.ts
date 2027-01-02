import { gatewayRegistration, type McpGatewayEndpoint } from "./capability";
import { createHash, randomUUID } from "node:crypto";
import { mcpSecretEnvAlias } from "@zeros/protocol/mcp-secrets";
import type { McpServerRegistration } from "../types";
import type { RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import type { GatewayBackend, ResolvedMcpRegistry } from "../mcp-registry";
import type { McpHostControl } from "./host-control";
import { githubRemoteRepository } from "../../settings/remote-identity-key";
import { gatewayToolPermissionsFromCloud } from "./tool-permissions";

export interface McpWorkspaceIdentity {
  organizationId?: string | null;
  /** A Local workspace this Mac owns, resolved for the selected organization:
   * only the person's own (Myself) command servers run in it (as D88 keeps an
   * organization's commands out of workspaces this Mac owns). */
  deviceOwned?: boolean;
  placement?: "local" | "cloud";
  repoRoot: string;
  path: string;
}
/** What this reads of a gateway backend's status (server.ts's
 * GatewayBackendStatus). Kept here: the Electron main process reaches this
 * file through the settings code, and the gateway server isn't part of it. */
interface GatewayBackendStatus {
  name: string;
  url: string;
  state: "connected" | "needs-auth" | "error";
  toolCount: number;
  detail?: string;
  reason?: "expired" | "client";
}

interface Dependencies {
  host: Pick<McpHostControl, "generation" | "isCurrent" | "resolve" | "authorize"> & Partial<Pick<McpHostControl, "allowTool">>;
  workspace: (id: string) => McpWorkspaceIdentity | undefined;
  repository: (repoRoot: string) => Promise<string>;
  gateway: (key: string, backends: GatewayBackend[], force?: boolean) => Promise<McpGatewayEndpoint>;
  removeGateway: (key: string) => Promise<void>;
  /** The open gateway's per-backend statuses, by gateway key. */
  statuses?: (key: string) => readonly GatewayBackendStatus[] | undefined;
  /** Servers that left the gateway with the account or organization (D91). */
  withdraw?: (key: string, names: readonly string[]) => void;
}

/** How an organization or Myself server runs on this computer (U1): its
 * state in the gateway of an organization-owned Local workspace, by the
 * control plane's id. Customize shows it beside the cloud's last check. */
export interface OrganizationMcpStatus {
  organizationId: string;
  id: string;
  state: GatewayBackendStatus["state"];
  toolCount: number;
  detail?: string;
  reason?: GatewayBackendStatus["reason"];
}
const STATE_RANK: Record<GatewayBackendStatus["state"], number> = { connected: 0, "needs-auth": 1, error: 2 };

/** The checkout has no GitHub origin, so there is no repository to resolve for. */
export class McpCheckoutNotOnGitHubError extends Error {
  constructor() { super("This checkout's origin is not a GitHub repository."); this.name = "McpCheckoutNotOnGitHubError"; }
}

/** The repository a checkout's organization servers resolve for: its origin, read as Customize matches a checkout
 * (D84, D93), so the servers a view lists for a checkout are the ones its agents get. */
export function organizationRepositoryOfOrigin(originUrl: string): string {
  const repository = githubRemoteRepository(originUrl);
  if (!repository) throw new McpCheckoutNotOnGitHubError();
  return `${repository.owner}/${repository.repo}`;
}

/** The repository a checkout resolves for, from its origin as Customize reads it (`git config --get
 * remote.origin.url`, electron/ipc/commands/git.ts): the configured value, before a `url.<base>.insteadOf`
 * rewrite, so a mirror or proxy rewrite can't hide the repository Customize lists servers for (B4). */
export async function checkoutOriginRepository(repoRoot: string, git: (args: string[]) => Promise<{ stdout: string }>): Promise<string> {
  let origin: string;
  try {
    ({ stdout: origin } = await git(["-C", repoRoot, "config", "--get", "remote.origin.url"]));
  } catch {
    throw new McpCheckoutNotOnGitHubError();
  }
  return organizationRepositoryOfOrigin(origin.trim());
}

/** This computer's servers for the same chat (D91): its sign-in servers join
 * the workspace's gateway, and every name it holds is its own. `off`: the
 * names it holds turned off. */
export interface OrganizationMcpLocalServers {
  backends: readonly GatewayBackend[];
  names: ReadonlySet<string>;
  off: ReadonlySet<string>;
}

/** What a resolve did with This computer's names, for the servers the chat
 * launches directly. `bothRun`: the control plane says both run applied
 * (D2); then `renamed` maps a This computer name a delivered server also has
 * to the name it runs under (D49). */
export interface OrganizationMcpDelivery {
  bothRun?: boolean;
  renamed?: ReadonlyMap<string, string>;
  /** What the chat's Tools list shows for each server running under a
   * generated name, by that name: "Linear · Acme" as the control plane labels
   * the organization's copy (D21), "Linear · This computer" (D49). */
  labels?: ReadonlyMap<string, string>;
  /** Each delivered Zeros server's id, by the name it runs under, for the
   * chat's notices (B9). */
  ids?: ReadonlyMap<string, string>;
  /** Organization and Myself servers this person's Used in leaves out of the
   * repository, by name, for the chat's Tools list (U6). */
  offHere?: readonly string[];
}

/** D49: what a renamed This computer server shows as. */
export const thisComputerLabel = (name: string) => `${name} · This computer`.slice(0, 256);

/** D49: appended to a This computer server's name when a Myself or
 * organization server of the same name runs beside it ("Linear · This
 * computer"). Zeros servers keep their names, so they read the same in cloud
 * chats. */
export const THIS_COMPUTER_NAME_SUFFIX = "-this-computer";
/** The tool namespace a name becomes in the gateway, without case. */
const namespace = (name: string) => name.replace(/[^A-Za-z0-9-]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();

/** D49: the This computer names to change so both run, each to
 * `<name>-this-computer`, then `-2`, `-3`… whichever is free of every other
 * name (as tool namespaces). Turned-off names are not running, so they keep
 * theirs. */
export function thisComputerNames(local: OrganizationMcpLocalServers, delivered: readonly string[]): Map<string, string> {
  const zeros = new Set(delivered.map(namespace));
  const running = [...local.names].filter(name => !local.off.has(name)).sort();
  const taken = new Set([...zeros, ...[...local.names].map(namespace)]);
  const renamed = new Map<string, string>();
  for (const name of running) {
    if (!zeros.has(namespace(name))) continue;
    let candidate = `${name}${THIS_COMPUTER_NAME_SUFFIX}`;
    for (let n = 2; taken.has(namespace(candidate)); n++) candidate = `${name}${THIS_COMPUTER_NAME_SUFFIX}-${n}`;
    taken.add(namespace(candidate));
    renamed.set(name, candidate);
  }
  return renamed;
}

/** This computer's servers for an organization's chat, from the registry it
 * resolves for the checkout. Every name there is the person's own, a turned-off
 * one included: as a disabled entry shadows its name in less specific layers,
 * it shadows the organization's and Myself server of that name (D2, D91). */
export function organizationLocalServers(
  registry: Pick<ResolvedMcpRegistry, "servers" | "gatewayBackends" | "unavailable" | "disabled">,
): OrganizationMcpLocalServers {
  return {
    backends: registry.gatewayBackends,
    names: new Set([...[...registry.servers, ...registry.gatewayBackends, ...registry.unavailable].map(server => server.name), ...registry.disabled ?? []]),
    off: new Set(registry.disabled ?? []),
  };
}

/** What the open gateway was resolved with: the organization's sign-in
 * servers, the names of its directly launched ones, and whether both run applied. */
interface OrganizationServers { backends: readonly GatewayBackend[]; direct: readonly string[]; bothRun: boolean }

type DeliveredServers = ReadonlyMap<string, { id: string; url: string }>;
/** The delivered sign-in and API-key servers, by name: the ones a gateway can run. */
const deliveredServers = (servers: readonly RuntimeMcpServer[]): DeliveredServers =>
  new Map(servers.flatMap(server => server.transport !== "stdio" ? [[server.name, { id: server.id, url: server.url }] as const] : []));
/** Those the gateway runs now, among `kept`. */
const runningServers = (delivered: DeliveredServers, kept: ReadonlySet<string>): DeliveredServers =>
  new Map([...delivered].filter(([name]) => kept.has(name)));

/** This computer's sign-in servers first. Before both run, an organization
 * one runs only while its name is free. With both run (D2, D49), only a
 * turned-off This computer name keeps it off, as before; a running This
 * computer server of its name is renamed instead. */
function withLocalBackends(organization: OrganizationServers, local?: OrganizationMcpLocalServers): { backends: GatewayBackend[]; renamed: Map<string, string>; kept: ReadonlySet<string> } {
  const shadow = organization.bothRun ? local?.off : local?.names;
  const kept = organization.backends.filter(backend => !shadow?.has(backend.name));
  const keptNames = new Set(kept.map(backend => backend.name));
  if (!organization.bothRun || !local) return { backends: [...(local?.backends ?? []), ...kept], renamed: new Map(), kept: keptNames };
  const renamed = thisComputerNames(local, [...organization.direct, ...kept.map(backend => backend.name)]);
  const own = local.backends.map(backend => renamed.has(backend.name) ? { ...backend, name: renamed.get(backend.name)! } : backend);
  return { backends: [...own, ...kept], renamed, kept: keptNames };
}

function stdioRulesUnenforceable(permissions: RuntimeMcpServer["tool_permissions"]): boolean {
  return Object.values(permissions?.defaults ?? {}).some((mode) => mode !== "allow") ||
    Object.values(permissions?.tools ?? {}).some((mode) => mode !== "allow");
}

interface Admission {
  id: string;
  controller: AbortController;
  identity: string;
  /** A Local workspace this Mac owns, resolved for the selected organization. */
  deviceOwned: boolean;
  /** The open gateway's organization backends and the checkout its This
   * computer servers are read for, so a This computer change reaches it. */
  gateway?: { organization: OrganizationServers; repoRoot: string; organizationId: string;
    delivered: DeliveredServers;
    /** The organization's servers this gateway runs now, by name: their control-plane id and URL. */
    running: DeliveredServers;
    /** This computer's servers it runs, and the names both run gave them (D49). */
    local?: OrganizationMcpLocalServers; renamed: ReadonlyMap<string, string> };
}

/** This computer's sign-in servers under the names a gateway runs them by. */
const localBackends = (local: OrganizationMcpLocalServers | undefined, renamed: ReadonlyMap<string, string>): GatewayBackend[] =>
  (local?.backends ?? []).map(backend => renamed.has(backend.name) ? { ...backend, name: renamed.get(backend.name)! } : backend);
const gatewayKey = (workspaceId: string) => `organization:${workspaceId}`;

/** Organisation definitions and per-user authorizations come only from the
 * admitted workspace's organisation; the caller's This computer servers
 * arrive already resolved and are never sent to the control plane. */
export class OrganizationMcpRuntime {
  private readonly admissions = new Map<string, Admission>();
  /** Workspaces this Mac owns whose admission ended (another organization
   * selected, or the account changed) while their chats may still run: the
   * gateway keeps serving them This computer's sign-in servers only (D91). */
  private readonly retired = new Map<string, { repoRoot: string; renamed: ReadonlyMap<string, string>; withdrew: boolean }>();
  constructor(private readonly deps: Dependencies) {}
  async resolve(workspaceId: string, env: Record<string, string>, signal?: AbortSignal, local?: OrganizationMcpLocalServers,
    delivery: OrganizationMcpDelivery = {}): Promise<McpServerRegistration[]> {
    const workspace = this.deps.workspace(workspaceId);
    if (!workspace?.organizationId || workspace.placement === "cloud") throw new Error("This MCP runtime requires a Local organisation workspace.");
    const identity = JSON.stringify(workspace);
    let entry = this.admissions.get(workspaceId);
    if (entry && entry.identity !== identity) { await this.end(workspaceId, entry); entry = undefined; }
    if (!entry) {
      if (this.admissions.size >= 64) throw new Error("Too many active MCP workspaces.");
      entry = { id: randomUUID(), controller: new AbortController(), identity, deviceOwned: workspace.deviceOwned === true };
      this.admissions.set(workspaceId, entry);
    }
    const admission = entry;
    const generation = this.deps.host.generation;
    const requestSignal = signal ? AbortSignal.any([signal, admission.controller.signal]) : admission.controller.signal;
    const stillOwned = () => !admission.controller.signal.aborted && this.admissions.get(workspaceId) === admission && JSON.stringify(this.deps.workspace(workspaceId)) === identity;
    const repository = await this.deps.repository(workspace.repoRoot);
    requestSignal.throwIfAborted();
    if (!stillOwned()) throw new Error("The MCP workspace changed. Try again.");
    const request = { organizationId: workspace.organizationId, repository, runtimeId: admission.id };
    const resolved = await this.deps.host.resolve(request, requestSignal);
    const current = () => stillOwned() && this.deps.host.isCurrent(generation, resolved.accountId);
    if (!current()) throw new Error("The MCP account or workspace changed. Try again.");
    const servers: McpServerRegistration[] = [];
    const backends: GatewayBackend[] = [];
    const variables: Record<string, string> = {};
    const bothRun = resolved.bothRun === true;
    const shadow = bothRun ? local?.off : local?.names;
    const allowTool = this.deps.host.allowTool?.bind(this.deps.host);
    for (const server of resolved.servers) {
      if (server.transport === "stdio") {
        if (shadow?.has(server.name)) continue;
        // An older control plane names no owners: then none of its commands run here.
        if (workspace.deviceOwned && !resolved.mine?.includes(server.id)) {
          console.warn(`[mcp] "${server.name}" is an organization command server; a workspace this computer owns doesn't start it.`);
          continue;
        }
        // The agent starts a command server itself, so Zeros can't hold or
        // hide one of its calls here yet: rather than run tools set to Off
        // or Ask, this chat goes without that server.
        if (stdioRulesUnenforceable(server.tool_permissions) || stdioRulesUnenforceable(server.member_tool_permissions)) {
          console.warn(`[mcp] "${server.name}" has tool rules this computer can't apply to a command server yet; starting without it.`);
          continue;
        }
        const envFromEnv: Record<string, string> = {};
        for (const [name, value] of Object.entries(server.env ?? {})) {
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name) || value.includes("\0")) throw new Error("Invalid MCP variable.");
          const alias = mcpSecretEnvAlias(server.id, name);
          envFromEnv[name] = alias; variables[alias] = value;
        }
        servers.push({ name: server.name, transport: "stdio", command: server.command,
          ...(server.args ? { args: server.args } : {}), ...(server.cwd ? { cwd: server.cwd } : {}),
          ...(server.listen_url ? { listenUrl: server.listen_url } : {}),
          ...(Object.keys(envFromEnv).length ? { envFromEnv } : {}),
        });
      } else {
        const toolPermissions = gatewayToolPermissionsFromCloud(server.tool_permissions);
        // U9: the person's own rules for this server, applied beside the admin's.
        const memberToolPermissions = gatewayToolPermissionsFromCloud(server.member_tool_permissions);
        backends.push({ name: server.name, serverId: server.id, transport: server.transport, url: server.url,
          auth: server.auth === "oauth" ? "oauth" : "header", source: "user",
          disabledTools: server.disabled_tools,
          // The account it signs in as, for the Ask card (B10). Display only.
          ...(server.account ? { account: server.account } : {}),
          ...(toolPermissions ? { toolPermissions } : {}),
          ...(memberToolPermissions ? { memberToolPermissions } : {}),
          authorizationKey: JSON.stringify([generation, resolved.accountId, admission.id, createHash("sha256").update(JSON.stringify(server)).digest("hex")]),
          authorization: async (force, signal) => {
            if (!current()) throw new Error("The MCP account or workspace changed. Reopen the session.");
            const response = await this.deps.host.authorize(request, server.id, resolved.accountId, force,
              signal ? AbortSignal.any([signal, admission.controller.signal]) : admission.controller.signal);
            if (!current()) throw new Error("The MCP account or workspace changed. Reopen the session.");
            return response.headers;
          },
          // Always allow (Cust-MCP-Chat #1): only where the control plane says the person may change this server's
          // rules (Myself, or the organization's while they are an admin); it checks again when saving.
          ...(allowTool && resolved.editable?.includes(server.id) ? { alwaysAllow: async (tool: string, readOnly: boolean) => {
            if (!current()) throw new Error("The MCP account or workspace changed.");
            await allowTool({ organizationId: request.organizationId, serverId: server.id, tool, readOnly }, resolved.accountId, admission.controller.signal);
          } } : {}),
        });
      }
    }
    const key = gatewayKey(workspaceId);
    // Every organization sign-in server is kept, so one whose name This
    // computer frees later can join the open gateway.
    const organization: OrganizationServers = { backends, direct: servers.map(server => server.name), bothRun };
    const { backends: gateway, renamed, kept } = withLocalBackends(organization, local);
    if (gateway.length) {
      const endpoint = await this.deps.gateway(key, gateway);
      const delivered = deliveredServers(resolved.servers);
      admission.gateway = { organization, repoRoot: workspace.repoRoot, organizationId: workspace.organizationId,
        delivered, running: runningServers(delivered, kept), ...(local ? { local } : {}), renamed };
      this.retired.delete(workspaceId);
      servers.unshift(gatewayRegistration(endpoint, variables));
    } else { admission.gateway = undefined; this.retired.delete(workspaceId); await this.deps.removeGateway(key); }
    if (!current()) { await this.deps.removeGateway(key); throw new Error("The MCP account or workspace changed. Try again."); }
    requestSignal.throwIfAborted();
    Object.assign(env, variables);
    delivery.bothRun = bothRun;
    delivery.renamed = renamed;
    const labels = new Map<string, string>();
    if (bothRun) {
      for (const [name, running] of renamed) labels.set(running, thisComputerLabel(name));
      for (const server of resolved.servers) {
        const label = resolved.labels?.[server.id];
        if (label) labels.set(server.name, label);
      }
    }
    delivery.labels = labels;
    delivery.ids = new Map(resolved.servers.map(server => [server.name, server.id]));
    const delivered = new Set(resolved.servers.map(server => server.name.toLowerCase()));
    const offHere = [...new Set((resolved.omitted ?? []).filter(server => server.reason === "excluded" && !delivered.has(server.name.toLowerCase()))
      .map(server => server.name))];
    if (offHere.length) delivery.offHere = offHere;
    return servers;
  }
  /** After This computer's servers or sign-ins change, re-read them for each
   * open gateway and keep its organization backends whose names stay free,
   * or, with both run, rename This computer's of the same name again.
   * Servers the chat already launched directly are unchanged until it reopens. */
  async refreshLocal(local: (repoRoot: string) => Promise<OrganizationMcpLocalServers>, force = false): Promise<void> {
    for (const [workspaceId, admission] of [...this.admissions]) {
      const open = admission.gateway;
      if (!open || admission.controller.signal.aborted) continue;
      try {
        const servers = await local(open.repoRoot);
        if (this.admissions.get(workspaceId) !== admission || admission.gateway !== open || admission.controller.signal.aborted) continue;
        const { backends, kept } = withLocalBackends(open.organization, servers);
        await this.deps.gateway(gatewayKey(workspaceId), backends, force);
        if (admission.gateway === open) { open.running = runningServers(open.delivered, kept); open.local = servers; }
      } catch { /* A failed refresh is reported by that chat's next operation. */ }
    }
    for (const [workspaceId, entry] of [...this.retired]) {
      try {
        const servers = await local(entry.repoRoot);
        if (this.retired.get(workspaceId) !== entry) continue;
        const backends = localBackends(servers, entry.renamed);
        if (backends.length || entry.withdrew) await this.deps.gateway(gatewayKey(workspaceId), backends, force);
        else { this.retired.delete(workspaceId); await this.deps.removeGateway(gatewayKey(workspaceId)); }
      } catch { /* As above. */ }
    }
  }
  /** Each organization and Myself server an open gateway runs, as it runs
   * now. One that several workspaces run reports its worst state, so it
   * reads as working only where it works for each. */
  statuses(): OrganizationMcpStatus[] {
    const merged = new Map<string, OrganizationMcpStatus>();
    for (const [workspaceId, admission] of this.admissions) {
      const open = admission.gateway;
      if (!open || admission.controller.signal.aborted) continue;
      for (const status of this.deps.statuses?.(gatewayKey(workspaceId)) ?? []) {
        const server = open.running.get(status.name);
        if (!server || server.url !== status.url) continue;
        const entry: OrganizationMcpStatus = { organizationId: open.organizationId, id: server.id, state: status.state, toolCount: status.toolCount,
          ...(status.detail ? { detail: status.detail } : {}), ...(status.reason ? { reason: status.reason } : {}) };
        const key = `${open.organizationId}:${server.id}`;
        const previous = merged.get(key);
        if (!previous || STATE_RANK[entry.state] > STATE_RANK[previous.state]) merged.set(key, entry);
      }
    }
    return [...merged.values()];
  }
  async remove(workspaceId: string): Promise<void> {
    this.admissions.get(workspaceId)?.controller.abort();
    this.admissions.delete(workspaceId);
    this.retired.delete(workspaceId);
    await this.deps.removeGateway(gatewayKey(workspaceId));
  }
  async reset(): Promise<void> { await Promise.all([...new Set([...this.admissions.keys(), ...this.retired.keys()])].map(id => this.remove(id))); }
  /** The person signed out or another account signed in: no organization or
   * Myself server runs for any workspace now. An organization's workspaces
   * lose their gateway, as their chats end. A workspace this Mac owns keeps
   * This computer's sign-in servers for the chats it is running (D91). */
  async accountChanged(): Promise<void> {
    await Promise.all([...this.admissions].map(([id, admission]) => this.end(id, admission)));
  }
  private end(workspaceId: string, admission: Admission): Promise<void> {
    return admission.deviceOwned ? this.retire(workspaceId, admission) : this.remove(workspaceId);
  }
  /** Ends an admission of a workspace this Mac owns. Its organization servers
   * can no longer sign in and leave the gateway, which tells a chat that still
   * calls one why; This computer's stay, under the names its chats know, until
   * a new admission replaces them or the workspace goes. With neither, the
   * gateway stops. */
  private async retire(workspaceId: string, admission: Admission): Promise<void> {
    admission.controller.abort();
    if (this.admissions.get(workspaceId) === admission) this.admissions.delete(workspaceId);
    const open = admission.gateway, key = gatewayKey(workspaceId);
    const backends = open ? localBackends(open.local, open.renamed) : [];
    const left = open ? [...open.running.keys()] : [];
    if (!open || (!backends.length && !left.length)) { this.retired.delete(workspaceId); await this.deps.removeGateway(key); return; }
    const entry = { repoRoot: open.repoRoot, renamed: open.renamed, withdrew: left.length > 0 };
    this.retired.set(workspaceId, entry);
    this.deps.withdraw?.(key, left);
    try { await this.deps.gateway(key, backends); }
    catch {
      if (this.retired.get(workspaceId) === entry) { this.retired.delete(workspaceId); await this.deps.removeGateway(key).catch(() => {}); }
    }
  }
}
