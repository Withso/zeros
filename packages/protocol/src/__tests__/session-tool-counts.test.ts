import { describe, expect, it } from "vitest";
import {
  countedSessionToolInventory,
  labeledSessionToolInventory,
  legacySessionToolInventory,
  scopedSessionToolInventory,
  sessionToolsInventorySnapshotSchema,
  withExcludedMcpServers,
  type SessionToolsInventorySnapshot,
} from "../agent-extensions";
import { legacyCodexConnections, readCodexConnections } from "../codex-mcp-inventory";

const counted: SessionToolsInventorySnapshot = {
  state: "ready",
  entries: [{ id: "linear", name: "Linear", status: "connected" }],
  groups: [{ kind: "mcp", state: "ready", entries: [{ id: "linear", name: "Linear", status: "connected", toolCount: 12, environmentId: "env" }] }],
};

describe("MCP tool counts", () => {
  it("are sent only to the counted inventory", () => {
    expect(sessionToolsInventorySnapshotSchema.parse(counted)).toEqual(counted);
    expect(scopedSessionToolInventory(counted).groups![0]!.entries).toEqual([{ id: "linear", name: "Linear", status: "connected", environmentId: "env" }]);
    expect(legacySessionToolInventory(counted).groups![0]!.entries).toEqual([{ id: "linear", name: "Linear", status: "connected" }]);
  });

  it("send display labels only to the labeled inventory", () => {
    const labeled: SessionToolsInventorySnapshot = { ...counted, groups: [{ kind: "mcp", state: "ready",
      entries: [{ id: "linear-acme", name: "linear-acme", status: "connected", toolCount: 12, label: "Linear · Acme" }] }] };
    expect(sessionToolsInventorySnapshotSchema.parse(labeled)).toEqual(labeled);
    expect(countedSessionToolInventory(labeled).groups![0]!.entries).toEqual([{ id: "linear-acme", name: "linear-acme", status: "connected", toolCount: 12 }]);
    for (const older of [scopedSessionToolInventory(labeled), legacySessionToolInventory(labeled)])
      expect(older.groups![0]!.entries.some((entry) => "label" in entry)).toBe(false);
  });

  it("send servers off for this repository only to the repository inventory (U6)", () => {
    const id = (name: string) => `excluded:${name}`;
    const full = withExcludedMcpServers(counted, ["Notion", "linear", "Notion"], id);
    // A server the chat runs under that name gets no row; each name is listed once.
    expect(full.groups![0]!.entries).toEqual([...counted.groups![0]!.entries, { id: "excluded:Notion", name: "Notion", status: "excluded" }]);
    expect(sessionToolsInventorySnapshotSchema.parse(full)).toEqual(full);
    for (const older of [labeledSessionToolInventory(full), countedSessionToolInventory(full), scopedSessionToolInventory(full), legacySessionToolInventory(full)])
      expect(older.groups![0]!.entries.map((entry) => entry.status)).toEqual(["connected"]);
    expect(withExcludedMcpServers(counted, [], id)).toBe(counted);
    // An agent that reports no groups gets an MCP group for the rows.
    const flat: SessionToolsInventorySnapshot = { state: "ready", entries: [{ id: "a", name: "A", status: "connected" }] };
    expect(withExcludedMcpServers(flat, ["Notion"], id).groups).toEqual([{ kind: "mcp", state: "ready",
      entries: [{ id: "a", name: "A", status: "connected" }, { id: "excluded:Notion", name: "Notion", status: "excluded" }] }]);
  });

  it("count Codex tools only for a connected server with a catalog", async () => {
    const result = await readCodexConnections(async () => ({ data: [
      { name: "linear", runtimeStatus: "connected", toolsError: null, tools: { create_issue: {}, list_issues: {} } },
      { name: "expired", runtimeStatus: "authenticationRequired", tools: { stale: {} } },
      { name: "broken", runtimeStatus: "connected", toolsError: "boom", tools: {} },
      { name: "older", runtimeStatus: "connected", toolsError: null },
    ] }));
    expect(Object.fromEntries(result.entries.map((entry) => [entry.name, entry.toolCount]))).toEqual({
      linear: 2, expired: undefined, broken: undefined, older: undefined,
    });
    expect(legacyCodexConnections(result.entries).some((entry) => "toolCount" in entry)).toBe(false);
  });
});
