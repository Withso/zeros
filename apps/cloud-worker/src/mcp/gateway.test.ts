import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { ElicitRequestSchema, CallToolRequestSchema, ListToolsRequestSchema, CreateMessageRequestSchema, CreateMessageResultSchema, LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpGateway } from "./gateway";
import { RuntimeQuiescence } from "../runtime-quiescence";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.useRealTimers(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function upstream() {
  const transports = new Set<StreamableHTTPServerTransport>();
  const requests: string[] = [];
  const servers: Server[] = [];
  let required = "Bearer fixture-first";
  const server = createServer(async (req, res) => {
    requests.push(req.headers.authorization ?? "");
    if (req.headers.authorization !== required) { res.writeHead(401).end(); return; }
    const session = req.headers["mcp-session-id"];
    const existing = [...transports].find(t => t.sessionId === session);
    if (existing) { await existing.handleRequest(req, res); return; }
    if (req.method !== "POST") { res.writeHead(400).end(); return; }
    const mcp = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {}, logging: {} } });
    servers.push(mcp);
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ["allowed", "blocked"].map(name => ({ name, inputSchema: { type: "object" as const } })) }));
    mcp.setRequestHandler(CallToolRequestSchema, async request => ({ content: [{ type: "text", text: request.params.name }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    transports.add(transport); await mcp.connect(transport); await transport.handleRequest(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { for (const t of transports) await t.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, requests, servers, require: (value: string) => { required = value; } };
}

describe("worker MCP gateway", () => {
  async function runtimeFixture() {
    const remote = await upstream(); let now = 0;
    const gateway: McpGateway = new McpGateway({ workspaceRoot: process.cwd(), admit: async () => gate.admit() });
    const gate: RuntimeQuiescence = new RuntimeQuiescence(() => ({ clients: false, requests: false, agents: false, terminals: false, setup: false,
      checkout: false, configuration: false, prompts: false, attachments: false, storage: false, tools: gateway.runtimeBusy }), () => now);
    cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "runtime-fixture", transport: "http", url: remote.url, headers: { Authorization: "Bearer fixture-first" } }]);
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "idle-native-session", version: "1" }, { capabilities: { sampling: {}, elicitation: {} } });
    cleanups.push(() => client.close());
    let established = false;
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers }, fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (new Request(input, init).method === "GET" && response.status === 200) established = true;
      return response;
    } }));
    await expect.poll(() => established).toBe(true);
    return { remote, gateway, gate, client, advance: () => { now += 30_000; } };
  }

  it("does not retain an established idle SSE connection as runtime work", async () => {
    const f = await runtimeFixture();
    await expect.poll(() => f.gateway.runtimeBusy).toBe(false);
    expect(f.gate.ticket()).toBeNull(); f.advance();
    expect(f.gate.ticket()).not.toBeNull();
    expect((await f.client.listTools()).tools).toHaveLength(2);
  });

  it("keeps a real upstream POST tool active until the handler settles", async () => {
    const f = await runtimeFixture(); let entered = false, release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.remote.servers[0].setRequestHandler(CallToolRequestSchema, async () => { entered = true; await held; return { content: [] }; });
    const call = f.client.callTool({ name: "allowed" });
    try { await expect.poll(() => entered).toBe(true); expect(f.gateway.runtimeBusy).toBe(true); expect(f.gate.ticket()).toBeNull(); }
    finally { release(); await call; }
  });

  it.each([
    { questions: 2, workAfter: 35_000, succeeds: true },
    { questions: 2, workAfter: 45_000, succeeds: false },
    { questions: 7, workAfter: 0, succeeds: false },
  ])("bounds work and cumulative human time across repeated questions (%j)", async ({ questions, workAfter, succeeds }) => {
    const f = await runtimeFixture();
    const options = { timeout: 90 * 60_000 };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    f.client.setRequestHandler(ElicitRequestSchema, async () => {
      vi.advanceTimersByTime(10 * 60_000);
      return { action: "accept", content: { target: "Staging" } };
    });
    f.remote.servers[0].setRequestHandler(CallToolRequestSchema, async () => {
      vi.advanceTimersByTime(80_000);
      const ask = () => f.remote.servers[0].elicitInput({ message: "Where?", requestedSchema: {
        type: "object", properties: { target: { type: "string" } },
      } }, options);
      for (let i = 1; i < questions; i++) await ask();
      const answer = await ask();
      vi.advanceTimersByTime(workAfter);
      return { content: [{ type: "text", text: String(answer.content?.target) }] };
    });
    const result = f.client.callTool({ name: "allowed" }, undefined, options);
    if (succeeds) await expect(result).resolves.toMatchObject({ content: [{ text: "Staging" }] });
    else await expect(result).rejects.toThrow("could not complete");
  });

  it("counts a server request over the idle stream until the native reply settles", async () => {
    const f = await runtimeFixture(); let entered = false, release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.client.setRequestHandler(CreateMessageRequestSchema, async () => { entered = true; await held;
      return { role: "assistant", content: { type: "text", text: "fixture" }, model: "fixture", stopReason: "endTurn" }; });
    await expect.poll(() => f.gateway.runtimeBusy).toBe(false);
    f.gate.ticket(); f.advance(); const ticket = f.gate.ticket(); expect(ticket).not.toBeNull();
    const request = f.remote.servers[0].request({ method: "sampling/createMessage", params: {
      messages: [{ role: "user", content: { type: "text", text: "fixture" } }], maxTokens: 1,
    } }, CreateMessageResultSchema);
    try {
      await expect.poll(() => entered).toBe(true);
      expect(f.gateway.runtimeBusy).toBe(true); expect(f.gate.valid(ticket!)).toBe(false); expect(f.gate.freeze(ticket!)).toBe(false);
    } finally { release(); await request; }
    await expect.poll(() => f.gateway.runtimeBusy).toBe(false);
  });

  it("fences a server notification received after a quiet ticket until delivery settles", async () => {
    const f = await runtimeFixture(); let entered = false, release!: () => void, delivered = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.client.setNotificationHandler(LoggingMessageNotificationSchema, async () => { delivered = true; });
    const original = Server.prototype.notification;
    const sending = vi.spyOn(Server.prototype, "notification").mockImplementation(async function (this: Server, ...args) {
      if (this !== f.remote.servers[0] && args[0].method === "notifications/message") { entered = true; await held; }
      return original.apply(this, args);
    });
    try {
      await expect.poll(() => f.gateway.runtimeBusy).toBe(false);
      f.gate.ticket(); f.advance(); const ticket = f.gate.ticket(); expect(ticket).not.toBeNull();
      await f.remote.servers[0].notification({ method: "notifications/message", params: { level: "info", data: "fixture" } });
      await expect.poll(() => entered).toBe(true);
      expect(f.gateway.runtimeBusy).toBe(true); expect(f.gate.valid(ticket!)).toBe(false); expect(delivered).toBe(false);
    } finally { release(); sending.mockRestore(); }
    await expect.poll(() => delivered).toBe(true);
  });

  it("lazily initializes real MCP, filters disabled tools and refreshes on request only", async () => {
    const remote = await upstream(), id = randomUUID();
    const authorization = vi.fn(async (_id: string, force?: boolean) => ({ headers: { Authorization: force ? "Bearer fixture-second" : "Bearer fixture-first" }, expiresAt: Date.now() + 300_000 }));
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), authorization });
    cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id, name: "fixture", transport: "http", url: remote.url, auth: "oauth", disabled_tools: ["blocked"] }]);
    const [entry] = Object.values(await gateway.providers());
    expect(authorization).not.toHaveBeenCalled(); expect(remote.requests).toEqual([]);
    const client = new Client({ name: "fixture-agent", version: "1" });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["allowed"]);
    await expect(client.callTool({ name: "blocked" })).rejects.toThrow("disabled");
    expect(authorization).toHaveBeenCalledTimes(1);
    remote.require("Bearer fixture-second");
    expect(await client.callTool({ name: "allowed" })).toMatchObject({ content: [{ text: "allowed" }] });
    expect(authorization).toHaveBeenCalledTimes(2);
    expect(authorization.mock.calls[1]?.[1]).toBe(true);
    const count = remote.requests.length;
    vi.useFakeTimers(); await vi.advanceTimersByTimeAsync(300_001); vi.useRealTimers();
    expect(remote.requests).toHaveLength(count); expect(authorization).toHaveBeenCalledTimes(2);
    await gateway.configure([]);
    expect((await fetch(entry.url, { method: "POST", headers: entry.headers, body: "{}" })).status).toBe(404);
  });

  it("withdraws cached OAuth authorization on a sign-in revision without idle work or changing the capability", async () => {
    const remote = await upstream(); let token = "Bearer fixture-first";
    const authorization = vi.fn(async (_id: string, _force?: boolean) => ({ headers: { Authorization: token }, expiresAt: Date.now() + 300_000 }));
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), authorization }); cleanups.push(() => gateway.dispose());
    const servers = [{ id: randomUUID(), name: "identity", transport: "http" as const, url: remote.url, auth: "oauth" as const }];
    await gateway.configure(servers, "1");
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" }); cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    await client.listTools(); const sent = remote.requests.length;
    token = "Bearer fixture-second"; remote.require(token);
    await gateway.configure(servers, "2");
    expect(Object.values(await gateway.providers())[0]).toEqual(entry);
    expect(authorization).toHaveBeenCalledOnce(); expect(remote.requests).toHaveLength(sent);
    await client.listTools();
    expect(remote.requests.slice(sent).every(value => value === token)).toBe(true);
    expect(authorization).toHaveBeenCalledTimes(2); expect(authorization.mock.calls[1]?.[1]).toBe(false);
  });

  it("keeps only the left-out servers it is told to for running turns, never for later ones, and drops the rest at once (D87)", async () => {
    const authorization = vi.fn(async () => ({ headers: { Authorization: "Bearer fixture" } }));
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), authorization }); cleanups.push(() => gateway.dispose());
    const server = (name: string, id = randomUUID(), url = `https://${name}.example.test/mcp`) => ({ id, name, transport: "http" as const, url });
    const stays = server("stays"), chosen = server("chosen"), removed = server("removed"), changed = server("changed"), added = server("added");
    await gateway.configure([stays, chosen, removed, changed], "1");
    const before = await gateway.providers();
    const key = (entry: { name: string; id: string }) => `${entry.name}_${entry.id.replaceAll("-", "")}`;
    // A method the gateway refuses on a server it still serves (405), and on one it no longer has (404).
    const status = async (entry: { name: string; id: string }) => {
      const { url, headers } = before[key(entry)]!;
      return (await fetch(url, { method: "PUT", headers })).status;
    };
    // `chosen` left out by a member's choice; `removed` by an admin (off, delete or scope): not in the keep list.
    await gateway.configure([stays, { ...changed, url: "https://changed.example.test/v2" }, added], "1", { keep: new Set([chosen.id, randomUUID()]) });
    expect(gateway.retaining).toBe(true);
    expect(await status(chosen)).toBe(405);
    expect(await status(removed)).toBe(404);
    // A turn that starts now never gets the kept server.
    const during = await gateway.providers();
    expect(Object.keys(during).sort()).toEqual([key(stays), key(changed), key(added)].sort());
    expect(during[key(stays)]).toEqual(before[key(stays)]);
    // The changed server is a new capability at once.
    expect(during[key(changed)]).not.toEqual(before[key(changed)]);
    // Another configuration while it is kept: still kept while it stays in the list, gone at once when it leaves it.
    await gateway.configure([stays, { ...changed, url: "https://changed.example.test/v2" }, added], "1", { keep: new Set([chosen.id]) });
    expect(await status(chosen)).toBe(405);
    await gateway.settle();
    expect(gateway.retaining).toBe(false);
    expect(await status(chosen)).toBe(404);
    expect(Object.keys(await gateway.providers()).sort()).toEqual([key(stays), key(changed), key(added)].sort());
    // Nothing left out that it serves: nothing kept.
    await gateway.configure([stays], "1", { keep: new Set([chosen.id]) });
    expect(gateway.retaining).toBe(false);
  });

  it("drops a kept server at once when a later configuration no longer lists it to keep (D87)", async () => {
    const gateway = new McpGateway({ workspaceRoot: process.cwd() }); cleanups.push(() => gateway.dispose());
    const chosen = { id: randomUUID(), name: "chosen", transport: "http" as const, url: "https://chosen.example.test/mcp" };
    await gateway.configure([chosen], "1");
    const { url, headers } = Object.values(await gateway.providers())[0]!;
    await gateway.configure([], "2", { keep: new Set([chosen.id]) });
    expect((await fetch(url, { method: "PUT", headers })).status).toBe(405);
    // An admin deleted it meanwhile: the control plane no longer lists it.
    await gateway.configure([], "3", { keep: new Set() });
    expect(gateway.retaining).toBe(false);
    expect((await fetch(url, { method: "PUT", headers })).status).toBe(404);
  });

  it("rejects browser origins, wrong credentials and redirects without leaking upstream headers", async () => {
    const fetched: string[] = [], id = randomUUID();
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), fetch: async input => {
      fetched.push(new Request(input).url);
      return new Response(null, { status: 307, headers: { Location: "https://other.example.test/mcp" } });
    } });
    cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id, name: "fixture", transport: "http", url: "https://fixture.example.test/mcp", headers: { "X-Api-Key": "fixture-header" } }]);
    const [entry] = Object.values(await gateway.providers());
    expect((await fetch(entry.url, { headers: { Origin: "https://other.example.test", ...entry.headers } })).status).toBe(403);
    expect((await fetch(entry.url)).status).toBe(401);
    const client = new Client({ name: "fixture-agent", version: "1" });
    cleanups.push(() => client.close());
    await expect(client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }))).rejects.toThrow();
    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched.every(url => url === "https://fixture.example.test/mcp")).toBe(true);
  });

  it("validates a complete replacement before withdrawing the current capabilities", async () => {
    const gateway = new McpGateway({ workspaceRoot: process.cwd() }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "original", transport: "http", url: "https://fixture.example.test/mcp" }]);
    const before = await gateway.providers();
    await expect(gateway.configure([{ id: randomUUID(), name: "invalid", transport: "stdio", command: "node", listen_url: "https://public.example.test/mcp" }])).rejects.toThrow();
    expect(JSON.stringify(await gateway.providers()) === JSON.stringify(before)).toBe(true);
  });

  it("refuses an oversized upstream JSON response before native initialization", async () => {
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), fetch: async (input, init) => {
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await request.json() as { id?: number; method: string };
      if (body.method !== "initialize") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {},
        serverInfo: { name: "oversized", version: "1" }, instructions: "x".repeat(4 * 1024 * 1024) } });
    } });
    cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "oversized", transport: "http", url: "https://fixture.example.test/mcp" }]);
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" });
    cleanups.push(() => client.close());
    await expect(client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }))).rejects.toThrow();
  });

  function listingUpstream(list: () => Promise<unknown>) {
    return async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await request.json() as { id?: number; method: string };
      if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "listing", version: "1" } } });
      if (body.method !== "tools/list") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: await list() });
    };
  }
  async function listingClient(gateway: McpGateway, executionId: string) {
    await gateway.configure([{ id: randomUUID(), name: "listing", transport: "http", url: "https://fixture.example.test/mcp" }]);
    const [entry] = Object.values(await gateway.providers(executionId)), client = new Client({ name: "test-agent", version: "1" });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    return client;
  }

  it("keeps a server's usable tools and reports once when it advertises an unusable one", async () => {
    const onFailure = vi.fn(), executionId = randomUUID();
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), onFailure, fetch: listingUpstream(async () => ({ tools: [
      { name: "usable", inputSchema: { type: "object" } }, { name: "scalar", inputSchema: { type: "string" } }, { inputSchema: { type: "object" } },
    ] })) });
    cleanups.push(() => gateway.dispose());
    const client = await listingClient(gateway, executionId);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["usable"]);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(executionId, expect.objectContaining({ source: "mcp", reason: "server-error" }));
  });

  it("answers a tool list that never arrives within the discovery bound", async () => {
    const onFailure = vi.fn(), executionId = randomUUID();
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), onFailure, toolListTimeoutMs: 200, fetch: listingUpstream(() => new Promise(() => {})) });
    cleanups.push(() => gateway.dispose());
    const client = await listingClient(gateway, executionId);
    const started = Date.now();
    await expect(client.listTools(undefined, { timeout: 3_000 })).rejects.toThrow("The MCP server could not complete the request.");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(onFailure).toHaveBeenCalledWith(executionId, expect.objectContaining({ reason: "server-error" }));
  });

  it.each(["stdio", "http"])("launches %s with literal arguments, resolves cwd, seals outputs, and reaps the owned child", async mode => {
    const root = await mkdtemp(join(tmpdir(), "mcp-process-")); await mkdir(join(root, "nested"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const socket = createServer(); await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
    const port = (socket.address() as { port: number }).port;
    cleanups.push(() => socket.listening ? new Promise<void>(resolve => socket.close(() => resolve())) : Promise.resolve());
    const args = [fileURLToPath(new URL("./__fixtures__/server.mjs", import.meta.url)), ...(mode === "http" ? ["http", String(port)] : []), "literal ; $(no-shell)"];
    const gateway = new McpGateway({ workspaceRoot: root }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "child", transport: "stdio", command: process.execPath, args, cwd: "nested", env: { MCP_TEST_VALUE: "fixture-process-secret" },
      ...(mode === "http" ? { listen_url: `http://127.0.0.1:${port}/mcp` } : {}) }]);
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" });
    cleanups.push(() => client.close());
    // Keep the child port reserved while the gateway chooses its own listener.
    await new Promise<void>(resolve => socket.close(() => resolve()));
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    expect((await client.listTools()).tools[0]?.description).toBe("[redacted]");
    const result = await client.callTool({ name: "inspect" }), content = result.content as Array<{ text: string }>;
    const child = JSON.parse(content[0].text);
    expect(child).toMatchObject({ cwd: join(root, "nested"), value: "[redacted]" });
    expect(child.args.at(-1)).toBe("literal ; $(no-shell)");
    process.kill(child.pid, 0);
    await gateway.configure([]);
    await vi.waitFor(() => expect(() => process.kill(child.pid, 0)).toThrow(), { timeout: 3000 });
  });

  it.each(["stdio", "http"])("hands a %s server's output to the sink with its secrets to mask (U11)", async mode => {
    const socket = createServer(); await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    const seen: Array<{ serverId: string; secrets: readonly string[]; text: string[] }> = [];
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), output: (serverId, streams, secrets) => {
      const record = { serverId, secrets, text: [] as string[] }; seen.push(record);
      for (const stream of streams) stream.on("data", (chunk: Buffer) => record.text.push(chunk.toString()));
    } });
    cleanups.push(() => gateway.dispose());
    const id = randomUUID();
    await gateway.configure([{ id, name: "child", transport: "stdio", command: process.execPath,
      args: [fileURLToPath(new URL("./__fixtures__/server.mjs", import.meta.url)), ...(mode === "http" ? ["http", String(port)] : [])],
      env: { MCP_TEST_VALUE: "fixture-output-secret" }, ...(mode === "http" ? { listen_url: `http://127.0.0.1:${port}/mcp` } : {}) }]);
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" }); cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    await client.listTools();
    await vi.waitFor(() => expect(seen.flatMap(record => record.text).join("")).toContain("fixture starting with"));
    expect(seen.every(record => record.serverId === id && record.secrets.includes("fixture-output-secret"))).toBe(true);
  });

  it("redacts repeated values in one pass without expanding its own replacement", async () => {
    const gateway = new McpGateway({ workspaceRoot: process.cwd() }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "redaction", transport: "stdio", command: process.execPath,
      args: [fileURLToPath(new URL("./__fixtures__/server.mjs", import.meta.url))], env: { MCP_TEST_VALUE: "redacted", SAME_VALUE: "redacted" } }]);
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" }); cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    expect((await client.listTools()).tools[0]?.description).toBe("[redacted]");
  });

  it("preserves protocol names, types and schemas when a short secret occurs in their spelling", async () => {
    const gateway = new McpGateway({ workspaceRoot: process.cwd() }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "protocol", transport: "stdio", command: process.execPath,
      args: [fileURLToPath(new URL("./__fixtures__/server.mjs", import.meta.url))], env: { MCP_TEST_VALUE: "e" } }]);
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" }); cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    expect((await client.listTools()).tools[0]).toMatchObject({ name: "inspect", description: "[redacted]", inputSchema: { type: "object" } });
    expect(await client.callTool({ name: "inspect" })).toMatchObject({ content: [{ type: "text" }] });
    expect(client.getInstructions()).toBe("[redacted]");
  });

  it("consumes legacy SSE through the same native HTTP capability and closes its stream on removal", async () => {
    const sessions = new Set<SSEServerTransport>(); let closed = false;
    const http = createServer(async (req, res) => {
      if (req.headers.authorization !== "fixture-sse-key") { res.writeHead(401).end(); return; }
      if (req.method === "GET") {
        const transport = new SSEServerTransport("/message", res), server = new Server({ name: "legacy", version: "1" }, { capabilities: { tools: {} } });
        sessions.add(transport); req.once("close", () => { closed = true; });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "legacy", inputSchema: { type: "object" as const } }] }));
        await server.connect(transport);
      } else {
        const sessionId = new URL(req.url!, "http://localhost").searchParams.get("sessionId");
        const transport = [...sessions].find(value => value.sessionId === sessionId);
        if (transport) await transport.handlePostMessage(req, res); else res.writeHead(404).end();
      }
    });
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { for (const session of sessions) await session.close(); http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve())); });
    const gateway = new McpGateway({ workspaceRoot: process.cwd() }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "legacy", transport: "sse", url: `http://127.0.0.1:${(http.address() as { port: number }).port}/sse`, headers: { Authorization: "fixture-sse-key" } }]);
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" }); cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["legacy"]);
    await gateway.configure([]); await vi.waitFor(() => expect(closed).toBe(true));
  });

  it("does not dispatch upstream after removal during authorization", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), fetcher = vi.fn<typeof fetch>();
    const authorization = vi.fn(async () => { await held; return { headers: { Authorization: "must-not-forward" } }; });
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), authorization, fetch: fetcher }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "held", transport: "http", url: "https://fixture.example.test/mcp", auth: "oauth" }]);
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" }); cleanups.push(() => client.close());
    const connecting = client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } })).then(() => true, () => false);
    await vi.waitFor(() => expect(authorization).toHaveBeenCalledOnce());
    try { await gateway.configure([]); } finally { release(); }
    expect(await connecting).toBe(false); expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps a shared credential request alive when its first HTTP session is cancelled", async () => {
    const remote = await upstream(), first = new AbortController();
    let release!: () => void;
    const authorization = vi.fn((_id: string, _force?: boolean, signal?: AbortSignal) => new Promise<{ headers: Record<string, string> }>((resolve, reject) => {
      const abort = () => { signal?.removeEventListener("abort", abort); reject(new Error("Fixture credential request cancelled")); };
      release = () => { signal?.removeEventListener("abort", abort); resolve({ headers: { Authorization: "Bearer fixture-first" } }); };
      if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    }));
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), authorization }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "shared", transport: "http", url: remote.url, auth: "oauth" }]);
    const [entry] = Object.values(await gateway.providers());
    // Observe the real join without releasing either HTTP initialization early.
    const reads = vi.spyOn(gateway as unknown as { authorization: (...args: unknown[]) => Promise<unknown> }, "authorization");
    const initialize = (signal?: AbortSignal) => fetch(entry.url, {
      method: "POST", signal,
      headers: { ...entry.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture-agent", version: "1" },
      } }),
    });
    const cancelled = initialize(first.signal).then(response => { void response.body?.cancel(); return true; }, () => false);
    try {
      await vi.waitFor(() => expect(authorization).toHaveBeenCalledOnce());
      const survivor = initialize();
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
      first.abort(); expect(await cancelled).toBe(false);
      await vi.waitFor(() => expect((gateway as unknown as { pending: Set<unknown> }).pending.size).toBeLessThan(2));
      release();
      const response = await survivor;
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"name":"shared"');
      expect(authorization).toHaveBeenCalledOnce();
    } finally { first.abort(); release?.(); reads.mockRestore(); }
  });

  it("fences a held OAuth read when a new sign-in revision arrives", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), fetcher = vi.fn<typeof fetch>();
    const authorization = vi.fn(async () => { await held; return { headers: { Authorization: "stale-fixture-token" } }; });
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), authorization, fetch: fetcher }); cleanups.push(() => gateway.dispose());
    const servers = [{ id: randomUUID(), name: "held", transport: "http" as const, url: "https://fixture.example.test/mcp", auth: "oauth" as const }];
    await gateway.configure(servers, "1");
    const [entry] = Object.values(await gateway.providers()), client = new Client({ name: "test-agent", version: "1" }); cleanups.push(() => client.close());
    const connecting = client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } })).then(() => true, () => false);
    await vi.waitFor(() => expect(authorization).toHaveBeenCalledOnce());
    try { await gateway.configure(servers, "2"); } finally { release(); }
    expect(await connecting).toBe(false); expect(fetcher).not.toHaveBeenCalled();
  });

  it("forces renewal after a 401 even when a simultaneous ordinary credential read is held", async () => {
    const remote = await upstream();
    const deferred = () => {
      let resolve!: () => void, done = false;
      return { promise: new Promise<void>(complete => { resolve = complete; }), get done() { return done; }, resolve: () => { done = true; resolve(); } };
    };
    const callSent = deferred(), release401 = deferred(), cancelled401 = deferred(), ordinaryRead = deferred(), releaseRead = deferred(), retrySent = deferred();
    let reads = 0, firstCall = true, offset = 0, retryAuthorized = false;
    const systemNow = Date.now.bind(Date), clock = vi.spyOn(Date, "now").mockImplementation(() => systemNow() + offset);
    const authorization = vi.fn(async (_id: string, force?: boolean) => {
      if (!force && reads++ > 0) { ordinaryRead.resolve(); await releaseRead.promise; }
      return { headers: { Authorization: force ? "Bearer fixture-second" : "Bearer fixture-first" }, expiresAt: Date.now() + 300_000 };
    });
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), authorization, fetch: async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST" && (await request.clone().json() as { method?: string }).method === "tools/call") {
        if (firstCall) {
          firstCall = false; callSent.resolve(); await release401.promise;
          return new Response(new ReadableStream({ cancel: () => cancelled401.resolve() }), { status: 401 });
        }
        retryAuthorized = request.headers.get("authorization") === "Bearer fixture-second"; retrySent.resolve();
      }
      return fetch(request);
    } });
    cleanups.push(() => gateway.dispose());
    try {
      await gateway.configure([{ id: randomUUID(), name: "racing", transport: "http", url: remote.url, auth: "oauth" }]);
      const [entry] = Object.values(await gateway.providers());
      const a = new Client({ name: "a", version: "1" }), b = new Client({ name: "b", version: "1" });
      cleanups.push(() => a.close(), () => b.close());
      const transport = () => new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } });
      await a.connect(transport()); await a.listTools();
      const call = a.callTool({ name: "allowed" }).then(() => true, () => false);
      await vi.waitFor(() => expect(callSent.done).toBe(true)); offset += 300_001;
      const connecting = b.connect(transport()).then(() => true, () => false);
      await vi.waitFor(() => expect(ordinaryRead.done).toBe(true));
      remote.require("Bearer fixture-second"); release401.resolve();
      await vi.waitFor(() => expect(cancelled401.done).toBe(true));
      // Drain the 401 continuation while the ordinary CP read is still held.
      await new Promise<void>(resolve => setImmediate(resolve)); releaseRead.resolve();
      await vi.waitFor(() => expect(retrySent.done).toBe(true)); expect(retryAuthorized).toBe(true);
      expect(await call).toBe(true); expect(await connecting).toBe(true);
      expect(authorization.mock.calls.some(([, force]) => force)).toBe(true);
    } finally { release401.resolve(); releaseRead.resolve(); clock.mockRestore(); }
  });
});

