import { describe, expect, it } from "vitest";
import {
  countedSessionToolInventory,
  legacySessionToolInventory,
  scopedSessionToolInventory,
  sessionToolsInventorySnapshotSchema,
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
