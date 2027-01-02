// @vitest-environment jsdom
// A tab keeps showing its workspace's history once the workspace is archived or its folder is gone. Only a workspace that
// no complete list holds any more loses its tab.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.getAnimations ??= () => [];
// Reduced motion: jsdom has no Web Animations.
window.matchMedia ??= (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
const organizationId = "11111111-1111-4111-8111-111111111111";
const io = vi.hoisted(() => ({
  live: [] as unknown[], archived: [] as unknown[], context: {} as Record<string, unknown>,
  engine: { status: "connected", executionIdentity: { kind: "local", sidecar: "active" }, on: () => () => {}, request: async () => ({ type: "WORKSPACE_RESPONSE", result: {} }) },
}));
vi.mock("../../platform/bridge/active-bridge", async original => ({ ...await original<object>(), getActiveBridge: () => io.engine }));
vi.mock("../../config/release-channel", async original => ({ ...await original<object>(), isFeatureEnabled: () => true }));
vi.mock("../../features/team/team-store", async original => ({ ...await original<object>(), useActiveOrganizationContext: () => io.context }));
vi.mock("../../features/agent/sessions-hooks", async original => ({ ...await original<object>(), useAgentSessions: () => ({ hydrateChat: async () => {} }) }));
vi.mock("../add-project-provider", async original => ({ ...await original<object>(), useAddProject: () => ({}) }));
vi.mock("../../features/auth/use-auth", () => ({ useAuth: () => ({ status: "authenticated", user: null }) }));
vi.mock("../../platform/bridge/use-bridge", async original => ({ ...await original<object>(), useBridge: () => null }));
vi.mock("../../platform/git", async original => ({ ...await original<object>(), workspaceListSnapshot: async ({ archived, repoSlug }: { archived?: boolean; repoSlug?: string }) => {
  const workspaces = (archived ? io.archived : io.live) as Workspace[];
  return { workspaces: workspaces.filter(row => !repoSlug || row.repoSlug === repoSlug), confirmedLocalWorkspaces: true, confirmedCloudWorkspaces: true };
} }));
const { beginWorkspaceArchive, clearWorkspaceArchiving } = await import("../../state/pending-workspaces");
const { notifyProjectsChanged, notifyWorkspacesChanged } = await import("../../state/use-projects");
const { selectActiveFolder, useWorkspaceStore } = await import("../../state/store");
const { AppSidebar } = await import("../app-sidebar");
const { TooltipProvider } = await import("../../shared/ui/primitives");
const { ShellTabStrip } = await import("../shell-tab-strip");
const { getShellTabs, openNewShellTab, resetShellTabsForTests, showShellTab } = await import("../shell-tabs-store");

const row = (path: string, patch: Partial<Workspace> = {}) => ({
  id: path.startsWith("cloud://") ? path : path.split("/").pop(), path, repoRoot: path.startsWith("cloud://") ? path : "/repo", repoSlug: "app", branch: "fix-login", baseBranch: "main",
  placement: path.startsWith("cloud://") ? "cloud" : "local", organizationId: path.startsWith("cloud://") ? organizationId : null,
  present: true, archivedAt: null, createdAt: 1, kind: "code", title: null, ...patch,
}) as Workspace;
const local = "/repo/.zeros/worktrees/app/one", live = "/repo/.zeros/worktrees/app/two";
const cloud = `cloud://${organizationId}/22222222-2222-4222-8222-222222222222`;

let root: Root;
const settle = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); });
beforeEach(async () => {
  localStorage.clear();
  localStorage.setItem("zeros-projects-v1", JSON.stringify([{ id: "app", name: "app", repoRoot: "/repo", repoSlug: "app", originUrl: null, addedAt: 1 }]));
  notifyProjectsChanged();
  Object.assign(io, { live: [row(live)], archived: [] });
  io.context = { organization: { id: organizationId, name: "Team", isPersonal: false, workspaceCapabilities: { cloud: true } }, accountSnapshotConfirmed: true, accountSnapshotStatus: "ready" };
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
  resetShellTabsForTests();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => { act(() => root.unmount()); resetShellTabsForTests(); localStorage.clear(); vi.unstubAllGlobals(); });

const place = () => { const state = useWorkspaceStore.getState(); return state.activePage === "workspace" ? selectActiveFolder(state) : state.activePage; };
const kinds = () => getShellTabs().tabs.map(tab => tab.destination.kind);
/** The workspace in one tab and Create, on screen, in another. */
const leaveBehind = async (folder: string) => {
  await act(async () => { root.render(createElement(TooltipProvider, { children: [createElement(ShellTabStrip, { key: "tabs" }), createElement(AppSidebar, { key: "sidebar" })] })); });
  await act(async () => { notifyWorkspacesChanged("*"); });
  await settle();
  await act(async () => { useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder, repoRoot: folder.startsWith("cloud://") ? folder : "/repo", chatId: null }); });
  await settle();
  const { id } = getShellTabs().tabs[0];
  await act(async () => openNewShellTab());
  await settle();
  expect([kinds(), place()]).toEqual([["workspace", "create"], "create"]);
  return id;
};
const show = async (id: string) => { await act(async () => showShellTab(id)); await settle(); };

it.each([
  ["a Local workspace", row(local, { archivedAt: 5, title: "Fix login" })],
  ["an organization's historical Local workspace", row(local, { archivedAt: 5, title: "Fix login", organizationId })],
  ["a Cloud workspace", row(cloud, { archivedAt: 5, title: "Fix login" })],
])("opens the history of %s that is archived from its tab", async (_name, archived) => {
  io.archived = [archived];
  const tab = await leaveBehind(archived.path);
  // Its title, not the end of its folder or key.
  expect(document.querySelector(`[data-shell-tab-id="${tab}"]`)?.textContent).toBe("Fix login");
  await show(tab);
  expect([kinds(), getShellTabs().activeId, place()]).toEqual([["workspace", "create"], tab, archived.path]);
});

it("opens a workspace whose folder is missing from its tab", async () => {
  io.live = [row(live), row(local, { present: false })];
  const tab = await leaveBehind(local);
  await show(tab);
  expect([kinds(), place()]).toEqual([["workspace", "create"], local]);
});

it("opens a workspace whose archive is still running from its tab", async () => {
  const leaving = row(local);
  io.live = [row(live), leaving];
  const tab = await leaveBehind(local);
  await act(async () => beginWorkspaceArchive(leaving.id, leaving));
  await show(tab);
  expect([kinds(), place()]).toEqual([["workspace", "create"], local]);
  await act(async () => clearWorkspaceArchiving(leaving.id));
});

it("still closes the tab of a Local workspace that is in neither list", async () => {
  io.live = [row(live), row(local)];
  const tab = await leaveBehind(local);
  io.live = [row(live)];
  await act(async () => { notifyWorkspacesChanged("app"); });
  await settle();
  await show(tab);
  expect([kinds(), place()]).toEqual([["create"], "create"]);
});
