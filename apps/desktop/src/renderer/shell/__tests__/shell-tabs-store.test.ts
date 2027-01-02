// The tab store follows the app: ordinary navigation lands in the tab on
// screen, and only a boot or an organization switch brings an open tab forward.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const stubStore = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => stubStore.get(key) ?? null,
  setItem: (key: string, value: string) => void stubStore.set(key, value),
  removeItem: (key: string) => void stubStore.delete(key),
  clear: () => stubStore.clear(),
};
(globalThis as Record<string, unknown>).window = {
  setTimeout: () => 0,
  clearTimeout: () => {},
  addEventListener: () => {},
  localStorage: globalThis.localStorage,
};

const openCreateSection = vi.hoisted(() => vi.fn());
vi.mock("../dispatcher/create-section", () => ({ openCreateSection }));

import { setActiveOrganizationSelection } from "../../features/team/active-team";
import { useWorkspaceStore } from "../../state/workspace-store";
import type { Workspace } from "../../platform/git";
import { closeShellTabsForWorkspace, goBackInShellHistory, keepSettingsInShellTab, leaveSettingsInShellTab } from "../shell-tabs-actions";
import { closeActiveShellTab, connectShellTabs, getShellTabs, openNewShellTab, resetShellTabsForTests, showLastWorkspaceTab, showShellTab } from "../shell-tabs-store";
import { SHELL_TABS_STORAGE_PREFIX } from "../shell-tabs-storage";
import type { SidebarHistoryScope } from "../sidebar-navigation-history";

const scope: SidebarHistoryScope = { projects: [], workspaces: [], pendingCreates: [] };
const dispatch = (action: Parameters<ReturnType<typeof useWorkspaceStore.getState>["dispatch"]>[0]) =>
  useWorkspaceStore.getState().dispatch(action);
const navigator = { dispatch, openWorkspace: () => {} };
const strip = () => {
  const { tabs, activeId } = getShellTabs();
  return { kinds: tabs.map((tab) => tab.destination.kind), active: tabs.findIndex((tab) => tab.id === activeId) };
};

beforeEach(() => {
  vi.useFakeTimers();
  dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
  resetShellTabsForTests();
});
afterEach(() => {
  setActiveOrganizationSelection(null, null);
  resetShellTabsForTests();
  vi.useRealTimers();
});

it("ends an organization switch's sync even when its restore changes nothing", () => {
  stubStore.set(SHELL_TABS_STORAGE_PREFIX + "org-b", JSON.stringify({
    tabs: [
      { id: "c", destination: { kind: "customize" } },
      { id: "d", destination: { kind: "dashboard" } },
    ],
    activeId: "d",
  }));
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  setActiveOrganizationSelection("org-b", false);
  // Home was already on screen: the restore leaves the store as it was.
  dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
  vi.runAllTimers();
  dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" });
  // Customize lands in the Home tab on screen, not in the other Customize tab.
  expect(strip()).toEqual({ kinds: ["customize", "customize"], active: 1 });
});

it("opens Create without a section where a new tab or the last one closed asks for none", () => {
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  openCreateSection.mockClear();
  openNewShellTab();
  expect(openCreateSection).toHaveBeenCalledExactlyOnceWith();
  // Home is still there to go back to.
  openCreateSection.mockClear();
  closeActiveShellTab();
  expect([strip(), openCreateSection.mock.calls]).toEqual([{ kinds: ["dashboard"], active: 0 }, []]);
  closeActiveShellTab();
  expect(useWorkspaceStore.getState().activePage).toBe("create");
  expect(openCreateSection).toHaveBeenCalledExactlyOnceWith();
});

