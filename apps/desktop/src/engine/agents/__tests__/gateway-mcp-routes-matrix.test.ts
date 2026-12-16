import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentGateway } from "../gateway";
import { acpMcpServers } from "../adapters/acp/session";
import { buildMcpServerOverrides, codexMcpServers } from "../adapters/codex/mcp-overrides";
import { MCP_ROUTE_CAPABILITY_ENV, type McpRouteSpec, type McpServerRouter } from "../gateway/server-routes";
import { materializeMcpServerRegistrations, type UnavailableMcpServer } from "../mcp-registration";
import type { McpServerRegistration } from "../types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";

// Task 9 matrix: what each agent adapter type receives with mcpGatewayAll on
// and off. Tool names are <server name> + <tool name> in every agent, so the
// server names staying the same is what keeps saved tool rules valid (D12).

const CAPABILITY = `Bearer ${"a".repeat(43)}`;
const ROUTE_CAPABILITY = `Bearer ${"r".repeat(43)}`;

const USER_SETTINGS = `
[[mcp.servers]]
name = "notes"
transport = "stdio"
command = "notes-mcp"

[[mcp.servers]]
name = "local docs"
transport = "http"
url = "https://docs.example.test/mcp"
headers = { "X-Team" = "team-a" }
disabled_tools = ["delete_page"]

[[mcp.servers]]
name = "legacy"
transport = "sse"
url = "https://legacy.example.test/sse"

[[mcp.servers]]
name = "linear"
transport = "http"
url = "https://linear.example.test/mcp"
auth = "oauth"
`;

type Internals = {
  resolveSessionMcp(
    agentId: string, cwd: string, mainRepoRoot?: string, env?: Record<string, string>, workspaceId?: string,
    signal?: AbortSignal, unavailable?: UnavailableMcpServer[], executionId?: string,
  ): Promise<McpServerRegistration[]>;
};

/** Records what the agent gateway asks for; registrations shaped like McpServerRoutes'. */
function fakeRouter() {
  const admitted = new Map<string, McpRouteSpec[]>();
  const released: string[] = [];
  const router: McpServerRouter = {
    async admit(owner, specs, env) {
      admitted.set(owner, [...specs]);
      env[MCP_ROUTE_CAPABILITY_ENV] = ROUTE_CAPABILITY;
      return specs.map((spec, index) => ({ name: spec.name, transport: "http", url: `http://127.0.0.1:4300/mcp/r/${String(index).padStart(32, "0")}`,
        headersFromEnv: { Authorization: MCP_ROUTE_CAPABILITY_ENV }, zerosRoute: true }));
    },
    async release(owner) { released.push(owner); admitted.delete(owner); },
  };
  return { router, admitted, released };
}

/** One row per adapter type: what reaches the provider, as plain data. */
const ADAPTERS = {
  "claude-sdk": (servers: McpServerRegistration[], env: Record<string, string>) =>
    materializeMcpServerRegistrations(servers, env).map((s) => s.transport === "stdio" ? [s.name, "stdio", s.command] : [s.name, s.transport, s.url]),
  "cursor-sdk": (servers: McpServerRegistration[], env: Record<string, string>) =>
    materializeMcpServerRegistrations(servers, env).map((s) => s.transport === "stdio" ? [s.name, "stdio", s.command] : [s.name, s.transport, s.url]),
  codex: (servers: McpServerRegistration[]) => {
    const set = codexMcpServers(servers);
    return [...set.servers.map((s) => s.transport === "stdio" ? [s.name, "stdio", s.command] : [s.name, s.transport, s.url]),
      ...set.unavailable.map((s) => [s.name, "unavailable", s.detail])];
  },
  "acp-http (OpenCode)": (servers: McpServerRegistration[], env: Record<string, string>) =>
    acpMcpServers(servers, env, { http: true }, undefined).map((s) => [s.name, s.type ?? "stdio", s.url ?? s.command]),
  "acp-stdio-only": (servers: McpServerRegistration[], env: Record<string, string>) =>
    acpMcpServers(servers, env, {}, undefined).map((s) => [s.name, s.type ?? "stdio", s.url ?? s.command]),
  "acp-re2 (Antigravity)": (servers: McpServerRegistration[], env: Record<string, string>) =>
    acpMcpServers(servers, env, { http: true }, "re2").map((s) => [s.name, s.type ?? "stdio", s.url ?? s.command]),
} as const;

