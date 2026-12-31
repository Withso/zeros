// @vitest-environment jsdom
import { createElement, Fragment, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  apps: [
    { id: "finder", name: "Finder", kind: "system", iconDataUrl: null },
    { id: "cursor", name: "Grok Build", kind: "ide", iconDataUrl: null },
    { id: "terminal", name: "Terminal", kind: "system", iconDataUrl: null },
  ],
  openPath: vi.fn<(appId: string, path: string) => Promise<void>>(),
  openItem: vi.fn<(appId: string, target: unknown) => Promise<void>>(),
  shown: null as { folder: string; path: string } | null,
}));

vi.mock("../../platform/open-apps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/open-apps")>()),
  useDetectedOpenApps: () => fixture.apps,
  getDetectedOpenApps: () => fixture.apps,
  useOpenInDefaultId: () => "cursor",
  openPathWithApp: fixture.openPath,
  openItemWithApp: fixture.openItem,
}));
vi.mock("../../platform/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/app")>()),
  canOpenPathLocally: (path: string) => path.startsWith("/"),
}));
vi.mock("../workbench/shown-file", () => ({ shownWorkbenchFile: () => fixture.shown }));
vi.mock("../../shared/ui/primitives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/ui/primitives")>()),
  Tooltip: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
}));

import { useWorkspaceStore } from "../../state/store";
import { OpenInDropdown } from "../conversation/conversation-header";

const workspace = "/Users/me/zeros/feature";
let root: Root | null = null;

function render(sidePanelOpen: boolean) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(createElement(OpenInDropdown, { path: workspace, sidePanelOpen })));
}

function pressCommandO() {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", code: "KeyO", metaKey: true, bubbles: true }));
}

beforeEach(() => {
  fixture.openPath.mockReset().mockResolvedValue(undefined);
  fixture.openItem.mockReset().mockResolvedValue(undefined);
  fixture.shown = { folder: workspace, path: "src/app.ts" };
  useWorkspaceStore.setState({ activePage: "workspace" });
});
afterEach(() => {
  flushSync(() => root?.unmount());
  root = null;
});

describe("Command+O", () => {
  it("shows the code fallback for the saved editor when its icon is missing", () => {
    render(false);
    const button = document.querySelector('[aria-label="Open in Grok Build"]');
    expect(button?.querySelector("svg.lucide-code")).toBeTruthy();
  });

  it("opens the file the side panel shows", () => {
    render(true);
    pressCommandO();
    expect(fixture.openItem).toHaveBeenCalledWith("cursor", {
      path: "src/app.ts",
      root: { kind: "local", folder: workspace },
    });
    expect(fixture.openPath).not.toHaveBeenCalled();
  });

  it("opens the workspace when the side panel is hidden", () => {
    render(false);
    pressCommandO();
    expect(fixture.openPath).toHaveBeenCalledWith("cursor", workspace);
    expect(fixture.openItem).not.toHaveBeenCalled();
  });

  it("opens the workspace when no file is shown", () => {
    fixture.shown = null;
    render(true);
    pressCommandO();
    expect(fixture.openPath).toHaveBeenCalledWith("cursor", workspace);
    expect(fixture.openItem).not.toHaveBeenCalled();
  });
});
