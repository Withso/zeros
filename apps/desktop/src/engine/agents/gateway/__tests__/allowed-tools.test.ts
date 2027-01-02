// A session that may use only some tools: both gateways show it those alone and refuse every other call, whatever the
// agent asks for. Sessions without a list are unchanged.
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolRequestSchema, ListPromptsRequestSchema, ListResourcesRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema, ResultSchema, ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { SessionServerTools, SessionTools } from "@zeros/protocol/session-tools";

import { McpServerRoutes } from "../server-routes";
import { McpGateway } from "../server";
import { McpGatewayCallers, type McpToolDecision } from "../callers";
import { OAuthVault } from "../oauth-provider";
import { canonicalResourceUri } from "../oauth-url";
import type { GatewayBackend } from "../../mcp-registry";

interface FakeTool { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema?: object }
const TOOLS: FakeTool[] = [
  { name: "list_issues", annotations: { readOnlyHint: true } },
  { name: "create_issue", annotations: { readOnlyHint: false } },
  { name: "close_issue" },
];

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {}); });

/** A tracker with tools, a resource and a prompt. Two tools to a page; its tools can change and it can restart. */
async function tracker() {
  const state = { tools: TOOLS, calls: [] as string[], lists: 0 };
  const sessions = new Map<string, StreamableHTTPServerTransport>(), servers = new Set<Server>();
  const connect = async (transport: StreamableHTTPServerTransport) => {
    const server = new Server({ name: "tracker", version: "1.0.0" }, { capabilities: { tools: { listChanged: true }, resources: {}, prompts: {}, tasks: { list: {} } } });
    servers.add(server);
    server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
      state.lists++;
      const from = Number(params?.cursor ?? 0), to = from + 2;
      return { tools: state.tools.slice(from, to).map((tool) => ({ inputSchema: { type: "object" }, ...tool })), ...(to < state.tools.length ? { nextCursor: String(to) } : {}) } as never;
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      state.calls.push(params.name);
      return { content: [{ type: "text", text: `called ${params.name}` }] };
    });
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: "issue://1", name: "Issue 1" }] }));
    server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => ({ contents: [{ uri: params.uri, text: "Totals are off by a cent" }] }));
    server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [{ name: "triage" }] }));
    await server.connect(transport);
  };
  const backend = http.createServer((req, res) => void (async () => {
    const id = req.headers["mcp-session-id"];
    let transport = typeof id === "string" ? sessions.get(id) : undefined;
    if (!transport && id) { res.writeHead(404).end(); return; }
    if (!transport) {
      const next: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: (session) => { sessions.set(session, next); } });
      await connect(transport = next);
    }
    await transport.handleRequest(req, res);
  })());
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { backend.closeAllConnections(); await new Promise((resolve) => backend.close(resolve)); });
  return {
    state, url: `http://127.0.0.1:${(backend.address() as AddressInfo).port}/mcp`,
    change: async (tools: FakeTool[]) => { state.tools = tools; for (const server of servers) await server.sendToolListChanged().catch(() => {}); },
    restart: (tools: FakeTool[]) => { state.tools = tools; sessions.clear(); },
  };
}

async function agent(url: string, authorization: string): Promise<Client> {
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: authorization } } }));
  cleanups.push(() => client.close());
  return client;
}
const call = async (client: Client, name: string) => ((await client.callTool({ name, arguments: {} })) as { content: { text: string }[] }).content[0]!.text;
async function names(client: Client): Promise<string[]> {
  const found: string[] = [];
  for (let cursor: string | undefined, first = true; first || cursor; first = false) {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    found.push(...page.tools.map((tool) => tool.name));
    cursor = page.nextCursor;
  }
  return found;
}

