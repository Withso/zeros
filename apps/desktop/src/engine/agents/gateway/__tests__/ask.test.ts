// Tools set to Ask (B16, D51): the gateway holds the call until the person in
// the calling chat answers. Each chat reaches the gateway with its own
// capability, so the approval lands in that chat.
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { McpGatewayCallers, type McpToolApprovalRequest, type McpToolDecision } from "../callers";
import type { GatewayBackend } from "../../mcp-registry";

const TOOLS = [
  { name: "list_issues", annotations: { readOnlyHint: true } },
  { name: "create_issue", title: "Create issue", annotations: { readOnlyHint: false } },
  { name: "delete_issue" },
];

async function fakeBackend() {
  const calls: string[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const server = http.createServer((req, res) => {
    void (async () => {
      const sid = req.headers["mcp-session-id"];
      let transport = typeof sid === "string" ? sessions.get(sid) : undefined;
      if (!transport) {
        const t: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => { sessions.set(id, t); },
        });
        const s = new Server({ name: "linear", version: "1.0.0" }, { capabilities: { tools: {} } });
        s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map((tool) => ({ ...tool, inputSchema: { type: "object" } })) }));
        s.setRequestHandler(CallToolRequestSchema, async (request) => {
          calls.push(request.params.name);
          return { content: [{ type: "text", text: `called ${request.params.name}` }] };
        });
        await s.connect(t);
        transport = t;
      }
      await transport.handleRequest(req, res);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { url, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function agent(url: string, authorization: string): Promise<Client> {
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: authorization } } }));
  return client;
}

type TextResult = { isError?: boolean; content: { text: string }[] };

