import { describe, expect, it, vi } from "vitest";
import { AgentGateway } from "../gateway";
import type { AgentAdapter } from "../types";
import type { AgentSessionToolRegistry } from "../session-tools";
import type { SessionToolsInventorySnapshot } from "@zeros/protocol/agent-extensions";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";

function fixture() {
  const gateway = new AgentGateway({
    projectRoot: "/fixture",
    executionBoundary: testExecutionBoundary(),
    events: {
      onSessionUpdate() {},
      onPermissionRequest() {},
      onQuestionRequest() {},
      onAgentStderr() {},
      onAgentExit() {},
    },
  });
  const list = vi.fn().mockResolvedValue({ state: "ready", entries: [] });
  const authenticate = vi
    .fn()
    .mockResolvedValue({ authorizationUrl: "https://auth.example/" });
  const internal = gateway as unknown as {
    adapters: Map<string, AgentAdapter>;
    executionToAgent: Map<string, string>;
    executionToCwd: Map<string, string>;
  };
  internal.adapters.set("codex", {
    agentId: "codex",
    capabilityPorts: { sessionTools: { list, authenticate } },
    dispose: async () => {},
  } as unknown as AgentAdapter);
  internal.executionToAgent.set("session-a", "codex");
  internal.executionToCwd.set("session-a", "/fixture/a");
  return { gateway, internal, list, authenticate };
}