it.each(["empty", "dashboard", "customize"])("keeps Settings on a switch to %s and goes Back in that organization", (active) => {
  stubStore.clear();
  resetShellTabsForTests();
  const layout = { sidebarCollapsed: false, workbenchCollapsed: false, conversationRatio: 0.6 };
  const tabs = ["dashboard", "customize"].map(kind => ({ id: kind, destination: { kind }, layout }));
  const key = SHELL_TABS_STORAGE_PREFIX + "destination";
  if (active !== "empty") stubStore.set(key, JSON.stringify({ tabs, activeId: active }));
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  for (let round = 0; round < 2; round++) {
    setActiveOrganizationSelection("destination", false);
    keepSettingsInShellTab();
    // Even dispatching Settings again is a no-op.
    dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
    expect(strip()).toEqual(active === "empty"
      ? { kinds: ["settings"], active: 0 }
      : { kinds: tabs.map(tab => tab.id === active ? "settings" : tab.id), active: active === "dashboard" ? 0 : 1 });
    if (active !== "empty") {
      expect(getShellTabs().tabs.map(tab => tab.layout)).toEqual([layout, layout]);
      expect(JSON.parse(stubStore.get(key)!)).toEqual({ tabs, activeId: active });
    }
    vi.runAllTimers();
    if (round === 0) setActiveOrganizationSelection(null, null);
  }
  expect(leaveSettingsInShellTab()).toBe(true);
  expect(useWorkspaceStore.getState().activePage).toBe(active === "empty" ? "dashboard" : active);
});

it("closes Settings to the other organization's neighbouring tab", () => {
  stubStore.clear();
  resetShellTabsForTests();
  const tabs = ["customize", "dashboard"].map(kind => ({ id: kind, destination: { kind } }));
  stubStore.set(SHELL_TABS_STORAGE_PREFIX + "destination", JSON.stringify({ tabs, activeId: "dashboard" }));
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  setActiveOrganizationSelection("destination", false);
  keepSettingsInShellTab();
  vi.runAllTimers();
  closeActiveShellTab();
  expect(strip()).toEqual({ kinds: ["customize"], active: 0 });
  expect(useWorkspaceStore.getState().activePage).toBe("customize");
});

it.each(["workspace", "settings"])("follows a Home restore from %s without replacing the saved Customize tab", (from) => {
  stubStore.clear();
  resetShellTabsForTests();
  const tabs = ["customize", "dashboard"].map(kind => ({ id: kind, destination: { kind } }));
  stubStore.set(SHELL_TABS_STORAGE_PREFIX + "destination", JSON.stringify({ tabs, activeId: "customize" }));
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  dispatch({ type: "OPEN_WORKSPACE", folder: "/old", repoRoot: "/old", chatId: null });
  if (from === "settings") dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  setActiveOrganizationSelection("destination", false);
  expect(strip().kinds).not.toContain("workspace");
  dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
  expect(strip()).toEqual({ kinds: ["customize", "dashboard"], active: 1 });
});

it("uses an open Settings tab when a paired workspace keeps the strip in memory", async () => {
  const { publishRemoteProject, forgetRemoteProject } = await import("../../state/remote-workspace-catalog");
  const folder = "remote://aaaaaaaa-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222223";
  publishRemoteProject(folder, "web");
  stubStore.clear();
  resetShellTabsForTests();
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  const settings = getShellTabs().activeId;
  openNewShellTab();
  dispatch({ type: "OPEN_WORKSPACE", folder, repoRoot: folder, chatId: null });
  setActiveOrganizationSelection("destination", false);
  dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  setActiveOrganizationSelection(null, null);
  keepSettingsInShellTab();
  expect(strip()).toEqual({ kinds: ["settings", "workspace"], active: 0 });
  expect(getShellTabs().activeId).toBe(settings);
  forgetRemoteProject(folder);
});

it("Back on a Settings tab returns that tab to its own page", () => {
  stubStore.set(SHELL_TABS_STORAGE_PREFIX + "personal", JSON.stringify({
    tabs: [
      { id: "t1", destination: { kind: "dashboard" } },
      { id: "t2", destination: { kind: "customize" } },
    ],
    activeId: "t1",
  }));
  resetShellTabsForTests();
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  showShellTab("t2");
  expect(useWorkspaceStore.getState().activePage).toBe("customize");
  dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  expect(strip()).toEqual({ kinds: ["settings", "settings"], active: 1 });

  // The store's one return origin is now t2's Customize; t1 came from Home.
  showShellTab("t1");
  expect(leaveSettingsInShellTab()).toBe(true);
  expect(useWorkspaceStore.getState().activePage).toBe("dashboard");
  expect(strip()).toEqual({ kinds: ["dashboard", "settings"], active: 0 });

  // Showing t2 again captured Home as the store's origin; t2 still goes back
  // to its own Customize.
  showShellTab("t2");
  expect(leaveSettingsInShellTab()).toBe(true);
  expect(useWorkspaceStore.getState().activePage).toBe("customize");
});

