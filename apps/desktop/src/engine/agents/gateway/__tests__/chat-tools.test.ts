import { describe, expect, it, vi } from "vitest";
import { sessionToolsInventorySnapshotSchema, sessionToolsSnapshotSchema, type SessionToolsInventorySnapshot } from "@zeros/protocol/agent-extensions";
import {
  deliveredMcpInventory,
  executionMcpDelivery,
  gatewayRowId,
  gatewayRowServer,
  withZerosMcp,
  type McpGatewayChatView,
} from "../chat-tools";
import type { GatewayBackendStatus } from "../server";
import type { McpServerRegistration } from "../../types";

const GATEWAY_URL = "http://127.0.0.1:40111/mcp";
const configured: McpServerRegistration[] = [
  { name: "zeros-gateway", transport: "http", url: GATEWAY_URL, headersFromEnv: { Authorization: "ZEROS_MCP_GATEWAY_CAPABILITY" } },
  { name: "GitHub", transport: "http", url: "https://api.githubcopilot.com/mcp/" },
  { name: "Postgres", transport: "stdio", command: "uvx", args: ["postgres-mcp"] },
];
const delivered: McpServerRegistration[] = [
  ...configured,
  { name: "zeros_browser", transport: "http", url: "http://127.0.0.1:40112/mcp" },
  { name: "design-draft", transport: "http", url: "http://127.0.0.1:40113/mcp" },
];

function view(statuses: GatewayBackendStatus[], options: { chat?: string[]; signingIn?: string } = {}): McpGatewayChatView {
  return {
    statuses: () => statuses,
    canSignInFromChat: (name) => options.chat?.includes(name) ?? false,
    signingIn: () => options.signingIn ?? null,
    signInFromChat: vi.fn(async () => ({ authorizationUrl: "https://auth.example.test/authorize" })),
  };
}

const statuses: GatewayBackendStatus[] = [
  { name: "Linear", url: "https://mcp.linear.app/mcp", state: "connected", toolCount: 24 },
  { name: "Figma", url: "https://mcp.figma.com/mcp", state: "needs-auth", toolCount: 0 },
  { name: "Linear-acme", url: "https://mcp.linear.app/mcp", state: "needs-auth", toolCount: 0, detail: "Sign in to Linear for Acme." },
  { name: "Sentry", url: "https://mcp.sentry.dev/mcp", state: "error", toolCount: 0, detail: "Sentry didn't respond." },
];

const rows = (snapshot: SessionToolsInventorySnapshot) =>
  snapshot.groups?.find((group) => group.kind === "mcp")?.entries.map((entry) => [entry.name, entry.status, entry.toolCount ?? entry.canAuthenticate ?? entry.detail ?? null]);

