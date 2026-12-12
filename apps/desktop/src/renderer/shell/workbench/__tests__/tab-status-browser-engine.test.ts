import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const folder = "/local/personal";
const stores = new Set<WorkbenchStatusSources>();
function render(tab: WorkbenchTab) {
  stores.add(workbenchSourcesFor(workbenchStatusKey(folder, tab), folder));
  return renderToStaticMarkup(createElement(WorkbenchTabFrame, {
    tab, folder, active: true, children: createElement("span", null, "Page"),
  }));
}
const bannerTag = (markup: string) => markup.match(/<div data-workbench-banner=""[^>]*>/)?.[0];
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
      const markup = render(browser(url));
      expect(bannerTag(markup)).toContain('hidden=""');
      expect(markup).not.toContain("Zeros engine");
      expect(markup).toContain("Page");
    }
  });

  it.each(failedEngines)("still shows the engine notice on localhost (%o)", availability => {
    fixture.availability = availability;
    const markup = render(browser("http://localhost:3000/"));
    expect(bannerTag(markup)).not.toContain('hidden=""');
    expect(markup).toContain("Zeros engine");
  });

  it("shows a public site's own load failure while the engine is down", () => {
    const tab = browser("https://example.com/");
    const sources = workbenchSourcesFor(workbenchStatusKey(folder, tab), folder);
    stores.add(sources);
    sources.update("body", { primary: true, pending: false, error: "Page failed to load" });
    const markup = render(tab);
    expect(bannerTag(markup)).not.toContain('hidden=""');
    expect(markup).not.toContain("Zeros engine");
  });
});
