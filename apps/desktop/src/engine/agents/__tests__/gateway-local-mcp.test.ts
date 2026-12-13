import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";

import { AgentGateway } from "../gateway";
import { OrganizationMcpRuntime, organizationLocalServers } from "../gateway/organization-runtime";
import { resolveMcpServersForRepo, type GatewayBackend } from "../mcp-registry";
import type { McpServerRegistration } from "../types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";
import {
  closeState,
  getWorkspaceById,
  insertWorkspace,
  reassignLocalWorkspaceOrganization,
  setStateRootForTesting,
} from "../../git/state";
import type { Workspace } from "../../git/types";

const ORG_A = "0fab8b12-b6da-4cc8-b7b5-316af03225a0";
const ORG_B = "bdf387ea-d119-40f4-bcf3-34ef29879038";
const SERVER = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"];
const CAPABILITY = `Bearer ${"a".repeat(43)}`;

/** This computer: a stdio server, a stdio server whose name the organization also uses, and a sign-in server. */
const USER_SETTINGS = `
[[mcp.servers]]
name = "notes"
transport = "stdio"
command = "notes-mcp"

[[mcp.servers]]
name = "shared"
transport = "stdio"
command = "local-shared"

[[mcp.servers]]
name = "linear"
transport = "http"
url = "https://linear.example.test/mcp"
auth = "oauth"
`;

/** What the control plane delivers for the organization and Myself. */
const DELIVERED: RuntimeMcpServer[] = [
  { id: SERVER[0]!, name: "shared", transport: "stdio", command: "org-shared" },
  { id: SERVER[1]!, name: "deploy", transport: "stdio", command: "deploy-mcp" },
  { id: SERVER[2]!, name: "linear", transport: "http", url: "https://linear.example.test/org", auth: "oauth" },
  { id: SERVER[3]!, name: "docs", transport: "http", url: "https://docs.example.test/mcp", auth: "header" },
];

type Internals = {
  resolveSessionMcp(
    agentId: string,
    cwd: string,
    mainRepoRoot?: string,
    env?: Record<string, string>,
    workspaceId?: string,
  ): Promise<McpServerRegistration[]>;
};

