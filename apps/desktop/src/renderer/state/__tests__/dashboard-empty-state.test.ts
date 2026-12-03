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
  it("renders nothing while the archive sources are incomplete", () => {
    const incompleteCloudPersonal = archivedWorkspaceListCompleteForOrganization(true, false, {
      ...PERSONAL_ORGANIZATION,
      cloudOrganization: { ...PERSONAL_ORGANIZATION, id: "cloud-personal" },
    });
    expect(render(incompleteCloudPersonal, true)).toBe("");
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
