import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../config/release-channel")>()),
  isFeatureEnabled: () => true,
}));

import { DashboardEmptyState } from "../../features/dashboard/dashboard-empty-state";
import { ArchivedColumn } from "../../features/dashboard/dashboard-page";
import { archivedWorkspaceListCompleteForOrganization } from "../../features/team/organization-capabilities";
import { PERSONAL_ORGANIZATION } from "../../features/team/personal-organization";

function render(
  archivesComplete: boolean,
  loadingVisibleWorkspaces: boolean,
  archiveError: Error | null = null,
): string {
  return renderToStaticMarkup(createElement(DashboardEmptyState, {
    archive: "archived",
    includesArchives: true,
    archivesComplete,
    loadingVisibleWorkspaces,
    archiveError,
    query: "",
    repoFilter: null,
    refreshArchives: () => {},
    onClearFilters: () => {},
  }));
}

function renderLiveLoadingState(loadingVisibleWorkspaces: boolean): string {
  return renderToStaticMarkup(createElement(DashboardEmptyState, {
    archive: "active",
    includesArchives: false,
    archivesComplete: true,
    loadingVisibleWorkspaces,
    archiveError: null,
    query: "",
    repoFilter: null,
    refreshArchives: () => {},
    onClearFilters: () => {},
  }));
}

function renderArchivedColumn(archivesComplete: boolean): string {
  return renderToStaticMarkup(createElement(ArchivedColumn, {
    rows: [],
    archivesComplete,
    showRepoChip: false,
    active: false,
    display: {} as never,
    ownerName: () => "",
  }));
}

describe("Dashboard archive empty output", () => {
  it("keeps a quiet accessible busy region with reserved geometry while archives are incomplete", () => {
    // The account's default organization, selected directly, with cloud.
    const incompleteCloudPersonal = archivedWorkspaceListCompleteForOrganization(true, false, {
      ...PERSONAL_ORGANIZATION,
      id: "cloud-personal",
      workspaceCapabilities: { local: true, cloud: true },
    });
    const markup = render(incompleteCloudPersonal, true);
    const pendingClass = markup.match(/<div class="([^"]+)"/)?.[1];
    const resolvedClass = render(true, false).match(/<div class="([^"]+)"/)?.[1];
    expect(markup).toContain('role="region"');
    expect(markup).toContain('aria-label="Archived workspaces"');
    expect(markup).toContain('aria-busy="true"');
    expect(markup).not.toContain("Loading workspaces");
    expect(markup).not.toContain("No archived workspaces");
    expect(pendingClass).toBe(resolvedClass);
  });

  it("uses a quiet accessible busy region while workspaces are loading", () => {
    const markup = renderLiveLoadingState(true);
    const pendingClass = markup.match(/<div class="([^"]+)"/)?.[1];
    const resolved = renderLiveLoadingState(false);
    const resolvedClass = resolved.match(/<div class="([^"]+)"/)?.[1];
    expect(markup).toContain('role="region"');
    expect(markup).toContain('aria-label="Workspaces"');
    expect(markup).toContain('aria-busy="true"');
    expect(markup).not.toContain("Loading workspaces");
    expect(markup).not.toContain("No workspaces yet");
    expect(resolved).toContain("No workspaces yet");
    expect(pendingClass).toBe(resolvedClass);
  });

  it("shows a confirmed empty Local archive without Cloud confirmation", () => {
    const completeLocal = archivedWorkspaceListCompleteForOrganization(true, false, PERSONAL_ORGANIZATION);
    expect(render(completeLocal, false)).toContain("No archived workspaces");
  });

  it("keeps terminal read errors visible and retryable while sources are incomplete", () => {
    const markup = render(false, true, new Error("Workspace collection unavailable"));
    expect(markup).toContain("Couldn&#x27;t load archived workspaces");
    expect(markup).toContain('aria-label="Retry loading archived workspaces"');
  });

  it("withholds the Archived column count until the selected owner's sources are complete", () => {
    expect(renderArchivedColumn(false)).toContain("Archived");
    expect(renderArchivedColumn(false)).not.toContain(">0</span>");
    expect(renderArchivedColumn(true)).toContain(">0</span>");
  });
});

describe("Home's first workspace", () => {
  const renderEmpty = (overrides: Partial<Parameters<typeof DashboardEmptyState>[0]> = {}) =>
    renderToStaticMarkup(createElement(DashboardEmptyState, {
      archive: "active",
      includesArchives: false,
      archivesComplete: true,
      loadingVisibleWorkspaces: false,
      archiveError: null,
      query: "",
      repoFilter: null,
      refreshArchives: () => {},
      onCreate: () => {},
      onClearFilters: () => {},
      ...overrides,
    }));

  it("offers Create workspace with its shortcut when nothing is filtered", () => {
    const markup = renderEmpty();
    expect(markup).toContain("No workspaces yet");
    expect(markup).toContain("Create workspace");
    expect(markup).toContain('aria-keyshortcuts="Meta+N"');
    expect(markup).not.toContain("Clear filters");
    expect(renderEmpty({ archive: "all" })).toContain("Create workspace");
  });

  it("doesn't say there are no workspaces while a paired computer may have some", () => {
    const markup = renderEmpty({ paired: true });
    expect(markup).not.toContain("No workspaces yet");
    expect(markup).toContain("Create workspace");
    expect(renderEmpty({ paired: true, query: "w-310" })).toContain("No matching workspaces");
    expect(renderEmpty({ paired: true, archive: "archived" })).toContain("No archived workspaces");
  });

  it("keeps Clear filters, and no Create, when a search or repository filter is applied", () => {
    for (const overrides of [{ query: "w-310" }, { repoFilter: "studio" }]) {
      const markup = renderEmpty(overrides);
      expect(markup).toContain("No matching workspaces");
      expect(markup).toContain("Clear filters");
      expect(markup).not.toContain("Create workspace");
    }
  });

  it("does not offer Create for the archived view, an archive error or without a create flow", () => {
    expect(renderEmpty({ archive: "archived", includesArchives: true })).not.toContain("Create workspace");
    expect(renderEmpty({ archive: "all", includesArchives: true, archiveError: new Error("x") })).not.toContain("Create workspace");
    expect(renderEmpty({ onCreate: undefined })).not.toContain("Create workspace");
  });
});
