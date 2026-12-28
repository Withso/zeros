// Scoped navigation regression coverage: repository and workspace round trips
// must restore their own destination and publish it in one Zustand notification.
import { describe, expect, it, vi } from "vitest";

const activeOrganization = vi.hoisted(() => ({ id: "origin-org" as string | null }));
vi.mock("../../features/team/active-team", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/team/active-team")>()),
  getActiveTeamId: () => activeOrganization.id,
}));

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

import {
  selectActiveFolder,
  selectLastWorkspaceFolderForRepo,
  selectRepoPageView,
  useWorkspaceStore,
} from "../workspace-store";
import { resolveWorkspacePresentationFolder } from "../workspace-resolution";
import type { ChatThread } from "../store";
import { resolveRepoWorkspaceDestination } from "../../shell/workspace-tabs";

let sequence = 0;
function identities() {
  sequence += 1;
  return {
    projectA: `project-a-${sequence}`,
    projectB: `project-b-${sequence}`,
    rootA: `/repo-a-${sequence}`,
    rootB: `/repo-b-${sequence}`,
  };
}

describe("scoped navigation memory", () => {
  it.each([
    ["Local", "/repo/child-browser", "local-child"],
    ["cloud", "cloud://owner/project/workspace", "cloud-child"],
  ])("returns Settings to the originating %s workspace without losing identity", (_placement, folder, chatId) => {
    const original = useWorkspaceStore.getState();
    try {
      const chat = { id: chatId, folder, agentId: "codex", agentName: "Codex", model: null,
        effort: "high", permissionMode: "auto", title: "Child Browser", createdAt: 1, updatedAt: 1 } as ChatThread;
      useWorkspaceStore.setState({
        activePage: "workspace",
        activeChatId: chatId,
        lastWorkspaceFolder: folder,
        lastHomePage: "dashboard",
        settingsReturn: null,
        chats: [...original.chats, chat],
      });
      const { dispatch } = useWorkspaceStore.getState();
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      expect(useWorkspaceStore.getState().settingsReturn?.page).toBe("workspace");

      dispatch({ type: "RETURN_FROM_SETTINGS" });

      const restored = useWorkspaceStore.getState();
      expect(restored.activePage).toBe("workspace");
      expect(restored.activeChatId).toBe(chatId);
      expect(restored.lastWorkspaceFolder).toBe(folder);
      expect(restored.settingsReturn).toBeNull();
    } finally {
      useWorkspaceStore.setState(original, true);
    }
  });
  it.each([
    ["Local", "/repo/prepared-worktree", "local-prepared"],
    ["cloud", "cloud://origin-org/project/prepared", "cloud-prepared"],
  ])("keeps a prepared %s workspace presentable across a Settings round trip", (_placement, folder, chatId) => {
    const original = useWorkspaceStore.getState();
    try {
      activeOrganization.id = "origin-org";
      const chat = { id: chatId, folder, agentId: "codex", agentName: "Codex", model: null,
        effort: "high", permissionMode: "auto", title: "Untitled", createdAt: 1, updatedAt: 1 } as ChatThread;
      useWorkspaceStore.setState({
        activePage: "workspace",
        activeChatId: chatId,
        lastWorkspaceFolder: folder,
        settingsReturn: null,
        pendingWorkspaceValidationFolder: folder,
        chats: [...original.chats, chat],
      });
      const presentedFolder = () => {
        const state = useWorkspaceStore.getState();
        return resolveWorkspacePresentationFolder({
          activeFolder: selectActiveFolder(state),
          hasResolvedWorkspace: false,
          isProvisioning: false,
          pendingValidationFolder: state.pendingWorkspaceValidationFolder,
          hasLiveChatAtActiveFolder: state.chats.some((entry) => !entry.archived && entry.folder === folder),
        });
      };
      expect(presentedFolder()).toBe(folder);
      const { dispatch } = useWorkspaceStore.getState();
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      dispatch({ type: "RETURN_FROM_SETTINGS" });

      expect(useWorkspaceStore.getState().activePage).toBe("workspace");
      expect(useWorkspaceStore.getState().pendingWorkspaceValidationFolder).toBe(folder);
      expect(presentedFolder()).toBe(folder);
    } finally {
      useWorkspaceStore.setState(original, true);
    }
  });

  it("does not revive a prepared destination when Settings returns elsewhere", () => {
    const original = useWorkspaceStore.getState();
    try {
      const folder = "/repo/prepared-elsewhere";
      const chat = { id: "prepared-elsewhere", folder, agentId: "codex", agentName: "Codex", model: null,
        effort: "high", permissionMode: "auto", title: "Untitled", createdAt: 1, updatedAt: 1 } as ChatThread;
      useWorkspaceStore.setState({
        activePage: "workspace",
        activeChatId: chat.id,
        lastWorkspaceFolder: folder,
        settingsReturn: null,
        pendingWorkspaceValidationFolder: folder,
        chats: [...original.chats, chat],
      });
      const { dispatch } = useWorkspaceStore.getState();
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      useWorkspaceStore.setState({ activeChatId: null, lastWorkspaceFolder: "/repo/other" });
      dispatch({ type: "RETURN_FROM_SETTINGS" });

      expect(useWorkspaceStore.getState().activePage).toBe("dashboard");
      expect(useWorkspaceStore.getState().pendingWorkspaceValidationFolder).toBeNull();
    } finally {
      useWorkspaceStore.setState(original, true);
    }
  });

  it("falls back to Dashboard for direct Settings launches and stale workspace origins", () => {
    const original = useWorkspaceStore.getState();
    try {
      useWorkspaceStore.setState({ activePage: "settings", settingsReturn: null });
      useWorkspaceStore.getState().dispatch({ type: "RETURN_FROM_SETTINGS" });
      expect(useWorkspaceStore.getState().activePage).toBe("dashboard");

      useWorkspaceStore.setState({
        activePage: "workspace",
        activeChatId: "origin-chat",
        lastWorkspaceFolder: "/repo/origin",
        settingsReturn: null,
        chats: [...original.chats,
          { id: "origin-chat", folder: "/repo/origin", agentId: "codex", agentName: "Codex", model: null,
            effort: "high", permissionMode: "auto", title: "Origin", createdAt: 1, updatedAt: 1 } as ChatThread,
          { id: "other-chat", folder: "/repo/other", agentId: "codex", agentName: "Codex", model: null,
            effort: "high", permissionMode: "auto", title: "Other", createdAt: 1, updatedAt: 1 } as ChatThread],
      });
      const { dispatch } = useWorkspaceStore.getState();
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      useWorkspaceStore.setState({ activeChatId: "other-chat", lastWorkspaceFolder: "/repo/other" });
      dispatch({ type: "RETURN_FROM_SETTINGS" });
      expect(useWorkspaceStore.getState().activePage).toBe("dashboard");
      expect(useWorkspaceStore.getState().activeChatId).toBe("other-chat");
      expect(useWorkspaceStore.getState().lastWorkspaceFolder).toBe("/repo/other");

      useWorkspaceStore.setState({
        activePage: "workspace",
        activeChatId: "origin-chat",
        lastWorkspaceFolder: "/repo/origin",
        settingsReturn: null,
      });
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      useWorkspaceStore.setState({
        activeChatId: null,
        lastWorkspaceFolder: null,
        chats: useWorkspaceStore.getState().chats.filter((chat) => chat.id !== "origin-chat"),
      });
      dispatch({ type: "RETURN_FROM_SETTINGS" });
      expect(useWorkspaceStore.getState().activePage).toBe("dashboard");
      expect(useWorkspaceStore.getState().activeChatId).toBeNull();
    } finally {
      useWorkspaceStore.setState(original, true);
    }
  });

  it("does not restore a cloud workspace after its organization changes in Settings", () => {
    const original = useWorkspaceStore.getState();
    const previousOrganization = activeOrganization.id;
    try {
      activeOrganization.id = "origin-org";
      const folder = "cloud://origin-org/project/workspace";
      const chat = { id: "cloud-origin-chat", folder, agentId: "codex", agentName: "Codex", model: null,
        effort: "high", permissionMode: "auto", title: "Origin", createdAt: 1, updatedAt: 1 } as ChatThread;
      useWorkspaceStore.setState({
        activePage: "workspace",
        activeChatId: chat.id,
        lastWorkspaceFolder: folder,
        settingsReturn: null,
        chats: [...original.chats, chat],
      });
      const { dispatch } = useWorkspaceStore.getState();
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      activeOrganization.id = "new-org";
      dispatch({ type: "RETURN_FROM_SETTINGS" });

      expect(useWorkspaceStore.getState().activePage).toBe("dashboard");
    } finally {
      activeOrganization.id = previousOrganization;
      useWorkspaceStore.setState(original, true);
    }
  });

  it("still restores a Local workspace when the selected organization changes in Settings", () => {
    const original = useWorkspaceStore.getState();
    const previousOrganization = activeOrganization.id;
    try {
      activeOrganization.id = "origin-org";
      const folder = "/repo/local";
      const chat = { id: "local-origin-chat", folder, agentId: "codex", agentName: "Codex", model: null,
        effort: "high", permissionMode: "auto", title: "Origin", createdAt: 1, updatedAt: 1 } as ChatThread;
      useWorkspaceStore.setState({
        activePage: "workspace",
        activeChatId: chat.id,
        lastWorkspaceFolder: folder,
        settingsReturn: null,
        chats: [...original.chats, chat],
      });
      const { dispatch } = useWorkspaceStore.getState();
      dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      activeOrganization.id = "new-org";
      dispatch({ type: "RETURN_FROM_SETTINGS" });

      expect(useWorkspaceStore.getState().activePage).toBe("workspace");
    } finally {
      activeOrganization.id = previousOrganization;
      useWorkspaceStore.setState(original, true);
    }
  });

  it("distinguishes navigation from boot hydration when retiring a pending link", () => {
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "OPEN_WORKSPACE", folder: "/boot", repoRoot: "/boot", chatId: null });
    const before = useWorkspaceStore.getState().navigationVersion ?? 0;
    const chat = { id: "boot-hydrated", folder: "/boot", agentId: "codex", agentName: "Codex",
      model: null, effort: "high", permissionMode: "auto", title: "Boot", createdAt: 1, updatedAt: 1 } as ChatThread;
    dispatch({ type: "HYDRATE_CHATS", chats: [chat], activeChatId: chat.id });
    expect(useWorkspaceStore.getState().navigationVersion ?? 0).toBe(before);
    dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
    dispatch({ type: "SET_ACTIVE_PAGE", page: "workspace" });
    expect(useWorkspaceStore.getState().navigationVersion).toBe(before + 2);
  });
  it("publishes a linked chat, its workspace and the passive fence atomically", () => {
    const workspace = { id: "ws_link", path: "/linked", repoRoot: "/repo", repoSlug: "repo" } as import("../../platform/git").Workspace;
    const chat = { id: "linked-chat", folder: "/linked", title: "Linked", createdAt: 1, updatedAt: 1,
      agentId: "codex", agentName: "Codex", model: null, effort: "high", permissionMode: "auto" } as ChatThread;
    const notifications: unknown[] = [];
    const stop = useWorkspaceStore.subscribe(state => notifications.push({
      folder: state.lastWorkspaceFolder, id: state.activeChatId,
      exists: state.chats.some(row => row.id === chat.id), passive: state.localLinkNavigation?.passive,
    }));
    useWorkspaceStore.getState().dispatch({ type: "OPEN_LOCAL_LINK", workspace, folder: workspace.path, chat });
    stop();
    expect(notifications).toEqual([{ folder: "/linked", id: chat.id, exists: true, passive: true }]);
    const count = useWorkspaceStore.getState().chats.length;
    useWorkspaceStore.getState().dispatch({ type: "OPEN_LOCAL_LINK", workspace, folder: workspace.path, chat: null });
    expect(useWorkspaceStore.getState().chats).toHaveLength(count);
    expect(useWorkspaceStore.getState().activeChatId).toBeNull();
    useWorkspaceStore.getState().dispatch({ type: "ACTIVATE_LOCAL_LINK", folder: "/other" });
    expect(useWorkspaceStore.getState().localLinkNavigation?.passive).toBe(true);
    useWorkspaceStore.getState().dispatch({ type: "ACTIVATE_LOCAL_LINK", folder: "/linked" });
    expect(useWorkspaceStore.getState().localLinkNavigation?.passive).toBe(false);
    useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: "/ordinary", repoRoot: "/repo", chatId: null });
    expect(useWorkspaceStore.getState().localLinkNavigation).toBeUndefined();
  });
  it("retargets a repository-only top-bar filter in the same workspace-open notification", () => {
    const { projectA, projectB, rootA, rootB } = identities();
    const projects = [
      {
        id: projectA,
        name: "Alpha",
        repoRoot: rootA,
        repoSlug: `alpha-${sequence}`,
        originUrl: null,
        addedAt: sequence,
      },
      {
        id: projectB,
        name: "Beta",
        repoRoot: rootB,
        repoSlug: `beta-${sequence}`,
        originUrl: null,
        addedAt: sequence,
      },
    ];
    stubStore.set("zeros-projects-v1", JSON.stringify(projects));
    stubStore.set("zeros-projects-v1-backup", JSON.stringify(projects));
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({
      type: "SET_WORKSPACE_LIST_FILTER",
      filter: `repo:${projectA}`,
    });
    const snapshots: Array<[string, string]> = [];
    const stop = useWorkspaceStore.subscribe((state) => {
      snapshots.push([state.activePage, state.workspaceListFilter]);
    });

    try {
      dispatch({
        type: "OPEN_WORKSPACE",
        folder: `${rootB}/worktree`,
        repoRoot: rootB,
        chatId: null,
      });
      expect(snapshots).toEqual([["workspace", `repo:${projectB}`]]);
    } finally {
      stop();
      stubStore.delete("zeros-projects-v1");
      stubStore.delete("zeros-projects-v1-backup");
    }
  });

  it("preserves Grouped, Ungrouped, and Active when opening another repository", () => {
    const { rootA } = identities();
    const { dispatch } = useWorkspaceStore.getState();
    for (const filter of ["grouped", "ungrouped", "active"] as const) {
      dispatch({ type: "SET_WORKSPACE_LIST_FILTER", filter });
      dispatch({
        type: "OPEN_WORKSPACE",
        folder: `${rootA}/${filter}`,
        repoRoot: rootA,
        chatId: null,
      });
      expect(useWorkspaceStore.getState().workspaceListFilter).toBe(filter);
    }
  });

  it("records only an explicit workspace action, not navigation or tab selection", () => {
    const { rootA } = identities();
    const folder = `${rootA}/worktree`;
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "RECORD_WORKSPACE_ACTIVITY", folder, at: 123 });
    const recorded = useWorkspaceStore.getState().workspaceActivityByFolder;

    dispatch({
      type: "OPEN_WORKSPACE",
      folder,
      repoRoot: rootA,
      chatId: null,
    });
    dispatch({ type: "SET_ACTIVE_CHAT", id: null });
    dispatch({ type: "SET_ACTIVE_PAGE", page: "workspace" });
    dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id: "files" });

    expect(useWorkspaceStore.getState().workspaceActivityByFolder).toBe(
      recorded,
    );
    expect(recorded).toEqual(expect.objectContaining({ [folder]: 123 }));
  });

  it("keeps rapid activity writes strictly ordered when the wall clock ties", () => {
    const { rootA } = identities();
    const first = `${rootA}/first`;
    const second = `${rootA}/second`;
    const now = vi.spyOn(Date, "now").mockReturnValue(5_000);
    try {
      const { dispatch } = useWorkspaceStore.getState();
      dispatch({ type: "RECORD_WORKSPACE_ACTIVITY", folder: first });
      dispatch({ type: "RECORD_WORKSPACE_ACTIVITY", folder: second });
      const activity = useWorkspaceStore.getState().workspaceActivityByFolder;
      expect(activity[second]).toBeGreaterThan(activity[first]);
    } finally {
      now.mockRestore();
    }
  });

  it("opens Create atomically without replacing Home memory and can clear a removed target", () => {
    const { projectA, projectB, rootA } = identities();
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA });
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: `${rootA}/leaving`,
      repoRoot: rootA,
      chatId: null,
    });

    dispatch({ type: "OPEN_CREATE_PAGE", projectId: projectB });
    expect(useWorkspaceStore.getState()).toMatchObject({
      activePage: "create",
      lastHomePage: "repo",
      activeRepoId: projectA,
      createWorkspaceProjectId: projectB,
      lastWorkspaceFolder: `${rootA}/leaving`,
    });

    dispatch({ type: "OPEN_CREATE_PAGE", clearWorkspaceTarget: true });
    expect(useWorkspaceStore.getState()).toMatchObject({
      activePage: "create",
      lastHomePage: "repo",
      activeChatId: null,
      newAgentFolder: null,
      lastWorkspaceFolder: null,
    });
  });

  it("restores each repository's own last workspace after A → B → A", () => {
    const { rootA, rootB } = identities();
    const worktreeA = `${rootA}/worktree-one`;
    const worktreeB = `${rootB}/worktree-two`;
    const { dispatch } = useWorkspaceStore.getState();

    dispatch({
      type: "OPEN_WORKSPACE",
      folder: worktreeA,
      repoRoot: rootA,
      chatId: null,
    });
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: worktreeB,
      repoRoot: rootB,
      chatId: null,
    });

    const state = useWorkspaceStore.getState();
    expect(selectLastWorkspaceFolderForRepo(state, rootA)).toBe(worktreeA);
    expect(selectLastWorkspaceFolderForRepo(state, rootB)).toBe(worktreeB);
    expect(selectLastWorkspaceFolderForRepo(state, "/never-opened")).toBeNull();
  });

  it("does not turn a fresh repository selection into an original-folder chat", () => {
    const { projectA, rootA } = identities();
    const project = {
      id: projectA,
      name: "Fresh repository",
      repoRoot: rootA,
      repoSlug: `fresh-${sequence}`,
      originUrl: null,
      addedAt: sequence,
    };
    const state = useWorkspaceStore.getState();
    for (const cachedWorkspaces of [undefined, []]) {
      expect(
        resolveRepoWorkspaceDestination({
          project,
          rememberedFolder: selectLastWorkspaceFolderForRepo(state, rootA),
          cachedWorkspaces,
        }),
      ).toBeNull();
    }

    state.dispatch({
      type: "OPEN_WORKSPACE",
      folder: rootA,
      repoRoot: rootA,
      chatId: null,
    });
    expect(
      resolveRepoWorkspaceDestination({
        project,
        rememberedFolder: selectLastWorkspaceFolderForRepo(
          useWorkspaceStore.getState(),
          rootA,
        ),
        cachedWorkspaces: [],
      }),
    ).toBeNull();
  });

  it("publishes a worktree-less repository and its selected filter atomically", () => {
    const { projectA, projectB } = identities();
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA });
    dispatch({ type: "SET_WORKSPACE_LIST_FILTER", filter: `repo:${projectA}` });
    const snapshots: Array<[string, string | null, string]> = [];
    const stop = useWorkspaceStore.subscribe((state) => {
      snapshots.push([
        state.activePage,
        state.activeRepoId,
        state.workspaceListFilter,
      ]);
    });
    try {
      dispatch({
        type: "OPEN_REPO_PAGE",
        projectId: projectB,
        workspaceListFilter: `repo:${projectB}`,
      });
      expect(snapshots).toEqual([["repo", projectB, `repo:${projectB}`]]);
    } finally {
      stop();
    }
  });

  it("keeps repository hub tabs isolated and restores them on route open", () => {
    const { projectA, projectB } = identities();
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA, view: "git" });
    dispatch({
      type: "OPEN_REPO_PAGE",
      projectId: projectB,
      view: "environment",
    });
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA });

    const state = useWorkspaceStore.getState();
    expect(state.activePage).toBe("repo");
    expect(state.activeRepoId).toBe(projectA);
    expect(selectRepoPageView(state, projectA)).toBe("git");
    expect(selectRepoPageView(state, projectB)).toBe("environment");
  });

  it("publishes a repository tab change once and retains it across repository switches", () => {
    const { projectA, projectB } = identities();
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA, view: "git" });
    const snapshots: string[] = [];
    const stop = useWorkspaceStore.subscribe((state) => {
      snapshots.push(selectRepoPageView(state, projectA));
    });
    dispatch({
      type: "SET_REPO_PAGE_VIEW",
      projectId: projectA,
      view: "actions",
    });
    stop();
    expect(snapshots).toEqual(["actions"]);
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectB, view: "files" });
    expect(selectRepoPageView(useWorkspaceStore.getState(), projectB)).toBe(
      "files",
    );
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA });
    expect(selectRepoPageView(useWorkspaceStore.getState(), projectA)).toBe(
      "actions",
    );

    const unchanged = useWorkspaceStore.getState();
    dispatch({
      type: "SET_REPO_PAGE_VIEW",
      projectId: projectA,
      view: "actions",
    });
    expect(useWorkspaceStore.getState()).toBe(unchanged);
  });

  it("returns from a workspace to Home's complete previous destination", () => {
    const { projectA, rootA } = identities();
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA, view: "paths" });
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: rootA,
      repoRoot: rootA,
      chatId: null,
    });
    dispatch({ type: "OPEN_HOME" });

    expect(useWorkspaceStore.getState()).toMatchObject({
      activePage: "repo",
      activeRepoId: projectA,
      lastHomePage: "repo",
    });
    expect(selectRepoPageView(useWorkspaceStore.getState(), projectA)).toBe(
      "paths",
    );
  });

  it("publishes repo route + identity + explicit view in one notification", () => {
    const { projectA } = identities();
    const snapshots: Array<[string, string | null, string]> = [];
    const stop = useWorkspaceStore.subscribe((state) => {
      snapshots.push([
        state.activePage,
        state.activeRepoId,
        selectRepoPageView(state, projectA),
      ]);
    });

    useWorkspaceStore.getState().dispatch({
      type: "OPEN_REPO_PAGE",
      projectId: projectA,
      view: "actions",
    });
    stop();

    expect(snapshots).toEqual([["repo", projectA, "actions"]]);
  });

  it("publishes a newly-created workspace route and chat atomically", () => {
    const { rootA } = identities();
    const folder = `${rootA}/new-worktree`;
    const chat = { id: `new-chat-${sequence}`, folder } as ChatThread;
    const snapshots: Array<[string, string | null, string | null]> = [];
    const stop = useWorkspaceStore.subscribe((state) => {
      snapshots.push([
        state.activePage,
        state.activeChatId,
        state.lastWorkspaceByRepoRoot[rootA] ?? null,
      ]);
    });

    useWorkspaceStore.getState().dispatch({
      type: "ADD_CHAT",
      chat,
      openWorkspace: { repoRoot: rootA },
    });
    stop();

    expect(snapshots).toEqual([["workspace", chat.id, folder]]);
  });

  it("repoints the active workspace without leaving a Home page (preservePage)", () => {
    // Regression: archiving the active workspace FROM the Dashboard used to yank
    // the user into the workspace view. The archive repoint now dispatches
    // OPEN_WORKSPACE with `preservePage`, fixing the underlying target (→ Local
    // main) while keeping whatever full-window page is showing.
    const { rootA } = identities();
    const worktree = `${rootA}/archived-worktree`;
    const { dispatch } = useWorkspaceStore.getState();

    // Open the workspace we're about to archive, then walk over to the Dashboard.
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: worktree,
      repoRoot: rootA,
      chatId: null,
    });
    dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
    expect(useWorkspaceStore.getState().activePage).toBe("dashboard");

    // The archive repoint: move the active target to Local main, stay put.
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: rootA,
      repoRoot: rootA,
      chatId: null,
      preservePage: true,
    });

    const state = useWorkspaceStore.getState();
    expect(state.activePage).toBe("dashboard"); // stayed on the Dashboard
    expect(state.lastWorkspaceFolder).toBe(rootA); // but repointed off the worktree
    expect(state.newAgentFolder).toBe(rootA);
  });

  it("a normal OPEN_WORKSPACE (no preservePage) still opens the workspace view", () => {
    const { rootA } = identities();
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: rootA,
      repoRoot: rootA,
      chatId: null,
    });
    expect(useWorkspaceStore.getState().activePage).toBe("workspace");
  });

  it("confirms only the still-active cold workspace target", () => {
    const { rootA, rootB } = identities();
    const folderA = `${rootA}/cold-worktree`;
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: folderA,
      repoRoot: rootA,
      chatId: null,
      validationPending: true,
    });
    expect(useWorkspaceStore.getState().pendingWorkspaceValidationFolder).toBe(
      folderA,
    );

    dispatch({ type: "CONFIRM_WORKSPACE_TARGET", folder: `${rootB}/stale` });
    expect(useWorkspaceStore.getState().pendingWorkspaceValidationFolder).toBe(
      folderA,
    );

    dispatch({ type: "CONFIRM_WORKSPACE_TARGET", folder: folderA });
    expect(
      useWorkspaceStore.getState().pendingWorkspaceValidationFolder,
    ).toBeNull();
  });

  it("prunes removed repo memories and leaves no dead repo route", () => {
    const { projectA, rootA } = identities();
    const workspaceRoot = `${rootA}/worktree`;
    const folder = `${workspaceRoot}/packages/app`;
    const chat = {
      id: `removed-chat-${sequence}`,
      folder,
    } as ChatThread;
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA, view: "git" });
    dispatch({
      type: "OPEN_WORKSPACE",
      folder,
      repoRoot: rootA,
      chatId: null,
    });
    dispatch({ type: "ADD_CHAT", chat });
    dispatch({
      type: "RECORD_WORKSPACE_ACTIVITY",
      folder,
      at: 1_001,
    });
    dispatch({
      type: "ADD_WORKBENCH_TAB",
      tab: {
        id: `removed-file-${sequence}`,
        type: "files",
        title: "removed.ts",
        filePath: "removed.ts",
      },
    });
    dispatch({ type: "OPEN_REPO_PAGE", projectId: projectA });

    dispatch({
      type: "REMOVE_REPO_UI_STATE",
      projectId: projectA,
      repoRoot: rootA,
      workspaceFolders: [workspaceRoot],
    });

    const state = useWorkspaceStore.getState();
    expect(state.activePage).toBe("dashboard");
    expect(state.activeRepoId).toBeNull();
    expect(state.activeChatId).toBeNull();
    expect(state.lastHomePage).toBe("dashboard");
    expect(state.repoPageViewByProject[projectA]).toBeUndefined();
    expect(state.lastWorkspaceByRepoRoot[rootA]).toBeUndefined();
    expect(state.activeChatByFolder[folder]).toBeUndefined();
    expect(state.workspaceActivityByFolder[folder]).toBeUndefined();
    expect(state.workbenchByScope[folder]).toBeUndefined();
  });

  it("prunes a deleted workspace while keeping its repository on main", () => {
    const { rootA } = identities();
    const workspaceRoot = `${rootA}/deleted-worktree`;
    const folder = `${workspaceRoot}/packages/app`;
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({
      type: "OPEN_WORKSPACE",
      folder,
      repoRoot: rootA,
      chatId: null,
    });
    dispatch({ type: "RESET_WORKBENCH_TABS" });
    dispatch({
      type: "RECORD_WORKSPACE_ACTIVITY",
      folder,
      at: 1_002,
    });
    dispatch({
      type: "REMOVE_WORKSPACE_UI_STATE",
      folder: workspaceRoot,
      repoRoot: rootA,
    });

    const state = useWorkspaceStore.getState();
    expect(state.lastWorkspaceByRepoRoot[rootA]).toBe(rootA);
    expect(state.activeChatByFolder[folder]).toBeUndefined();
    expect(state.workspaceActivityByFolder[folder]).toBeUndefined();
    expect(state.workbenchByScope[folder]).toBeUndefined();
    expect(state.lastWorkspaceFolder).toBe(rootA);
  });

  it("keeps the last linked checkout when its repository moves", () => {
    const { rootA, rootB } = identities();
    const folder = "/external/linked";
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "OPEN_WORKSPACE", folder, repoRoot: rootA, chatId: null });
    dispatch({ type: "MOVE_WORKSPACE_UI_STATE", fromFolder: rootA, toFolder: rootB, repoRoot: rootA });
    const { lastWorkspaceByRepoRoot } = useWorkspaceStore.getState();
    expect(lastWorkspaceByRepoRoot[rootA]).toBeUndefined();
    expect(lastWorkspaceByRepoRoot[rootB]).toBe(folder);
  });

  it("moves restored workspace chats and folder-keyed navigation atomically", () => {
    const { rootA } = identities();
    const fromFolder = `${rootA}/archived-worktree`;
    const fromSubdir = `${fromFolder}/packages/app`;
    const toFolder = `${fromFolder}-2`;
    const toSubdir = `${toFolder}/packages/app`;
    const chat = {
      id: `moved-chat-${sequence}`,
      folder: fromSubdir,
    } as ChatThread;
    const snapshots: Array<[string | undefined, string | undefined]> = [];
    const { dispatch } = useWorkspaceStore.getState();
    dispatch({ type: "ADD_CHAT", chat });
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: fromSubdir,
      repoRoot: rootA,
      chatId: chat.id,
    });
    dispatch({ type: "RESET_WORKBENCH_TABS" });
    dispatch({
      type: "RECORD_WORKSPACE_ACTIVITY",
      folder: fromSubdir,
      at: 1_003,
    });
    const stop = useWorkspaceStore.subscribe((state) => {
      snapshots.push([
        state.chats.find((entry) => entry.id === chat.id)?.folder,
        state.lastWorkspaceByRepoRoot[rootA],
      ]);
    });

    dispatch({
      type: "MOVE_WORKSPACE_UI_STATE",
      fromFolder,
      toFolder,
      repoRoot: rootA,
    });
    stop();

    const state = useWorkspaceStore.getState();
    expect(snapshots).toEqual([[toSubdir, toSubdir]]);
    expect(state.lastWorkspaceFolder).toBe(toSubdir);
    expect(state.chats.find((entry) => entry.id === chat.id)?.folder).toBe(
      toSubdir,
    );
    expect(state.activeChatByFolder[fromSubdir]).toBeUndefined();
    expect(state.activeChatByFolder[toSubdir]).toBe(chat.id);
    expect(state.workspaceActivityByFolder[fromSubdir]).toBeUndefined();
    expect(state.workspaceActivityByFolder[toSubdir]).toBe(1_003);
    expect(state.workbenchByScope[fromSubdir]).toBeUndefined();
    expect(state.workbenchByScope[toSubdir]).toBeDefined();
  });

  it("preserves UI state owned by a registered repository nested in a deleted workspace", () => {
    const { projectA, rootA } = identities();
    const workspaceRoot = `${rootA}/deleted-worktree`;
    const outerFolder = `${workspaceRoot}/packages/app`;
    const nestedRoot = `${workspaceRoot}/nested-repo`;
    const nestedFolder = `${nestedRoot}/packages/app`;
    const nestedProjectId = `nested-project-${sequence}`;
    const projects = [
      {
        id: projectA,
        name: "Outer",
        repoRoot: rootA,
        repoSlug: `outer-${sequence}`,
        originUrl: null,
        addedAt: sequence,
      },
      {
        id: nestedProjectId,
        name: "Nested",
        repoRoot: nestedRoot,
        repoSlug: `nested-${sequence}`,
        originUrl: null,
        addedAt: sequence,
      },
    ];
    stubStore.set("zeros-projects-v1", JSON.stringify(projects));
    stubStore.set("zeros-projects-v1-backup", JSON.stringify(projects));

    try {
      const nestedChat = {
        id: `nested-chat-${sequence}`,
        folder: nestedFolder,
      } as ChatThread;
      const outerChat = {
        id: `outer-chat-${sequence}`,
        folder: outerFolder,
      } as ChatThread;
      const { dispatch } = useWorkspaceStore.getState();

      dispatch({ type: "ADD_CHAT", chat: nestedChat });
      dispatch({
        type: "OPEN_WORKSPACE",
        folder: nestedFolder,
        repoRoot: nestedRoot,
        chatId: nestedChat.id,
      });
      dispatch({ type: "RESET_WORKBENCH_TABS" });
      dispatch({
        type: "RECORD_WORKSPACE_ACTIVITY",
        folder: nestedFolder,
        at: 1_004,
      });

      dispatch({ type: "ADD_CHAT", chat: outerChat });
      dispatch({
        type: "OPEN_WORKSPACE",
        folder: outerFolder,
        repoRoot: rootA,
        chatId: outerChat.id,
      });
      dispatch({ type: "RESET_WORKBENCH_TABS" });
      dispatch({
        type: "RECORD_WORKSPACE_ACTIVITY",
        folder: outerFolder,
        at: 1_005,
      });

      dispatch({
        type: "REMOVE_WORKSPACE_UI_STATE",
        folder: workspaceRoot,
        repoRoot: rootA,
      });

      const state = useWorkspaceStore.getState();
      expect(state.activeChatByFolder[outerFolder]).toBeUndefined();
      expect(state.workspaceActivityByFolder[outerFolder]).toBeUndefined();
      expect(state.workbenchByScope[outerFolder]).toBeUndefined();
      expect(state.activeChatByFolder[nestedFolder]).toBe(nestedChat.id);
      expect(state.workspaceActivityByFolder[nestedFolder]).toBe(1_004);
      expect(state.workbenchByScope[nestedFolder]).toBeDefined();
      expect(state.lastWorkspaceByRepoRoot[nestedRoot]).toBe(nestedFolder);
    } finally {
      stubStore.delete("zeros-projects-v1");
      stubStore.delete("zeros-projects-v1-backup");
    }
  });
});
