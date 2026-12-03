import { describe, expect, it, vi } from "vitest";

describe("workspace PR ref versions never go backwards", () => {
  it("keeps an acknowledged ref version when the workspace's PR presentation is cleared", async () => {
    vi.resetModules();
    const { invalidateWorkspacePrRefs, workspacePrRefVersion } = await import("../pr-ref-version");
    const { forgetPrCachesForWorkspace } = await import("../pr-cache-forget");
    invalidateWorkspacePrRefs(["cloud://org/ws"]);
    const acknowledged = workspacePrRefVersion("cloud://org/ws");
    expect(acknowledged).toBeGreaterThan(0);
    forgetPrCachesForWorkspace("cloud://org/ws");
    expect(workspacePrRefVersion("cloud://org/ws")).toBe(acknowledged);
  });

  it("raises the floor when an entry is evicted instead of dropping it to an older value", async () => {
    vi.resetModules();
    const { invalidateWorkspacePrRefs, workspacePrRefVersion } = await import("../pr-ref-version");
    invalidateWorkspacePrRefs(["first"]);
    const first = workspacePrRefVersion("first");
    for (let i = 0; i < 200; i++) invalidateWorkspacePrRefs([`other-${i}`]);
    expect(workspacePrRefVersion("first")).toBeGreaterThanOrEqual(first);
  });
});
