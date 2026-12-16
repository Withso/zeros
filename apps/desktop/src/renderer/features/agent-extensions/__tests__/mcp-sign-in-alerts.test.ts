import { describe, expect, it } from "vitest";
import type { CloudMcpExtension } from "../mcp-cloud-api";
import { mcpSignInAlerts, readMcpSignInMemory } from "../mcp-sign-in-alerts";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const server = (n: number, status: "connected" | "needs-auth", extra: Partial<CloudMcpExtension> = {}): CloudMcpExtension => ({
  id: id(n), kind: "mcp", owner: "organization", repository: null, revision: 1, canEdit: false, updatedAt: "2026-12-15T00:00:00Z",
  config: { name: `Server ${n}`, auth: "oauth", transport: "http", url: "https://mcp.example.test" },
  secrets: { env: [], headers: [], oauthClientSecret: false }, oauth: { status }, ...extra,
});
const empty = readMcpSignInMemory(null);

describe("MCP sign-in alerts", () => {
  it("announces a server once when the sign-in it had expires, and again after a reconnect", () => {
    let state = mcpSignInAlerts([server(1, "connected")], empty);
    expect(state.alerts).toEqual([]);
    state = mcpSignInAlerts([server(1, "needs-auth")], state.memory);
    expect(state.alerts).toEqual([{ id: id(1), name: "Server 1" }]);
    expect(mcpSignInAlerts([server(1, "needs-auth")], state.memory).alerts).toEqual([]);
    state = mcpSignInAlerts([server(1, "connected")], state.memory);
    expect(mcpSignInAlerts([server(1, "needs-auth")], state.memory).alerts).toHaveLength(1);
  });

  it("stays quiet for servers the person never connected, turned off, or that are off", () => {
    const seen = mcpSignInAlerts([server(1, "connected"), server(2, "connected"), server(3, "connected")], empty).memory;
    const { alerts } = mcpSignInAlerts([
      server(1, "needs-auth", { use: false }),
      server(2, "needs-auth", { config: { name: "Server 2", auth: "oauth", enabled: false } }),
      server(3, "needs-auth", { config: { name: "Server 3", auth: "header" } }),
      server(4, "needs-auth"),
    ], seen);
    expect(alerts).toEqual([]);
  });

  it("forgets removed servers and reads damaged memory as empty", () => {
    const seen = mcpSignInAlerts([server(1, "connected"), server(2, "connected")], empty).memory;
    expect(mcpSignInAlerts([server(2, "connected")], seen).memory).toEqual({ connected: [id(2)], notified: [] });
    expect(readMcpSignInMemory({ connected: "x", notified: [1, id(1)] })).toEqual({ connected: [], notified: [id(1)] });
  });
});
