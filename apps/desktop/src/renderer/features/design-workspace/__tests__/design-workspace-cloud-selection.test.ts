// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignWorkspaceSnapshotWire } from "../../../platform/git";

const platform = vi.hoisted(() => ({
  readSnapshot: vi.fn(),
  cloudTarget: vi.fn(),
}));

vi.mock("../../../platform/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/git")>()),
  designSnapshot: platform.readSnapshot,
  designSelectPage: vi.fn(async () => {}),
  designSetSelection: vi.fn(async () => {}),
  designSetScreenshot: vi.fn(async () => {}),
  designSetRuntimeAudit: vi.fn(async () => {}),
  designProvenance: vi.fn(),
}));
vi.mock("../../../platform/bridge/direct-design", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/bridge/direct-design")>()),
  cloudDesignTarget: platform.cloudTarget,
}));
vi.mock("../../../platform/bridge/design-frame-runtime", () => ({ designFrameRuntime: vi.fn() }));
vi.mock("../../../platform/bridge/active-bridge", () => ({
  getActiveBridge: () => null,
  onActiveBridgeConnected: () => () => {},
}));
vi.mock("../../../shell/use-git-refresh-key", () => ({ useGitRefreshKey: () => 0 }));
vi.mock("../state/design-workspace-preparation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/design-workspace-preparation")>()),
  readDesignNavigation: vi.fn(async () => null),
}));
vi.mock("../../../shared/ui/primitives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../shared/ui/primitives")>()),
  toast: { info: vi.fn(), error: vi.fn() },
}));
vi.mock("../../../shared/theme/use-theme-variant", () => ({ useAppThemeRevision: () => 0 }));
vi.mock("../../../state/pending-workspaces", () => ({ clearWorkspaceSettling: vi.fn() }));
vi.mock("../../../state/use-document-active", () => ({ useDocumentActive: (active: boolean) => active }));
vi.mock("../../../state/design-sync-intent", () => ({ takeDesignSyncAgentRequest: () => false }));
vi.mock("../design-agent-sync", () => ({ useAskDesignAgent: () => () => {} }));
vi.mock("../state/design-history-commands", () => ({ answerWaitingDesignHistory: vi.fn(), markDesignHistoryPortal: vi.fn() }));
vi.mock("../state/design-history-presentation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/design-history-presentation")>()),
  clearDesignHistoryPresentation: vi.fn(),
  useDesignHistoryPresentation: () => null,
  useDesignHistorySelection: () => null,
}));
vi.mock("../state/use-design-style-build-presence", () => ({ useDesignStyleBuildPresence: vi.fn() }));
vi.mock("../state/design-agent-drafts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/design-agent-drafts")>()),
  startDesignAgentDraftEvents: () => () => {},
}));
vi.mock("../state/use-design-lifecycle-feedback", () => ({ useDesignLifecycleFeedback: vi.fn() }));
vi.mock("../state/design-component-variants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/design-component-variants")>()),
  pruneDesignComponentVariantsFor: vi.fn(),
}));
vi.mock("../design-component-options-loader", () => ({ loadDesignComponentOptions: vi.fn(async () => {}) }));
vi.mock("../design-directory-pill", () => ({ DesignDirectoryPill: () => null }));
vi.mock("../design-frame-changes-panel", () => ({ DesignFrameChangesPanel: () => null }));
vi.mock("../design-frame-delete-dialog", () => ({ DesignFrameDeleteDialog: () => null }));
vi.mock("../design-inspector", () => ({ DesignInspector: () => null }));
vi.mock("../design-workspace-sidebar-panels", () => ({ DesignWorkspaceSidebarPanels: () => null }));
vi.mock("../design-floating-panel", async () => {
  const react = await import("react");
  return {
    DesignFloatingPanel: react.forwardRef<HTMLDivElement, { inspector: import("react").ReactNode }>(
      ({ inspector }, ref) => react.createElement("div", { ref }, inspector),
    ),
  };
});

const CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const LOCAL = "/repo";
const DIRECTORY_ID = "design_app";
const PAGE_ID = "home";
const CARD = "home/card.html";
const HERO = "home/hero.html";

function snapshot(folder: string): DesignWorkspaceSnapshotWire {
  const frame = (file: string, x: number) => ({
    file, pageId: PAGE_ID, frameId: file.slice(5, -5), title: file.slice(5, -5) === "card" ? "Card" : "Hero",
    kind: "frame" as const, width: 400, height: 300, x, y: 0, z: 0, nodeCount: 1, modifiedAt: 1,
    sourceVersion: file === CARD ? "a".repeat(24) : "b".repeat(24),
  });
  return {
    protocolCapability: null,
    directoryId: DIRECTORY_ID,
    directory: "app - Design",
    pages: [{ id: PAGE_ID, title: "Home", folder: PAGE_ID, frameFiles: [CARD, HERO], frameIds: ["card", "hero"] }],
    frames: [frame(CARD, 0), frame(HERO, 500)],
    tokens: [],
    tokenSourceVersion: "tokens",
    assets: [],
    // A VM checkout reports its cloud key here, as the worker does, so the canvas accepts its own read.
    lint: { workspacePath: folder, checkedFiles: [], violations: [], healedOids: 0 },
  } as unknown as DesignWorkspaceSnapshotWire;
}

