import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { McpGateway } from "../server";
import { OAuthVault } from "../oauth-provider";
import { canonicalResourceUri } from "../oauth-url";
import { gatewaySchemaDialectUrl } from "../capability";
import type { GatewayBackend } from "../../mcp-registry";

// ── helpers ──────────────────────────────────────────────

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** Raw HTTP POST so we can set a forbidden header (Host) that fetch won't. */
function rawPost(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", headers: { ...headers, "content-length": Buffer.byteLength(body) } },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

interface FakeBackend {
  url: string;
  authHeaders: (string | undefined)[];
  /** Request targets as received, query included. */
  requestUrls: string[];
  close: () => Promise<void>;
}

/** A minimal real MCP backend over Streamable-HTTP (mirrors the gateway's own
 *  agent-facing server) that records the Authorization header it received. */
async function makeFakeBackend(toolNames: string[], inputSchema: Record<string, unknown> = { type: "object" }, icons?: { src: string }[], port = 0): Promise<FakeBackend> {
  const authHeaders: (string | undefined)[] = [];
  const requestUrls: string[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const mkServer = () => {
    const s = new Server({ name: "fake-backend", version: "1.0.0", ...(icons ? { icons } : {}) }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: toolNames.map((n) => ({ name: n, description: n, inputSchema })),
    }));
    s.setRequestHandler(CallToolRequestSchema, async (req) => ({
      content: [{ type: "text", text: `called ${req.params.name}` }],
    }));
    return s;
  };
  const server = http.createServer((req, res) => {
    void (async () => {
      authHeaders.push(req.headers["authorization"] as string | undefined);
      requestUrls.push(req.url ?? "");
      const sid = req.headers["mcp-session-id"];
      let transport = typeof sid === "string" ? sessions.get(sid) : undefined;
      if (!transport) {
        const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id: string) => {
            sessions.set(id, t);
          },
        });
        await mkServer().connect(t);
        transport = t;
      }
      await transport.handleRequest(req, res);
    })();
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  const bound = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${bound}/mcp`,
    authHeaders,
    requestUrls,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

async function connectAgentClient(gateway: McpGateway, url = gateway.url): Promise<Client> {
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: gateway.authorization } } }));
  return client;
}

// ── tests ────────────────────────────────────────────────

describe("McpGateway (networking)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c().catch(() => {});
  });

  it("requires its own capability for every request, including session resumption", async () => {
    const gateway = new McpGateway({ port: 0, callbackPort: 0 });
    cleanups.push(() => gateway.stop());
    await gateway.start([]);
    for (const authorization of [undefined, "Bearer wrong"]) {
      const response = await fetch(gateway.url, { method: "POST", headers: { "content-type": "application/json", "mcp-session-id": "foreign-session", ...(authorization ? { authorization } : {}) }, body: '{}' });
      expect(response.status).toBe(401);
    }
  });

  it("binds, connects a header backend, and fronts its namespaced tools to an agent (with the brokered header)", async () => {
    const backend = await makeFakeBackend(["search", "fetch"]);
    cleanups.push(backend.close);

    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(backend.url), { name: "Authorization", value: "Bearer test-123" });
    const gw = new McpGateway({
      port: await freePort(),
      callbackPort: await freePort(),
      vault,
      allowLoopback: true,
    });
    cleanups.push(() => gw.stop());
    const def: GatewayBackend = {
      name: "fake",
      url: backend.url,
      auth: "header",
      headerName: "Authorization",
      source: "user",
    };
    await gw.start([def]);

    expect(gw.running).toBe(true);
    const status = gw.getStatuses().find((s) => s.name === "fake")!;
    expect(status.state).toBe("connected");
    expect(status.toolCount).toBe(2);
    expect(status.tools?.sort()).toEqual(["fetch", "search"]);
    // the gateway sent the brokered header to the backend (never the agent)
    expect(backend.authHeaders.some((h) => h === "Bearer test-123")).toBe(true);

    const agent = await connectAgentClient(gw);
    cleanups.push(() => agent.close());
    const { tools } = await agent.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["fake__fetch", "fake__search"]); // namespaced

    const result = (await agent.callTool({ name: "fake__search", arguments: {} })) as {
      content: { text: string }[];
    };
    expect(result.content[0]!.text).toBe("called search"); // routed back to the original name
  });

  it("adds a query parameter kept in the vault only on the way to the backend", async () => {
    const backend = await makeFakeBackend(["search"]);
    cleanups.push(backend.close);
    const vault = new OAuthVault();
    const credentialKey = '["mcp-account","00000000-0000-4000-8000-000000000001"]';
    vault.replaceEntry(credentialKey, { query: { api_key: "fake-value-9" } });
    const gw = new McpGateway({ port: 0, callbackPort: 0, vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    const sealedUrl = `${backend.url}?api_key=\${zeros.secret}&mode=fast`;
    await gw.start([{ name: "search", url: sealedUrl, auth: "header", headerNames: [], credentialKey, source: "user" }]);
    const status = gw.getStatuses().find((s) => s.name === "search")!;
    expect(status).toMatchObject({ state: "connected", url: sealedUrl });
    expect(backend.requestUrls.length).toBeGreaterThan(0);
    expect(backend.requestUrls.every((url) => url === "/mcp?api_key=fake-value-9&mode=fast")).toBe(true);
    const agent = await connectAgentClient(gw);
    cleanups.push(() => agent.close());
    expect((await agent.listTools()).tools.map((t) => t.name)).toEqual(["search__search"]);
  });

  it("does not connect a backend whose vault lacks a query value", async () => {
    const backend = await makeFakeBackend(["search"]);
    cleanups.push(backend.close);
    const gw = new McpGateway({ port: 0, callbackPort: 0, vault: new OAuthVault(), allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([{ name: "search", url: `${backend.url}?api_key=\${zeros.secret}`, auth: "header", headerNames: [], credentialKey: "missing", source: "user" }]);
    expect(gw.getStatuses().find((s) => s.name === "search")?.state).toBe("error");
    expect(backend.requestUrls).toEqual([]);
  });

  it("serves RE2 clients widened schema patterns and every other client the backend's schema", async () => {
    const inputSchema = { type: "object", properties: { public_key: { type: "string", pattern: "^[A-Za-z0-9_-]{256,1200}$" } } };
    const backend = await makeFakeBackend(["credential"], inputSchema);
    cleanups.push(backend.close);
    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(backend.url), { name: "Authorization", value: "Bearer test-123" });
    const gw = new McpGateway({ port: 0, callbackPort: 0, vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([{ name: "Zeros Internal", url: backend.url, auth: "header", headerName: "Authorization", source: "user" }]);

    const verbatim = await connectAgentClient(gw);
    cleanups.push(() => verbatim.close());
    expect((await verbatim.listTools()).tools[0]?.inputSchema).toEqual(inputSchema);

    const re2 = await connectAgentClient(gw, gatewaySchemaDialectUrl(gw.url, "re2"));
    cleanups.push(() => re2.close());
    const { tools } = await re2.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["Zeros_Internal__credential"]);
    expect(tools[0]?.inputSchema).toEqual({ type: "object", properties: { public_key: { type: "string", pattern: "^[A-Za-z0-9_-]+$" } } });
    const result = (await re2.callTool({ name: "Zeros_Internal__credential", arguments: {} })) as { content: { text: string }[] };
    expect(result.content[0]!.text).toBe("called credential");

    for (const path of ["/mcp?schema=pcre", "/mcp?schema=re2&x=1", "/mcp/re2"]) {
      const response = await fetch(new URL(path, gw.url), { method: "POST", headers: { authorization: gw.authorization, "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(404);
    }
  });

  it("blocks cross-origin / non-loopback requests (DNS-rebinding guard)", async () => {
    const vault = new OAuthVault();
    const port = await freePort();
    const gw = new McpGateway({ port, callbackPort: await freePort(), vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([]); // bind the agent-facing server (no backends needed)
    expect(gw.running).toBe(true);

    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

    // A rebinding browser keeps its OWN domain in the Host header → blocked.
    const badHost = await rawPost(port, "/mcp", { Host: "evil.example.com", "content-type": "application/json" }, body);
    expect(badHost.status).toBe(403);

    // A foreign Origin (even with a loopback Host) → blocked.
    const badOrigin = await rawPost(
      port,
      "/mcp",
      { Host: `127.0.0.1:${port}`, Origin: "https://evil.example.com", "content-type": "application/json" },
      body,
    );
    expect(badOrigin.status).toBe(403);

    // A capability-bearing loopback request is admitted.
    const good = await rawPost(
      port,
      "/mcp",
      { Host: `127.0.0.1:${port}`, Authorization: gw.authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body,
    );
    expect(good.status).not.toBe(403);
  });

  it("respects the disabled-tools allowlist (filters the aggregated set)", async () => {
    const backend = await makeFakeBackend(["a", "b", "c"]);
    cleanups.push(backend.close);
    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(backend.url), { name: "Authorization", value: "x" });
    const gw = new McpGateway({ port: await freePort(), callbackPort: await freePort(), vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([
      { name: "be", url: backend.url, auth: "header", headerName: "Authorization", disabledTools: ["b"], source: "user" },
    ]);
    const status = gw.getStatuses().find((s) => s.name === "be")!;
    expect(status.toolCount).toBe(2); // a + c (b filtered)
    expect(status.tools?.sort()).toEqual(["a", "b", "c"]); // full list still reported for the UI

    const agent = await connectAgentClient(gw);
    cleanups.push(() => agent.close());
    const { tools } = await agent.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["be__a", "be__c"]); // b not exposed
  });

  it("reports the safe icons a connected backend advertises", async () => {
    const backend = await makeFakeBackend(["a"], { type: "object" }, [{ src: "https://cdn.example.com/a.png" }, { src: "http://cdn.example.com/b.png" }]);
    cleanups.push(backend.close);
    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(backend.url), { name: "Authorization", value: "x" });
    const gw = new McpGateway({ port: await freePort(), callbackPort: await freePort(), vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([{ name: "be", url: backend.url, auth: "header", headerName: "Authorization", source: "user" }]);
    expect(gw.getStatuses().find((s) => s.name === "be")?.icons).toEqual([{ src: "https://cdn.example.com/a.png" }]);
  });

  it("reaches a loopback backend only when that backend allows it", async () => {
    const backend = await makeFakeBackend(["t"]);
    cleanups.push(backend.close);
    const vault = new OAuthVault();
    const blockedUrl = backend.url.replace("/mcp", "/blocked");
    vault.setHeader(canonicalResourceUri(backend.url), { name: "Authorization", value: "x" });
    vault.setHeader(canonicalResourceUri(blockedUrl), { name: "Authorization", value: "x" });
    const gw = new McpGateway({ port: 0, callbackPort: 0, vault });
    cleanups.push(() => gw.stop());
    await gw.start([
      { name: "local", url: backend.url, auth: "header", headerName: "Authorization", allowLoopback: true, source: "user" },
      { name: "blocked", url: blockedUrl, auth: "header", headerName: "Authorization", source: "user" },
    ]);
    const statuses = gw.getStatuses();
    expect(statuses.find((s) => s.name === "local")?.state).toBe("connected");
    expect(statuses.find((s) => s.name === "blocked")?.state).toBe("error");
    const agent = await connectAgentClient(gw);
    cleanups.push(() => agent.close());
    expect((await agent.listTools()).tools.map((t) => t.name)).toEqual(["local__t"]);
  });

  it("opens a new session when an HTTP backend restarted, and the same chat's call works", async () => {
    let backend = await makeFakeBackend(["whoami"]);
    const port = Number(new URL(backend.url).port);
    cleanups.push(() => backend.close());
    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(backend.url), { name: "Authorization", value: "x" });
    const gw = new McpGateway({ port: 0, callbackPort: 0, vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([{ name: "fixture", url: backend.url, auth: "header", headerName: "Authorization", source: "user" }]);
    const agent = await connectAgentClient(gw);
    cleanups.push(() => agent.close());
    expect(await agent.callTool({ name: "fixture__whoami", arguments: {} })).toMatchObject({ content: [{ text: "called whoami" }] });

    // The server restarts on the same port and forgets every session.
    await backend.close();
    backend = await makeFakeBackend(["whoami"], undefined, undefined, port);
    expect(await agent.callTool({ name: "fixture__whoami", arguments: {} })).toMatchObject({ content: [{ text: "called whoami" }] });
    expect(gw.getStatuses().find((s) => s.name === "fixture")?.state).toBe("connected");
    expect((await agent.listTools()).tools.map((t) => t.name)).toEqual(["fixture__whoami"]);

    // While it is down the call fails, and once it's back the next one works.
    await backend.close();
    await expect(agent.callTool({ name: "fixture__whoami", arguments: {} })).rejects.toThrow();
    backend = await makeFakeBackend(["whoami"], undefined, undefined, port);
    expect(await agent.callTool({ name: "fixture__whoami", arguments: {} })).toMatchObject({ content: [{ text: "called whoami" }] });
  });

  it("isolates a failing backend — the healthy one still serves", async () => {
    const good = await makeFakeBackend(["ok"]);
    cleanups.push(good.close);
    const deadPort = await freePort(); // nothing listening → connection refused
    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(good.url), { name: "Authorization", value: "x" });
    vault.setHeader(canonicalResourceUri(`http://127.0.0.1:${deadPort}/mcp`), { name: "Authorization", value: "x" });
    const gw = new McpGateway({ port: await freePort(), callbackPort: await freePort(), vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([
      { name: "good", url: good.url, auth: "header", headerName: "Authorization", source: "user" },
      { name: "bad", url: `http://127.0.0.1:${deadPort}/mcp`, auth: "header", headerName: "Authorization", source: "user" },
    ]);
    const statuses = gw.getStatuses();
    expect(statuses.find((s) => s.name === "good")?.state).toBe("connected");
    expect(statuses.find((s) => s.name === "bad")?.state).toBe("error");

    const agent = await connectAgentClient(gw);
    cleanups.push(() => agent.close());
    const { tools } = await agent.listTools();
    expect(tools.map((t) => t.name)).toEqual(["good__ok"]); // only the healthy backend's tool
  });

  it("names the server when a tool call can't reach it, so the chat can tell sign-in from a removed server", async () => {
    const good = await makeFakeBackend(["ok"]);
    cleanups.push(good.close);
    const deadPort = await freePort();
    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(good.url), { name: "Authorization", value: "x" });
    vault.setHeader(canonicalResourceUri(`http://127.0.0.1:${deadPort}/mcp`), { name: "Authorization", value: "x" });
    const gw = new McpGateway({ port: 0, callbackPort: 0, vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([
      { name: "good", url: good.url, auth: "header", headerName: "Authorization", source: "user" },
      { name: "bad", url: `http://127.0.0.1:${deadPort}/mcp`, auth: "header", headerName: "Authorization", source: "user" },
    ]);
    const agent = await connectAgentClient(gw);
    cleanups.push(() => agent.close());
    const text = async (name: string) => {
      try {
        const result = (await agent.callTool({ name, arguments: {} })) as { content?: { text?: string }[] };
        return result.content?.map((part) => part.text).join("\n") ?? "";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    expect(await text("bad__ok")).toMatch(/bad is unavailable/);
    expect(await text("bad__ok")).not.toMatch(/unknown tool/);
    expect(await text("gone__ok")).toMatch(/unknown tool: gone__ok/);
    // A server that left with the account or organization says so (D91),
    // until a backend of its name runs here again.
    gw.withdrawForAccountChange(["gone", "good"]);
    expect(await text("gone__ok")).toMatch(/^.*gone stopped because your account or organization changed\. Start a new chat to use it\.$/);
    expect(await text("good__nope")).toMatch(/good doesn't offer nope/);
  });

  it("supports ephemeral ports (port 0) — url reports the OS-assigned port (#3 per-repo gateways)", async () => {
    const backend = await makeFakeBackend(["t"]);
    cleanups.push(backend.close);
    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(backend.url), { name: "Authorization", value: "x" });
    const gw = new McpGateway({ port: 0, callbackPort: 0, vault, allowLoopback: true });
    cleanups.push(() => gw.stop());
    await gw.start([
      { name: "b", url: backend.url, auth: "header", headerName: "Authorization", source: "repo-local" },
    ]);
    const m = gw.url.match(/127\.0\.0\.1:(\d+)\/mcp/);
    expect(m).toBeTruthy();
    expect(Number(m![1])).toBeGreaterThan(0); // a real assigned port, not 0
    const agent = await connectAgentClient(gw);
    cleanups.push(() => agent.close());
    expect((await agent.listTools()).tools.map((t) => t.name)).toEqual(["b__t"]);
  });
});