it("leaves Settings to the store when the tab opened Settings itself", () => {
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" });
  dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  // The store's own origin keeps the chat, repository and organization checks.
  expect(leaveSettingsInShellTab()).toBe(false);
});

it("keeps another computer's tabs through an organization switch, and saves them by their ids alone", async () => {
  const { publishRemoteProject, forgetRemoteProject } = await import("../../state/remote-workspace-catalog");
  const key = (last: string) => `remote://aaaaaaaa-1111-4111-8111-111111111111/22222222-2222-4222-8222-22222222222${last}`;
  const open = (folder: string) => dispatch({ type: "OPEN_WORKSPACE", folder, repoRoot: folder, chatId: null });
  for (const last of ["1", "2"]) publishRemoteProject(key(last), "web");
  stubStore.clear(); resetShellTabsForTests();
  connectShellTabs({ scope, workspaces: [], loading: false, navigator });
  open(key("1"));
  openNewShellTab(); open(key("2"));
  const folders = () => getShellTabs().tabs.map(({ destination }) => destination.kind === "workspace" ? destination.folder : destination.kind);
  expect(folders()).toEqual([key("1"), key("2")]);
  const active = getShellTabs().activeId;
  setActiveOrganizationSelection("org-c", false); dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" }); vi.runAllTimers();
  expect(folders()).toEqual(["dashboard"]);
  setActiveOrganizationSelection(null, null); open(key("2")); vi.runAllTimers();
  expect(folders()).toEqual([key("1"), key("2")]);
  expect(getShellTabs().activeId).toBe(active);
  const saved = JSON.stringify([...stubStore]);
  expect([saved.includes(key("1")), saved.includes(key("2")), saved.includes("web")]).toEqual([true, true, false]);
  // Forgotten while the other organization was shown: its tab doesn't come back.
  setActiveOrganizationSelection("org-c", false); dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" }); vi.runAllTimers();
  forgetRemoteProject(key("1"));
  setActiveOrganizationSelection(null, null); open(key("2")); vi.runAllTimers();
  expect(folders()).toEqual([key("2")]);
  forgetRemoteProject(key("2"));
});

it("puts an archived workspace's own tab back in front and leaves the others as they were", () => {
  const row = (name: string) => ({ id: name, path: `/repo/${name}`, repoRoot: "/repo", repoSlug: "repo", branch: name, archivedAt: null }) as unknown as Workspace;
  const workspaces = ["a", "b", "c"].map(row);
  const openWorkspace = ({ path, repoRoot }: { path: string; repoRoot: string }) =>
    dispatch({ type: "OPEN_WORKSPACE", folder: path, repoRoot, chatId: null });
  const connect = (names: string[]) => {
    stubStore.clear();
    resetShellTabsForTests();
    connectShellTabs({ scope: { ...scope, workspaces }, workspaces, loading: false, navigator: { dispatch, openWorkspace } });
    names.forEach((name, index) => {
      if (index) openNewShellTab();
      openWorkspace(workspaces.find((workspace) => workspace.id === name)!);
    });
  };
  const folders = () => getShellTabs().tabs.map(({ destination }) => destination.kind === "workspace" ? destination.folder : destination.kind);
  const active = () => getShellTabs().tabs.find((tab) => tab.id === getShellTabs().activeId)?.destination;

  connect(["a", "b", "c"]);
  showShellTab(getShellTabs().tabs[1].id);
  const before = getShellTabs();
  const reopen = closeShellTabsForWorkspace("/repo/b")!;
  expect(folders()).toEqual(["/repo/a", "/repo/c"]);
  reopen(workspaces[1]);
  expect(getShellTabs()).toEqual(before);

  // Not in front: the tab on screen stays.
  const reopenBehind = closeShellTabsForWorkspace("/repo/b")!;
  reopenBehind();
  expect(folders()).toEqual(["/repo/a", "/repo/b", "/repo/c"]);
  expect(active()).toEqual({ kind: "workspace", folder: "/repo/c" });

  // Its only tab: the neighbour that stood in for it goes again.
  connect(["b"]);
  const reopenOnly = closeShellTabsForWorkspace("/repo/b")!;
  openWorkspace(workspaces[0]);
  expect(folders()).toEqual(["/repo/a"]);
  reopenOnly(workspaces[1]);
  expect(folders()).toEqual(["/repo/b"]);
  expect(active()).toEqual({ kind: "workspace", folder: "/repo/b" });
});

