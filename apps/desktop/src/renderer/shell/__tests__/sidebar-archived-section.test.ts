// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const archive = vi.hoisted(() => ({ value: { workspaces: [] as unknown[], resolved: true, localComplete: true, cloudComplete: false } }));
const PROJECT = { id: "p", name: "Acme app", repoRoot: "/r", repoSlug: "acme", originUrl: null, addedAt: 1 };
vi.mock("../../state/use-projects", () => ({
  useArchivedWorkspaces: () => archive.value,
  useProjects: () => ({ projects: [PROJECT] }),
}));
vi.mock("../../state/use-open-workspace", () => ({ useOpenWorkspace: () => () => {} }));
vi.mock("../../state/use-warm-workspace-history", () => ({ useWarmWorkspaceHistory: () => () => {} }));
vi.mock("../../state/archive-actions", () => ({ restoreWorkspaceWithFeedback: vi.fn() }));
vi.mock("../../features/team/organization-capabilities", () => ({
  archivedWorkspaceListCompleteForOrganization: (
    local: boolean,
    cloud: boolean,
    organization: { id?: string; isPersonal?: boolean; cloudOrganization?: { id?: string } } | null,
  ) =>
    local &&
    (organization === null
      ? cloud
      : organization.isPersonal
        ? !organization.cloudOrganization?.id || cloud
        : cloud),
  filterRowsForOrganization: (rows: unknown[]) => rows,
  localWorkShowsEverywhere: () => false,
}));

import { SidebarArchivedSection, sidebarArchivedRows } from "../sidebar-archived-section";
import { beginWorkspaceArchive, usePendingWorkspacesStore } from "../../state/pending-workspaces";
import type { Workspace } from "../../platform/git";

const LOCAL_PERSONAL = { id: "personal", isPersonal: true };
const PERSONAL_CLOUD = { id: "personal", isPersonal: true, cloudOrganization: { id: "cloud-personal" } };

function render(
  variant: "section" | "group",
  density: { compact?: boolean; showProjectName?: boolean } = {},
  organization: unknown = LOCAL_PERSONAL,
): string {
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(createElement(SidebarArchivedSection, {
    variant,
    organization: organization as never,
    collapsed: false,
    compact: density.compact ?? false,
    showProjectName: density.showProjectName ?? false,
    onToggle: () => {},
  })));
  const html = host.innerHTML;
  act(() => root.unmount());
  return html;
}

const row = (id: string, archivedAt: number | null, extra: Partial<Workspace> = {}) => ({
  id, path: `/r/${id}`, repoRoot: "/r", repoSlug: "acme", branch: `zeros/${id}`, title: `Title ${id}`,
  createdAt: 1, lastActiveAt: null, archivedAt, prNumber: null, prState: null, prUrl: null, ...extra,
}) as Workspace;

beforeEach(() => {
  archive.value = { workspaces: [], resolved: true, localComplete: true, cloudComplete: false };
  usePendingWorkspacesStore.setState(usePendingWorkspacesStore.getInitialState(), true);
});

describe("the sidebar's Archived list", () => {
  // Group › Status drops an empty live group; Archived is one of its groups
  // and goes the same way once the archive list confirms it is empty.
  it("leaves Group › Status once it is confirmed empty", () => {
    expect(render("group")).toBe("");
    archive.value = { workspaces: [], resolved: false, localComplete: false, cloudComplete: false };
    expect(render("group")).toContain('data-sidebar-group="group:archived"');
  });

  it("keeps the View › Show archived section the user asked for", () => {
    expect(render("section")).toContain('data-sidebar-section="archived"');
  });

  it("waits for the selected Personal Cloud source before showing an empty group", () => {
    archive.value = { workspaces: [], resolved: true, localComplete: true, cloudComplete: false };
    expect(render("section", {}, PERSONAL_CLOUD)).not.toContain("No archived workspaces");
    archive.value.cloudComplete = true;
    expect(render("section", {}, PERSONAL_CLOUD)).toContain("No archived workspaces");
  });

  it("shows a non-empty Archived group with its count", () => {
    archive.value = {
      workspaces: [{ id: "w", name: "old", path: "/w", branch: "old", archivedAt: 1, repoRoot: "/r" }],
      resolved: true,
      localComplete: true,
      cloudComplete: false,
    };
    expect(render("group")).toContain('aria-label="Archived, 1"');
  });

  // Archived rows take the live row's layout in every density, with a dim
  // name and no agent marks: the time and pull requests speak instead.
  it("draws archived rows like live rows in Compact, two and three lines", () => {
    archive.value = { workspaces: [row("w", 1, { prNumber: 7, prState: "merged", prUrl: "https://example.test/7" })], resolved: true, localComplete: true, cloudComplete: false };
    const compact = render("section", { compact: true });
    expect(compact).toContain('data-sidebar-archived="w"');
    expect(compact).toContain('data-compact="true"');
    // Dim at rest; hover lifts it to fg2 and the open row reads fg1.
    const name = compact.match(/class="([^"]*)" data-sidebar-archived-name="true">Title w</)?.[1].split(" ") ?? [];
    expect(name).toEqual(expect.arrayContaining(["text-fg3", "group-hover/workspace:text-fg2", "group-data-[active=true]/workspace:text-fg1"]));
    expect(compact).toContain('aria-label="1 merged pull request"');
    expect(compact).not.toContain("data-sidebar-row-meta");

    const twoLine = render("section");
    expect(twoLine).toContain('data-sidebar-row-meta="w"');
    expect(twoLine).toContain("data-sidebar-row-time");
    expect(twoLine).not.toContain("data-sidebar-project-name");

    const threeLine = render("section", { showProjectName: true });
    expect(threeLine).toContain('data-sidebar-project-name="true">Acme app<');

    for (const markup of [compact, twoLine, threeLine]) {
      expect(markup).toContain("data-sidebar-row-logo");
      expect(markup).not.toMatch(/data-sidebar-end-mark|data-sidebar-status-word|data-sidebar-lead-dot/);
      expect(markup).toContain('aria-label="Title w, archived"');
      expect(markup).toContain('aria-label="Unarchive Title w"');
    }
  });

  // Archive moves the row into Archived at the click, before the engine or
  // control plane confirms it.
  it("lists a workspace from the Archive click, then its confirmed row", () => {
    beginWorkspaceArchive("w", row("w", null));
    expect(render("group")).toContain('data-sidebar-archived="w"');
    expect(render("group")).toContain('aria-label="Archived, 1"');

    const pending = { ...row("w", null), archivedAt: 50 };
    const confirmed = row("w", 60, { title: "Confirmed" });
    expect(sidebarArchivedRows([confirmed, row("old", 10)], [pending]).map((r) => [r.id, r.title]))
      .toEqual([["w", "Confirmed"], ["old", "Title old"]]);
  });
});
