import { HandoverLine } from "../local-orchestration/handover-line";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../pty/node-pty-spawn", () => ({
  createNodePtyShell: vi.fn(),
  createTerminalMirror: vi.fn(),
  disposePtyHost: vi.fn(),
}));

vi.mock("../agents/adapters/cursor-sdk/host/host-client", () => ({
  disposeCursorHost: vi.fn(),
}));

vi.mock("../git/credential-broker", () => ({
  agentGitCredentialsMode: () => "zeros",
  closeGitCredentialBroker: vi.fn(async () => undefined),
  prepareGitCredentialShellEnvironment: vi.fn(),
  setAgentGitCredentials: vi.fn(),
  terminalGitCredentialEnvironment: vi.fn(),
  withoutAgentGitCredentialBroker: (env: Record<string, string>) => env,
}));

import { ZerosEngine } from "../zeros-engine";

afterEach(() => { vi.restoreAllMocks(); });

describe("ZerosEngine.stop", () => {
  it.each(["Local", "organization-local"])("attempts every cleanup stage before reporting containment failure (%s)", async () => {
    const calls: string[] = [];
    const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {});
    const probe = new AbortController();
    probe.signal.addEventListener("abort", () => calls.push("mcp-probe"));
    // Keep real lifecycle helpers while injecting only the owned services.
    const engine = Object.setPrototypeOf({
      running: true,
      pendingPermissionRequests: new Map(),
      bindingSweep: null,
      parentWatchTimer: null,
      agents: {
        revokeSessionTools: async () => {
          calls.push("product-tools");
        },
        dispose: async () => {
          calls.push("agents");
          throw new Error("agent boundary proof failed");
        },
      },
      workspace: { stopDesignPreviews: async () => { calls.push("design-previews"); } },
      vaultPersistTimer: null,
      scopedMcpGateways: {
        stop: async () => {
          calls.push("scoped-mcp");
          throw new Error("scoped mcp stop failed");
        },
      },
      mcpCallback: { stop: async () => calls.push("mcp-callback") },
      handoverLine: new HandoverLine(() => {}), mcpHost: { close: () => calls.push("mcp-host") },
      vaultConfirmation: { close: () => calls.push("vault-confirmation") },
      mcpServerRoutes: { stop: async () => calls.push("mcp-routes") },
      launchedMcp: { stop: async () => calls.push("launched-mcp") },
      organizationMcp: { reset: async () => calls.push("organization-mcp") },
      mcpProbes: new Map([["pending", probe]]),
      mcpGateway: {
        stop: async () => {
          calls.push("mcp");
          throw new Error("mcp stop failed");
        },
      },
      commands: { dispose: () => calls.push("commands") },
      pty: { killAll: () => calls.push("pty") },
      terminals: { clear: () => calls.push("terminals") },
      watcher: { stop: async () => calls.push("watcher") },
      settingsWatcher: { stop: () => calls.push("settings") },
      driveRuntime: { stop: async () => calls.push("drive") },
      gitWatcher: { stop: async () => calls.push("git-watcher") },
      transports: [{ stop: async () => calls.push("transport") }],
      removePortFile: () => calls.push("port-file"),
      clearBusy: () => calls.push("busy"),
    }, ZerosEngine.prototype);

    // An EOF and a signal can arrive together. Both callers must wait for
    // the same teardown, including its failure, before releasing a writer.
    const stop = () => ZerosEngine.prototype.stop.call(engine as unknown as ZerosEngine)
      .catch((caught: unknown) => caught);
    const [error, second] = await Promise.all([stop(), stop()]);
    expect(second).toBe(error);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(3);
    expect((error as AggregateError).errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: "agent boundary proof failed" }),
        expect.objectContaining({ message: "scoped mcp stop failed" }),
        expect.objectContaining({ message: "mcp stop failed" }),
      ]),
    );
    expect(calls).toEqual([
      "product-tools",
      "design-previews",
      "agents",
      "scoped-mcp",
      "mcp-callback",
      "mcp-host",
      "vault-confirmation",
      "mcp-routes",
      "launched-mcp",
      "organization-mcp",
      "mcp-probe",
      "mcp",
      "commands",
      "pty",
      "terminals",
      "watcher",
      "settings",
      "drive",
      "git-watcher",
      "transport",
      "port-file",
      "busy",
    ]);
    expect(engine.running).toBe(false);
    expect(engine.mcpGateway).toBeNull();
    expect(engine.settingsWatcher).toBeNull();
    expect(engine.gitWatcher).toBeNull();
    expect(probe.signal.aborted).toBe(true);
    expect(engine.mcpProbes.size).toBe(0);
    expect(diagnostics).not.toHaveBeenCalled();
  });
});
