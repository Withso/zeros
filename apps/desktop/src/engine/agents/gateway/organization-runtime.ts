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
  placement?: "local" | "cloud";
  repoRoot: string;
  path: string;
}
interface Dependencies {
  host: Pick<McpHostControl, "generation" | "isCurrent" | "resolve" | "authorize">;
  workspace: (id: string) => McpWorkspaceIdentity | undefined;
  repository: (repoRoot: string) => Promise<string>;
  gateway: (key: string, backends: GatewayBackend[], force?: boolean) => Promise<McpGatewayEndpoint>;
  removeGateway: (key: string) => Promise<void>;
}

/** The repository a checkout's organization servers resolve for: its origin, read as Customize matches a checkout
 * (D84, D93), so the servers a view lists for a checkout are the ones its agents get. */
export function organizationRepositoryOfOrigin(originUrl: string): string {
  const repository = githubRemoteRepository(originUrl);
  if (!repository) throw new Error("This checkout's origin is not a GitHub repository.");
  return `${repository.owner}/${repository.repo}`;
}

/** This computer's servers for the same chat (D91): its sign-in servers join
 * the workspace's gateway, and every name it holds is its own. */
export interface OrganizationMcpLocalServers {
  backends: readonly GatewayBackend[];
  names: ReadonlySet<string>;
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
  };
}

/** This computer's sign-in servers first; an organization one runs only while its name is free. */
function withLocalBackends(organization: readonly GatewayBackend[], local?: OrganizationMcpLocalServers): GatewayBackend[] {
  return [...(local?.backends ?? []), ...organization.filter(backend => !local?.names.has(backend.name))];
}

function stdioRulesUnenforceable(permissions: RuntimeMcpServer["tool_permissions"]): boolean {
  return Object.values(permissions?.defaults ?? {}).some((mode) => mode !== "allow") ||
    Object.values(permissions?.tools ?? {}).some((mode) => mode !== "allow");
}

interface Admission {
  id: string;
  controller: AbortController;
  identity: string;
  /** The open gateway's organization backends and the checkout its This
   * computer servers are read for, so a This computer change reaches it. */
  gateway?: { organization: readonly GatewayBackend[]; repoRoot: string };
}

/** Organisation definitions and per-user authorizations come only from the
 * admitted workspace's organisation; the caller's This computer servers
 * arrive already resolved and are never sent to the control plane. */
export class OrganizationMcpRuntime {
  private readonly admissions = new Map<string, Admission>();
  constructor(private readonly deps: Dependencies) {}
  async resolve(workspaceId: string, env: Record<string, string>, signal?: AbortSignal, local?: OrganizationMcpLocalServers): Promise<McpServerRegistration[]> {
    const workspace = this.deps.workspace(workspaceId);
    if (!workspace?.organizationId || workspace.placement === "cloud") throw new Error("This MCP runtime requires a Local organisation workspace.");
    const identity = JSON.stringify(workspace);
    let entry = this.admissions.get(workspaceId);
    if (entry && entry.identity !== identity) { await this.remove(workspaceId); entry = undefined; }
    if (!entry) {
      if (this.admissions.size >= 64) throw new Error("Too many active MCP workspaces.");
      entry = { id: randomUUID(), controller: new AbortController(), identity };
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
    for (const server of resolved.servers) {
      if (server.transport === "stdio") {
        if (local?.names.has(server.name)) continue;
        // The agent starts a command server itself, so Zeros can't hold or
        // hide one of its calls here yet: rather than run tools set to Off
        // or Ask, this chat goes without that server.
        if (stdioRulesUnenforceable(server.tool_permissions)) {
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
        backends.push({ name: server.name, transport: server.transport, url: server.url,
          auth: server.auth === "oauth" ? "oauth" : "header", source: "user",
          disabledTools: server.disabled_tools,
          ...(toolPermissions ? { toolPermissions } : {}),
          authorizationKey: JSON.stringify([generation, resolved.accountId, admission.id, createHash("sha256").update(JSON.stringify(server)).digest("hex")]),
          authorization: async (force, signal) => {
            if (!current()) throw new Error("The MCP account or workspace changed. Reopen the session.");
            const response = await this.deps.host.authorize(request, server.id, resolved.accountId, force,
              signal ? AbortSignal.any([signal, admission.controller.signal]) : admission.controller.signal);
            if (!current()) throw new Error("The MCP account or workspace changed. Reopen the session.");
            return response.headers;
          },
        });
      }
    }
    const key = `organization:${workspaceId}`;
    // Every organization sign-in server is kept, so one whose name This
    // computer frees later can join the open gateway.
    const organization = backends;
    const gateway = withLocalBackends(organization, local);
    if (gateway.length) {
      const endpoint = await this.deps.gateway(key, gateway);
      admission.gateway = { organization, repoRoot: workspace.repoRoot };
      servers.unshift(gatewayRegistration(endpoint, variables));
    } else { admission.gateway = undefined; await this.deps.removeGateway(key); }
    if (!current()) { await this.deps.removeGateway(key); throw new Error("The MCP account or workspace changed. Try again."); }
    requestSignal.throwIfAborted();
    Object.assign(env, variables);
    return servers;
  }
  /** After This computer's servers or sign-ins change, re-read them for each
   * open gateway and keep its organization backends whose names stay free.
   * Servers the chat already launched directly are unchanged until it reopens. */
  async refreshLocal(local: (repoRoot: string) => Promise<OrganizationMcpLocalServers>, force = false): Promise<void> {
    for (const [workspaceId, admission] of [...this.admissions]) {
      const open = admission.gateway;
      if (!open || admission.controller.signal.aborted) continue;
      try {
        const servers = await local(open.repoRoot);
        if (this.admissions.get(workspaceId) !== admission || admission.gateway !== open || admission.controller.signal.aborted) continue;
        await this.deps.gateway(`organization:${workspaceId}`, withLocalBackends(open.organization, servers), force);
      } catch { /* A failed refresh is reported by that chat's next operation. */ }
    }
  }
  async remove(workspaceId: string): Promise<void> {
    this.admissions.get(workspaceId)?.controller.abort();
    this.admissions.delete(workspaceId);
    await this.deps.removeGateway(`organization:${workspaceId}`);
  }
  async reset(): Promise<void> { await Promise.all([...this.admissions.keys()].map(id => this.remove(id))); }
}
