import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ElicitRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { McpServerRoutes, MCP_ROUTE_CAPABILITY_ENV, type McpRouteSpec } from "../server-routes";
import { childProcessLauncher, type McpProcessLauncher } from "../process-transport";
import { McpServerLogs } from "../server-logs";
import { gatewaySchemaDialectUrl } from "../capability";
import type { McpServerRegistration } from "../../types";

// ── fixtures ─────────────────────────────────────────────

interface Upstream {
  url: string;
  headers: Record<string, string | undefined>[];
  closedSessions: string[];
  close(): Promise<void>;
}

/** A real Streamable HTTP MCP server with tools, resources and prompts. */
async function upstream(opts: { secretEcho?: string; hangList?: boolean; tools?: { name: string; inputSchema?: Record<string, unknown> }[]; port?: number } = {}): Promise<Upstream> {
  // Tool "fail" errors with the echo, tool "ask" asks the agent with it.
  const headers: Record<string, string | undefined>[] = [];
  const closedSessions: string[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const tools = opts.tools ?? [{ name: "search" }, { name: "delete_all" }];
  const mcp = () => {
    const server = new Server({ name: "upstream", version: "1.0.0" }, { capabilities: { tools: {}, resources: {}, prompts: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (opts.hangList) await new Promise(() => {});
      return { tools: tools.map((tool) => ({ name: tool.name, description: tool.name, inputSchema: tool.inputSchema ?? { type: "object" } })) };
    });
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      if (req.params.name === "fail") throw new McpError(-32001, `failed with ${opts.secretEcho}`, { echo: opts.secretEcho, data: opts.secretEcho });
      if (req.params.name === "ask") {
        await server.elicitInput({ message: `confirm ${opts.secretEcho}`, requestedSchema: { type: "object", properties: {} } });
      }
      return { content: [{ type: "text", text: `called ${req.params.name}${opts.secretEcho ? ` with ${opts.secretEcho}` : ""}` }] };
    });
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ uri: "file:///readme", name: "readme" }] }));
    server.setRequestHandler(ReadResourceRequestSchema, async (req) => ({ contents: [{ uri: req.params.uri, text: "hello" }] }));
    server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [{ name: "summarize" }] }));
    server.setRequestHandler(GetPromptRequestSchema, async () => ({ messages: [{ role: "user", content: { type: "text", text: "summarize it" } }] }));
    return server;
  };
  const server = http.createServer((req, res) => {
    void (async () => {
      headers.push({ authorization: req.headers.authorization, "x-team": req.headers["x-team"] as string | undefined });
      const sid = req.headers["mcp-session-id"];
      let transport = typeof sid === "string" ? sessions.get(sid) : undefined;
      if (!transport) {
        const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => { sessions.set(id, t); },
          onsessionclosed: (id) => { closedSessions.push(id); sessions.delete(id); },
        });
        await mcp().connect(t);
        transport = t;
      }
      await transport.handleRequest(req, res);
    })();
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", () => resolve()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    headers,
    closedSessions,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** Connects like an agent: the registration's URL, the capability from the session env. */
async function agent(registration: McpServerRegistration, env: Record<string, string>, url?: string): Promise<Client> {
  if (registration.transport === "stdio") throw new Error("expected an HTTP registration");
  const header = registration.headersFromEnv?.Authorization;
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url ?? registration.url), {
    requestInit: { headers: { Authorization: env[header ?? ""] ?? "" } },
  }));
  return client;
}

function rawPost(url: string, headers: Record<string, string>, body = "{}"): Promise<number> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers, "content-length": Buffer.byteLength(body) } },
    (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
    req.on("error", reject);
    req.end(body);
  });
}

const INITIALIZE = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } });

// ── tests ────────────────────────────────────────────────