describe("McpGateway Ask", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {}); });

  async function setup(backendPatch: Partial<GatewayBackend>, decide: (request: McpToolApprovalRequest) => Promise<McpToolDecision>, saveAlwaysAllow?: (backend: GatewayBackend, tool: string) => Promise<void>) {
    const backend = await fakeBackend();
    cleanups.push(backend.close);
    const vault = new OAuthVault();
    vault.setHeader(canonicalResourceUri(backend.url), { name: "Authorization", value: "Bearer k" });
    const callers = new McpGatewayCallers();
    const asked: McpToolApprovalRequest[] = [];
    callers.setApprover((request) => { asked.push(request); return decide(request); });
    const gateway = new McpGateway({ port: 0, callbackPort: 0, vault, allowLoopback: true, callers, ...(saveAlwaysAllow ? { saveAlwaysAllow } : {}) });
    cleanups.push(() => gateway.stop());
    await gateway.start([{ name: "Linear", url: backend.url, auth: "header", source: "user", ...backendPatch }]);
    return { backend, gateway, callers, asked };
  }

  it("tells the agent its call is still open while the person decides", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(async () => { vi.useRealTimers(); });
    let allow!: () => void;
    const { backend, gateway, callers, asked } = await setup({ toolPermissions: { defaults: { write: "ask" } } }, () => new Promise((resolve) => { allow = () => resolve("allow_once"); }));
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    const onprogress = vi.fn(), call = client.callTool({ name: "Linear__create_issue", arguments: {} }, undefined, { onprogress });
    await expect.poll(() => asked.length).toBe(1);
    for (const count of [1, 2]) {
      vi.advanceTimersByTime(30_000);
      await expect.poll(() => onprogress.mock.calls.length).toBe(count);
    }
    expect(backend.calls).toEqual([]);
    allow();
    expect(((await call) as TextResult).content[0]!.text).toBe("called create_issue");
  });

  it("asks the calling chat before a tool set to Ask runs, and runs it on Allow once", async () => {
    const { backend, gateway, callers, asked } = await setup({ toolPermissions: { defaults: { write: "ask" } } }, async () => "allow_once");
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    const read = (await client.callTool({ name: "Linear__list_issues", arguments: {} })) as TextResult;
    expect(read.content[0]!.text).toBe("called list_issues");
    expect(asked).toHaveLength(0);
    const write = (await client.callTool({ name: "Linear__create_issue", arguments: { title: "Bug" } })) as TextResult;
    expect(write.content[0]!.text).toBe("called create_issue");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ caller: { agentId: "claude", executionId: "chat-a" }, server: "Linear", tool: "create_issue",
      title: "Create issue", readOnly: false, arguments: { title: "Bug" }, canAlwaysAllow: false });
    expect(backend.calls).toEqual(["list_issues", "create_issue"]);
  });

  it("names the account the call runs as, where the server has one (Cust-MCP-Chat #1)", async () => {
    const { gateway, callers, asked } = await setup({ toolPermissions: { defaults: { write: "ask" } }, account: "ada@acme.example" }, async () => "allow_once");
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    await client.callTool({ name: "Linear__create_issue", arguments: { title: "Bug" } });
    expect(asked[0]).toMatchObject({ server: "Linear", tool: "create_issue", account: "ada@acme.example" });
  });

  it("does not run an allowed call when its account changed while the card was open", async () => {
    const switched = { reload: async () => {} };
    const { backend, gateway, callers } = await setup({ toolPermissions: { defaults: { write: "ask" } }, account: "ada@acme.example" },
      async () => { await switched.reload(); return "allow_once"; });
    switched.reload = () => gateway.reload([{ name: "Linear", url: backend.url, auth: "header", source: "user",
      toolPermissions: { defaults: { write: "ask" } }, account: "ravi@acme.example" }]);
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    const result = (await client.callTool({ name: "Linear__create_issue", arguments: { title: "Bug" } })) as TextResult;
    expect(result.content[0]!.text).toContain("account");
    expect(result.content[0]!.text).toContain("did not run");
    expect(backend.calls).toEqual([]);
  });

  it("returns a tool error and never calls the server on Deny or no answer", async () => {
    let decision: McpToolDecision = "deny";
    const { backend, gateway, callers } = await setup({ toolPermissions: { tools: { delete_issue: "ask" } } }, async () => decision);
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "codex", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    const denied = (await client.callTool({ name: "Linear__delete_issue", arguments: {} })) as TextResult;
    expect(denied.isError).toBe(true);
    expect(denied.content[0]!.text).toContain("declined");
    decision = "expired";
    const expired = (await client.callTool({ name: "Linear__delete_issue", arguments: {} })) as TextResult;
    expect(expired.isError).toBe(true);
    expect(expired.content[0]!.text).toContain("no answer");
    expect(backend.calls).toEqual([]);
  });

  it("reports a Cursor approval wait interrupted by its client as unanswered", async () => {
    const { backend, gateway, callers } = await setup({ toolPermissions: { tools: { delete_issue: "ask" } } },
      async () => { throw new DOMException("The client stopped waiting", "AbortError"); });
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "cursor", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    const result = await client.callTool({ name: "Linear__delete_issue", arguments: {} }) as TextResult;
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("no answer");
    expect(result.content[0]!.text).not.toContain("declined");
    expect(backend.calls).toEqual([]);
  });

  it("refuses an Ask call from a client that isn't a Zeros chat instead of running it", async () => {
    const { backend, gateway, asked } = await setup({ toolPermissions: { tools: { create_issue: "ask" } } }, async () => "allow_once");
    const client = await agent(gateway.url, gateway.authorization);
    cleanups.push(() => client.close());
    const result = (await client.callTool({ name: "Linear__create_issue", arguments: {} })) as TextResult;
    expect(result.isError).toBe(true);
    expect(asked).toHaveLength(0);
    expect(backend.calls).toEqual([]);
  });

  it("hides tools whose group or own rule is Off", async () => {
    const { gateway, callers } = await setup({ toolPermissions: { defaults: { read: "off" }, tools: { delete_issue: "off" } } }, async () => "allow_once");
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["Linear__create_issue"]);
    expect(gateway.getStatuses()[0]!.toolCount).toBe(1);
  });

  it("names the tools the server marks read-only, for Customize's groups", async () => {
    const { gateway } = await setup({}, async () => "allow_once");
    expect(gateway.getStatuses()[0]).toMatchObject({ tools: ["list_issues", "create_issue", "delete_issue"], readOnlyTools: ["list_issues"] });
  });

  it("saves Always allow for a stored server and stops asking for that tool", async () => {
    const saved: string[] = [];
    const { backend, gateway, callers, asked } = await setup({ storeId: "row-1", toolPermissions: { tools: { create_issue: "ask" } } },
      async () => "allow_always", async (row, tool) => { saved.push(`${row.storeId}:${tool}`); });
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    await client.callTool({ name: "Linear__create_issue", arguments: {} });
    await client.callTool({ name: "Linear__create_issue", arguments: {} });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.canAlwaysAllow).toBe(true);
    expect(saved).toEqual(["row-1:create_issue"]);
    expect(backend.calls).toEqual(["create_issue", "create_issue"]);
  });

  it("saves Always allow for a Zeros server the person may change, and stops asking for that tool in this chat", async () => {
    const saved: string[] = [];
    const { backend, gateway, callers, asked } = await setup({ toolPermissions: { tools: { create_issue: "ask" } },
      alwaysAllow: async (tool, readOnly) => { saved.push(`${tool}:${readOnly}`); } }, async () => "allow_always");
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    await client.callTool({ name: "Linear__create_issue", arguments: {} });
    await client.callTool({ name: "Linear__create_issue", arguments: {} });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.canAlwaysAllow).toBe(true);
    expect(saved).toEqual(["create_issue:false"]);
    expect(backend.calls).toEqual(["create_issue", "create_issue"]);
  });

  it("offers no Always allow for a Zeros server the person may not change, and never saves", async () => {
    const saved: string[] = [];
    const { backend, gateway, callers, asked } = await setup({ toolPermissions: { tools: { create_issue: "ask" } } },
      async () => "allow_always", async (_row, tool) => { saved.push(tool); });
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    await client.callTool({ name: "Linear__create_issue", arguments: {} });
    await client.callTool({ name: "Linear__create_issue", arguments: {} });
    // A stale or forged Always allow runs that call once and keeps asking.
    expect(asked.map((request) => request.canAlwaysAllow)).toEqual([false, false]);
    expect(saved).toEqual([]);
    expect(backend.calls).toEqual(["create_issue", "create_issue"]);
  });

  it("runs an always-allowed call once when saving fails, logs a warning without the server's secrets, and asks next time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(async () => warn.mockRestore());
    const { backend, gateway, callers, asked } = await setup({ toolPermissions: { tools: { create_issue: "ask" } },
      alwaysAllow: async () => { throw new Error("MCP request could not complete."); } }, async () => "allow_always");
    const client = await agent(gateway.url, callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }));
    cleanups.push(() => client.close());
    expect(((await client.callTool({ name: "Linear__create_issue", arguments: {} })) as TextResult).content[0]!.text).toBe("called create_issue");
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[mcp-gateway] could not save Always allow for "Linear": MCP request could not complete.'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Bearer");
    // Nothing was saved, so the next call asks again.
    await client.callTool({ name: "Linear__create_issue", arguments: {} });
    expect(asked).toHaveLength(2);
    expect(backend.calls).toEqual(["create_issue", "create_issue"]);
  });

  it("accepts a chat's capability only at its own gateway and only until the chat ends", async () => {
    const { gateway, callers } = await setup({}, async () => "allow_once");
    const foreign = callers.mint("http://127.0.0.1:1/mcp", { agentId: "claude", executionId: "chat-b" });
    await expect(agent(gateway.url, foreign)).rejects.toThrow();
    const own = callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" });
    callers.revoke("chat-a");
    await expect(agent(gateway.url, own)).rejects.toThrow();
  });

  it("keeps one chat's MCP session out of another chat's reach", async () => {
    const { gateway, callers } = await setup({}, async () => "allow_once");
    const transport = new StreamableHTTPClientTransport(new URL(gateway.url), { requestInit: { headers: { Authorization: callers.mint(gateway.url, { agentId: "claude", executionId: "chat-a" }) } } });
    const client = new Client({ name: "agent", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(() => client.close());
    const other = callers.mint(gateway.url, { agentId: "claude", executionId: "chat-b" });
    const response = await fetch(gateway.url, { method: "POST", headers: { authorization: other, "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-session-id": transport.sessionId!, "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }) });
    expect(response.status).toBe(404);
  });
});
