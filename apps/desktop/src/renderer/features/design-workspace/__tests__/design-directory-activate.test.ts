import { afterEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ id: "bridge" }));
const workspaceOp = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../../../platform/bridge/active-bridge", () => ({ getActiveBridge: () => bridge }));
vi.mock("../../../platform/bridge/workspace-bridge", () => ({ workspaceOp }));
vi.mock("../state/design-workspace-cache", () => ({
  invalidateDesignWorkspaceSnapshot: vi.fn(), waitForPendingDesignEdits: vi.fn(async () => {}),
}));
vi.mock("../../../shell/use-git-refresh-key", () => ({ triggerGitRefresh: vi.fn() }));

import { activateDesignDirectory } from "../design-directory-menu";

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

afterEach(() => { workspaceOp.mockClear(); });

describe("activating a Design directory from the directory menu", () => {
  it("keeps Local on its confirmed personal settings pointer", async () => {
    expect(await activateDesignDirectory({ id: "ws-local", path: "/tmp/checkout" }, "Second", "design_second")).toBe(true);
    expect(workspaceOp).toHaveBeenCalledExactlyOnceWith(bridge, "settings.write", {
      layer: "workspace-local", repoRoot: "/tmp/checkout",
      patch: { design: { directory_id: "design_second", directory: null } }, confirmDesignDirectoryChange: true,
    });
  });

  it.each([
    ["an ID", "design_second", { directoryId: "design_second" }],
    ["a folder", undefined, { directory: "Second" }],
  ])("sends a cloud checkout's switch by %s to its VM's Design engine", async (_label, directoryId, target) => {
    expect(await activateDesignDirectory({ id: CLOUD, path: CLOUD }, "Second", directoryId)).toBe(true);
    expect(workspaceOp).toHaveBeenCalledExactlyOnceWith(bridge, "design.directory.activate", { workspaceId: CLOUD, ...target });
  });
});
