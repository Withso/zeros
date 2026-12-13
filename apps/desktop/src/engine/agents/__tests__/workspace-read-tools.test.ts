import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WorkspaceReadToolAdmissions, ZEROS_WORKSPACE_TOOLS_ENV, type LocalWorkspaceReadHost } from "../workspace-read-tools";
import type { AgentSessionTools } from "../session-tools";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function host(overrides: Partial<LocalWorkspaceReadHost> = {}) {
  let current = true;
  const value = {
    scope: vi.fn(() => ({ workspaceId: "ws", workspacePath: "/ws", assertCurrent: () => { if (!current) throw new Error("moved"); } })),
    terminalOutput: vi.fn(async () => ({ terminalId: "pty-run-dev", lines: ["Error: EADDRINUSE :3000"], truncated: false })),
    diff: vi.fn(async () => ({ text: "M README.md +1 -0\n", truncated: false })),
    ...overrides,
  };
  return { value, retire: () => { current = false; } };
}
const input = () => ({ agentId: "claude", executionId: "execution", conversationId: "chat", workspaceId: "ws", cwd: "/ws", signal: new AbortController().signal });
async function admit(h: LocalWorkspaceReadHost) {
  const tools = await new WorkspaceReadToolAdmissions(h).admit(input());
  if (tools) cleanups.push(() => tools.dispose());
  return tools;
}
async function connect(tools: AgentSessionTools) {
  const server = tools.mcpServers[0]!;
  if (server.transport !== "http") throw new Error("expected http");
  const client = new Client({ name: "workspace-read-fixture", version: "1" });
  cleanups.push(() => client.close().catch(() => undefined));
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { Authorization: tools.env[server.headersFromEnv!.Authorization!]! } },
  }));
  return client;
}
const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;

describe("Local zeros_workspace read tools", () => {
  it("serves terminal output and the workspace diff under cloud's server and tool names", async () => {
    const h = host();
    const tools = (await admit(h.value))!;
    expect(tools.mcpServers.map((server) => server.name)).toEqual(["zeros_workspace"]);
    expect(Object.keys(tools.env)).toEqual([ZEROS_WORKSPACE_TOOLS_ENV]);
    const client = await connect(tools);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["GetTerminalOutput", "GetWorkspaceDiff"]);
    expect(tools.listedMcpServers?.()).toEqual(["zeros_workspace"]);
    expect(text(await client.callTool({ name: "GetTerminalOutput", arguments: { source: "run_script" } }))).toBe("Error: EADDRINUSE :3000");
    expect(h.value.terminalOutput).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: "ws" }), { maxLines: 1000, source: "run_script" });
    expect(text(await client.callTool({ name: "GetWorkspaceDiff", arguments: { stat: true } }))).toBe("M README.md +1 -0\n");
    expect(h.value.diff).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: "ws" }), { stat: true });
  });

  it("admits nothing for a chat no Local workspace owns", async () => {
    expect(await admit(host({ scope: () => null }).value)).toBeNull();
  });

  it("stops answering once the owner changes or the grant is revoked", async () => {
    const h = host();
    const tools = (await admit(h.value))!;
    const client = await connect(tools);
    h.retire();
    const moved = await client.callTool({ name: "GetTerminalOutput", arguments: {} }).catch((error: unknown) => error);
    expect(h.value.terminalOutput).not.toHaveBeenCalled();
    expect(moved instanceof Error || (moved as { isError?: boolean }).isError).toBeTruthy();

    const fresh = host();
    const revoked = (await admit(fresh.value))!;
    const second = await connect(revoked);
    revoked.revoke();
    const refused = await second.callTool({ name: "GetWorkspaceDiff", arguments: {} }).catch((error: unknown) => error);
    expect(fresh.value.diff).not.toHaveBeenCalled();
    expect(refused instanceof Error || (refused as { isError?: boolean }).isError).toBeTruthy();
  });
});