it("puts an archived workspace's tab back into the strip it was closed in", () => {
  stubStore.clear();
  const workspaces = [{ id: "a", path: "/repo/a", repoRoot: "/repo", repoSlug: "repo", branch: "a", archivedAt: null }] as unknown as Workspace[];
  resetShellTabsForTests();
  const openWorkspace = ({ path, repoRoot }: { path: string; repoRoot: string }) =>
    dispatch({ type: "OPEN_WORKSPACE", folder: path, repoRoot, chatId: null });
  connectShellTabs({ scope: { ...scope, workspaces }, workspaces, loading: false, navigator: { dispatch, openWorkspace } });
  openWorkspace(workspaces[0]);
  openNewShellTab();
  const reopen = closeShellTabsForWorkspace("/repo/a")!;
  expect(strip().kinds).toEqual(["create"]);
  setActiveOrganizationSelection("org-d", false);
  dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
  vi.runAllTimers();
  // An Undo wants it on screen, but this strip has nowhere for it.
  reopen(workspaces[0]);
  expect(strip().kinds).toEqual(["dashboard"]);
  setActiveOrganizationSelection(null, null);
  expect(strip().kinds).toEqual(["workspace", "create"]);
});

it("opens an archived workspace's tab as history and waits for the archive list before closing one", () => {
  const row = (path: string, archivedAt: number | null) => ({ id: path, path, repoRoot: "/repo", repoSlug: "repo", branch: "b", archivedAt }) as unknown as Workspace;
  const local = row("/repo/old", 5), cloud = row("cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", 5);
  const opened: unknown[] = [];
  const openWorkspace = (workspace: { path: string; repoRoot: string }) => {
    opened.push(workspace);
    dispatch({ type: "OPEN_WORKSPACE", folder: workspace.path, repoRoot: workspace.repoRoot, chatId: null });
  };
  const layout = { sidebarCollapsed: false, workbenchCollapsed: false, conversationRatio: null };
  stubStore.clear();
  stubStore.set(SHELL_TABS_STORAGE_PREFIX + "personal", JSON.stringify({ activeId: "home", tabs: [
    { id: "home", destination: { kind: "dashboard" }, layout },
    ...[local.path, cloud.path, "/repo/gone"].map((folder, index) => ({ id: `w${index}`, destination: { kind: "workspace", folder }, layout })),
  ] }));
  resetShellTabsForTests();
  const connect = (history: { workspaces: Workspace[]; loading: boolean }) =>
    connectShellTabs({ scope, workspaces: [], history, loading: false, navigator: { dispatch, openWorkspace } });
  connect({ workspaces: [], loading: true });
  showShellTab("w0");
  expect([strip().kinds.length, opened]).toEqual([4, []]);
  // The row itself: its archive time is what keeps opening it from starting anything.
  connect({ workspaces: [local, cloud], loading: false });
  expect(opened).toEqual([local]);
  showShellTab("w1");
  expect(opened).toEqual([local, cloud]);
  expect(strip().active).toBe(2);
  showShellTab("w2");
  expect(strip().kinds).toEqual(["dashboard", "workspace", "workspace"]);
});

it("doesn't go back to a workspace that was archived since", () => {
  const live = { id: "a", path: "/repo/a", repoRoot: "/repo", repoSlug: "repo", branch: "a", archivedAt: null } as unknown as Workspace;
  const openWorkspace = ({ path, repoRoot }: { path: string; repoRoot: string }) =>
    dispatch({ type: "OPEN_WORKSPACE", folder: path, repoRoot, chatId: null });
  const connect = (workspaces: Workspace[], history: Workspace[]) => connectShellTabs({
    scope: { ...scope, workspaces }, workspaces, history: { workspaces: history, loading: false }, loading: false, navigator: { dispatch, openWorkspace },
  });
  stubStore.clear();
  resetShellTabsForTests();
  connect([live], []);
  openWorkspace(live);
  // The tab moves on, then the workspace is archived from Home.
  dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" });
  closeShellTabsForWorkspace(live.path);
  connect([], [{ ...live, archivedAt: 5 }]);
  showLastWorkspaceTab();
  expect(useWorkspaceStore.getState().activePage).toBe("create");
  goBackInShellHistory();
  expect(useWorkspaceStore.getState().activePage).toBe("customize");
  goBackInShellHistory();
  expect(useWorkspaceStore.getState().activePage).not.toBe("workspace");
});
