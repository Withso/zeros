// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetBrowserNoticesForTests } from "../../../features/browser/browser-notice-store";
import type { WorkbenchTab } from "../tab-model";
import { WorkbenchTabFrame } from "../tab-status";
import {
  describeWorkspaceAvailability,
  workbenchSourcesFor,
  workbenchStatusKey,
  workbenchTabUsesWorkspaceRuntime,
  type WorkbenchStatusSources,
  type WorkspaceAvailability,
} from "../tab-status-model";

const fixture = vi.hoisted(() => ({
  availability: { cloud: false, connection: "disconnected", since: 0 } as WorkspaceAvailability,
}));
vi.mock("../../../state/workbench-availability", () => ({
  useWorkbenchAvailability: () => ({
    availability: fixture.availability,
    status: describeWorkspaceAvailability(fixture.availability, 60_000),
    visible: true,
  }),
  registerWorkbenchFrameVisibility: () => () => {},
  reconnectWorkbenchWorkspace: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (!("ResizeObserver" in globalThis)) {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
}

const folder = "/local/personal";
const stores = new Set<WorkbenchStatusSources>();
let host: HTMLDivElement | null = null;
let root: Root | null = null;
/** Mounts the frame; cards are published from layout effects. */
function render(tab: WorkbenchTab) {
  stores.add(workbenchSourcesFor(workbenchStatusKey(folder, tab), folder));
  if (!host) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => root!.render(createElement(WorkbenchTabFrame, {
    tab, folder, active: true, children: createElement("span", null, "Page"),
  })));
  return host;
}
const statusCard = (view: HTMLElement) => view.querySelector('[data-browser-notice="frame-status"]');
const browser = (url: string | undefined, extra: Partial<WorkbenchTab> = {}): WorkbenchTab => ({
  id: `browser-${url ?? "blank"}-${extra.previewSource ? "preview" : "plain"}`,
  type: "browser",
  title: "Browser",
  url,
  ...extra,
});
const failedEngines: WorkspaceAvailability[] = [
  { cloud: false, connection: "disconnected", since: 0 },
  { cloud: false, connection: "disconnected", since: 0, state: "failed" },
];

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  host = null;
  root = null;
  resetBrowserNoticesForTests();
  for (const sources of stores) sources.remove("body");
  stores.clear();
  fixture.availability = { cloud: false, connection: "disconnected", since: 0 };
});

describe("engine notices in Browser tabs", () => {
  it("only ties local pages and previews to the workspace runtime", () => {
    expect(workbenchTabUsesWorkspaceRuntime(browser("https://example.com/"))).toBe(false);
    // The start page lists the workspace's local servers.
    expect(workbenchTabUsesWorkspaceRuntime(browser(undefined))).toBe(true);
    expect(workbenchTabUsesWorkspaceRuntime(browser("http://localhost:3000/"))).toBe(true);
    expect(workbenchTabUsesWorkspaceRuntime(browser("http://127.0.0.1:5173/app"))).toBe(true);
    expect(workbenchTabUsesWorkspaceRuntime(browser("https://example.com/", { previewSource: { chatId: "c", port: 3000 } }))).toBe(true);
    expect(workbenchTabUsesWorkspaceRuntime({ id: "f", type: "files", title: "Files" })).toBe(true);
  });

  it.each(failedEngines)("keeps a public site free of engine notices (%o)", availability => {
    fixture.availability = availability;
    for (const url of ["https://example.com/", "https://www.example.org/docs"]) {
      const view = render(browser(url));
      expect(view.querySelector("[data-workbench-banner]")).toBeNull();
      expect(statusCard(view)).toBeNull();
      expect(view.textContent).not.toContain("Zeros engine");
      expect(view.textContent).toContain("Page");
    }
  });

  it.each(failedEngines)("still shows the engine notice on localhost (%o)", availability => {
    fixture.availability = availability;
    const tab = browser("http://localhost:3000/");
    const sources = workbenchSourcesFor(workbenchStatusKey(folder, tab), folder);
    stores.add(sources);
    // Over a page it is a card at the bottom, never a banner on top.
    sources.update("body", { primary: true, pending: false, hasContent: true });
    const view = render(tab);
    expect(view.querySelector("[data-workbench-banner]")).toBeNull();
    const card = statusCard(view);
    expect(card?.textContent).toContain("Can’t reach the Zeros engine");
    expect(card?.textContent).toContain("Local previews pause until it’s back.");
    expect(card?.querySelector('[role="alert"]') ?? card?.closest('[role="alert"]')).not.toBeNull();
    // With nothing to show, the page area says it instead.
    sources.update("body", { primary: true, pending: false, hasContent: false });
    const empty = render(tab);
    expect(statusCard(empty)).toBeNull();
    expect(empty.querySelector("[data-workbench-empty]")?.textContent).toContain("Zeros engine");
  });

  it("shows a public site's own load failure while the engine is down", () => {
    const tab = browser("https://example.com/");
    const sources = workbenchSourcesFor(workbenchStatusKey(folder, tab), folder);
    stores.add(sources);
    sources.update("body", { primary: true, pending: false, hasContent: true, error: "Page failed to load" });
    const view = render(tab);
    expect(view.querySelector("[data-workbench-banner]")).toBeNull();
    expect(statusCard(view)).not.toBeNull();
    expect(view.textContent).not.toContain("Zeros engine");
  });
});
