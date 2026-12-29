// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  refreshArchives: vi.fn(),
  reloadAccountSnapshot: vi.fn(),
}));

vi.mock("../../state/use-projects", () => ({
  useArchivedWorkspaces: () => ({
    workspaces: [],
    localComplete: true,
    cloudComplete: false,
    loading: false,
    error: null,
    refresh: fixture.refreshArchives,
  }),
  useLiveWorkspaces: () => ({ workspaces: [], loading: false }),
  notifyWorkspacesChanged: vi.fn(),
  commitWorkspaceArchived: vi.fn(),
}));
vi.mock("../../state/use-organization-projects", () => ({ useOrganizationProjects: () => ({ projects: [] }) }));
vi.mock("../../state/use-folder-workspaces", () => ({ useFolderWorkspaces: (workspaces: unknown[]) => workspaces }));
vi.mock("../../state/store", () => {
  const state = { chats: [] };
  const useWorkspaceStore = Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state, subscribe: () => () => {} });
  return { useActivePage: () => "dashboard", useChats: () => [], useWorkspaceStore };
});
vi.mock("../../features/remote-hosts/remote-workspaces-sync", () => ({ useRemoteMachines: () => [] }));
vi.mock("../../features/remote-hosts/machine-workspaces", () => ({ useMachineWorkspaceList: () => undefined }));
vi.mock("../../features/team/team-store", () => ({
  getActiveCloudOrganizationIdSnapshot: () => "cloud-personal",
  getActiveOrganizationIdSnapshot: () => "cloud-personal",
  useActiveOrganizationContext: () => ({
    organization: { id: "cloud-personal", name: "", isPersonal: true, workspaceCapabilities: { local: true, cloud: true } },
    accountSnapshotConfirmed: false,
    accountSnapshotStatus: "error",
    accountSnapshotError: "Account lookup failed",
    reloadAccountSnapshot: fixture.reloadAccountSnapshot,
  }),
}));
vi.mock("../../features/auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated" }) }));
vi.mock("../../features/team/control-plane", () => ({ CONTROL_PLANE_URL: "https://control-plane.example" }));
vi.mock("../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../config/release-channel")>()),
  isFeatureEnabled: () => true,
}));
vi.mock("../../platform/runtime", async (original) => ({
  ...(await original<typeof import("../../platform/runtime")>()),
  isLocalDevelopment: () => false,
}));
vi.mock("../../features/settings/experimental-features", () => ({ useExperimentalFeature: () => [false] }));
vi.mock("../../features/settings/dashboard-settings", () => ({ useShowHiddenWorkspaces: () => false }));
vi.mock("../../features/dashboard/workspace-visibility", () => ({
  AUTO_HIDE_ARCHIVE_MS: 0,
  hideExpiredWorkspaces: vi.fn(),
  setWorkspaceHidden: vi.fn(),
  useWorkspaceVisibility: () => ({ entries: {} }),
  workspaceIsHidden: () => false,
}));
vi.mock("../../state/live-workspace-selectors", () => ({
  dedupePendingCreates: () => [],
  useLiveVisible: (workspaces: unknown[]) => workspaces,
}));
vi.mock("../../state/pending-workspaces", () => ({ usePendingCreatesAll: () => [], useWorkspaceArchiving: () => false }));
vi.mock("../../shell/pr/use-workspace-has-changes", () => ({ useWorkspaceHasChanges: () => false }));
vi.mock("../../features/repositories/use-repository-remote", () => ({ useRepositoryRemote: () => ({ remoteUrl: null }) }));
vi.mock("../../state/use-open-workspace", () => ({ useOpenWorkspace: () => vi.fn() }));
vi.mock("../../shell/add-project-provider", () => ({ useOptionalAddProject: () => null }));
vi.mock("../../features/dashboard/preferences", () => ({
  saveDashboardRepoFilter: vi.fn(),
  useDashboardRepoFilter: () => null,
  useDashboardPreferences: () => ({
    view: "list",
    archive: "archived",
    sort: "activity",
    display: { repository: true, repositoryIcon: true, lineChanges: true, cost: false, owner: true, lastActive: true },
  }),
  useDashboardByState: () => ["anyone", vi.fn()],
  updateDashboardPreferences: vi.fn(),
}));
vi.mock("../../shell/sidebar-collapsed", () => ({ useSidebarCollapsed: () => false }));
vi.mock("../../shell/pr/pr-island-state-store", () => ({ usePrIslandKind: () => null }));
vi.mock("../../platform/pr-merge-access", () => ({ usePrMergeDenied: () => false }));
vi.mock("../../shell/sidebar-workspace-activity", () => ({ useSidebarWorkspaceActivity: () => ({}) }));
vi.mock("../../state/use-document-active", () => ({ useDocumentActive: () => true }));
vi.mock("../../platform/team-sharing-state", () => ({ useMyUserId: () => null, useSharingOrganization: () => false }));
vi.mock("../../state/organization-roster", () => ({ memberName: () => "", useOrganizationRoster: () => [] }));
vi.mock("../../state/cloud-workspace-creators", () => ({ useCloudWorkspaceCreators: () => () => null }));
vi.mock("../../state/use-warm-workspace-history", () => ({ useWarmWorkspaceHistory: () => () => {} }));
vi.mock("../../state/cloud-retention", () => ({ useCloudArchiveLine: () => null }));
vi.mock("../../state/archive-actions", () => ({ restoreWorkspaceWithFeedback: vi.fn(), useArchiveWorkspace: () => vi.fn() }));
vi.mock("../../features/dashboard/dashboard-toolbar", () => ({ DashboardToolbar: () => null, DashboardViewToggle: () => null }));
vi.mock("../../features/dashboard/dashboard-list", () => ({ DashboardList: () => null, DashboardListRow: () => null, PendingDashboardListRow: () => null }));
vi.mock("../../features/dashboard/dashboard-model", async (original) => ({
  ...(await original<typeof import("../../features/dashboard/dashboard-model")>()),
  dashboardRowBuilder: () => () => ({}),
  dashboardRowsForArchive: (rows: unknown[]) => rows,
  filterDashboardRows: (rows: unknown[]) => rows,
  filterDashboardRowsBy: (rows: unknown[]) => rows,
  filterDashboardPending: () => [],
}));

import { DashboardPage } from "../../features/dashboard/dashboard-page";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fixture.refreshArchives.mockReset();
  fixture.reloadAccountSnapshot.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(DashboardPage)));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("Dashboard Retry", () => {
  it("refreshes archives and retries a failed initial Personal account lookup", () => {
    expect(fixture.refreshArchives).not.toHaveBeenCalled();
    expect(fixture.reloadAccountSnapshot).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Couldn't load archived workspaces");
    const retry = host.querySelector<HTMLButtonElement>('button[aria-label="Retry loading archived workspaces"]');
    expect(retry).not.toBeNull();
    expect(retry?.textContent).toContain("Retry");
    act(() => retry!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
    expect(fixture.refreshArchives).toHaveBeenCalledTimes(1);
    expect(fixture.reloadAccountSnapshot).toHaveBeenCalledTimes(1);
  });
});
