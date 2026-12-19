import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { CLOUD_MCP_REMOVED_CODE, CLOUD_MCP_TOOL_CALL_CODE } from "@zeros/protocol/cloud-v2-relay";
import { CloudWorker } from "../worker";
import { mcpInventory } from "../mcp/session-inventory";
import { CLIENT_A, CLIENT_B, FakeDriver, FakeRelay, WORKSPACE_ID, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const serverId = "33333333-3333-4333-8333-333333333333";

const removedId = "44444444-4444-4444-8444-444444444444";
const teamDocs = { id: serverId, name: "Team docs", transport: "http" as const, url: "https://mcp.example.test", auth: "oauth" as const };

async function setup(agentId: "claude" | "cursor", removedBeforeChat = false) {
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
  const configured = { ...config, agents: { claude: { oauthToken: "offline-claude-placeholder" }, cursor: { apiKey: "fixture-cursor" } },
    workspace: { ...config.workspace, checkoutPath: root } };
  // A server this worker delivered before it was removed in Customize (D39).
  if (removedBeforeChat) await relay.receive({ ...configured, mcpServers: [teamDocs,
    { id: removedId, name: "Old docs", transport: "http" as const, url: "https://old.example.test", auth: "none" as const }] });
  await relay.receive({ ...configured, mcpServers: [teamDocs] });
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
  return { inventory, connect, relay, drivers, worker };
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

it.each([
  ["claude", (server: string) => ({ title: `mcp__${server}__search`, kind: "other" as const, rawInput: { query: "x" } })],
  // As the cloud Cursor driver writes the row: a bare providerIdentifier and toolName, titled by the tool.
  ["cursor", (server: string) => ({ title: "MCP search", kind: "mcp" as const, rawInput: { providerIdentifier: server, toolName: "search", args: { query: "x" } } })],
] as const)("tells a %s chat once, with the removed code, when the agent calls a server removed in Customize (D39)", async (agentId, row) => {
  const f = await setup(agentId, true);
  const driver = f.drivers[0]!, call = (id: string, server: string) => {
    driver.emit({ sessionUpdate: "tool_call", toolCallId: id, ...row(server), status: "in_progress" });
    driver.emit({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed" });
  };
  call("t1", `Old_docs_${removedId.replaceAll("-", "")}`);
  call("t2", `Old_docs_${removedId.replaceAll("-", "")}`);
  // A delivered server that fails is not removed.
  call("t3", `Team_docs_${serverId.replaceAll("-", "")}`);
  await f.worker.flush();
  const notes = f.relay.frames.flatMap(frame => JSON.stringify(frame).includes(CLOUD_MCP_REMOVED_CODE) ? [frame] : []);
  // One note, sent to each attached device.
  expect(new Set(notes.map(frame => JSON.stringify(frame).match(/mcp:[0-9a-f-]{36}/)?.[0]))).toEqual(new Set([expect.any(String)]));
  expect(notes.length).toBeGreaterThan(0);
  expect(JSON.stringify(notes[0])).toContain(JSON.stringify({ source: "mcp", serverId: removedId, reason: "removed" }));
  expect(JSON.stringify(notes[0])).toContain("Old docs was removed in Customize, so the agent can’t use it here.");
});
