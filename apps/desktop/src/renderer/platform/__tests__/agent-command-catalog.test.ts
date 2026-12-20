import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../runtime", () => ({ isNativeRuntime: () => true, isElectron: () => true, runtimeName: () => "electron", nativeInvoke: mocks.invoke, nativeListen: vi.fn() }));
vi.mock("../bridge/active-bridge", () => ({ getActiveBridge: () => null }));
vi.mock("../bridge/workspace-bridge", () => ({ workspaceOp: vi.fn() }));
vi.mock("../../state/cloud-workspace-catalog", () => ({ canBackgroundSyncCloudWorkspace: () => true }));

import { listAgentCommands } from "../app";
import { agentCommandCatalog, agentCommandCatalogKey, fetchAgentCommandCatalog, loadAgentCommandCatalog } from "../agent-command-catalog";

const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const hello = { name: "hello", description: "Say hello", kind: "command" as const };
beforeEach(() => { vi.clearAllMocks(); agentCommandCatalog.clear(); mocks.invoke.mockResolvedValue([hello]); });

it("reads a chosen Local repository's commands for the selected agent", async () => {
  await expect(loadAgentCommandCatalog("/repo", "claude")).resolves.toEqual([hello]);
  expect(mocks.invoke).toHaveBeenCalledWith("agent_commands_list", { cwd: "/repo", agentId: "claude" });
  await loadAgentCommandCatalog("/repo", "claude");
  await loadAgentCommandCatalog("/repo", "codex");
  expect(mocks.invoke).toHaveBeenCalledTimes(2);
});

it.each([
  [null, "claude"],
  ["/repo", null],
  [cloud, "claude"],
])("lists built-ins only without a chosen Local repository and agent (%s, %s)", async (cwd, agentId) => {
  expect(agentCommandCatalogKey(cwd, agentId)).toBeNull();
  await expect(loadAgentCommandCatalog(cwd, agentId)).resolves.toEqual([]);
  await expect(listAgentCommands(cloud, "claude")).resolves.toEqual([]);
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("keeps the last confirmed list when a refresh fails or returns a malformed catalog", async () => {
  const key = agentCommandCatalogKey("/repo", "claude")!;
  const confirmed = await loadAgentCommandCatalog("/repo", "claude");
  mocks.invoke.mockResolvedValueOnce([{ name: 1 }]);
  await expect(agentCommandCatalog.load(key, () => fetchAgentCommandCatalog(key), { force: true })).rejects.toThrow(/command catalog/);
  mocks.invoke.mockRejectedValueOnce(new Error("unavailable"));
  await expect(agentCommandCatalog.load(key, () => fetchAgentCommandCatalog(key), { force: true })).rejects.toThrow("unavailable");
  expect(agentCommandCatalog.getSnapshot(key).data).toBe(confirmed);
  mocks.invoke.mockResolvedValueOnce([{ ...hello }]);
  await agentCommandCatalog.load(key, () => fetchAgentCommandCatalog(key), { force: true });
  expect(agentCommandCatalog.getSnapshot(key).data).toBe(confirmed);
});