describe("session tools authority", () => {
  it("keys grouped inventory to the admitted execution and validates the response", async () => {
    const f = fixture();
    const inventory = vi.fn().mockResolvedValue({ state: "ready", entries: [], groups: [{ kind: "apps", state: "ready", entries: [] }] });
    f.internal.adapters.get("codex")!.capabilityPorts!.sessionTools!.inventory = inventory;
    try {
      await expect(f.gateway.readSessionToolInventory("codex", "session-a", "/fixture/b")).rejects.toThrow();
      expect(inventory).not.toHaveBeenCalled();
      const result = await f.gateway.readSessionToolInventory("codex", "session-a", "/fixture/a");
      expect(result.groups?.[0].kind).toBe("apps");
      inventory.mockResolvedValue({ state: "ready", entries: [], groups: [{ kind: "apps", state: "ready", entries: [], token: "SECRET" }] });
      await expect(f.gateway.readSessionToolInventory("codex", "session-a", "/fixture/a")).rejects.toThrow("Could not read");
    } finally { await f.gateway.dispose(); }
  });

  it("labels the chat's servers that run under a generated name (D21, D49)", async () => {
    const f = fixture();
    f.internal.adapters.get("codex")!.capabilityPorts!.sessionTools!.inventory = vi.fn().mockResolvedValue({ state: "ready", entries: [],
      groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "a", name: "Linear-acme", status: "connected" },
        { id: "b", name: "linear_this_computer", status: "connected" },
        { id: "c", name: "GitHub", status: "connected" },
      ] }] });
    (f.gateway as unknown as { executionMcpLabels: Map<string, ReadonlyMap<string, string>> }).executionMcpLabels
      .set("session-a", new Map([["Linear-acme", "Linear · Acme"], ["linear-this-computer", "linear · This computer"]]));
    try {
      const result = await f.gateway.readSessionToolInventory("codex", "session-a", "/fixture/a");
      expect(result.groups![0]!.entries.map((entry) => [entry.name, entry.label])).toEqual([
        ["Linear-acme", "Linear · Acme"], ["linear_this_computer", "linear · This computer"], ["GitHub", undefined]]);
    } finally { await f.gateway.dispose(); }
  });

  it("names a chat's servers for its notices as its Tools list does (B9)", async () => {
    const f = fixture();
    const internal = f.gateway as unknown as {
      executionMcpLabels: Map<string, ReadonlyMap<string, string>>;
      executionMcpNoticeNames: Map<string, { renamed?: ReadonlyMap<string, string>; ids?: ReadonlyMap<string, string> }>;
    };
    try {
      expect(f.gateway.mcpNoticeNames("session-a")).toBeUndefined();
      internal.executionMcpLabels.set("session-a", new Map([["Linear-acme", "Linear · Acme"], ["Linear-this-computer", "Linear · This computer"]]));
      internal.executionMcpNoticeNames.set("session-a", { renamed: new Map([["Linear", "Linear-this-computer"]]), ids: new Map([["Linear-acme", "srv_linear"], ["Acme Wiki", "srv_wiki"]]) });
      const names = f.gateway.mcpNoticeNames("session-a")!;
      expect(names("Linear-acme")).toEqual({ label: "Linear · Acme", serverId: "srv_linear" });
      expect(names("Linear-this-computer")).toEqual({ label: "Linear · This computer", localName: "Linear" });
      // By the gateway's key for the name the server runs under.
      expect(names("Acme_Wiki")).toEqual({ serverId: "srv_wiki" });
      expect(names("Figma")).toBeUndefined();
    } finally { await f.gateway.dispose(); }
  });

  it("labels only the server it names when another server's name differs by punctuation", async () => {
    const f = fixture();
    f.internal.adapters.get("codex")!.capabilityPorts!.sessionTools!.inventory = vi.fn().mockResolvedValue({ state: "ready", entries: [],
      groups: [{ kind: "mcp", state: "ready", entries: [
        { id: "a", name: "Linear-acme", status: "connected" },
        { id: "b", name: "Linear_acme", status: "connected" },
        { id: "c", name: "linear-this-computer", status: "connected" },
        { id: "d", name: "linear_this_computer", status: "connected" },
      ] }] });
    (f.gateway as unknown as { executionMcpLabels: Map<string, ReadonlyMap<string, string>> }).executionMcpLabels
      .set("session-a", new Map([["Linear-acme", "Linear · Acme"], ["linear-this-computer", "linear · This computer"]]));
    try {
      const result = await f.gateway.readSessionToolInventory("codex", "session-a", "/fixture/a");
      expect(result.groups![0]!.entries.map((entry) => [entry.name, entry.label])).toEqual([
        ["Linear-acme", "Linear · Acme"], ["Linear_acme", undefined],
        ["linear-this-computer", "linear · This computer"], ["linear_this_computer", undefined]]);
    } finally { await f.gateway.dispose(); }
  });

  it("keeps a labeled server that could not start from lending its label to another server", async () => {
    const f = fixture();
    f.internal.adapters.get("codex")!.capabilityPorts!.sessionTools!.inventory = vi.fn().mockResolvedValue({ state: "ready", entries: [],
      groups: [{ kind: "mcp", state: "ready", entries: [{ id: "d", name: "linear_this_computer", status: "connected" }] }] });
    const internal = f.gateway as unknown as {
      executionMcpLabels: Map<string, ReadonlyMap<string, string>>;
      executionUnavailableMcp: Map<string, { name: string; detail: string }[]>;
    };
    internal.executionMcpLabels.set("session-a", new Map([["linear-this-computer", "linear · This computer"]]));
    internal.executionUnavailableMcp.set("session-a", [{ name: "linear-this-computer", detail: "Its working directory is missing." }]);
    try {
      const result = await f.gateway.readSessionToolInventory("codex", "session-a", "/fixture/a");
      expect(result.groups![0]!.entries.map((entry) => [entry.name, entry.status, entry.label])).toEqual([
        ["linear_this_computer", "connected", undefined], ["linear-this-computer", "error", "linear · This computer"]]);
    } finally { await f.gateway.dispose(); }
  });

  it("lists the servers Used in leaves out of the repository after those that run, once each (U6)", async () => {
    const f = fixture();
    f.internal.adapters.get("codex")!.capabilityPorts!.sessionTools!.inventory = vi.fn().mockResolvedValue({ state: "ready", entries: [],
      groups: [{ kind: "mcp", state: "ready", entries: [{ id: "a", name: "Linear", status: "connected" }] }] });
    const internal = f.gateway as unknown as { executionMcpOffHere: Map<string, readonly string[]> };
    internal.executionMcpOffHere.set("session-a", ["Notion", "linear", "notion"]);
    try {
      const result = await f.gateway.readSessionToolInventory("codex", "session-a", "/fixture/a");
      expect(result.groups![0]!.entries.map((entry) => [entry.name, entry.status])).toEqual([["Linear", "connected"], ["Notion", "excluded"]]);
      expect(result.groups![0]!.entries[1]!.id).toMatch(/^excluded:[0-9a-f]{64}$/);
    } finally { await f.gateway.dispose(); }
  });

  it("rejects a grouped snapshot arriving after the session ends", async () => {
    const f = fixture();
    let finish!: (value: SessionToolsInventorySnapshot) => void;
    f.internal.adapters.get("codex")!.capabilityPorts!.sessionTools!.inventory = () => new Promise((resolve) => { finish = resolve; });
    try {
      const pending = f.gateway.readSessionToolInventory("codex", "session-a", "/fixture/a");
      f.internal.executionToAgent.delete("session-a");
      finish({ state: "ready", entries: [], groups: [] });
      await expect(pending).rejects.toThrow("Could not read");
    } finally { await f.gateway.dispose(); }
  });
  it("requires the exact admitted provider, execution and workspace", async () => {
    const f = fixture();
    try {
      await expect(
        f.gateway.readSessionTools("claude", "session-a", "/fixture/a"),
      ).rejects.toThrow("no longer available");
      await expect(
        f.gateway.readSessionTools("codex", "unknown", "/fixture/a"),
      ).rejects.toThrow("no longer available");
      await expect(
        f.gateway.authenticateSessionTool(
          "codex",
          "session-a",
          "/fixture/b",
          "tool",
        ),
      ).rejects.toThrow("no longer available");
      expect(f.list).not.toHaveBeenCalled();
      expect(f.authenticate).not.toHaveBeenCalled();
      await expect(
        f.gateway.readSessionTools("codex", "session-a", "/fixture/a"),
      ).resolves.toEqual({ state: "ready", entries: [] });
    } finally {
      await f.gateway.dispose();
    }
  });
  it("rejects late status/auth results after a session ends and scrubs provider errors", async () => {
    const f = fixture();
    try {
      let finish!: (value: unknown) => void;
      f.list.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const read = f.gateway.readSessionTools(
        "codex",
        "session-a",
        "/fixture/a",
      );
      f.internal.executionToAgent.delete("session-a");
      finish({ state: "ready", entries: [] });
      await expect(read).rejects.toThrow("Could not read");
      f.internal.executionToAgent.set("session-a", "codex");
      f.authenticate.mockRejectedValue(new Error("SECRET"));
      await expect(
        f.gateway.authenticateSessionTool(
          "codex",
          "session-a",
          "/fixture/a",
          "tool",
        ),
      ).rejects.toThrow("Could not start tool authentication");
    } finally {
      await f.gateway.dispose();
    }
  });

  it("shows an engine-hosted server as connected once the chat's agent listed its tools", async () => {
    let listed: string[] = [];
    const gateway = new AgentGateway({
      projectRoot: "/fixture",
      executionBoundary: testExecutionBoundary(),
      events: {
        onSessionUpdate() {},
        onPermissionRequest() {},
        onQuestionRequest() {},
        onAgentStderr() {},
        onAgentExit() {},
      },
      sessionToolFactory: async () => ({
        env: {},
        mcpServers: [],
        listedMcpServers: () => listed,
        revoke() {},
        dispose: async () => {},
      }),
    });
    const internal = gateway as unknown as {
      adapters: Map<string, AgentAdapter>;
      executionToAgent: Map<string, string>;
      executionToCwd: Map<string, string>;
      sessionTools: AgentSessionToolRegistry;
    };
    const unknown = (name: string) => ({ id: name, name, status: "unverified" as const, detail: "Cursor does not report whether this server connected." });
    // The flat list has no "unverified"; Cursor reports those rows as errors.
    const unknownFlat = (name: string) => ({ id: name, name, status: "error" as const, detail: "Cursor cannot verify this connection through its SDK." });
    const inventory = vi.fn().mockResolvedValue({
      state: "unsupported",
      entries: [
        unknownFlat("design-draft"),
        unknownFlat("zeros_browser"),
        { id: "zeros_device", name: "zeros_device", status: "error", detail: "The provider reported a failure." },
      ],
      groups: [{ kind: "mcp", state: "partial", entries: [
        unknown("design-draft"),
        unknown("zeros_browser"),
        { id: "zeros_device", name: "zeros_device", status: "error", detail: "The provider reported a failure." },
        { ...unknown("zeros_computer"), id: "local-zeros_computer", source: "local" },
      ] }],
    });
    internal.adapters.set("cursor", {
      agentId: "cursor",
      capabilityPorts: { sessionTools: { list: vi.fn(), inventory } },
      dispose: async () => {},
    } as unknown as AgentAdapter);
    internal.executionToAgent.set("session-a", "cursor");
    internal.executionToCwd.set("session-a", "/fixture/a");
    const rows = async () => {
      const snapshot = await gateway.readSessionToolInventory("cursor", "session-a", "/fixture/a");
      return {
        grouped: snapshot.groups?.[0]?.entries.map((entry) => [entry.name, entry.status]),
        flat: snapshot.entries.map((entry) => [entry.name, entry.status]),
      };
    };
    try {
      await internal.sessionTools.admit({ agentId: "cursor", executionId: "session-a", cwd: "/fixture/a" }, [], {});
      expect(await rows()).toEqual({
        grouped: [
          ["design-draft", "unverified"],
          ["zeros_browser", "unverified"],
          ["zeros_device", "error"],
          ["zeros_computer", "unverified"],
        ],
        flat: [
          ["design-draft", "error"],
          ["zeros_browser", "error"],
          ["zeros_device", "error"],
        ],
      });
      // A provider-reported status wins, and a provider's own settings row is
      // not the engine-hosted server.
      listed = ["design-draft", "zeros_device", "zeros_computer"];
      expect(await rows()).toEqual({
        grouped: [
          ["design-draft", "connected"],
          ["zeros_browser", "unverified"],
          ["zeros_device", "error"],
          ["zeros_computer", "unverified"],
        ],
        flat: [
          ["design-draft", "connected"],
          ["zeros_browser", "error"],
          ["zeros_device", "error"],
        ],
      });
    } finally {
      await gateway.dispose();
    }
  });
});