describe("one server's own route", () => {
  async function open(url: string, allowedTools?: SessionServerTools, disabledTools?: string[]): Promise<Client> {
    const routes = new McpServerRoutes(), env: Record<string, string> = {};
    cleanups.push(() => routes.stop());
    const [registration] = await routes.admit("run", [{ name: "tracker", upstream: { transport: "http", url }, ...(allowedTools ? { allowedTools } : {}), ...(disabledTools ? { disabledTools } : {}) }], env);
    if (registration?.transport !== "http") throw new Error("expected an HTTP registration");
    return agent(registration.url, Object.values(env)[0]!);
  }

  it.each([undefined, "all"] as const)("passes everything on with %s", async (allowed) => {
    const server = await tracker(), client = await open(server.url, allowed);
    expect(await names(client)).toEqual(["list_issues", "create_issue", "close_issue"]);
    expect(await call(client, "create_issue")).toBe("called create_issue");
    expect(client.getServerCapabilities()).toHaveProperty("tasks");
  });

  it("shows and runs only what the server says reads, on every page", async () => {
    const server = await tracker(), client = await open(server.url, "read");
    expect(await names(client)).toEqual(["list_issues"]);
    expect(await call(client, "list_issues")).toBe("called list_issues");
    for (const tool of ["create_issue", "close_issue", "made_up"]) await expect(call(client, tool)).rejects.toThrow(/may not use this MCP tool/);
    expect(server.state.calls).toEqual(["list_issues"]);
  });

  it("knows what reads before the agent has listed anything", async () => {
    const server = await tracker();
    await expect(call(await open(server.url, "read"), "close_issue")).rejects.toThrow(/may not use this MCP tool/);
    expect(await call(await open(server.url, "read"), "list_issues")).toBe("called list_issues");
    // Found on the first of two pages.
    expect(server.state.lists).toBe(3);
    expect(server.state.calls).toEqual(["list_issues"]);
  });

  it("runs nothing when the server doesn't say what its tools do", async () => {
    const server = await tracker();
    server.state.tools = [{ name: "list_issues", inputSchema: { type: "nonsense" } }];
    await expect(call(await open(server.url, "read"), "list_issues")).rejects.toThrow(/may not use this MCP tool/);
    expect(server.state.calls).toEqual([]);
  });

  it("still reads resources and prompts, and nothing it doesn't know", async () => {
    const server = await tracker(), client = await open(server.url, "read");
    expect((await client.readResource({ uri: "issue://1" })).contents[0]).toMatchObject({ text: "Totals are off by a cent" });
    expect((await client.listPrompts()).prompts).toHaveLength(1);
    expect(client.getServerCapabilities()).not.toHaveProperty("tasks");
    await expect(client.request({ method: "tasks/list" } as never, ResultSchema)).rejects.toThrow(/may only use this server's tools/);
  });

  it("gives chosen tools alone: no other one, no resource and no prompt", async () => {
    const server = await tracker(), client = await open(server.url, ["create_issue"]);
    expect(await names(client)).toEqual(["create_issue"]);
    expect(await call(client, "create_issue")).toBe("called create_issue");
    await expect(call(client, "list_issues")).rejects.toThrow(/may not use this MCP tool/);
    expect(Object.keys(client.getServerCapabilities()!)).toEqual(["tools"]);
    for (const method of ["resources/list", "resources/read", "prompts/list"])
      await expect(client.request({ method, params: { uri: "issue://1" } } as never, ResultSchema)).rejects.toThrow(/may only use this server's tools/);
    expect(server.state.calls).toEqual(["create_issue"]);
  });

  it("keeps a tool that is turned off in Zeros off", async () => {
    const server = await tracker(), client = await open(server.url, ["create_issue", "close_issue"], ["close_issue"]);
    expect(await names(client)).toEqual(["create_issue"]);
    await expect(call(client, "close_issue")).rejects.toThrow(/turned off in Zeros/);
  });

  it("asks again once the server's tools changed", async () => {
    const server = await tracker(), client = await open(server.url, "read");
    let told = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { told++; });
    expect(await call(client, "list_issues")).toBe("called list_issues");
    await server.change([{ name: "list_issues", annotations: { readOnlyHint: false } }]);
    await expect.poll(() => told).toBe(1);
    await expect(call(client, "list_issues")).rejects.toThrow(/may not use this MCP tool/);
  });

  it("asks again after the server restarted in the middle of a session", async () => {
    const server = await tracker(), client = await open(server.url, "read");
    expect(await call(client, "list_issues")).toBe("called list_issues");
    server.restart([{ name: "list_issues" }, { name: "create_issue", annotations: { readOnlyHint: true } }]);
    await expect(call(client, "list_issues")).rejects.toThrow(/may not use this MCP tool/);
    expect(await call(client, "create_issue")).toBe("called create_issue");
    expect(server.state.calls).toEqual(["list_issues", "create_issue"]);
  });
});

describe("the gateway several servers and sessions share", () => {
  const ID = "4f0c1a52-1111-4c0e-9a6e-000000000001";
  async function open(patch: Partial<GatewayBackend> = {}, decide: () => Promise<McpToolDecision> = async () => "allow_once") {
    const server = await tracker(), callers = new McpGatewayCallers(), vault = new OAuthVault();
    let asked = 0;
    callers.setApprover(() => { asked++; return decide(); });
    vault.setHeader(canonicalResourceUri(server.url), { name: "Authorization", value: "synthetic" });
    const gateway = new McpGateway({ port: 0, callbackPort: 0, allowLoopback: true, vault, callers });
    cleanups.push(() => gateway.stop());
    const backend: GatewayBackend = { name: "Tracker", url: server.url, auth: "header", source: "user", ...patch };
    await gateway.start([backend]);
    const session = (tools?: SessionTools, url = gateway.url) =>
      agent(url, callers.mint(gateway.url, { agentId: "claude", executionId: randomUUID(), ...(tools ? { tools } : {}) }));
    return { server, gateway, backend, session, asked: () => asked };
  }
  const only = (server: string, tools: SessionServerTools): SessionTools => ({ servers: [{ server, tools }], zeros: {} });

  it("holds one session to its list while another has everything", async () => {
    const { server, session } = await open({ serverId: ID });
    const [limited, free] = [await session(only(ID, "read")), await session()];
    expect(await names(limited)).toEqual(["Tracker__list_issues"]);
    expect(await names(free)).toEqual(["Tracker__list_issues", "Tracker__create_issue", "Tracker__close_issue"]);
    expect(await call(limited, "Tracker__list_issues")).toBe("called list_issues");
    for (const tool of ["create_issue", "close_issue"]) await expect(call(limited, `Tracker__${tool}`)).rejects.toThrow(new RegExp(`Tracker doesn't offer ${tool} in this chat`));
    expect(await call(free, "Tracker__create_issue")).toBe("called create_issue");
    expect(server.state.calls).toEqual(["list_issues", "create_issue"]);
  });

  it("gives chosen tools, and nothing of a server the list leaves out", async () => {
    const { server, session } = await open({ serverId: ID });
    expect(await names(await session(only(ID, ["close_issue"])))).toEqual(["Tracker__close_issue"]);
    for (const tools of [{ servers: [], zeros: {} }, only("billing", "all"), only("Tracker", "all")]) {
      const client = await session(tools);
      expect(await names(client)).toEqual([]);
      await expect(call(client, "Tracker__list_issues")).rejects.toThrow(/doesn't offer/);
    }
    expect(server.state.calls).toEqual([]);
  });

  it("takes a server without an ID by its name", async () => {
    const { session } = await open();
    expect(await names(await session(only("Tracker", "all")))).toHaveLength(3);
  });

  it("limits Antigravity's own view of the tools too", async () => {
    const { gateway, session } = await open({ serverId: ID });
    expect(await names(await session(only(ID, "read"), `${gateway.url}?schema=re2`))).toEqual(["Tracker__list_issues"]);
  });

  it("never asks the person about a tool the session may not use", async () => {
    const { server, session, asked } = await open({ serverId: ID, toolPermissions: { defaults: { write: "ask" } } });
    await expect(call(await session(only(ID, "read")), "Tracker__create_issue")).rejects.toThrow(/doesn't offer/);
    expect(asked()).toBe(0);
    expect(await call(await session(only(ID, ["create_issue"])), "Tracker__create_issue")).toBe("called create_issue");
    expect(asked()).toBe(1);
    expect(server.state.calls).toEqual(["create_issue"]);
  });

  it("doesn't follow a server's name to another server while the person decides", async () => {
    const swap = { now: async () => {} };
    const { server, gateway, backend, session } = await open({ serverId: ID, toolPermissions: { defaults: { write: "ask" } } }, async () => { await swap.now(); return "allow_once"; });
    swap.now = () => gateway.reload([{ ...backend, serverId: "4f0c1a52-1111-4c0e-9a6e-000000000002" }]);
    await expect(call(await session(only(ID, "all")), "Tracker__create_issue")).rejects.toThrow(/doesn't offer/);
    expect(server.state.calls).toEqual([]);
  });
});