describe("worker MCP gateway connection outcomes", () => {
  it("reports each execution's latest connection to a server", async () => {
    const remote = await upstream(), id = randomUUID(), executionId = randomUUID();
    const onConnection = vi.fn();
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), onConnection });
    cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id, name: "fixture", transport: "http", url: remote.url, headers: { Authorization: "Bearer fixture-first" } }]);
    const connect = async () => {
      const [entry] = Object.values(await gateway.providers(executionId));
      const client = new Client({ name: "native", version: "1" });
      cleanups.push(() => client.close());
      await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    };
    await connect();
    expect(onConnection).toHaveBeenLastCalledWith(executionId, id, "connected");
    remote.require("Bearer other");
    await expect(connect()).rejects.toThrow();
    expect(onConnection).toHaveBeenLastCalledWith(executionId, id, { source: "mcp", serverId: id, reason: "sign-in-required" });
    const [unscoped] = Object.values(await gateway.providers());
    const calls = onConnection.mock.calls.length, client = new Client({ name: "unscoped", version: "1" });
    cleanups.push(() => client.close());
    await expect(client.connect(new StreamableHTTPClientTransport(new URL(unscoped.url), { requestInit: { headers: unscoped.headers } }))).rejects.toThrow();
    expect(onConnection).toHaveBeenCalledTimes(calls);
  });
});

