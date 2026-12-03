// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceMarkdownImage } from "../renderers/workspace-markdown-image";

const fixture = vi.hoisted(() => ({
  read: vi.fn(),
  workspaceOp: vi.fn(),
  bridge: {},
  status: "connected",
}));
vi.mock("@/renderer/platform/files", () => ({ readWorkspaceFile: fixture.read }));
vi.mock("@/renderer/platform/workspace-file-scope", () => ({ workspaceFileAccessKey: (cwd: string) => cwd }));
vi.mock("@/renderer/platform/bridge/active-bridge", () => ({ getActiveBridge: () => fixture.bridge }));
vi.mock("@/renderer/platform/bridge/use-bridge", () => ({ useBridgeStatus: () => fixture.status }));
vi.mock("@/renderer/platform/bridge/workspace-bridge", () => ({ workspaceOp: fixture.workspaceOp }));
vi.mock("@/renderer/shell/workbench/file-pill-navigation", () => ({
  filePillPath: (_cwd: string, path: string) => path,
}));

const image = (base64: string) => ({ kind: "image", dataUrl: `data:image/png;base64,${base64}` });
const source = (base64: string) => `data:image/png;base64,${base64}#zeros-filename=sample.png`;

describe("workspace Markdown image snapshots", () => {
  let root: Root;
  let container: HTMLElement;
  const currentSource = () => container.querySelector("img")?.getAttribute("src");
  const mount = (cwd: string, key: string) => act(() => {
    root.render(h(WorkspaceMarkdownImage, { key, cwd, reference: "sample.png" }));
  });

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fixture.status = "connected";
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("seeds the exact key synchronously, shares fresh reads and keeps stale bytes visible during refresh", async () => {
    const cwd = "/local/alpha";
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    fixture.read.mockResolvedValueOnce(image("AA=="));
    await mount(cwd, "initial");
    expect(currentSource()).toBe(source("AA=="));
    const render = (cwd: string) => renderToStaticMarkup(h(WorkspaceMarkdownImage, { cwd, reference: "sample.png" }));
    expect(render(cwd)).toContain(source("AA=="));
    expect(render("/local/bravo")).not.toContain("src=");
    await mount(cwd, "fresh");
    expect(fixture.read).toHaveBeenCalledTimes(1);
    now.mockReturnValue(100_000);
    let finish!: (data: ReturnType<typeof image>) => void;
    fixture.read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await mount(cwd, "stale");
    expect(fixture.read).toHaveBeenCalledTimes(2);
    expect(currentSource()).toBe(source("AA=="));
    await act(() => finish(image("AQ==")));
    expect(currentSource()).toBe(source("AQ=="));
  });

  it("retries a failed Cloud read when the workspace reconnects only", async () => {
    const cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    fixture.status = "disconnected";
    fixture.workspaceOp.mockRejectedValueOnce(new Error("disconnected")).mockResolvedValueOnce(image("Ag=="));
    await mount(cwd, "cloud");
    expect(currentSource()).toBeNull();
    fixture.status = "connecting";
    await mount(cwd, "cloud");
    expect(fixture.workspaceOp).toHaveBeenCalledTimes(1);
    fixture.status = "connected";
    await mount(cwd, "cloud");
    expect(currentSource()).toBe(source("Ag=="));
    fixture.status = "disconnected";
    await mount(cwd, "cloud");
    fixture.status = "connected";
    await mount(cwd, "cloud");
    expect(fixture.workspaceOp).toHaveBeenCalledTimes(2);
    expect(fixture.workspaceOp).toHaveBeenLastCalledWith(fixture.bridge, "file.read", { workspaceId: cwd, path: "sample.png" }, 10_000, true);
  });
});
