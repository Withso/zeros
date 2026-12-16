import { describe, expect, it } from "vitest";
import { sessionToolsInventorySnapshotSchema } from "@zeros/protocol/agent-extensions";
import { mcpInventory, mcpRowIdentity, withCloudMcp } from "./session-inventory";

const serverId = "33333333-3333-4333-8333-333333333333";
const key = "Docs_33333333333343338333333333333333";

describe("cloud MCP session inventory", () => {
  it("keeps the strict top-level list for older clients", () => {
    const snapshot = mcpInventory([{ id: "a", name: "a", status: "deferred" }, { id: "b", name: "b", status: "unverified", source: "local" }], "ready");
    expect(sessionToolsInventorySnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(snapshot.entries).toEqual([{ id: "a", name: "a", status: "connecting" }, { id: "b", name: "b", status: "error" }]);
    expect(snapshot.groups![0]!.entries.map(entry => entry.status)).toEqual(["deferred", "unverified"]);
  });

  it("keeps tool counts on grouped rows only", () => {
    const snapshot = mcpInventory([{ id: "a", name: "a", status: "connected", toolCount: 3 }], "ready");
    expect(sessionToolsInventorySnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(snapshot.entries).toEqual([{ id: "a", name: "a", status: "connected" }]);
    expect(snapshot.groups![0]!.entries[0]!.toolCount).toBe(3);
  });

  it("bounds long native names without merging rows", () => {
    const long = "x".repeat(600);
    expect(mcpRowIdentity(long)).toMatchObject({ id: expect.stringMatching(/^mcp:[a-f0-9]{64}$/), name: "x".repeat(512) });
    expect(mcpRowIdentity("short")).toEqual({ id: "short", name: "short" });
  });

  it("names gateway servers, hides product tools and confirms only unverified rows", () => {
    const native = mcpInventory([{ id: key, name: key, status: "unverified" }, { id: "zeros_workspace", name: "zeros_workspace", status: "unverified" },
      { id: "repo", name: "repo", status: "connected" }], "ready");
    const result = withCloudMcp(native, [{ key, name: "Docs", connection: "connected" }], new Set(["zeros_workspace"]));
    expect(result.groups![0]!.entries).toEqual([
      { id: key, name: "Docs", status: "connected", detail: "The agent connected to this server in this chat." },
      { id: "repo", name: "repo", status: "connected" },
    ]);
    const failed = withCloudMcp(mcpInventory([{ id: key, name: key, status: "error", detail: "Claude could not connect to this server." }], "ready"),
      [{ key, name: "Docs", connection: "connected" }], new Set());
    expect(failed.groups![0]!.entries[0]).toMatchObject({ name: "Docs", status: "error", detail: "Claude could not connect to this server." });
  });

  it("shows the gateway's failure and lists servers a provider has not started yet", () => {
    const servers = [{ key, name: "Docs", connection: { source: "mcp" as const, serverId, reason: "sign-in-required" as const } },
      { key: "Later_44444444444444444444444444444444", name: "Later" }];
    const result = withCloudMcp(mcpInventory([], "partial", "Claude reports its MCP servers after the next message starts."), servers, new Set());
    expect(result).toMatchObject({ state: "partial", entries: [{ name: "Docs", status: "needs-auth" }, { name: "Later", status: "connecting" }] });
    expect(result.groups![0]!.entries).toEqual([
      { id: key, name: "Docs", status: "needs-auth", detail: "This MCP server requires sign-in. Connect the server to continue." },
      { id: "Later_44444444444444444444444444444444", name: "Later", status: "deferred" },
    ]);
    expect(sessionToolsInventorySnapshotSchema.parse(result)).toEqual(result);
  });
});
