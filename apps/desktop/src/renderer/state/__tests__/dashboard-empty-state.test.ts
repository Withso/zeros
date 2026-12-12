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