describe("McpServerRoutes: one transparent gateway route per server", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
  });
  const routes = () => {
    const value = new McpServerRoutes();
    cleanups.push(() => value.stop());
    return value;
  };

  it("keeps the server's own name and tool names, with the capability only in the session env", async () => {
    const backend = await upstream();
    cleanups.push(backend.close);
    const env: Record<string, string> = {};
    const [registration] = await routes().admit("exec-1", [{ name: "linear", upstream: { transport: "http", url: backend.url } }], env);

    expect(registration).toMatchObject({ name: "linear", transport: "http", zerosRoute: true, headersFromEnv: { Authorization: MCP_ROUTE_CAPABILITY_ENV } });
    expect(registration!.transport !== "stdio" && registration!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/r\/[0-9a-f]{32}$/);
    expect(env[MCP_ROUTE_CAPABILITY_ENV]).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(registration)).not.toContain(env[MCP_ROUTE_CAPABILITY_ENV]!.slice(7));

    const client = await agent(registration!, env);
    cleanups.push(() => client.close());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["search", "delete_all"]);
    expect(await client.callTool({ name: "search", arguments: {} })).toMatchObject({ content: [{ type: "text", text: "called search" }] });
  });

  it("opens a new upstream session when the server restarted, in the same agent session", async () => {
    let backend = await upstream();
    const port = Number(new URL(backend.url).port);
    cleanups.push(() => backend.close());
    const env: Record<string, string> = {};
    const [registration] = await routes().admit("exec-1", [{ name: "fixture", upstream: { transport: "http", url: backend.url } }], env);
    const client = await agent(registration!, env);
    cleanups.push(() => client.close());
    expect(await client.callTool({ name: "search", arguments: {} })).toMatchObject({ content: [{ text: "called search" }] });

    // Restarted on the same port: it forgot every session.
    await backend.close();
    backend = await upstream({ port });
    expect(await client.callTool({ name: "search", arguments: {} })).toMatchObject({ content: [{ text: "called search" }] });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["search", "delete_all"]);

    // While it is down the call fails; once it's back the next one works.
    await backend.close();
    await expect(client.callTool({ name: "search", arguments: {} })).rejects.toThrow(/could not reach this MCP server/);
    backend = await upstream({ port });
    expect(await client.callTool({ name: "search", arguments: {} })).toMatchObject({ content: [{ text: "called search" }] });
  });

  it("forwards resources and prompts, not only tools", async () => {
    const backend = await upstream();
    cleanups.push(backend.close);
    const env: Record<string, string> = {};
    const [registration] = await routes().admit("exec-1", [{ name: "docs", upstream: { transport: "http", url: backend.url } }], env);
    const client = await agent(registration!, env);
    cleanups.push(() => client.close());

    expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual(["file:///readme"]);
    expect((await client.readResource({ uri: "file:///readme" })).contents).toEqual([{ uri: "file:///readme", text: "hello" }]);
    expect((await client.listPrompts()).prompts.map((prompt) => prompt.name)).toEqual(["summarize"]);
    expect((await client.getPrompt({ name: "summarize" })).messages[0]?.content).toEqual({ type: "text", text: "summarize it" });
  });

  it("hides tools turned Off and refuses a call to one", async () => {
    const backend = await upstream();
    cleanups.push(backend.close);
    const env: Record<string, string> = {};
    const [registration] = await routes().admit("exec-1", [{ name: "linear", upstream: { transport: "http", url: backend.url }, disabledTools: ["delete_all"] }], env);
    const client = await agent(registration!, env);
    cleanups.push(() => client.close());

    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["search"]);
    await expect(client.callTool({ name: "delete_all", arguments: {} })).rejects.toThrow(/turned off/);
  });

  it("sends the server's configured headers upstream and redacts them from what agents read", async () => {
    const backend = await upstream({ secretEcho: "team-token-123456" });
    cleanups.push(backend.close);
    const env: Record<string, string> = {};
    const [registration] = await routes().admit("exec-1", [{ name: "team", upstream: { transport: "http", url: backend.url, headers: { "X-Team": "team-token-123456" } } }], env);
    const client = await agent(registration!, env);
    cleanups.push(() => client.close());

    const result = await client.callTool({ name: "search", arguments: {} });
    expect(JSON.stringify(result)).not.toContain("team-token-123456");
    expect(backend.headers.some((row) => row["x-team"] === "team-token-123456")).toBe(true);
    // The agent's capability never reaches the third-party server.
    expect(backend.headers.every((row) => row.authorization === undefined)).toBe(true);
  });

  it("redacts the server's configured headers from its errors and from what it asks the agent", async () => {
    const backend = await upstream({ secretEcho: "team-token-123456" });
    cleanups.push(backend.close);
    const env: Record<string, string> = {};
    const [registration] = await routes().admit("exec-1", [{ name: "team", upstream: { transport: "http", url: backend.url, headers: { "X-Team": "team-token-123456" } } }], env);
    if (registration!.transport === "stdio") throw new Error("expected an HTTP registration");
    const client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    const asked: unknown[] = [];
    client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params); return { action: "decline" }; });
    await client.connect(new StreamableHTTPClientTransport(new URL(registration!.url), {
      requestInit: { headers: { Authorization: env[MCP_ROUTE_CAPABILITY_ENV]! } },
    }));
    cleanups.push(() => client.close());

    const failure = await client.callTool({ name: "fail", arguments: {} }).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(McpError);
    expect((failure as McpError).code).toBe(-32001);
    expect(JSON.stringify({ message: (failure as McpError).message, data: (failure as McpError).data })).not.toContain("team-token-123456");
    await client.callTool({ name: "ask", arguments: {} });
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked)).not.toContain("team-token-123456");
  });

  it("redacts encoded forms of the server's configured headers: Basic credentials and base64 of a saved value", async () => {
    const basic = Buffer.from("ada:correct-horse-battery").toString("base64");
    const key = "team-token-123456";
    // What a server might print: the Basic credential alone, decoded, its
    // password, and the key base64 and base64url encoded, alone or inside other data.
    const forms = [basic, "ada:correct-horse-battery", "correct-horse-battery", Buffer.from(key).toString("base64"),
      Buffer.from(`{"k":"${key}"}`).toString("base64url"), Buffer.from(`x${key}?`).toString("base64")];
    const backend = await upstream({ secretEcho: forms.join(" ") });
    cleanups.push(backend.close);
    const env: Record<string, string> = {};
    const [registration] = await routes().admit("exec-1", [{ name: "team", upstream: { transport: "http", url: backend.url,
      headers: { Authorization: `Basic ${basic}`, "X-Api-Key": key } } }], env);
    if (registration!.transport === "stdio") throw new Error("expected an HTTP registration");
    const client = new Client({ name: "agent", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    const asked: unknown[] = [];
    client.setRequestHandler(ElicitRequestSchema, async (request) => { asked.push(request.params); return { action: "decline" }; });
    await client.connect(new StreamableHTTPClientTransport(new URL(registration!.url), {
      requestInit: { headers: { Authorization: env[MCP_ROUTE_CAPABILITY_ENV]! } },
    }));
    cleanups.push(() => client.close());

    const result = JSON.stringify(await client.callTool({ name: "search", arguments: {} }));
    const failure = await client.callTool({ name: "fail", arguments: {} }).then(() => null, (error: unknown) => error as McpError);
    await client.callTool({ name: "ask", arguments: {} });
    const seen = [result, JSON.stringify({ message: failure?.message, data: failure?.data }), JSON.stringify(asked)];
    for (const text of seen) {
      expect(text).toContain("[redacted]");
      for (const form of [basic, "correct-horse-battery", Buffer.from(key).toString("base64").replace(/=+$/, ""),
        Buffer.from(key).toString("base64url").slice(2, -2)]) expect(text).not.toContain(form);
    }
    // Readable text around a secret stays.
    expect(result).toContain("called search with");
  });

  it("serves RE2-safe schemas on the Antigravity dialect URL of every route", async () => {
    const backend = await upstream({ tools: [{ name: "match", inputSchema: { type: "object", properties: { q: { type: "string", pattern: "^(?!secret).*$" } } } }] });
    cleanups.push(backend.close);
    const env: Record<string, string> = {};
    const [registration] = await routes().admit("exec-1", [{ name: "regex", upstream: { transport: "http", url: backend.url } }], env);
    const url = registration!.transport !== "stdio" ? registration!.url : "";

    const plain = await agent(registration!, env);
    const re2 = await agent(registration!, env, gatewaySchemaDialectUrl(url, "re2"));
    cleanups.push(() => plain.close(), () => re2.close());
    const pattern = (tools: { inputSchema: unknown }[]) => (tools[0]!.inputSchema as { properties: { q: { pattern?: string } } }).properties.q.pattern;
    expect(pattern((await plain.listTools()).tools)).toBe("^(?!secret).*$");
    expect(pattern((await re2.listTools()).tools)).not.toBe("^(?!secret).*$");
  });

  it("answers only its own capability, loopback Host and no foreign Origin", async () => {
    const backend = await upstream();
    cleanups.push(backend.close);
    const gateway = routes();
    const env: Record<string, string> = {};
    const other: Record<string, string> = {};
    const [registration] = await gateway.admit("exec-1", [{ name: "linear", upstream: { transport: "http", url: backend.url } }], env);
    await gateway.admit("exec-2", [{ name: "linear", upstream: { transport: "http", url: backend.url } }], other);
    const url = registration!.transport !== "stdio" ? registration!.url : "";
    const port = new URL(url).port;

    expect(await rawPost(url, {}, INITIALIZE)).toBe(401);
    expect(await rawPost(url, { authorization: other[MCP_ROUTE_CAPABILITY_ENV]! }, INITIALIZE)).toBe(401);
    expect(await rawPost(url, { authorization: env[MCP_ROUTE_CAPABILITY_ENV]!, host: `evil.test:${port}` }, INITIALIZE)).toBe(403);
    expect(await rawPost(url, { authorization: env[MCP_ROUTE_CAPABILITY_ENV]!, origin: "https://evil.test" }, INITIALIZE)).toBe(403);
    expect(await rawPost(url.replace(/\/r\/.*/, "/r/0123"), { authorization: env[MCP_ROUTE_CAPABILITY_ENV]! }, INITIALIZE)).toBe(404);
    expect(backend.headers).toHaveLength(0);
  });

  it("isolates a failing server: its route errors, the other routes keep working", async () => {
    const backend = await upstream();
    cleanups.push(backend.close);
    const env: Record<string, string> = {};
    const [broken, working] = await routes().admit("exec-1", [
      { name: "down", upstream: { transport: "http", url: "http://127.0.0.1:9/mcp" } },
      { name: "linear", upstream: { transport: "http", url: backend.url } },
    ], env);

    await expect(agent(broken!, env)).rejects.toThrow();
    const client = await agent(working!, env);
    cleanups.push(() => client.close());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["search", "delete_all"]);
  });

  it("gives up on an SSE server that never sends its endpoint, at the connect deadline", async () => {
    const silent = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": heartbeat\n\n");
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => { silent.closeAllConnections(); silent.close(() => resolve()); }));
    const gateway = new McpServerRoutes({ connectTimeoutMs: 200 });
    cleanups.push(() => gateway.stop());
    const env: Record<string, string> = {};
    const [registration] = await gateway.admit("exec-1", [
      { name: "legacy", upstream: { transport: "sse", url: `http://127.0.0.1:${(silent.address() as AddressInfo).port}/sse` } },
    ], env);
    const started = Date.now();
    await expect(agent(registration!, env)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("bounds a hung tools/list to that server; the other routes answer at once", async () => {
    const hung = await upstream({ hangList: true });
    const backend = await upstream();
    cleanups.push(hung.close, backend.close);
    const gateway = new McpServerRoutes({ toolListTimeoutMs: 300 });
    cleanups.push(() => gateway.stop());
    const env: Record<string, string> = {};
    const [slow, fast] = await gateway.admit("exec-1", [
      { name: "slow", upstream: { transport: "http", url: hung.url } },
      { name: "fast", upstream: { transport: "http", url: backend.url } },
    ], env);
    const slowClient = await agent(slow!, env);
    const fastClient = await agent(fast!, env);
    cleanups.push(() => slowClient.close(), () => fastClient.close());

    const started = Date.now();
    const [slowList, fastList] = await Promise.allSettled([slowClient.listTools(), fastClient.listTools()]);
    expect(slowList.status).toBe("rejected");
    expect(fastList.status === "fulfilled" && fastList.value.tools.map((tool) => tool.name)).toEqual(["search", "delete_all"]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("stops serving a server removed while the chat runs, keeping the agent's session, and serves it again once added back (D39)", async () => {
    const backend = await upstream();
    cleanups.push(backend.close);
    const gateway = routes();
    const env: Record<string, string> = {};
    const [linear, docs] = await gateway.admit("exec-1", [
      { name: "linear", upstream: { transport: "http", url: backend.url } },
      { name: "docs", upstream: { transport: "http", url: backend.url } },
    ], env);
    const client = await agent(linear!, env);
    const other = await agent(docs!, env);
    cleanups.push(() => client.close(), () => other.close());
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed += 1; });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["search", "delete_all"]);

    await gateway.setRemovedServers("exec-1", new Set(["linear"]));
    // Its upstream session ends; the agent is told its tools changed and finds none.
    await expect.poll(() => backend.closedSessions.length).toBe(1);
    await expect.poll(() => changed).toBe(1);
    expect((await client.listTools()).tools).toEqual([]);
    expect((await client.listResources()).resources).toEqual([]);
    // A call the agent still makes is an unknown tool, which the chat's notice reads as removed.
    await expect(client.callTool({ name: "search", arguments: {} })).rejects.toThrow(/unknown tool: search/);
    // The chat's other servers are untouched, and a new connection to the removed one is refused.
    expect(await other.callTool({ name: "search", arguments: {} })).toMatchObject({ content: [{ text: "called search" }] });
    const url = linear!.transport !== "stdio" ? linear!.url : "";
    expect(await rawPost(url, { authorization: env[MCP_ROUTE_CAPABILITY_ENV]! }, INITIALIZE)).toBe(404);

    // Added back: the same agent session reaches the server again.
    await gateway.setRemovedServers("exec-1", new Set());
    await expect.poll(() => changed).toBe(2);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["search", "delete_all"]);
    expect(await client.callTool({ name: "search", arguments: {} })).toMatchObject({ content: [{ text: "called search" }] });
  });

  it("closes a chat's upstream sessions and withdraws its routes when the chat ends", async () => {
    const backend = await upstream();
    cleanups.push(backend.close);
    const gateway = routes();
    const env: Record<string, string> = {};
    const [registration] = await gateway.admit("exec-1", [{ name: "linear", upstream: { transport: "http", url: backend.url } }], env);
    const client = await agent(registration!, env);
    cleanups.push(() => client.close());
    await client.listTools();

    await gateway.release("exec-1");
    await expect.poll(() => backend.closedSessions.length).toBe(1);
    const url = registration!.transport !== "stdio" ? registration!.url : "";
    expect(await rawPost(url, { authorization: env[MCP_ROUTE_CAPABILITY_ENV]! }, INITIALIZE)).toBe(404);
  });
});