describe("Local chat MCP servers by workspace owner (D91)", () => {
  let root: string;
  let repoRoot: string;
  const gateways: AgentGateway[] = [];

  const workspace = (id: string, organizationId: string | null, placement: "local" | "cloud" = "local"): Workspace => {
    const wsPath = path.join(root, "worktrees", id);
    mkdirSync(wsPath, { recursive: true });
    const ws: Workspace = {
      id, canonicalId: randomUUID(), repoSlug: "repo", repoRoot, branch: `zeros/${id}`, baseBranch: "main",
      path: wsPath, kind: "code", viewMode: "code", organizationId, placement, status: "in-progress",
      createdAt: Date.now(), archivedAt: null, stashRef: null, archivedHead: null, archiveSnapshot: null,
      prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null, setupState: null,
    };
    insertWorkspace(ws);
    return ws;
  };

  function fixture() {
    const gateway = new AgentGateway({
      projectRoot: root,
      executionBoundary: { ...testExecutionBoundary(), backend: "none" },
      events: {
        onSessionUpdate: () => {},
        onPermissionRequest: () => {},
        onQuestionRequest: () => {},
        onAgentStderr: () => {},
        onAgentExit: () => {},
      },
    });
    gateways.push(gateway);
    const host = {
      generation: 0,
      isCurrent: () => true,
      resolve: vi.fn(async () => ({ accountId: "account", servers: DELIVERED })),
      authorize: vi.fn(async () => ({ accountId: "account", headers: { Authorization: "org" } })),
    };
    const organizationGateways = new Map<string, GatewayBackend[]>();
    const organization = new OrganizationMcpRuntime({
      host,
      workspace: (id) => {
        const row = getWorkspaceById(id);
        return row ? { organizationId: row.organizationId, placement: row.placement, repoRoot: row.repoRoot, path: row.path } : undefined;
      },
      repository: async () => "acme/web",
      gateway: async (key, backends) => {
        organizationGateways.set(key, [...backends]);
        return { url: "http://127.0.0.1:4100/mcp", authorization: CAPABILITY };
      },
      removeGateway: async (key) => { organizationGateways.delete(key); },
    });
    gateway.setOrganizationMcpResolver((id, env, signal, local) => organization.resolve(id, env, signal, local));
    const projectGateways = new Map<string, GatewayBackend[]>();
    gateway.setScopedMcpGateway(async (projectRoot, backends) => {
      projectGateways.set(projectRoot, [...backends]);
      return { url: "http://127.0.0.1:4200/mcp", authorization: CAPABILITY };
    });
    const resolve = (ws: Workspace, env: Record<string, string> = {}) =>
      (gateway as unknown as Internals).resolveSessionMcp("codex", ws.path, ws.repoRoot, env, ws.id);
    // What the engine runs after a This computer save or sign-in.
    const refresh = (force = true) =>
      organization.refreshLocal(async (checkout) => organizationLocalServers(await resolveMcpServersForRepo(checkout)), force);
    return { host, organizationGateways, projectGateways, resolve, organization, refresh };
  }

  let settingsDir: string;
  const writeSettings = (text: string) => writeFileSync(path.join(settingsDir, "settings.toml"), text);

  const shape = (servers: McpServerRegistration[]) =>
    servers.map((server) => [server.name, server.transport === "stdio" ? server.command : server.url]);

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "zeros-local-mcp-"));
    repoRoot = path.join(root, "repo");
    mkdirSync(repoRoot, { recursive: true });
    settingsDir = path.join(root, "settings");
    mkdirSync(settingsDir, { recursive: true });
    writeSettings(USER_SETTINGS);
    vi.stubEnv("ZEROS_USER_SETTINGS_DIR", settingsDir);
    setStateRootForTesting(path.join(root, "state"));
  });

  afterEach(async () => {
    await Promise.all(gateways.splice(0).map((gateway) => gateway.dispose()));
    closeState();
    setStateRootForTesting(null);
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("gives a Local workspace this Mac owns This computer servers only, through its project gateway", async () => {
    const { host, organizationGateways, projectGateways, resolve } = fixture();
    const local = workspace("ws_local", null);

    expect(shape(await resolve(local))).toEqual([
      ["zeros-gateway", "http://127.0.0.1:4200/mcp"],
      ["notes", "notes-mcp"],
      ["shared", "local-shared"],
    ]);
    expect(projectGateways.get(repoRoot)?.map((backend) => backend.name)).toEqual(["linear"]);
    expect(host.resolve).not.toHaveBeenCalled();
    expect(organizationGateways.size).toBe(0);
  });

  it("adds This computer servers to an organization-owned Local workspace, This computer winning a shared name", async () => {
    const { host, organizationGateways, projectGateways, resolve, organization } = fixture();
    const owned = workspace("ws_owned", ORG_A);
    const env: Record<string, string> = {};

    expect(shape(await resolve(owned, env))).toEqual([
      ["zeros-gateway", "http://127.0.0.1:4100/mcp"],
      ["notes", "notes-mcp"],
      ["shared", "local-shared"],
      ["deploy", "deploy-mcp"],
    ]);
    expect(host.resolve).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_A, repository: "acme/web" }), expect.any(AbortSignal));
    // One gateway for the chat: This computer's sign-in server first, then the organization's that kept their names.
    const backends = organizationGateways.get(`organization:${owned.id}`)!;
    expect(backends.map((backend) => [backend.name, backend.url, backend.authorization ? "organization" : "this computer"])).toEqual([
      ["linear", "https://linear.example.test/mcp", "this computer"],
      ["docs", "https://docs.example.test/mcp", "organization"],
    ]);
    expect(projectGateways.size).toBe(0);
    expect(env.ZEROS_MCP_GATEWAY_CAPABILITY).toBe(CAPABILITY);
    await organization.reset();
  });

  it("follows the workspace's own organization and owner as they change, and never resolves a cloud workspace", async () => {
    const { host, organizationGateways, resolve, organization } = fixture();
    const owned = workspace("ws_switch", ORG_A);
    await resolve(owned);
    expect(host.resolve).toHaveBeenLastCalledWith(expect.objectContaining({ organizationId: ORG_A }), expect.any(AbortSignal));

    reassignLocalWorkspaceOrganization(ORG_A, ORG_B);
    await resolve({ ...owned, organizationId: ORG_B });
    expect(host.resolve).toHaveBeenLastCalledWith(expect.objectContaining({ organizationId: ORG_B }), expect.any(AbortSignal));
    expect(organizationGateways.get(`organization:${owned.id}`)?.[0]?.name).toBe("linear");

    reassignLocalWorkspaceOrganization(ORG_B, null);
    const calls = host.resolve.mock.calls.length;
    expect(shape(await resolve({ ...owned, organizationId: null })).map(([name]) => name)).toEqual(["zeros-gateway", "notes", "shared"]);
    expect(host.resolve).toHaveBeenCalledTimes(calls);

    const cloud = workspace("ws_cloud", ORG_A, "cloud");
    await expect(resolve(cloud)).rejects.toThrow(/unavailable in this runtime/);
    expect(host.resolve).toHaveBeenCalledTimes(calls);
    await organization.reset();
  });

  it("drops the organization's and Myself server of a name turned off on This computer", async () => {
    const { organizationGateways, resolve, organization } = fixture();
    writeSettings(`${USER_SETTINGS}
[[mcp.servers]]
name = "deploy"
transport = "stdio"
command = "my-deploy"
enabled = false

[[mcp.servers]]
name = "docs"
transport = "http"
url = "https://my-docs.example.test/mcp"
auth = "header"
enabled = false
`);
    const owned = workspace("ws_off", ORG_A);

    expect(shape(await resolve(owned)).map(([name]) => name)).toEqual(["zeros-gateway", "notes", "shared"]);
    expect(organizationGateways.get(`organization:${owned.id}`)!.map((backend) => backend.name)).toEqual(["linear"]);
    await organization.reset();
  });

  it("updates an organization-owned workspace's open gateway when This computer's servers change, leaving device-owned gateways to the project refresh", async () => {
    const { organizationGateways, projectGateways, resolve, organization, refresh } = fixture();
    const owned = workspace("ws_refresh", ORG_A);
    const device = workspace("ws_device", null);
    await resolve(owned);
    await resolve(device);
    const key = `organization:${owned.id}`;
    const catalog = () => organizationGateways.get(key)!.map((backend) => [backend.name, backend.url]);
    expect(catalog()).toEqual([["linear", "https://linear.example.test/mcp"], ["docs", "https://docs.example.test/mcp"]]);
    const project = projectGateways.get(repoRoot);

    // Removed on This computer: the organization's "linear" takes the name back.
    writeSettings(USER_SETTINGS.replace(/\[\[mcp\.servers\]\]\nname = "linear"[\s\S]*$/, ""));
    await refresh();
    expect(catalog()).toEqual([["linear", "https://linear.example.test/org"], ["docs", "https://docs.example.test/mcp"]]);

    // Re-keyed to another endpoint, and "docs" turned off: the new endpoint runs, the organization's "docs" is gone.
    writeSettings(`${USER_SETTINGS.replace("https://linear.example.test/mcp", "https://linear.example.test/work")}
[[mcp.servers]]
name = "docs"
transport = "http"
url = "https://my-docs.example.test/mcp"
auth = "header"
enabled = false
`);
    await refresh();
    expect(catalog()).toEqual([["linear", "https://linear.example.test/work"]]);

    // The device-owned workspace's project gateway is not touched by the organization refresh.
    expect(projectGateways.get(repoRoot)).toBe(project);
    expect(organizationGateways.has(`organization:${device.id}`)).toBe(false);
    await organization.reset();
  });
});