let container: HTMLDivElement;
let root: Root;
let cleanup: Array<() => void> = [];

beforeEach(() => {
  cleanup = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.resetModules();
  window.localStorage.clear();
  platform.readSnapshot.mockReset().mockImplementation(async (folder: string) => snapshot(folder));
  platform.cloudTarget.mockReset().mockReturnValue({ key: "owner-key", repositories: ["org/app"] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  for (const run of cleanup) run();
  container.remove();
  window.localStorage.clear();
  vi.resetModules();
  vi.unstubAllGlobals();
});

async function mount(folder: string, placement: "local" | "cloud") {
  const cache = await import("../state/design-workspace-cache");
  const ui = await import("../state/design-workspace-ui");
  const visible = await import("../state/visible-design-canvas");
  cleanup.push(() => cache.resetDesignWorkspaceCacheForTests(), () => ui.resetDesignWorkspaceUiForTests());
  const { DesignWorkspaceColumn } = await import("../design-workspace");
  const workspace = { id: folder, path: folder, placement } as never;
  const render = (surfaceActive: boolean) => act(async () => {
    root.render(createElement(DesignWorkspaceColumn, { workspace, folder, surfaceActive }));
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
  await render(true);
  const select = (frame: string) => act(async () => {
    const state = ui.useDesignWorkspaceUiStore.getState();
    state.setActivePage(folder, PAGE_ID, DIRECTORY_ID);
    state.setSelection(folder, frame, null, undefined, { owner: ui.captureDesignPageOwner(folder), frameSelected: true });
  });
  return { visible, ui, render, select };
}

it("lets Send attach the shared editor's selection on a cloud checkout, only while its Design tab is visible", async () => {
  const mounted = await mount(CLOUD, "cloud");
  expect(platform.readSnapshot).toHaveBeenCalledWith(CLOUD);
  expect(mounted.visible.visibleCloudSelection.getState().selection).toBeNull();

  await mounted.select(CARD);
  expect(mounted.visible.visibleCloudSelection.getState().selection).toEqual({
    cwd: CLOUD, owner: "owner-key", repository: "org/app", directory: "app - Design", revision: "a".repeat(24),
    items: [{ workspaceId: CLOUD, directoryId: DIRECTORY_ID, pageId: PAGE_ID, frame: CARD, frameId: "card", label: "Card",
      pageTitle: "Home" }],
  });
  // The Local engine does not hold this checkout, so the Local canvas never offers it to Send.
  expect(mounted.visible.visibleDesignCanvas.getState().canvas).toBeNull();

  await mounted.select(HERO);
  expect(mounted.visible.visibleCloudSelection.getState().selection?.items.map(item => item.frame)).toEqual([HERO]);

  await mounted.render(false);
  expect(mounted.visible.visibleCloudSelection.getState().selection).toBeNull();

  await mounted.render(true);
  expect(mounted.visible.visibleCloudSelection.getState().selection?.items.map(item => item.frame)).toEqual([HERO]);

  // Several repositories leave no single source to name, so nothing is attached.
  platform.cloudTarget.mockReturnValue({ key: "owner-key", repositories: ["org/app", "org/api"] });
  await mounted.select(CARD);
  expect(mounted.visible.visibleCloudSelection.getState().selection).toBeNull();
});

it("keeps a Local selection on the Local canvas", async () => {
  const mounted = await mount(LOCAL, "local");
  await mounted.select(CARD);
  expect(mounted.visible.visibleDesignCanvas.getState().canvas).toMatchObject({ directoryId: DIRECTORY_ID, pageId: PAGE_ID });
  expect(mounted.visible.visibleCloudSelection.getState().selection).toBeNull();
  expect(platform.cloudTarget).not.toHaveBeenCalled();
});

describe("live pages in the shared editor", () => {
  const live = { id: "preview", kind: "live" as const, x: 0, y: 360, width: 640, height: 400, url: "http://localhost:5173/" };
  const labels = () => [...container.querySelectorAll("button")].map(button => button.textContent?.trim());
  beforeEach(() => {
    // The editor shows only the items inside its measured viewport.
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const size = this.matches("[data-design-canvas-viewport]") ? { width: 1200, height: 800 } : { width: 0, height: 0 };
      return { x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height, ...size, toJSON: () => size } as DOMRect;
    });
    cleanup.push(() => rect.mockRestore());
    platform.readSnapshot.mockImplementation(async (folder: string) => {
      const read = snapshot(folder) as unknown as { pages: Array<Record<string, unknown>> };
      read.pages[0]!.items = [live];
      return read as unknown as DesignWorkspaceSnapshotWire;
    });
  });

  it("previews a cloud checkout's page in its VM, never loading this Mac's localhost", async () => {
    const mounted = await mount(CLOUD, "cloud");
    await mounted.select(CARD);
    expect(labels()).toContain("Preview in VM");
    expect(labels()).not.toContain("Load page");
    expect(container.querySelector("[data-design-live-body] :is(iframe, webview)")).toBeNull();
  });

  it("keeps a Local checkout's page on this Mac", async () => {
    const mounted = await mount(LOCAL, "local");
    await mounted.select(CARD);
    expect(labels()).toContain("Load page");
    expect(labels()).not.toContain("Preview in VM");
  });
});
