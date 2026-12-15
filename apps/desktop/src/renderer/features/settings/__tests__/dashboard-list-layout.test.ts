// @vitest-environment jsdom
import { act, createElement, createRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DashboardRow } from "../../dashboard/dashboard-model";
import { DashboardList, DashboardListRow } from "../../dashboard/dashboard-list";
import type { DashboardDisplay } from "../../dashboard/preferences";

const listHarness = vi.hoisted(() => ({
  measureElement: vi.fn(),
  useVirtualizer: vi.fn(),
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: listHarness.useVirtualizer,
}));

vi.mock("../../dashboard/dashboard-metadata", () => ({
  DashboardRepositoryIcon: () => null,
  DashboardLineChanges: () => null,
  DashboardCost: () => null,
  DashboardPlacement: () => null,
}));

vi.mock("../../../shared/ui/primitives/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("../../../shell/pr/pr-island-state-store", () => ({
  usePrIslandKind: () => null,
}));

vi.mock("../../../shell/workspace-glyph", () => ({
  workspacePrTone: () => null,
}));

vi.mock("../../../state/local-main-workspace", () => ({
  isLocalMainWorkspace: () => false,
}));

vi.mock("../../../state/workspace-repositories", () => ({
  pullRequestTarget: () => null,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const archivedRow = {
  workspace: {
    id: "workspace-0",
    path: "/cloud/org/workspace-0",
    repoSlug: "Withso/zeros",
    archivedAt: 1,
    present: true,
    status: "backlog",
    branch: "main",
    prNumber: null,
    prUrl: null,
  },
  project: null,
  repoName: "zeros",
  title: "Long archived workspace",
  branch: "main",
  lastActiveAt: 1,
} as unknown as DashboardRow;

const display = {
  repository: false,
  repositoryIcon: false,
  lineChanges: false,
  cost: false,
  owner: false,
  lastActive: false,
} as DashboardDisplay;

it("wraps archived copy to content height and measures the virtualized table row", async () => {
  listHarness.measureElement.mockClear();
  listHarness.useVirtualizer.mockReturnValue({
    getVirtualItems: () => [{ index: 0, start: 0, end: 66, key: "workspace-0" }],
    getTotalSize: () => 66,
    measureElement: listHarness.measureElement,
  });
  const rows = Array.from({ length: 101 }, (_, index) => ({
    ...archivedRow,
    workspace: { ...archivedRow.workspace, id: `workspace-${index}`, archivedAt: index === 0 ? 1 : null },
    title: `Workspace ${index}`,
  })) as DashboardRow[];
  const rowRef = createRef<HTMLTableRowElement>();
  const line = "Creator left the organization · Unarchive restores everything · Machine removal around Dec 6, 2026";
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(createElement(DashboardList, {
        rows,
        pending: [],
        display,
        active: true,
        renderRow: (row, rowIndex, measurement) => createElement(DashboardListRow, {
          key: row.workspace.id,
          ref: rowRef,
          row,
          display,
          ownerName: "Owner",
          active: true,
          onOpen: vi.fn(),
          onWarm: vi.fn(),
          actions: null,
          archiveLine: line,
          measurement,
          "aria-rowindex": rowIndex,
        }),
        renderPending: () => null,
      }));
    });

    const row = container.querySelector("tbody > tr:not([aria-hidden])");
    const titleButton = container.querySelector("button");
    const options = listHarness.useVirtualizer.mock.calls[0]?.[0];
    expect(options?.enabled).toBe(true);
    expect(options?.estimateSize(0)).toBe(66);
    expect(options?.estimateSize(1)).toBe(42);
    expect(rowRef.current).toBe(row);
    expect(listHarness.measureElement).toHaveBeenCalledWith(row);
    expect(row?.getAttribute("data-index")).toBe("0");
    expect(titleButton?.className).toContain("h-auto");
    expect(titleButton?.className).toContain("min-h-10");
    expect(titleButton?.className).not.toContain("h-16");
    expect(container.querySelector("[data-archive-line]")?.textContent).toBe(line);
  } finally {
    act(() => root.unmount());
  }
});

it("shows a row's number beside its branch and the sidebar's agent status mark", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const row = {
    ...archivedRow,
    workspace: { ...archivedRow.workspace, archivedAt: null, number: 310 },
    title: "Fix login",
    branch: "fix/login",
  } as DashboardRow;
  const render = (agentStatus: { label: string; tone: "attention" | "working" } | null) =>
    act(async () => {
      root.render(createElement("table", null, createElement("tbody", null, createElement(DashboardListRow, {
        row, display, ownerName: "Owner", active: true, onOpen: vi.fn(), actions: null, agentStatus,
      }))));
    });
  try {
    await render({ label: "Needs input", tone: "attention" });
    const button = container.querySelector("button");
    expect(button?.textContent).toContain("w-310");
    expect(button?.textContent).toContain("fix/login");
    expect(button?.getAttribute("aria-label")).toBe("Open Fix login, Needs input");
    const mark = container.querySelector('[data-dashboard-agent-status="Needs input"]');
    expect(mark?.getAttribute("aria-label")).toBe("Needs input");
    expect(mark?.querySelector(".bg-orange-text")).not.toBeNull();

    await render(null);
    expect(container.querySelector("[data-dashboard-agent-status]")).toBeNull();
    expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Open Fix login");
  } finally {
    await act(async () => root.unmount());
  }
});