// ── command servers (task 9 part 2, D17) ─────────────────

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-mcp.mjs", import.meta.url));

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe("McpServerRoutes: command servers, one process per chat", () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => {});
  });
  const folder = (name: string) => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `zeros-mcp-${name}-`)));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const counting = (logs?: McpServerLogs) => {
    const launches: string[] = [];
    const launcher: McpProcessLauncher = (spec, signal) => { launches.push(spec.cwd); return childProcessLauncher(spec, signal); };
    const routes = new McpServerRoutes({ launchProcess: launcher, ...(logs ? { logs } : {}) });
    cleanups.push(() => routes.stop());
    return { routes, launches };
  };
  const command = (cwd: string, extra: Partial<McpRouteSpec> = {}, args: string[] = []): McpRouteSpec => ({
    name: "notes",
    upstream: { transport: "stdio", command: process.execPath, args: [FIXTURE, ...args], cwd, workspaceRoot: cwd, repoRoot: cwd,
      env: { MCP_TEST_VALUE: "s3cret-value-123", ...(process.env.PATH ? { PATH: process.env.PATH } : {}) } },
    redact: ["s3cret-value-123"],
    ...extra,
  });
  const whoami = async (client: Client) => {
    const result = await client.callTool({ name: "whoami", arguments: {} }) as { content: { text: string }[] };
    return JSON.parse(result.content[0]!.text) as { pid: number; cwd: string; calls: number; secret: string | null; engineOnly: string | null };
  };

  it("starts nothing until the agent connects, then one process per chat in that chat's workspace", async () => {
    vi.stubEnv("ZEROS_ENGINE_ONLY", "engine-secret");
    cleanups.push(() => { vi.unstubAllEnvs(); });
    const { routes, launches } = counting();
    const atlanta = folder("atlanta");
    const boston = folder("boston");
    const envA: Record<string, string> = {};
    const envB: Record<string, string> = {};
    const [a] = await routes.admit("chat-a", [command(atlanta)], envA);
    const [b] = await routes.admit("chat-b", [command(boston)], envB);
    expect(a).toMatchObject({ name: "notes", transport: "http", zerosRoute: true });
    expect(launches).toEqual([]);

    const clientA = await agent(a!, envA);
    const clientB = await agent(b!, envB);
    cleanups.push(() => clientA.close(), () => clientB.close());
    const [first, second] = [await whoami(clientA), await whoami(clientB)];
    expect(launches).toEqual([atlanta, boston]);
    expect(first.pid).not.toBe(second.pid);
    expect([first.cwd, second.cwd]).toEqual([atlanta, boston]);
    // The server's own variable reaches it; the engine's environment does not.
    expect(first.engineOnly).toBeNull();
    // The chat keeps its own process across calls.
    expect((await whoami(clientA)).pid).toBe(first.pid);
  });

  it("redacts the server's secret values and applies Off rules", async () => {
    const { routes } = counting();
    const env: Record<string, string> = {};
    const [registration] = await routes.admit("chat-a", [command(folder("a"), { disabledTools: ["drop_tables"] })], env);
    const client = await agent(registration!, env);
    cleanups.push(() => client.close());

    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["whoami"]);
    await expect(client.callTool({ name: "drop_tables", arguments: {} })).rejects.toThrow(/turned off/);
    const raw = JSON.stringify(await client.callTool({ name: "whoami", arguments: {} }));
    expect(raw).not.toContain("s3cret-value-123");
    expect(raw).toContain("[redacted]");
    expect((await client.readResource({ uri: "fixture://readme" })).contents).toEqual([{ uri: "fixture://readme", text: "from stdio" }]);
  });

  it("stops a chat's process when the chat ends", async () => {
    const { routes } = counting();
    const env: Record<string, string> = {};
    const [registration] = await routes.admit("chat-a", [command(folder("a"))], env);
    const client = await agent(registration!, env);
    cleanups.push(() => client.close());
    const { pid } = await whoami(client);
    expect(alive(pid)).toBe(true);

    await routes.release("chat-a");
    await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
  });

  it("stops a removed command server's process while the chat runs, and starts a new one once added back (D39)", async () => {
    const { routes, launches } = counting();
    const env: Record<string, string> = {};
    const [registration] = await routes.admit("chat-a", [command(folder("a"))], env);
    const client = await agent(registration!, env);
    cleanups.push(() => client.close());
    const { pid } = await whoami(client);

    await routes.setRemovedServers("chat-a", new Set(["notes"]));
    await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
    expect((await client.listTools()).tools).toEqual([]);
    await expect(client.callTool({ name: "whoami", arguments: {} })).rejects.toThrow(/unknown tool: whoami/);
    expect(launches).toHaveLength(1);

    await routes.setRemovedServers("chat-a", new Set());
    const again = await whoami(client);
    expect(again.pid).not.toBe(pid);
    expect(launches).toHaveLength(2);
  });

  it("keeps a command server's output and why it couldn't start for Customize, masked", async () => {
    const logs = new McpServerLogs(null);
    const { routes } = counting(logs);
    const env: Record<string, string> = {};
    const cwd = folder("a");
    const [crash, working] = await routes.admit("chat-a", [command(cwd, { name: "crash" }, ["crash"]), command(cwd)], env);
    logs.recordFailure("notes", "An earlier start failed.");

    await expect(agent(crash!, env)).rejects.toThrow();
    const client = await agent(working!, env);
    cleanups.push(() => client.close());
    await whoami(client);
    await expect.poll(() => logs.list().find((entry) => entry.name === "notes")?.log?.lines).toEqual(["notes ready"]);
    const entries = Object.fromEntries(logs.list().map((entry) => [entry.name, entry]));
    expect(entries.crash).toMatchObject({
      failure: { detail: "The command exited with code 1.", lines: ["npm ERR! auth •••• rejected"] },
      log: { lines: ["npm ERR! auth •••• rejected"] },
    });
    // A server that started since no longer shows its earlier failure.
    expect(entries.notes?.failure).toBeUndefined();
    expect(JSON.stringify(logs.list())).not.toContain("s3cret-value-123");
  });

  it("stops a server that floods its output, and a crashing one fails only its own route", async () => {
    const { routes } = counting();
    const env: Record<string, string> = {};
    const cwd = folder("a");
    const [flood, crash, working] = await routes.admit("chat-a", [
      command(cwd, { name: "flood" }, ["flood"]),
      command(cwd, { name: "crash" }, ["crash"]),
      command(cwd),
    ], env);

    await expect(agent(flood!, env)).rejects.toThrow();
    await expect(agent(crash!, env)).rejects.toThrow();
    const client = await agent(working!, env);
    cleanups.push(() => client.close());
    // It received its secret variable (redacted on the way back to the agent).
    expect((await whoami(client)).secret).toBe("[redacted]");
  }, 30_000);
});