describe("a chat's Tools list names each MCP server Zeros gave it (Cust-MCP-Chat #3)", () => {
  it("records the person's servers, the gateway's address and Zeros' own tool servers", () => {
    const delivery = executionMcpDelivery(configured, delivered);
    expect(delivery.servers).toEqual(["GitHub", "Postgres"]);
    expect(delivery.gatewayUrl).toBe(GATEWAY_URL);
    expect([...delivery.product]).toEqual(["zeros_browser", "design-draft"]);
  });

  it("lists an agent that reports no tools (OpenCode): its own servers Not verified, the gateway's with the gateway's status", () => {
    const delivery = executionMcpDelivery(configured, delivered);
    const snapshot = deliveredMcpInventory(delivery, view(statuses, { chat: ["Figma"] }), "OpenCode");
    expect(sessionToolsInventorySnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(snapshot.state).toBe("ready");
    expect(rows(snapshot)).toEqual([
      ["GitHub", "unverified", "OpenCode doesn't report whether this server connected."],
      ["Postgres", "unverified", "OpenCode doesn't report whether this server connected."],
      ["Linear", "connected", 24],
      ["Figma", "needs-auth", true],
      // An organization's server signs in through Customize.
      ["Linear-acme", "needs-auth", "Sign in to Linear for Acme."],
      ["Sentry", "error", "Sentry didn't respond."],
    ]);
    // Older readers parse the strict top-level list.
    expect(sessionToolsSnapshotSchema.parse({ state: snapshot.state, entries: snapshot.entries }).entries.map((entry) => entry.status))
      .toEqual(["error", "error", "connected", "needs-auth", "needs-auth", "error"]);
  });

  it("lists an agent with no servers at all as an empty, settled list", () => {
    const snapshot = deliveredMcpInventory(undefined, undefined, "Antigravity");
    expect(snapshot).toEqual({ state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [] }] });
  });

  it("turns the agent's gateway row into one row per server and leaves out Zeros' own tool servers", () => {
    const delivery = executionMcpDelivery(configured, delivered);
    const reported: SessionToolsInventorySnapshot = {
      state: "ready",
      entries: [
        { id: "zeros-gateway", name: "zeros-gateway", status: "connected" },
        { id: "GitHub", name: "GitHub", status: "connected" },
        { id: "zeros_browser", name: "zeros_browser", status: "connected" },
      ],
      groups: [
        { kind: "plugins", state: "ready", entries: [] },
        { kind: "mcp", state: "ready", entries: [
          { id: "zeros-gateway", name: "zeros-gateway", status: "connected", toolCount: 24 },
          { id: "GitHub", name: "GitHub", status: "connected", toolCount: 41 },
          { id: "zeros_browser", name: "zeros_browser", status: "connected", toolCount: 9 },
          { id: "design-draft", name: "design-draft", status: "connecting" },
          { id: "local-notion", name: "notion", status: "connected", source: "local" },
        ] },
      ],
    };
    const snapshot = withZerosMcp(reported, delivery, view(statuses.slice(0, 2), { chat: ["Figma"] }));
    expect(sessionToolsInventorySnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(rows(snapshot)).toEqual([
      ["GitHub", "connected", 41],
      ["notion", "connected", null],
      ["Linear", "connected", 24],
      ["Figma", "needs-auth", true],
    ]);
    expect(snapshot.groups?.[0]).toEqual({ kind: "plugins", state: "ready", entries: [] });
    expect(sessionToolsSnapshotSchema.parse({ state: snapshot.state, entries: snapshot.entries }).entries.map((entry) => entry.name))
      .toEqual(["GitHub", "Linear", "Figma"]);
  });

  it("waits with the agent while it connects to the gateway, and says so when it couldn't", () => {
    const delivery = executionMcpDelivery(configured, delivered);
    const withGateway = (status: "connecting" | "error") => withZerosMcp<SessionToolsInventorySnapshot>({
      state: "ready", entries: [],
      groups: [{ kind: "mcp", state: "ready", entries: [{ id: "zeros-gateway", name: "zeros-gateway", status }] }],
    }, delivery, view(statuses.slice(0, 2), { chat: ["Figma"] }));
    expect(rows(withGateway("connecting"))).toEqual([["Linear", "connecting", null], ["Figma", "connecting", null]]);
    expect(rows(withGateway("error"))).toEqual([
      ["Linear", "error", "The agent couldn't connect to Zeros for this server."],
      ["Figma", "error", "The agent couldn't connect to Zeros for this server."],
    ]);
  });

  it("shows a sign-in already waiting on the browser as opening", () => {
    const delivery = executionMcpDelivery(configured, delivered);
    const snapshot = deliveredMcpInventory(delivery, view(statuses.slice(1, 2), { chat: ["Figma"], signingIn: "Figma" }), "OpenCode");
    expect(snapshot.groups?.[0]?.entries.at(-1)).toMatchObject({ name: "Figma", status: "connecting", canAuthenticate: true });
  });

  it("keeps a server the agent reports by the same name as a gateway server, once", () => {
    const delivery = executionMcpDelivery(configured, delivered);
    const snapshot = withZerosMcp<SessionToolsInventorySnapshot>({
      state: "ready", entries: [],
      groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "zeros-gateway", name: "zeros-gateway", status: "connected" },
        { id: "Linear", name: "Linear", status: "error", detail: "The provider reported a failure." },
      ] }],
    }, delivery, view(statuses.slice(0, 1)));
    expect(rows(snapshot)).toEqual([["Linear", "error", "The provider reported a failure."]]);
  });

  it("leaves a chat Zeros gave nothing to as the agent reported it", () => {
    const reported: SessionToolsInventorySnapshot = { state: "ready", entries: [{ id: "zeros-gateway", name: "zeros-gateway", status: "connected" }] };
    expect(withZerosMcp(reported, undefined, undefined)).toBe(reported);
  });

  it("finds a gateway row's server only while the gateway still fronts it", () => {
    const gateway = view(statuses);
    expect(gatewayRowServer(gateway, gatewayRowId("Figma"))).toBe("Figma");
    expect(gatewayRowServer(gateway, gatewayRowId("Notion"))).toBeNull();
    expect(gatewayRowServer(gateway, "Figma")).toBeNull();
    expect(gatewayRowServer(undefined, gatewayRowId("Figma"))).toBeNull();
  });
});