describe("worker MCP gateway sign-in that expires in a chat (D36)", () => {
  /** `renewed`: what the stored sign-in reads once the person signs in again. "no-refresh-token": a forced renewal of
   * that sign-in fails, as the control plane's does when the provider gave no refresh token. */
  async function expiring(signInWaitMs = 60_000, options: { toolCallTimeoutMs?: number; renewed?: "no-refresh-token" } = {}) {
    const remote = await upstream(), id = randomUUID(), executionId = randomUUID(), onFailure = vi.fn();
    let state: "first" | "expired" | "renewed" = "first";
    const authorization = vi.fn(async (_id: string, force?: boolean) => {
      if (state === "expired" || (state === "renewed" && force && options.renewed === "no-refresh-token")) throw Object.assign(new Error("PRIVATE"), { code: "mcp_auth_required" });
      return { headers: { Authorization: state === "renewed" ? "Bearer fixture-second" : "Bearer fixture-first" }, expiresAt: Date.now() + 300_000 };
    });
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), authorization, onFailure, signInWaitMs, signInPollMs: 10, toolCallTimeoutMs: options.toolCallTimeoutMs });
    cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id, name: "Linear", transport: "http", url: remote.url, auth: "oauth" }]);
    const [entry] = Object.values(await gateway.providers(executionId)), client = new Client({ name: "native", version: "1" });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    await client.listTools();
    // The sign-in expires: the server refuses the token and Zeros can't renew it.
    remote.require("Bearer fixture-second"); state = "expired";
    return { gateway, client, onFailure, id, executionId, remote, signIn: () => { state = "renewed"; } };
  }

  it("holds the agent's call, tells the chat it waits, and runs the call once the person signs in again", async () => {
    const f = await expiring();
    let settled = false;
    const call = f.client.callTool({ name: "allowed" }).then(result => { settled = true; return result; });
    await vi.waitFor(() => expect(f.onFailure).toHaveBeenCalledWith(f.executionId, { source: "mcp", serverId: f.id, reason: "sign-in-required" }, "sign-in-wait"));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(settled).toBe(false); expect(f.gateway.runtimeBusy).toBe(true);
    f.signIn();
    expect((await call).content).toEqual([{ type: "text", text: "allowed" }]);
    expect(f.onFailure).toHaveBeenCalledTimes(1);
  });

  it("waits longer than one call may run: its timeout starts once it is sent", async () => {
    const f = await expiring(60_000, { toolCallTimeoutMs: 100 });
    const call = f.client.callTool({ name: "allowed" }, undefined, { timeout: 5_000 });
    await vi.waitFor(() => expect(f.onFailure).toHaveBeenCalledWith(f.executionId, { source: "mcp", serverId: f.id, reason: "sign-in-required" }, "sign-in-wait"));
    await new Promise(resolve => setTimeout(resolve, 300));
    f.signIn();
    expect((await call).content).toEqual([{ type: "text", text: "allowed" }]);
  });

  it("takes a renewed sign-in that has no refresh token as it is", async () => {
    const f = await expiring(60_000, { renewed: "no-refresh-token" });
    const call = f.client.callTool({ name: "allowed" }, undefined, { timeout: 5_000 });
    await vi.waitFor(() => expect(f.onFailure).toHaveBeenCalledWith(f.executionId, { source: "mcp", serverId: f.id, reason: "sign-in-required" }, "sign-in-wait"));
    f.signIn();
    expect((await call).content).toEqual([{ type: "text", text: "allowed" }]);
  });

  it("never sends the call once the agent stopped waiting for it", async () => {
    const f = await expiring();
    const stop = new AbortController();
    const call = f.client.callTool({ name: "allowed" }, undefined, { signal: stop.signal }).then(() => true, () => false);
    await vi.waitFor(() => expect(f.onFailure).toHaveBeenCalledWith(f.executionId, { source: "mcp", serverId: f.id, reason: "sign-in-required" }, "sign-in-wait"));
    stop.abort(); expect(await call).toBe(false);
    await vi.waitFor(() => expect(f.gateway.runtimeBusy).toBe(false));
    f.signIn(); await new Promise(resolve => setTimeout(resolve, 100));
    expect(f.remote.requests).not.toContain("Bearer fixture-second");
  });

  it("gives up after the wait, so the turn goes on without the server", async () => {
    const f = await expiring(80);
    await expect(f.client.callTool({ name: "allowed" }, undefined, { timeout: 2_000 })).rejects.toThrow();
    expect(f.onFailure).toHaveBeenCalledWith(f.executionId, { source: "mcp", serverId: f.id, reason: "sign-in-required" }, "sign-in-wait");
    await vi.waitFor(() => expect(f.gateway.runtimeBusy).toBe(false));
  });
});

