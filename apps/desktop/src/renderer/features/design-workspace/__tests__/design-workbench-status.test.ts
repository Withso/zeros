import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";
import { DesignWorkbenchSurface } from "../design-workbench-surface";

const mocks = vi.hoisted(() => ({
  target: {
    data: undefined as unknown,
    loading: false,
    refreshing: false,
    error: null as Error | null,
    refresh: vi.fn(),
  },
  checkout: {
    data: undefined as unknown,
    loading: false,
    refreshing: false,
    error: null as Error | null,
    refresh: vi.fn(),
  },
  source: vi.fn(),
  localMain: false,
  engine: "unavailable" as string,
  connect: vi.fn(async () => {}),
}));
vi.mock("../../../platform/bridge/direct-design-engine", () => ({
  cloudDesignEngineState: () => mocks.engine,
  connectCloudDesignEngine: mocks.connect,
  subscribeCloudDesignEngine: () => () => {},
}));
vi.mock("../../../platform/bridge/direct-design", () => ({
  cloudDesignTarget: (folder: string) => ({ key: `owner:${folder}`, repositories: ["org/app"] }),
}));
vi.mock("../design-preview-workspace", () => ({
  DesignPreviewWorkspace: () => createElement("div", null, "Cloud preview"),
}));
vi.mock("../../../state/design-directory-target", async (original) => ({
  ...(await original<
    typeof import("../../../state/design-directory-target")
  >()),
  useDesignDirectoryTarget: () => mocks.target,
}));
vi.mock("../design-checkout-state", () => ({
  useDesignCheckoutStatus: () => mocks.checkout,
  DesignCheckoutPause: () => null,
}));
vi.mock("../../../state/local-main-workspace", () => ({
  isLocalMainWorkspace: () => mocks.localMain,
}));
vi.mock("../../../state/use-projects", () => ({
  useProjectForFolder: () => ({ id: "repo", isGitRepository: true }),
}));
vi.mock("../../settings/internal-features", () => ({ useInternalFeatureActive: () => false }));
vi.mock("../design-workspace", () => ({
  DesignWorkspaceColumn: () => createElement("div", null, "Confirmed canvas"),
}));
vi.mock("../../../shell/workbench/tab-status", async (original) => ({
  ...(await original<typeof import("../../../shell/workbench/tab-status")>()),
  useWorkbenchStatusSource: mocks.source,
}));
const markup = () =>
  renderToStaticMarkup(
    createElement(DesignWorkbenchSurface, {
      workspace: { id: "status-workspace", path: "/repo" } as Workspace,
      folder: "/repo",
      active: true,
    }),
  );

describe("Design workbench status", () => {
  beforeEach(() => {
    mocks.target.data = undefined;
    mocks.target.error = null;
    mocks.checkout.data = undefined;
    mocks.checkout.error = null;
    mocks.localMain = false;
    mocks.source.mockReset();
  });
  it("never claims configuration is missing before the first lookup", () => {
    const html = markup();
    expect(html).toContain("Checking Design directory…");
    expect(html).not.toContain("No Design directory available.");
    expect(html).not.toContain("Design settings");
  });
  it("publishes a lookup failure and keeps the centre neutral without actions", () => {
    mocks.target.error = new Error("Request timeout: engine disconnected");
    const html = markup();
    expect(mocks.source).toHaveBeenCalledWith(
      expect.objectContaining({ error: mocks.target.error, primary: true }),
      "ws:status-workspace",
    );
    expect(html).toContain("Retry to load Design.");
    expect(html).not.toContain("engine disconnected");
    expect(html).not.toContain("text-red");
    expect(html).not.toContain("<button");
  });
  it("keeps a confirmed canvas while its exact target revalidates unsuccessfully", () => {
    mocks.target.data = { directory: "design", exists: true };
    mocks.checkout.data = { conflicts: [], paused: false, operation: null };
    mocks.checkout.error = new Error("read failed");
    expect(markup()).toContain("Confirmed canvas");
    expect(mocks.source).toHaveBeenCalledWith(
      expect.objectContaining({
        hasContent: true,
        error: mocks.checkout.error,
      }),
      "ws:status-workspace",
    );
  });
  it("offers Create only after a confirmed missing directory", () => {
    mocks.target.data = { directory: "design", exists: false };
    expect(markup()).toContain("Create design directory");
  });
  it("retains the confirmed Design start surface during a connection gap", () => {
    mocks.target.data = { directory: "design", exists: false };
    mocks.checkout.data = { conflicts: [], paused: false, operation: null };
    mocks.target.error = new Error("engine disconnected");
    expect(markup()).toContain("Create design directory");
    expect(mocks.source).toHaveBeenCalledWith(
      expect.objectContaining({ hasContent: true }),
      "ws:status-workspace",
    );
  });
  it("retains a confirmed unknown directory during failed revalidation without a retired settings action", () => {
    mocks.target.data = null;
    mocks.checkout.data = { conflicts: [], paused: false, operation: null };
    mocks.target.error = new Error("engine disconnected");
    expect(markup()).toContain("No Design directory available.");
    expect(markup()).not.toContain("Design settings");
  });
  it("keeps the Local main workspace guidance without a retired settings action", () => {
    mocks.localMain = true;
    expect(markup()).toContain("Open a workspace to edit Design.");
    expect(markup()).not.toContain("Design settings");
  });
});

it("never starts an editor lookup for Cloud without the current preview key", () => {
  const path = "cloud://4e9321a6-0f77-4c61-8a47-adcba781f634/ab0a21ca-f72f-4ec8-9065-39577c029f44";
  mocks.source.mockClear();
  const html = renderToStaticMarkup(createElement(DesignWorkbenchSurface, {
    workspace: { id: path, path } as Workspace, folder: path, active: true,
  }));
  expect(html).toBe("");
  expect(mocks.source).not.toHaveBeenCalled();
});

describe("Cloud Design on the VM's own Design engine", () => {
  const path = "cloud://4e9321a6-0f77-4c61-8a47-adcba781f634/ab0a21ca-f72f-4ec8-9065-39577c029f44";
  const cloud = () => renderToStaticMarkup(createElement(DesignWorkbenchSurface, {
    workspace: { id: path, path } as Workspace, folder: path, active: true, cloudPreviewKey: `owner:${path}`,
  }));
  beforeEach(() => {
    mocks.checkout.data = { conflicts: [] };
    mocks.target.data = { directory: "Design", exists: true };
    mocks.localMain = false;
    mocks.source.mockReset();
    mocks.connect.mockClear();
  });

  it("mounts the same Design editor as Local once the VM serves the engine", () => {
    mocks.engine = "ready";
    expect(cloud()).toContain("Confirmed canvas");
  });

  it("waits quietly while the Design socket opens, then offers Retry if it does not", () => {
    mocks.engine = "connecting";
    expect(cloud()).toContain("Connecting to Design");
    expect(cloud()).not.toContain("Confirmed canvas");
    mocks.engine = "failed";
    expect(cloud()).not.toContain("Connecting to Design");
    expect(mocks.source).toHaveBeenLastCalledWith(expect.objectContaining({ error: expect.any(Error), pending: false }), `design-engine:${path}`);
  });

  it("keeps the earlier Cloud preview for a VM without the engine", () => {
    mocks.engine = "unavailable";
    expect(cloud()).toContain("Cloud preview");
    expect(cloud()).not.toContain("Confirmed canvas");
  });
});