describe("mcpGatewayAll adapter matrix (task 9, B14)", () => {
  let root: string;
  let repoRoot: string;
  const gateways: AgentGateway[] = [];
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "zeros-mcp-matrix-"));
    repoRoot = path.join(root, "repo");
    mkdirSync(repoRoot, { recursive: true });
    const settingsDir = path.join(root, "settings");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(path.join(settingsDir, "settings.toml"), USER_SETTINGS);
    vi.stubEnv("ZEROS_USER_SETTINGS_DIR", settingsDir);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    await Promise.all(gateways.splice(0).map((gateway) => gateway.dispose()));
    warn.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function fixture(flag: boolean) {
    const gateway = new AgentGateway({
      projectRoot: root,
      executionBoundary: { ...testExecutionBoundary(), backend: "none" },
      events: { onSessionUpdate: () => {}, onPermissionRequest: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {} },
    });
    gateways.push(gateway);
    gateway.setScopedMcpGateway(async () => ({ url: "http://127.0.0.1:4200/mcp", authorization: CAPABILITY }));
    const routes = fakeRouter();
    gateway.setMcpServerRoutes(routes.router, () => flag);
    const resolve = async (executionId?: string) => {
      const env: Record<string, string> = {};
      const servers = await (gateway as unknown as Internals).resolveSessionMcp("codex", repoRoot, repoRoot, env, undefined, undefined, [], executionId);
      return { servers, env };
    };
    return { gateway, routes, resolve };
  }

  const names = (servers: McpServerRegistration[]) => servers.map((server) => server.name);

  it("flag off: every agent receives today's registrations, and no route is opened", async () => {
    const { resolve, routes } = fixture(false);
    const { servers, env } = await resolve("exec-off");
    expect(servers.map((s) => [s.name, s.transport, s.transport === "stdio" ? s.command : s.url])).toEqual([
      ["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"],
      ["notes", "stdio", "notes-mcp"],
      ["local docs", "http", "https://docs.example.test/mcp"],
      ["legacy", "sse", "https://legacy.example.test/sse"],
    ]);
    expect(routes.admitted.size).toBe(0);
    expect(env[MCP_ROUTE_CAPABILITY_ENV]).toBeUndefined();
  });

  it("flag on: remote servers that went direct get their own route under the same name", async () => {
    const { resolve, routes } = fixture(true);
    const { servers, env } = await resolve("exec-on");
    expect(servers.map((s) => [s.name, s.transport, s.transport === "stdio" ? s.command : s.url])).toEqual([
      ["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"],
      ["notes", "stdio", "notes-mcp"],
      ["local docs", "http", `http://127.0.0.1:4300/mcp/r/${"0".repeat(32)}`],
      ["legacy", "http", `http://127.0.0.1:4300/mcp/r/${"1".padStart(32, "0")}`],
    ]);
    // Off rules and the server's own headers move into the route; the agent gets only the capability reference.
    expect(routes.admitted.get("exec-on")).toEqual([
      { name: "local docs", upstream: { transport: "http", url: "https://docs.example.test/mcp", headers: { "X-Team": "team-a" } }, disabledTools: ["delete_page"] },
      { name: "legacy", upstream: { transport: "sse", url: "https://legacy.example.test/sse" } },
    ]);
    expect(env[MCP_ROUTE_CAPABILITY_ENV]).toBe(ROUTE_CAPABILITY);
    expect(JSON.stringify(servers.map((server) => ({ ...server, direct: undefined })))).not.toContain("team-a");
  });

  it("keeps Off rules on servers named like object keys", async () => {
    writeFileSync(path.join(root, "settings", "settings.toml"), `${USER_SETTINGS}
[[mcp.servers]]
name = "__proto__"
transport = "http"
url = "https://proto.example.test/mcp"
disabled_tools = ["drop"]

[[mcp.servers]]
name = "constructor"
transport = "http"
url = "https://constructor.example.test/mcp"
`);
    const { resolve, routes } = fixture(true);
    await resolve("exec-keys");
    expect(routes.admitted.get("exec-keys")!.map((spec) => [spec.name, spec.disabledTools])).toEqual([
      ["local docs", ["delete_page"]], ["legacy", undefined], ["__proto__", ["drop"]], ["constructor", undefined],
    ]);
  });

  it("keeps every server name the same with the flag on or off, so tool names and saved rules do not change (D12)", async () => {
    const off = await fixture(false).resolve("exec-a");
    const on = await fixture(true).resolve("exec-b");
    expect(names(on.servers)).toEqual(names(off.servers));
    for (const [adapter, receive] of Object.entries(ADAPTERS)) {
      const offNames = receive(off.servers, off.env).filter((row) => row[1] !== "unavailable").map((row) => row[0]);
      const onNames = receive(on.servers, on.env).filter((row) => row[1] !== "unavailable").map((row) => row[0]);
      // Nothing an agent had is lost; Codex gains the SSE server it could not take directly.
      expect(onNames, adapter).toEqual(expect.arrayContaining(offNames));
    }
  });

  it.each(Object.keys(ADAPTERS) as (keyof typeof ADAPTERS)[])("%s: receives the routed servers with the flag on", async (adapter) => {
    const on = await fixture(true).resolve("exec-matrix");
    const off = await fixture(false).resolve("exec-matrix-off");
    const receive = ADAPTERS[adapter];
    const route = (n: number) => `http://127.0.0.1:4300/mcp/r/${String(n).padStart(32, "0")}`;
    const expected: Record<keyof typeof ADAPTERS, { off: unknown[]; on: unknown[] }> = {
      "claude-sdk": {
        off: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"], ["notes", "stdio", "notes-mcp"], ["local docs", "http", "https://docs.example.test/mcp"], ["legacy", "sse", "https://legacy.example.test/sse"]],
        on: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"], ["notes", "stdio", "notes-mcp"], ["local docs", "http", route(0)], ["legacy", "http", route(1)]],
      },
      "cursor-sdk": {
        off: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"], ["notes", "stdio", "notes-mcp"], ["local docs", "http", "https://docs.example.test/mcp"], ["legacy", "sse", "https://legacy.example.test/sse"]],
        on: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"], ["notes", "stdio", "notes-mcp"], ["local docs", "http", route(0)], ["legacy", "http", route(1)]],
      },
      codex: {
        off: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"], ["notes", "stdio", "notes-mcp"], ["local_docs", "http", "https://docs.example.test/mcp"],
          ["legacy", "unavailable", "Codex can’t connect to SSE servers. Use Streamable HTTP for this server."]],
        on: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"], ["notes", "stdio", "notes-mcp"], ["local_docs", "http", route(0)], ["legacy", "http", route(1)]],
      },
      "acp-http (OpenCode)": {
        off: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"], ["notes", "stdio", "notes-mcp"], ["local docs", "http", "https://docs.example.test/mcp"]],
        on: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp"], ["notes", "stdio", "notes-mcp"], ["local docs", "http", route(0)], ["legacy", "http", route(1)]],
      },
      "acp-stdio-only": {
        off: [["notes", "stdio", "notes-mcp"]],
        on: [["notes", "stdio", "notes-mcp"]],
      },
      "acp-re2 (Antigravity)": {
        off: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp?schema=re2"], ["notes", "stdio", "notes-mcp"], ["local docs", "http", "https://docs.example.test/mcp"]],
        on: [["zeros-gateway", "http", "http://127.0.0.1:4200/mcp?schema=re2"], ["notes", "stdio", "notes-mcp"], ["local docs", "http", `${route(0)}?schema=re2`], ["legacy", "http", `${route(1)}?schema=re2`]],
      },
    };
    expect(receive(off.servers, off.env)).toEqual(expected[adapter].off);
    expect(receive(on.servers, on.env)).toEqual(expected[adapter].on);
  });

  it("Codex argv carries only the capability's variable name, never its value", async () => {
    const { servers } = await fixture(true).resolve("exec-codex");
    const argv = buildMcpServerOverrides(codexMcpServers(servers).servers).join(" ");
    expect(argv).toContain(`env_http_headers={ "Authorization" = "${MCP_ROUTE_CAPABILITY_ENV}" }`);
    expect(argv).not.toContain(ROUTE_CAPABILITY.slice(7));
    expect(argv).not.toContain("team-a");
  });

  it("an ACP agent with SSE but no HTTP keeps the SSE server directly, and says why", async () => {
    const on = await fixture(true).resolve("exec-sse");
    const received = acpMcpServers(on.servers, on.env, { sse: true }, undefined, "OpenCode").map((s) => [s.name, s.type ?? "stdio", s.url ?? s.command]);
    expect(received).toEqual([["notes", "stdio", "notes-mcp"], ["legacy", "sse", "https://legacy.example.test/sse"]]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/OpenCode does not accept HTTP MCP servers; "legacy" connects directly/));
  });

  it("does not route a resolve with no chat to own it (fork probes keep direct servers)", async () => {
    const { resolve, routes } = fixture(true);
    const { servers } = await resolve(undefined);
    expect(servers.find((s) => s.name === "local docs")).toMatchObject({ url: "https://docs.example.test/mcp" });
    expect(routes.admitted.size).toBe(0);
  });

  it("falls back to direct servers when the routes cannot open", async () => {
    const { gateway, resolve } = fixture(true);
    gateway.setMcpServerRoutes({ admit: async () => { throw new Error("listen EADDRINUSE"); }, release: async () => {} }, () => true);
    const { servers } = await resolve("exec-fail");
    expect(servers.find((s) => s.name === "local docs")).toMatchObject({ url: "https://docs.example.test/mcp" });
  });
});
