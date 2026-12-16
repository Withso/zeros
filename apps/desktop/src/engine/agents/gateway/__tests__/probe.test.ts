import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthVault } from "../oauth-provider";
import { probeMcpServer } from "../probe";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function remote(holdDelete = false, pages = [["fixture"]], icons?: { src: string; theme?: "light" | "dark" }[]) {
  const sessions = new Set<StreamableHTTPServerTransport>();
  const methods: string[] = [];
  const http = createServer(async (request, response) => {
    methods.push(request.method!);
    if (holdDelete && request.method === "DELETE") return;
    const existing = [...sessions].find(session => session.sessionId === request.headers["mcp-session-id"]);
    if (existing) { await existing.handleRequest(request, response); return; }
    if (request.method !== "POST") { response.writeHead(400).end(); return; }
    const server = new Server({ name: "probe-fixture", version: "1", ...(icons ? { icons } : {}) }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async request => {
      const page = Number(request.params?.cursor ?? 0);
      return { tools: (pages[page] ?? []).map(name => ({ name, inputSchema: { type: "object" as const },
        ...(name.startsWith("read_") ? { annotations: { readOnlyHint: true } } : {}) })),
        ...(page + 1 < pages.length ? { nextCursor: String(page + 1) } : {}) };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
    sessions.add(transport);
    await server.connect(transport);
    await transport.handleRequest(request, response);
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    for (const session of sessions) await session.close();
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  return { methods, config: { name: "fixture", transport: "http", url: `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp` } };
}

describe("native MCP connection checks", () => {
  it("terminates the initialized remote session after reading its tools", async () => {
    const server = await remote();
    const vault = new OAuthVault();
    expect(await probeMcpServer(server.config, {}, vault)).toMatchObject({ status: "connected", toolCount: 1, tools: ["fixture"] });
    expect(server.methods).toContain("DELETE");
    expect(vault.snapshot()).toEqual({});
  });

  it("reports every discovered name, including disabled tools and later pages", async () => {
    const server = await remote(false, [["read_file"], ["delete_file"]]);
    expect(await probeMcpServer({ ...server.config, disabled_tools: ["delete_file"] }, {}, new OAuthVault()))
      .toMatchObject({ status: "connected", toolCount: 2, tools: ["read_file", "delete_file"], readOnlyTools: ["read_file"] });
  });

  it("distinguishes an authoritative empty catalog from tools not yet listed", async () => {
    const server = await remote(false, [[]]);
    expect(await probeMcpServer(server.config, {}, new OAuthVault())).toMatchObject({ status: "connected", toolCount: 0, tools: [] });
  });

  it("returns only the safe icons a server reports when it connects", async () => {
    const server = await remote(false, [["fixture"]], [
      { src: "https://cdn.example.com/logo.png", theme: "dark" },
      { src: "http://cdn.example.com/plain.png" },
      { src: "https://127.0.0.1/local.png" },
    ]);
    const result = await probeMcpServer(server.config, {}, new OAuthVault());
    expect(result.icons).toEqual([{ src: "https://cdn.example.com/logo.png", theme: "dark" }]);
  });

  it("omits icons when the server reports none", async () => {
    const server = await remote();
    expect(await probeMcpServer(server.config, {}, new OAuthVault())).not.toHaveProperty("icons");
  });

  it.each(["cancellation", "deadline"])("bounds remote session cleanup by the probe's %s", async reason => {
    const server = await remote(true), cancel = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = probeMcpServer(server.config, {}, new OAuthVault(), undefined, cancel.signal);
    try {
      await vi.waitFor(() => expect(server.methods).toContain("DELETE"));
      if (reason === "cancellation") cancel.abort();
      else await vi.advanceTimersByTimeAsync(12_001);
      expect(await pending).toMatchObject({ status: "connected", toolCount: 1 });
    } finally { cancel.abort(); await pending; }
  });
});
