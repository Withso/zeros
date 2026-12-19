import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";

import { AgentGateway } from "../gateway";
import { McpHostControl } from "../gateway/host-control";
import { McpCheckoutNotOnGitHubError, OrganizationMcpRuntime, organizationLocalServers } from "../gateway/organization-runtime";
import { MCP_ROUTE_CAPABILITY_ENV, type McpRouteSpec } from "../gateway/server-routes";
import type { UnavailableMcpServer } from "../mcp-registration";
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
    signal?: AbortSignal,
    unavailable?: UnavailableMcpServer[],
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

  function fixture({ control, repository, bothRun, mine }: { control?: McpHostControl; repository?: () => Promise<string>; bothRun?: boolean; mine?: string[] } = {}) {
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
      resolve: vi.fn(async () => ({ accountId: "account", servers: DELIVERED, ...(bothRun ? { bothRun: true as const } : {}), ...(mine ? { mine } : {}) })),
      authorize: vi.fn(async () => ({ accountId: "account", headers: { Authorization: "org" } })),
    };
    const organizationGateways = new Map<string, GatewayBackend[]>();
    // The selected organization (team.setContext), as the engine reads it.
    const selection = { organizationId: null as string | null };
    const organization = new OrganizationMcpRuntime({
      host: control ?? host,
      workspace: (id) => {
        const row = getWorkspaceById(id);
        if (!row) return undefined;
        const deviceOwned = !row.organizationId && row.placement !== "cloud";
        return { organizationId: row.organizationId ?? (deviceOwned ? selection.organizationId : null), ...(deviceOwned ? { deviceOwned } : {}),
          placement: row.placement, repoRoot: row.repoRoot, path: row.path };
      },
      repository: repository ?? (async () => "acme/web"),
      gateway: async (key, backends) => {
        organizationGateways.set(key, [...backends]);
        return { url: "http://127.0.0.1:4100/mcp", authorization: CAPABILITY };
      },
      removeGateway: async (key) => { organizationGateways.delete(key); },
    });
    gateway.setOrganizationMcpResolver((id, env, signal, local, delivery) => organization.resolve(id, env, signal, local, delivery));
    gateway.setLocalChatMcpOrganization(() => selection.organizationId);
    const projectGateways = new Map<string, GatewayBackend[]>();
    gateway.setScopedMcpGateway(async (projectRoot, backends) => {
      projectGateways.set(projectRoot, [...backends]);
      return { url: "http://127.0.0.1:4200/mcp", authorization: CAPABILITY };
    });
    const resolve = (ws: Workspace, env: Record<string, string> = {}, unavailable: UnavailableMcpServer[] = [], signal?: AbortSignal) =>
      (gateway as unknown as Internals).resolveSessionMcp("codex", ws.path, ws.repoRoot, env, ws.id, signal, unavailable);
    // What the engine runs after a This computer save or sign-in.
    const refresh = (force = true) =>
      organization.refreshLocal(async (checkout) => organizationLocalServers(await resolveMcpServersForRepo(checkout)), force);
    return { gateway, host, organizationGateways, projectGateways, resolve, organization, refresh, selection };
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

  describe("in a Local workspace this Mac owns, with an organization selected", () => {
    it("adds the selection's Myself servers and its organization's remote servers; only Myself commands start", async () => {
      const setup = fixture({ mine: [SERVER[1]!] });
      setup.selection.organizationId = ORG_A;
      const local = workspace("ws_device", null);
      const unavailable: UnavailableMcpServer[] = [];

      expect(shape(await setup.resolve(local, {}, unavailable))).toEqual([
        ["zeros-gateway", "http://127.0.0.1:4100/mcp"],
        ["notes", "notes-mcp"],
        ["shared", "local-shared"],
        ["deploy", "deploy-mcp"],
      ]);
      expect(setup.host.resolve).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_A, repository: "acme/web" }), expect.any(AbortSignal));
      expect(setup.organizationGateways.get(`organization:${local.id}`)!.map((backend) => backend.name)).toEqual(["linear", "docs"]);
      expect(unavailable).toEqual([]);
      await setup.organization.reset();
    });

    it("starts none of the organization's commands when the control plane names no owners", async () => {
      const setup = fixture();
      setup.selection.organizationId = ORG_A;
      expect(shape(await setup.resolve(workspace("ws_device_old", null))).map(([name]) => name)).toEqual(["zeros-gateway", "notes", "shared"]);
      await setup.organization.reset();
    });

    it("follows the selection, and keeps This computer's only with none", async () => {
      const setup = fixture({ mine: [SERVER[1]!] });
      const local = workspace("ws_device_switch", null);
      setup.selection.organizationId = ORG_A;
      await setup.resolve(local);
      setup.selection.organizationId = ORG_B;
      await setup.resolve(local);
      expect(setup.host.resolve).toHaveBeenLastCalledWith(expect.objectContaining({ organizationId: ORG_B }), expect.any(AbortSignal));
      setup.selection.organizationId = null;
      expect(shape(await setup.resolve(local)).map(([name]) => name)).toEqual(["zeros-gateway", "notes", "shared"]);
      expect(setup.host.resolve).toHaveBeenCalledTimes(2);
      await setup.organization.reset();
    });

    it("quietly keeps This computer's servers in a checkout with no GitHub origin", async () => {
      const setup = fixture({ repository: async () => { throw new McpCheckoutNotOnGitHubError(); } });
      setup.selection.organizationId = ORG_A;
      const unavailable: UnavailableMcpServer[] = [];
      expect(shape(await setup.resolve(workspace("ws_device_no_origin", null), {}, unavailable)).map(([name]) => name)).toEqual(["zeros-gateway", "notes", "shared"]);
      expect(unavailable).toEqual([]);
      expect(setup.host.resolve).not.toHaveBeenCalled();
      await setup.organization.reset();
    });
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

  it("keeps the organization's and Myself servers Used in leaves out of the repository for the chat's Tools list (U6)", async () => {
    const { gateway, host, organization } = fixture();
    host.resolve.mockResolvedValue({ accountId: "account", servers: DELIVERED,
      omitted: [{ id: "55555555-5555-4555-8555-555555555555", name: "Notion", reason: "excluded" }] } as never);
    const owned = workspace("ws_off_here", ORG_A);
    const personal = workspace("ws_personal_off_here", null);
    const internal = gateway as unknown as { executionMcpOffHere: Map<string, readonly string[]>;
      resolveSessionMcp: (...args: unknown[]) => Promise<McpServerRegistration[]> };
    await internal.resolveSessionMcp("codex", owned.path, owned.repoRoot, {}, owned.id, undefined, [], "exec-org");
    expect(internal.executionMcpOffHere.get("exec-org")).toEqual(["Notion"]);
    // A Local workspace this Mac owns reads only This computer's Used in.
    await internal.resolveSessionMcp("codex", personal.path, personal.repoRoot, {}, personal.id, undefined, [], "exec-personal");
    expect(internal.executionMcpOffHere.has("exec-personal")).toBe(false);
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

  describe("both run (D2, D49): the control plane says both run applied", () => {
    const origin = (backend: GatewayBackend) => backend.authorization ? "organization" : "this computer";

    it("runs This computer's server beside Myself and the organization's of the same name, named · This computer", async () => {
      const { organizationGateways, resolve, organization } = fixture({ bothRun: true });
      const owned = workspace("ws_both", ORG_A);
      expect(shape(await resolve(owned))).toEqual([
        ["zeros-gateway", "http://127.0.0.1:4100/mcp"],
        ["notes", "notes-mcp"],
        ["shared-this-computer", "local-shared"],
        ["shared", "org-shared"],
        ["deploy", "deploy-mcp"],
      ]);
      expect(organizationGateways.get(`organization:${owned.id}`)!.map((backend) => [backend.name, backend.url, origin(backend)])).toEqual([
        ["linear-this-computer", "https://linear.example.test/mcp", "this computer"],
        ["linear", "https://linear.example.test/org", "organization"],
        ["docs", "https://docs.example.test/mcp", "organization"],
      ]);
      await organization.reset();
    });

    it("runs both even at the same address, which a turned-off This computer name still keeps off", async () => {
      const { organizationGateways, resolve, organization } = fixture({ bothRun: true });
      writeSettings(`${USER_SETTINGS.replace('command = "local-shared"', 'command = "org-shared"')}
[[mcp.servers]]
name = "docs"
transport = "http"
url = "https://my-docs.example.test/mcp"
auth = "header"
enabled = false
`);
      const owned = workspace("ws_both_same", ORG_A);
      expect(shape(await resolve(owned)).map(([name, target]) => `${name} ${target}`)).toEqual([
        "zeros-gateway http://127.0.0.1:4100/mcp", "notes notes-mcp", "shared-this-computer org-shared", "shared org-shared", "deploy deploy-mcp"]);
      expect(organizationGateways.get(`organization:${owned.id}`)!.map((backend) => backend.name)).toEqual(["linear-this-computer", "linear"]);
      await organization.reset();
    });

    it("keeps names free of every delivered name and renames again when This computer changes", async () => {
      const { organizationGateways, resolve, organization, refresh } = fixture({ bothRun: true });
      writeSettings(`${USER_SETTINGS}
[[mcp.servers]]
name = "Deploy"
transport = "stdio"
command = "my-deploy"
`);
      const owned = workspace("ws_both_refresh", ORG_A);
      expect(shape(await resolve(owned)).map(([name]) => name)).toEqual(
        ["zeros-gateway", "notes", "shared-this-computer", "Deploy-this-computer", "shared", "deploy"]);
      const catalog = () => organizationGateways.get(`organization:${owned.id}`)!.map((backend) => backend.name);
      // Removed on This computer: the organization's runs alone under its own name.
      writeSettings(USER_SETTINGS.replace(/\[\[mcp\.servers\]\]\nname = "linear"[\s\S]*$/, ""));
      await refresh();
      expect(catalog()).toEqual(["linear", "docs"]);
      // Added back: both again, This computer's renamed.
      writeSettings(USER_SETTINGS);
      await refresh();
      expect(catalog()).toEqual(["linear-this-computer", "linear", "docs"]);
      await organization.reset();
    });

    it("keeps a renamed This computer server's Off tools on its own route, and off the organization's", async () => {
      const { gateway, host, organization, organizationGateways } = fixture({ bothRun: true });
      // The organization's "deploy" is a remote server too.
      host.resolve.mockResolvedValue({ accountId: "account", bothRun: true as const,
        servers: DELIVERED.map((server) => server.name === "deploy" ? { id: server.id, name: "deploy", transport: "http" as const, url: "https://deploy.org.example.test/mcp" } : server) });
      writeSettings(`${USER_SETTINGS}
[[mcp.servers]]
name = "deploy"
transport = "http"
url = "https://deploy.example.test/mcp"
disabled_tools = ["wipe"]
`);
      const admitted: McpRouteSpec[] = [];
      gateway.setMcpServerRoutes({
        async admit(_owner, specs, env) {
          admitted.push(...specs);
          env[MCP_ROUTE_CAPABILITY_ENV] = CAPABILITY;
          return specs.map((spec, index) => ({ name: spec.name, transport: "http" as const, url: `http://127.0.0.1:4300/mcp/r/${index}`,
            headersFromEnv: { Authorization: MCP_ROUTE_CAPABILITY_ENV }, zerosRoute: true as const }));
        },
        async release() {},
        async setRemovedServers() {},
      }, () => true);
      const owned = workspace("ws_both_off_rules", ORG_A);
      const servers = await (gateway as unknown as { resolveSessionMcp: (...args: unknown[]) => Promise<McpServerRegistration[]> })
        .resolveSessionMcp("codex", owned.path, owned.repoRoot, {}, owned.id, undefined, [], "exec-both");
      // Command servers get routes too; only the renamed local "deploy" has Off rules.
      expect(admitted.map((spec) => [spec.name, spec.upstream.transport === "stdio" ? spec.upstream.command : spec.upstream.url, spec.disabledTools])).toEqual([
        ["notes", "notes-mcp", undefined],
        ["shared-this-computer", "local-shared", undefined],
        ["deploy-this-computer", "https://deploy.example.test/mcp", ["wipe"]],
        ["shared", "org-shared", undefined],
      ]);
      // The organization's server of the same name runs through its own gateway, with none of This computer's Off rules.
      expect(servers.map((server) => server.name)).not.toContain("deploy");
      expect(organizationGateways.get(`organization:${owned.id}`)!.find((backend) => backend.name === "deploy"))
        .toMatchObject({ url: "https://deploy.org.example.test/mcp", disabledTools: undefined });
      await organization.reset();
    });

    it("leaves everything as before when the control plane does not say both run applied (flag off)", async () => {
      const { organizationGateways, resolve, organization } = fixture();
      writeSettings(USER_SETTINGS.replace('command = "local-shared"', 'command = "org-shared"'));
      const owned = workspace("ws_flag_off", ORG_A);
      expect(shape(await resolve(owned)).map(([name]) => name)).toEqual(["zeros-gateway", "notes", "shared", "deploy"]);
      expect(organizationGateways.get(`organization:${owned.id}`)!.map((backend) => backend.name)).toEqual(["linear", "docs"]);
      await organization.reset();
    });
  });

  describe("when Zeros can't resolve the organization's servers (D91, D41)", () => {
    const THIS_COMPUTER = [
      ["zeros-gateway", "http://127.0.0.1:4200/mcp"],
      ["notes", "notes-mcp"],
      ["shared", "local-shared"],
    ];

    async function expectThisComputerOnly(
      setup: ReturnType<typeof fixture>,
      owned: Workspace,
    ) {
      const env: Record<string, string> = {};
      const unavailable: UnavailableMcpServer[] = [];
      expect(shape(await setup.resolve(owned, env, unavailable))).toEqual(THIS_COMPUTER);
      // This computer's sign-in server runs through the checkout's own gateway; no organization gateway is left open.
      expect(setup.projectGateways.get(repoRoot)?.map((backend) => backend.name)).toEqual(["linear"]);
      expect(setup.organizationGateways.size).toBe(0);
      expect(env.ZEROS_MCP_GATEWAY_CAPABILITY).toBe(CAPABILITY);
      expect(unavailable).toEqual([
        { name: "Organization and Myself servers", detail: expect.stringMatching(/couldn't load your organization's and Myself servers/) },
      ]);
      await setup.organization.reset();
    }

    it("starts with This computer servers when the control plane returns an error", async () => {
      const setup = fixture();
      setup.host.resolve.mockRejectedValueOnce(new Error("MCP request could not complete."));
      await expectThisComputerOnly(setup, workspace("ws_error", ORG_A));
      expect(setup.host.resolve).toHaveBeenCalledTimes(1);
    });

    it("starts with This computer servers when signed out (no host to ask)", async () => {
      const control = new McpHostControl(() => { throw new Error("MCP host is unavailable."); });
      await expectThisComputerOnly(fixture({ control }), workspace("ws_signed_out", ORG_A));
    });

    it("starts with This computer servers once an unanswered request times out", async () => {
      const send = vi.fn();
      const control = new McpHostControl(send, 20);
      await expectThisComputerOnly(fixture({ control }), workspace("ws_offline", ORG_A));
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("starts with This computer servers when the checkout's origin can't be read", async () => {
      const setup = fixture({ repository: async () => { throw new Error("This checkout's origin is not a GitHub repository."); } });
      await expectThisComputerOnly(setup, workspace("ws_no_origin", ORG_A));
      expect(setup.host.resolve).not.toHaveBeenCalled();
    });

    it("says GitHub couldn't confirm access to the repository when that is why (B11)", async () => {
      const setup = fixture();
      const send = vi.fn();
      const control = new McpHostControl(send);
      setup.host.resolve.mockImplementationOnce(() => {
        const pending = control.resolve({ organizationId: ORG_A, repository: "acme/web", runtimeId: randomUUID() });
        control.accept({ type: "host.mcp.response", requestId: (JSON.parse(send.mock.calls[0]![0] as string) as { requestId: string }).requestId,
          error: "MCP request could not complete.", code: "github_access" });
        return pending;
      });
      const unavailable: UnavailableMcpServer[] = [];
      expect(shape(await setup.resolve(workspace("ws_github", ORG_A), {}, unavailable))).toEqual(THIS_COMPUTER);
      expect(unavailable).toEqual([{ name: "Organization and Myself servers",
        detail: "GitHub couldn't confirm your access to this repository, so this chat started with This computer's servers only. Check Settings → GitHub, then start a new chat." }]);
      await setup.organization.reset();
    });

    it("still stops a chat whose start was cancelled", async () => {
      const setup = fixture();
      const controller = new AbortController();
      setup.host.resolve.mockImplementationOnce(async () => { controller.abort(); throw new Error("MCP request could not complete."); });
      await expect(setup.resolve(workspace("ws_cancel", ORG_A), {}, [], controller.signal)).rejects.toThrow();
      expect(setup.projectGateways.size).toBe(0);
      await setup.organization.reset();
    });

    it("uses the organization's servers again once the control plane answers", async () => {
      const setup = fixture();
      const owned = workspace("ws_back", ORG_A);
      setup.host.resolve.mockRejectedValueOnce(new Error("MCP request could not complete."));
      await setup.resolve(owned);
      const unavailable: UnavailableMcpServer[] = [];
      expect(shape(await setup.resolve(owned, {}, unavailable)).map(([name]) => name)).toEqual(["zeros-gateway", "notes", "shared", "deploy"]);
      expect(unavailable).toEqual([]);
      expect(setup.organizationGateways.get(`organization:${owned.id}`)!.map((backend) => backend.name)).toEqual(["linear", "docs"]);
      await setup.organization.reset();
    });
  });
});
