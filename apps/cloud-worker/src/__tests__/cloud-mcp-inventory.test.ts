import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { CLOUD_MCP_TOOL_CALL_CODE } from "@zeros/protocol/cloud-v2-relay";
import { CloudWorker } from "../worker";
import { mcpInventory } from "../mcp/session-inventory";
import { CLIENT_A, CLIENT_B, FakeDriver, FakeRelay, WORKSPACE_ID, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const serverId = "33333333-3333-4333-8333-333333333333";

async function setup(agentId: "claude" | "cursor") {
  const directory = await mkdtemp(join(tmpdir(), "cloud-mcp-inventory-")), root = join(directory, "checkout");
  await mkdir(root);
  const authorize = vi.fn(async () => { throw Object.assign(new Error("PRIVATE_SERVER_DIAGNOSTIC"), { code: "mcp_auth_required" }); });
  const relay = Object.assign(new FakeRelay(), { mcpAuthorization: authorize }), drivers: FakeDriver[] = [];
  // As the cloud Cursor driver does: every server it received, unverified.
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: { [agentId]: () => {
    const driver: FakeDriver = Object.assign(new FakeDriver(), { toolsInventory: async () => mcpInventory(Object.keys(driver.opened!.mcpServers ?? {})
      .map(name => ({ id: name, name, status: "unverified" as const })), "ready") });
    drivers.push(driver); return driver;
  } } });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
  await worker.start();
  await relay.receive({ ...config, agents: { claude: { oauthToken: "offline-claude-placeholder" }, cursor: { apiKey: "fixture-cursor" } },
    workspace: { ...config.workspace, checkoutPath: root },
    mcpServers: [{ id: serverId, name: "Team docs", transport: "http" as const, url: "https://mcp.example.test", auth: "oauth" as const }] });
  await relay.receive({ t: "open", clientId: CLIENT_A }); await relay.receive({ t: "open", clientId: CLIENT_B });
  const request = async (clientId: string, type: string, fields: Record<string, unknown>) => {
    const frame = browserFrame(type, fields);
    await relay.request(clientId, frame); await worker.flush();
    return relay.response(frame.id)! as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" }>;
  };
  const created = await request(CLIENT_A, "AGENT_NEW_SESSION", { agentId, chatId: "chat", cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID }) as unknown as
    Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>;
  const inventory = async (clientId = CLIENT_A) => (await request(clientId, "WORKSPACE_REQUEST", { op: "tools.session.scopedInventory",
    params: { workspaceId: WORKSPACE_ID, agentId, sessionId: created.session.sessionId } })).result as { groups: Array<{ entries: unknown[] }> };
  const connect = async () => {
    const entry = Object.entries(drivers[0]!.opened!.mcpServers!).find(([name]) => name !== "zeros_workspace")![1];
    const response = await fetch(entry.url, { method: "POST", headers: { ...entry.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } }) });
    await response.arrayBuffer(); await worker.flush();
  };
  return { inventory, connect, relay };
}

it.each(["claude", "cursor"] as const)("lists %s's organization MCP servers by name with the gateway's connection failure on every device", async agentId => {
  const f = await setup(agentId);
  expect((await f.inventory()).groups[0]!.entries).toEqual([{ id: expect.stringMatching(/^Team_docs_/), name: "Team docs", status: "unverified" }]);
  await f.connect();
  const after = await f.inventory();
  expect(after.groups[0]!.entries).toEqual([{ id: expect.stringMatching(/^Team_docs_/), name: "Team docs", status: "needs-auth",
    detail: "This MCP server requires sign-in. Connect the server to continue." }]);
  expect(JSON.stringify(after)).not.toContain("PRIVATE_SERVER_DIAGNOSTIC");
  expect(await f.inventory(CLIENT_B)).toEqual(after);
});

it("names the server in the chat's sign-in note", async () => {
  const f = await setup("claude");
  await f.connect();
  const notes = JSON.stringify(f.relay.frames).match(/[^"\\]*needs sign-in[^"\\]*/g) ?? [];
  expect(notes.length).toBeGreaterThan(0);
  expect(new Set(notes)).toEqual(new Set(["Team docs needs sign-in. Connect the server to continue."]));
  // Connecting when the chat starts is not the agent calling it: no toast code.
  expect(JSON.stringify(f.relay.frames)).not.toContain(CLOUD_MCP_TOOL_CALL_CODE);
});