describe("worker MCP gateway tool permissions (B16)", () => {
  async function annotated() {
    const calls: string[] = [], transports = new Set<StreamableHTTPServerTransport>();
    const server = createServer(async (req, res) => {
      const existing = [...transports].find(t => t.sessionId === req.headers["mcp-session-id"]);
      if (existing) { await existing.handleRequest(req, res); return; }
      const mcp = new Server({ name: "annotated", version: "1" }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
        { name: "read", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: true } },
        { name: "write", inputSchema: { type: "object" as const }, annotations: { readOnlyHint: false } },
        { name: "plain", inputSchema: { type: "object" as const } },
      ] }));
      mcp.setRequestHandler(CallToolRequestSchema, async request => { calls.push(request.params.name); return { content: [{ type: "text", text: request.params.name }] }; });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
      transports.add(transport); await mcp.connect(transport); await transport.handleRequest(req, res);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { for (const t of transports) await t.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`, calls };
  }
  async function connect(gateway: McpGateway, executionId?: string) {
    const [entry] = Object.values(await gateway.providers(executionId)), client = new Client({ name: "native", version: "1" });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }));
    return client;
  }
  const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]?.text;

  it("passes a server's own progress to the agent and keeps the session", async () => {
    const mcp = new Server({ name: "slow", version: "1" }, { capabilities: { tools: {} } }), transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "build", inputSchema: { type: "object" as const } }] }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const progressToken = request.params._meta?.progressToken;
      if (progressToken !== undefined) await extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: 1, message: "Half" } });
      return { content: [{ type: "text", text: "built" }] };
    });
    await mcp.connect(transport);
    const server = createServer((req, res) => { void transport.handleRequest(req, res); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { await transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const gateway = new McpGateway({ workspaceRoot: process.cwd() }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "slow", transport: "http", url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp` }]);
    const client = await connect(gateway), onprogress = vi.fn();
    for (let again = 1; again <= 2; again++) {
      expect(text(await client.callTool({ name: "build" }, undefined, { onprogress }))).toBe("built");
      expect(onprogress).toHaveBeenCalledTimes(again);
    }
    expect(onprogress).toHaveBeenLastCalledWith({ progress: 1, message: "Half" });
  });

  it("hides and refuses a stdio server's Off tool", async () => {
    const gateway = new McpGateway({ workspaceRoot: process.cwd() }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "child", transport: "stdio", command: process.execPath,
      args: [fileURLToPath(new URL("./__fixtures__/server.mjs", import.meta.url))], tool_permissions: { v: 1, tools: { inspect: "off" } } }]);
    const client = await connect(gateway);
    expect((await client.listTools()).tools).toEqual([]);
    await expect(client.callTool({ name: "inspect" })).rejects.toThrow("disabled");
  });

  it("asks the chat before an Ask tool runs and runs it only when allowed", async () => {
    const remote = await annotated(), id = randomUUID(), executionId = randomUUID();
    const approve = vi.fn<NonNullable<ConstructorParameters<typeof McpGateway>[0]["approve"]>>().mockResolvedValueOnce("deny").mockResolvedValueOnce("allow");
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), approve }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id, name: "annotated", transport: "http", url: remote.url,
      tool_permissions: { v: 1, defaults: { read_only: "allow", changes: "ask" }, tools: { plain: "off" } } }]);
    const client = await connect(gateway, executionId);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["read", "write"]);
    expect(text(await client.callTool({ name: "read" }))).toBe("read");
    expect(approve).not.toHaveBeenCalled();
    const denied = await client.callTool({ name: "write", arguments: { path: "a" } });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toMatch(/declined/i);
    expect(remote.calls).toEqual(["read"]);
    expect(approve).toHaveBeenCalledWith(executionId, { serverId: id, server: "annotated", tool: "write", readOnly: false, arguments: { path: "a" }, url: remote.url }, expect.any(AbortSignal));
    expect(text(await client.callTool({ name: "write", arguments: { path: "a" } }))).toBe("write");
    expect(remote.calls).toEqual(["read", "write"]);
    await expect(client.callTool({ name: "plain" })).rejects.toThrow("disabled");
  });

  it("tells the agent its call is still open while the person decides", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] }); cleanups.push(async () => { vi.useRealTimers(); });
    const remote = await annotated(); let allow!: () => void;
    const approve = vi.fn(() => new Promise<"allow">(resolve => { allow = () => resolve("allow"); }));
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), approve }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "annotated", transport: "http", url: remote.url, tool_permissions: { v: 1, tools: { write: "ask" } } }]);
    const client = await connect(gateway, randomUUID()), onprogress = vi.fn(), call = client.callTool({ name: "write" }, undefined, { onprogress });
    await expect.poll(() => approve.mock.calls.length).toBe(1);
    for (const count of [1, 2]) {
      vi.advanceTimersByTime(30_000);
      await expect.poll(() => onprogress.mock.calls.length).toBe(count);
    }
    expect(remote.calls).toEqual([]);
    allow();
    expect(text(await call)).toBe("write");
  });

  it("names the server's account on the approval it asks for (mcp-tool-account-v1)", async () => {
    const remote = await annotated(), id = randomUUID(), executionId = randomUUID();
    const approve = vi.fn<NonNullable<ConstructorParameters<typeof McpGateway>[0]["approve"]>>(async () => "allow");
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), approve }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id, name: "annotated", transport: "http", url: remote.url, account: "ada@acme.example",
      tool_permissions: { v: 1, tools: { write: "ask" } } }]);
    const client = await connect(gateway, executionId);
    expect(text(await client.callTool({ name: "write", arguments: { path: "a" } }))).toBe("write");
    expect(approve).toHaveBeenCalledWith(executionId, { serverId: id, server: "annotated", tool: "write", readOnly: false, arguments: { path: "a" },
      url: remote.url, account: "ada@acme.example" }, expect.any(AbortSignal));
  });

  it("refuses an Ask tool when no chat can answer", async () => {
    const remote = await annotated(), approve = vi.fn(async () => "allow" as const);
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), approve }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "annotated", transport: "http", url: remote.url, tool_permissions: { v: 1, tools: { write: "ask" } } }]);
    const unscoped = await connect(gateway);
    expect((await unscoped.callTool({ name: "write" })).isError).toBe(true);
    expect(approve).not.toHaveBeenCalled();
    const withoutApprover = new McpGateway({ workspaceRoot: process.cwd() }); cleanups.push(() => withoutApprover.dispose());
    await withoutApprover.configure([{ id: randomUUID(), name: "annotated", transport: "http", url: remote.url, tool_permissions: { v: 1, tools: { write: "ask" } } }]);
    expect((await (await connect(withoutApprover, randomUUID())).callTool({ name: "write" })).isError).toBe(true);
    expect(remote.calls).toEqual([]);
  });

  it("follows tool_permissions over the disabled_tools an older consumer reads", async () => {
    const remote = await annotated(), approve = vi.fn(async () => "allow" as const);
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), approve }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "annotated", transport: "http", url: remote.url, disabled_tools: ["write", "plain"],
      tool_permissions: { v: 1, tools: { write: "ask", plain: "off" } } }]);
    const client = await connect(gateway, randomUUID());
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["read", "write"]);
    expect(text(await client.callTool({ name: "write" }))).toBe("write");
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("applies a member's own rules beside the admin's, the stricter mode winning for each tool (U9)", async () => {
    const remote = await annotated(), approve = vi.fn<NonNullable<ConstructorParameters<typeof McpGateway>[0]["approve"]>>(async () => "allow");
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), approve }); cleanups.push(() => gateway.dispose());
    // The admin allows everything but asks before `write`; the member asks before reading and turns `plain` off.
    // Their Allow for `write` can't loosen the admin's Ask.
    await gateway.configure([{ id: randomUUID(), name: "annotated", transport: "http", url: remote.url, tool_permissions: { v: 1, tools: { write: "ask" } },
      member_tool_permissions: { v: 1, defaults: { read_only: "ask" }, tools: { plain: "off", write: "allow" } } }]);
    const client = await connect(gateway, randomUUID());
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["read", "write"]);
    expect(text(await client.callTool({ name: "read" }))).toBe("read");
    expect(text(await client.callTool({ name: "write" }))).toBe("write");
    expect(approve.mock.calls.map(([, request]) => request.tool)).toEqual(["read", "write"]);
    await expect(client.callTool({ name: "plain" })).rejects.toThrow("disabled");
  });

  it("treats a tool it has not listed by the stricter group default", async () => {
    const remote = await annotated(), approve = vi.fn(async () => "deny" as const);
    const gateway = new McpGateway({ workspaceRoot: process.cwd(), approve }); cleanups.push(() => gateway.dispose());
    await gateway.configure([{ id: randomUUID(), name: "annotated", transport: "http", url: remote.url, tool_permissions: { v: 1, defaults: { changes: "ask" } } }]);
    const client = await connect(gateway, randomUUID());
    expect((await client.callTool({ name: "read" })).isError).toBe(true);
    expect(approve).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ tool: "read", readOnly: false }), expect.any(AbortSignal));
    await client.listTools();
    expect(text(await client.callTool({ name: "read" }))).toBe("read");
    expect(approve).toHaveBeenCalledTimes(1);
  });
});
