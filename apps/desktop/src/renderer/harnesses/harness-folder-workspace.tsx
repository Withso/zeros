// Real open-folder, navigation, repository list and dashboard; synthetic transport.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import "./isolated-editor-drafts";
import { issueFixture, issueList } from "./github-issue-fixture";
import React from "react";
import { createRoot } from "react-dom/client";
import { RuntimeClient } from "../platform/bridge/ws-client";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import { BridgeProvider } from "../platform/bridge/use-bridge";
import type { FilesToCopyPreviewWire } from "../platform/bridge/workspace-bridge";
import type { StatusResult } from "../platform/git";
import type { SessionsActions } from "../features/agent/sessions-context";
import type { AuthContextValue } from "../features/auth/auth-context";

if (!sessionStorage.getItem("fixture:folder-workspace")) {
  localStorage.clear();
  sessionStorage.setItem("fixture:folder-workspace", "1");
}
const folder = "/fixture/To-do app";
const savedFolder = new URLSearchParams(location.search).has("subdirectory")
  ? `${folder}/packages/app`
  : folder;
const createFixture = new URLSearchParams(location.search).has("create");
const cloudEnabled = new URLSearchParams(location.search).has("cloud-enabled");
const scratchFixture = new URLSearchParams(location.search).has("scratch");
const automatic =
  createFixture || scratchFixture || new URLSearchParams(location.search).has("automatic");
const createdRows: import("../platform/git").Workspace[] = [];
const reservations = new Map<
  string,
  { workspaceId: string; path: string; repoSlug: string; branch: string }
>();
let nextWorkspace = 0;
let preparationFails = false;
let creationFails = false;
let resumeInit: (() => void) | null = null;
let initGate = Promise.resolve();
let sourcePrGate = Promise.resolve();
let releaseSourcePrs: ((error?: string) => void) | undefined;
const agents = [
  {
    id: "claude",
    name: "Claude Code",
    version: "1.0.0",
    description: "",
    installed: true,
    authenticated: true,
  },
];
if (createFixture) {
  localStorage.setItem(
    "zeros.agent.registrySnapshot",
    JSON.stringify({ agents, at: Date.now() }),
  );
}
// A cloud workspace of several repositories (projects): each repository's own changes and files.
const CLOUD_ORG = "11111111-1111-4111-8111-111111111111";
const CLOUD_USER = "22222222-2222-4222-8222-222222222222";
const CLOUD_WORKSPACE = "44444444-4444-4444-8444-444444444444";
const CLOUD_PROJECT = "88888888-8888-4888-8888-888888888881";
const CLOUD_REPOSITORIES = [
  { repository: "withso/zeros", folder: "zeros", baseBranch: "main", pr: null as null | { number: number; state: "draft" | "ready" },
    changes: [{ path: "apps/desktop/src/renderer/features/settings/appearance-panel.tsx", status: "modified", additions: 40, deletions: 6 },
      { path: "styles/dark-tokens.css", status: "added", additions: 8, deletions: 0 }],
    files: ["AGENTS.md", "package.json", "apps/desktop/src/renderer/features/settings/appearance-panel.tsx", "styles/dark-tokens.css"] },
  { repository: "withso/zeros-design-demo", folder: "zeros-design-demo", baseBranch: "release", pr: { number: 9, state: "draft" as const },
    changes: [{ path: "frames/home.html", status: "added", additions: 12, deletions: 0 }],
    files: ["rules.md", "frames/home.html"] },
];
const cloudRepository = (repository: string, id: string, setup: string | null, position: number) =>
  ({ repository, repositoryId: id, connectionId: null, defaultBranch: "main", setup, setupScript: null, position });
const CLOUD_PROJECTS = {
  projects: [
    { id: CLOUD_PROJECT, name: "Zeros", level: "organization", ownerUserId: null, canEdit: true, canShare: false, readyCopy: "ready",
      repositories: [cloudRepository("withso/zeros", "101", "pnpm install", 0), cloudRepository("withso/zeros-design-demo", "102", null, 1)] },
    { id: "88888888-8888-4888-8888-888888888882", name: "Okit", level: "organization", ownerUserId: null, canEdit: true, canShare: false, readyCopy: "ready",
      repositories: [cloudRepository("withso/okit", "103", "npm ci", 0)] },
    { id: "88888888-8888-4888-8888-888888888883", name: "client-app", level: "personal", ownerUserId: CLOUD_USER, canEdit: true, canShare: false, readyCopy: "ready",
      repositories: [cloudRepository("acme/client-app", "201", "npm ci", 0), cloudRepository("acme/client-api", "202", null, 1), cloudRepository("acme/design-tokens", "203", null, 2)] },
  ],
  personalAllowed: true, canCreateOrganization: true, limits: { personal: 20, repositories: 10 },
};
async function seedCloudProjects() {
  const key = JSON.stringify([CLOUD_USER, CLOUD_ORG]);
  const { cloudComputerRepositoriesCache } = await import("../features/settings/cloud-computer-v2-create-gate");
  const { cloudProjects, githubLevelConnections } = await import("../features/settings/cloud-github-levels");
  cloudComputerRepositoriesCache.setData(key, []);
  githubLevelConnections.setData(key, { organization: [{ id: "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1", installationId: 77, accountLogin: "withso",
    level: "organization", state: "active", mine: false }], personal: [], solo: false });
  cloudProjects.setData(key, CLOUD_PROJECTS as never);
}
/** Lists and opens the workspace of several repositories, the way the catalog presents it. */
async function openCloudProjectWorkspace() {
  const { accountPresentationOwner, bindAccountPresentationOwner, isolateAccountPresentationStorageForTests } =
    await import("../platform/account-presentation-cache");
  // The signed-in account whose cloud reads the workspace's files belong to.
  isolateAccountPresentationStorageForTests();
  bindAccountPresentationOwner(accountPresentationOwner("https://api.example.test", CLOUD_USER));
  const { acceptCloudWorkspaceDocument, getCloudWorkspaceRows } = await import("../state/cloud-workspace-catalog");
  const { setWorkspaceRowsForTesting, notifyProjectsChanged } = await import("../state/use-projects");
  const key = `cloud://${CLOUD_ORG}/${CLOUD_WORKSPACE}`, now = new Date().toISOString();
  acceptCloudWorkspaceDocument({
    id: CLOUD_WORKSPACE, organizationId: CLOUD_ORG, teamId: CLOUD_ORG, name: "tokyo", number: 7, title: "Dark mode",
    createdBy: CLOUD_USER, ownerUserId: CLOUD_USER, placement: "cloud", status: "ready", version: 1, error: null,
    createdAt: now, updatedAt: now, deletedAt: null,
    capabilities: { canWrite: true, canEdit: true, canManage: true, canStart: false, startUnavailableReason: null, githubPullRequests: 1 },
    repository: { forge: "github.com", owner: "withso", name: "zeros", revision: "main" },
    checkoutPath: "/home/user/zeros/zeros", root: "/home/user/zeros", project: { id: CLOUD_PROJECT, name: "Zeros" },
    repositories: CLOUD_REPOSITORIES.map((entry, index) => ({ repository: entry.repository, checkoutPath: `/home/user/zeros/${entry.folder}`,
      branch: "arun/dark-mode", baseBranch: entry.baseBranch,
      github: { repositoryId: String(101 + index), branch: "arun/dark-mode", baseBranch: entry.baseBranch, headSha: "a".repeat(40),
        prNumber: entry.pr?.number ?? null, prState: entry.pr?.state ?? null, prUrl: entry.pr ? `https://github.com/${entry.repository}/pull/${entry.pr.number}` : null } })),
    github: { repositoryId: "101", branch: "arun/dark-mode", baseBranch: "main", headSha: "a".repeat(40), prNumber: null, prState: null, prUrl: null },
    generation: { number: 1, architecture: "linux/amd64", resources: { cpuMillicores: 4000, memoryMiB: 8192, storageMiB: 32768 },
      observedState: "running", lastObservedAt: now },
  } as never);
  // The catalog's confirmed list, as a read would publish it.
  const rows = getCloudWorkspaceRows();
  setWorkspaceRowsForTesting(rows[0]!.repoSlug, [...rows]);
  notifyProjectsChanged();
  useWorkspaceStore.getState().dispatch({ type: "OPEN_WORKSPACE", folder: key, repoRoot: key, chatId: null });
  // Files and the refresh bus read the workspace's folder from the new-agent slot without a chat.
  useWorkspaceStore.getState().dispatch({ type: "SET_NEW_AGENT_FOLDER", folder: key });
}
const requests: { op: string; params?: Record<string, unknown> }[] = [];
let inspection = {
  isRepo: false,
  hasCommits: false,
  isWorktree: false,
  originUrl: null as string | null,
  branch: null,
  mainRoot: null,
  sourceTool: "unknown",
};
let inspectionFails = false;
let initializationFails = false;
let files: string[] = [];
let ignoredFiles: string[] = [];
let fileListingFails = false;
let releaseFiles: (() => void) | undefined;
const filesReady = new URLSearchParams(location.search).has("files")
  ? new Promise<void>((resolve) => {
      releaseFiles = resolve;
    })
  : Promise.resolve();
Object.assign(window, {
  folderWorkspaceRequests: requests,
  pauseFolderPrRead: () => {
    sourcePrGate = new Promise<void>((resolve, reject) => {
      releaseSourcePrs = (error) => error ? reject(new Error(error)) : resolve();
    });
  },
  releaseFolderPrRead: (error?: string) => {
    releaseSourcePrs?.(error);
    sourcePrGate = Promise.resolve();
  },
  setFolderPreparationFails: (fail: boolean) => {
    preparationFails = fail;
  },
  setFolderCreationFails: (fail: boolean) => {
    creationFails = fail;
  },
  pauseFolderInitialization: () => {
    initGate = new Promise<void>((resolve) => {
      resumeInit = resolve;
    });
  },
  resumeFolderInitialization: () => resumeInit?.(),
  releaseFolderFiles: () => releaseFiles?.(),
  failFolderInitialization: (fail: boolean) => {
    initializationFails = fail;
  },
  setFolderInspection: (
    isRepo: boolean,
    originUrl: string | null = null,
    fails = false,
    hasCommits = isRepo,
  ) => {
    inspection = { ...inspection, isRepo, originUrl, hasCommits };
    inspectionFails = fails;
  },
  __ZEROS_NATIVE__: {
    on: () => () => {},
    invoke: async (op: string, params?: Record<string, unknown>) => {
      requests.push({ op, params });
      if (op === "app_info") return {
        runtimeMode: "dev",
        channel: "alpha",
        version: "0.1.0",
        platform: "darwin",
        arch: "arm64",
      };
      if (op === "cloud_workspace_capability") return { enabled: cloudEnabled };
      if (op === "skills_list") return new URLSearchParams(location.search).has("composer-suggestions") ? [{
        id: "review-agent", name: "Review Agent", description: "Review the source", icon: "FileText",
        body: "Review carefully.", path: `${folder}/skills/review-agent/SKILL.md`, content: "# Review source\nReview carefully.",
      }] : [];
      if (op === "agent_commands_list") return new URLSearchParams(location.search).has("composer-suggestions") && params?.cwd === folder
        ? [{ name: "hello", description: "Say hello", kind: "command" }] : [];
      if (cloudEnabled && op === "gh_cloud" && params?.action === "source") return {installationId:"33333333-3333-4333-8333-333333333333",repository:{id:"123",owner:"example",name:"project",defaultBranch:"main",private:true}};
      if (cloudEnabled && op === "auth_get_access_token") return { access_token: "fixture-only-access-token" };
      if (cloudEnabled && op === "auth_get_session_user") return { sub: "fixture-user", email: "fixture@example.test", name: "Fixture", provider: "workos" };
      // A cloud create's sources, as main reads them for the cloud connection's GitHub account.
      if (op === "cloud_source_read") {
        if (params?.kind !== "prs") return ["main", "feature/remote", "release"].map(name => ({ name, isDefault: name === "main" }));
        await sourcePrGate;
        return [{ number: 42, title: "Improve the project picker", url: "https://github.com/example/project/pull/42",
          isDraft: false, headBranch: "main", baseBranch: "main", headRepository: "contributor/project" }];
      }
      // Cloud PR status reads through the fixture's control plane: main declines, as without a Mac GitHub App.
      if (op === "cloud_pr_status" || op === "cloud_pr_discover")
        throw new Error("NativeCommandError(MAC_READ_UNAVAILABLE): This pull request is read through Zeros.");
      if (op === "pick_project_folder") return folder;
      if (op === "workspace_init_repo") {
        inspection = { ...inspection, isRepo: true, hasCommits: true };
        return { repoRoot: folder, initialSha: "fixture-initial-commit" };
      }
      if (op === "workspace_clone") {
        inspection = {
          ...inspection,
          isRepo: true,
          hasCommits: true,
          originUrl: String(params?.url),
        };
        return { repoRoot: folder, defaultBranch: "main" };
      }
      if (op === "workspace_inspect_folder") {
        if (inspectionFails) throw new Error("Folder temporarily unavailable");
        return inspection;
      }
      return null;
    },
  },
});
const { setActiveBridge } = await import("../platform/bridge/active-bridge");
const fixtureBridge = {
  executionIdentity: { kind: "local", sidecar: "active" },
  status: "connected",
  onStatusChange: () => () => {},
  onMessage: () => () => {},
  on: () => () => {},
  request: async (message: {
    op: string;
    params?: Record<string, unknown>;
  }) => {
    requests.push(message);
    let result: unknown = {};
    // A cloud workspace of several repositories: each repository answers with its own changes and files.
    const cloudRepository = typeof message.params?.workspaceId === "string" && message.params.workspaceId.startsWith("cloud://")
      ? String(message.params.repository ?? CLOUD_REPOSITORIES[0]!.repository) : null;
    if (cloudRepository) {
      const fixture = CLOUD_REPOSITORIES.find(entry => entry.repository === cloudRepository) ?? CLOUD_REPOSITORIES[0]!;
      if (message.op === "git.status") return { type: "WORKSPACE_RESPONSE", result: { staged: [], untracked: [], conflicted: [], conflictState: null,
        unstaged: fixture.changes.map(change => ({ path: change.path, status: change.status })) } };
      if (message.op === "git.diff") return { type: "WORKSPACE_RESPONSE", result: { hunks: [], summary: true,
        files: fixture.changes.map(change => ({ ...change, binary: false })) } };
      if (message.op === "git.changeCounts") return { type: "WORKSPACE_RESPONSE", result: { all: fixture.changes.length, uncommitted: fixture.changes.length,
        staged: 0, unstaged: fixture.changes.length } };
      if (message.op === "git.changeLineCounts") return { type: "WORKSPACE_RESPONSE", result: { additions: fixture.changes.reduce((sum, change) => sum + change.additions, 0),
        deletions: fixture.changes.reduce((sum, change) => sum + change.deletions, 0) } };
      if (message.op === "git.hasChanges") return { type: "WORKSPACE_RESPONSE", result: { hasChanges: fixture.changes.length > 0 } };
      if (message.op === "file.tree") return { type: "WORKSPACE_RESPONSE", result: { files: fixture.files, truncated: false } };
      if (message.op === "file.ignored") return { type: "WORKSPACE_RESPONSE", result: { entries: [] } };
    }
    if (message.op === "workspace.list")
      result = {
        workspaces: createdRows.filter(
          (row) => row.repoSlug === message.params?.repoSlug,
        ),
      };
    if (message.op === "git.initInPlace") {
      await initGate;
      if (initializationFails) throw new Error("Git initialization failed");
      inspection = { ...inspection, isRepo: true, hasCommits: true };
      result = { repoRoot: folder, branch: "main" };
    }
    if (message.op === "workspace.prepareCreate") {
      if (preparationFails) throw new Error("Workspace preparation failed");
      const workspaceId = `ws_fixture_${++nextWorkspace}`;
      const reservation = {
        workspaceId,
        path: `/fixture/zeros/workspaces/to-do-app/${workspaceId}`,
        repoSlug: "to-do-app",
        branch: `zeros/task-${nextWorkspace}`,
      };
      reservations.set(workspaceId, reservation);
      result = reservation;
    }
    if (message.op === "workspace.create") {
      if (creationFails) throw new Error("Workspace creation failed");
      const reservation = reservations.get(String(message.params?.preparedId))!;
      const row = {
        ...reservation,
        id: reservation.workspaceId,
        repoRoot: folder,
        baseBranch: "main",
        status: "in-progress" as const,
        createdAt: Date.now(),
        archivedAt: null,
        stashRef: null,
        prNumber: null,
        prState: null,
        prUrl: null,
        agentId: null,
        lastActiveAt: null,
      };
      createdRows.push(row);
      result = row;
    }
    if (message.op === "workspace.setupInfo")
      result = { command: null, state: null, log: "" };
    if (message.op === "git.listAllBranches") {
      result = ["main", "feature/local"].map((name) => ({
        name, tipSha: "fixture-sha", lastCommitDate: 1, origin: "unknown",
        isCheckedOut: name === "main", worktreePath: name === "main" ? folder : null, prUrl: null,
      }));
    }
    if (message.op === "git.repoBranchCatalog") {
      const connected = Boolean(inspection.originUrl);
      result = {
        remotes: connected ? [{ name: "origin", url: inspection.originUrl, isGitHub: true }] : [],
        effectiveRemote: "origin", remoteExists: connected, baseExplicit: false,
        effectiveBase: "main", detectedDefault: connected ? "main" : null,
        listedRemote: connected ? "origin" : null, branchSource: connected ? "remote" : "local",
        branches: ["main", connected ? "feature/remote" : "feature/local"].map((name) => ({ name, lastCommitDate: 1 })),
      };
    }
    if (message.op === "gh.branchList") {
      result = ["main", "feature/remote", "release"].map(name => ({ name, isDefault: name === "main" }));
    }
    if (message.op === "gh.prList") {
      await sourcePrGate;
      result = [{
        number: 42,
        title: "Improve the project picker",
        headBranch: "main",
        headSha: "a".repeat(40),
        headRepository: "contributor/project",
        baseBranch: "main",
        url: "https://github.com/example/project/pull/42",
      }];
    }
    if (message.op === "gh.issueList") result = issueList(String(message.params?.search ?? ""));
    if (message.op === "gh.issueGet") result = issueFixture(Number(message.params?.number));
    if (message.op === "settings.resolve")
      result = { effective: {}, sources: {}, warnings: [] };
    if (message.op === "settings.read")
      result = { doc: {}, text: "", exists: false };
    if (message.op === "filesToCopy.preview")
      result = {
        source: "default", rootPath: folder, patterns: [], files: [],
        totalCount: 0, totalBytes: 0, truncated: false, trackedMatches: [],
        candidates: [], warnings: [], complete: true,
      } satisfies FilesToCopyPreviewWire;
    if (message.op === "git.status")
      result = {
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
        conflictState: null,
      } satisfies StatusResult;
    if (message.op === "file.tree" || message.op === "file.ignored") {
      await filesReady;
      if (fileListingFails) throw new Error("File listing unavailable");
      result =
        message.op === "file.tree"
          ? { files, truncated: false }
          : { entries: ignoredFiles };
    }
    return { type: "WORKSPACE_RESPONSE", result };
  },
} as unknown as RuntimeClient;
// Readiness belongs to the same fixture as the request double. Production
// consumers observe BridgeProvider's connection instead of assuming that a
// native API implies an already-connected engine.
Object.defineProperty(RuntimeClient.prototype, "status", { get: () => "connected" });
RuntimeClient.prototype.connect = () => Promise.resolve();
WorkspaceRuntimeClient.prototype.request = fixtureBridge.request;
// The cloud workspace's peer counts as connected (its reads are answered by the stub).
const workspaceStatus = WorkspaceRuntimeClient.prototype.statusForWorkspace;
WorkspaceRuntimeClient.prototype.statusForWorkspace = function (this: WorkspaceRuntimeClient, folder?: string | null) {
  return folder?.startsWith(`cloud://${CLOUD_ORG}/${CLOUD_WORKSPACE}`) ? "connected" : workspaceStatus.call(this, folder);
} as typeof workspaceStatus;
// Connected-only reads (the Files listing) of the cloud workspace answer from the same stub; local ones are unchanged.
const connectedRequest = WorkspaceRuntimeClient.prototype.requestConnected;
WorkspaceRuntimeClient.prototype.requestConnected = function (this: WorkspaceRuntimeClient, message: never, timeout?: never) {
  const workspaceId = (message as { params?: { workspaceId?: unknown } }).params?.workspaceId;
  return typeof workspaceId === "string" && workspaceId.startsWith("cloud://")
    ? fixtureBridge.request(message, timeout) as never : connectedRequest.call(this, message, timeout);
} as typeof connectedRequest;
setActiveBridge(fixtureBridge);
const { useWorkspaceStore, selectActiveFolder } =
  await import("../state/store");
// This focused harness omits app-shell's chat persistence. Supply its first
// authoritative Local snapshot explicitly, including after a page reload;
// workspace discovery alone must not authorize creating a default chat.
{
  const { chats, activeChatId, dispatch } = useWorkspaceStore.getState();
  dispatch({ type: "HYDRATE_CHATS", chats, activeChatId, confirmedCloudWorkspaces: [] });
}
const { selectWorkbench } = await import("../state/workspace-store");
const { useProjects } = await import("../state/use-projects");
const { notifyProjectsChanged } = await import("../state/use-projects");
const { upsertProject, loadProjects } = await import("../state/projects-store");
const { setSetting } = await import("../platform/settings");
const { triggerGitRefresh } = await import("../shell/use-git-refresh-key");
const { acceptOrganizationSnapshot, clearTeamStore } =
  await import("../features/team/team-store");
const { setActiveOrganizationSelection } =
  await import("../features/team/active-team");
const createOrganizations = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"].map((id, index) => ({
  id,
  slug: `fixture-${index}`,
  name: `Organization ${index + 1}`,
  logo: null,
  role: "owner" as const,
  isPersonal: false,
  defaultTeamId: null,
  workspaceCapabilities: { local: true as const, cloud: true },
  teamCapabilities: { multiple: false as const, canCreate: false as const },
}));
async function seedNoCloudProjects() {
  const key = JSON.stringify([CLOUD_USER, CLOUD_ORG]);
  const { cloudComputerRepositoriesCache } = await import("../features/settings/cloud-computer-v2-create-gate");
  const { cloudProjects, githubLevelConnections } = await import("../features/settings/cloud-github-levels");
  cloudComputerRepositoriesCache.setData(key, []);
  githubLevelConnections.setData(key, { organization: [], personal: [], solo: true });
  cloudProjects.setData(key, { ...CLOUD_PROJECTS, projects: [] } as never);
}
Object.assign(window, {
  seedCloudProjects,
  seedNoCloudProjects,
  openCloudProjectWorkspace,
  setCreateOrganization: (selection: "personal" | "organization" | "other" | "sign-out" | "personal-cloud-pro" | "personal-cloud-free") => {
    if (selection === "sign-out") {
      clearTeamStore({ resetSelection: true });
      return;
    }
    if (selection === "personal-cloud-pro" || selection === "personal-cloud-free") {
      // The account's default organization, whose row offers cloud (CLOUD_V2_PERSONAL_CLOUD_ENABLED).
      const seat = selection === "personal-cloud-pro" ? "pro" as const : "free" as const;
      const personal = { ...createOrganizations[0]!, slug: "fixture", name: "Fixture", isPersonal: true, isDefault: true,
        workspaceCapabilities: { local: true as const, cloud: true }, seat };
      acceptOrganizationSnapshot({
        user: { id: CLOUD_USER, email: "fixture@example.test", displayName: "Fixture", staffRole: null },
        organizations: [personal], teams: [personal],
      });
      setActiveOrganizationSelection(null, true);
      return;
    }
    acceptOrganizationSnapshot({
      user: { id: "22222222-2222-4222-8222-222222222222", email: "fixture@example.test", displayName: "Fixture", staffRole: null },
      organizations: createOrganizations,
      teams: createOrganizations,
    });
    setActiveOrganizationSelection(
      selection === "personal" ? null : createOrganizations[selection === "other" ? 1 : 0]!.id,
      selection === "personal",
    );
  },
  setFolderFiles: (next: string[], ignored: string[] = [], fails = false) => {
    files = next;
    ignoredFiles = ignored;
    fileListingFails = fails;
    triggerGitRefresh(folder);
  },
  setFolderGitState: (isGitRepository: boolean, originUrl?: string | null) => {
    inspection = {
      ...inspection,
      isRepo: isGitRepository,
      hasCommits: isGitRepository,
      ...(originUrl !== undefined ? { originUrl } : {}),
    };
    const project = upsertProject({
      repoRoot: folder,
      isGitRepository,
      originUrl,
    });
    // Simulate a refreshed remote snapshot, including remote removal. Ordinary
    // project upserts intentionally only fill an unknown origin.
    if (originUrl !== undefined) {
      setSetting(
        "projects-v1",
        loadProjects().map((row) =>
          row.id === project.id ? { ...row, originUrl } : row,
        ),
      );
    }
    notifyProjectsChanged();
  },
  openFolderSettings: (view: "workspaces" | "git" | "files") => {
    const project = upsertProject({ repoRoot: folder });
    useWorkspaceStore
      .getState()
      .dispatch({ type: "OPEN_REPO_PAGE", projectId: project.id, view });
  },
  selectFolderReview: () => {
    const state = useWorkspaceStore.getState();
    const review = selectWorkbench(state).tabs.find(
      (tab) => tab.type === "review",
    );
    if (review)
      state.dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id: review.id });
  },
});
const WorkbenchPane = new URLSearchParams(location.search).has("workbench")
  ? (await import("../shell/workbench/workbench-pane")).WorkbenchPane
  : null;
const SummaryContents = new URLSearchParams(location.search).has("summary")
  ? (await import("../shell/conversation/summary-contents")).SummaryContents
  : null;
const DispatcherPage = createFixture || scratchFixture
  ? (await import("../shell/dispatcher/dispatcher-modal")).DispatcherPage
  : null;
const { AppSidebar } = await import("../shell/app-sidebar");
const { HarnessSidebarColumn } = await import("./harness-sidebar-column");
const { useProjectCapabilitiesRefresh } =
  await import("../shell/use-project-capabilities-refresh");
const { RepoPage } = await import("../features/repositories/repo-page");
const { DashboardPage } = await import("../features/dashboard/dashboard-page");
const { AddProjectProvider, useAddProject } =
  await import("../shell/add-project-provider");
const { ActionsCtx } = await import("../features/agent/sessions-context");
const { AuthContext } = await import("../features/auth/auth-context");
const { TooltipProvider } = await import("../shared/ui/primitives/tooltip");
const { Button } = await import("../shared/ui/primitives/button");
const { Toaster } = await import("../shared/ui/primitives/elements/toast");
const { useOpenWorkspace } = await import("../state/use-open-workspace");
const { buildLocalMainWorkspace } =
  await import("../state/local-main-workspace");
const sessions = {
  listAgents: async () => agents,
  getSession: () => undefined,
  hydrateChat: async () => {},
  getCloseActivity: () => ({ running: false, queuedCount: 0 }),
} as unknown as SessionsActions;
const auth = {
  status: "unauthenticated",
  session: null,
  userId: null,
  email: null,
} as AuthContextValue;

function Harness() {
  useProjectCapabilitiesRefresh();
  const { openProject, openGithubProject, quickStart } = useAddProject();
  const openSavedWorkspace = useOpenWorkspace();
  const { projects } = useProjects();
  const project = projects.find((row) => row.repoRoot === folder);
  const activeRepoId = useWorkspaceStore((state) => state.activeRepoId);
  const repoProject = projects.find((row) => row.id === activeRepoId);
  const page = useWorkspaceStore((state) => state.activePage);
  const createProjectId = useWorkspaceStore(
    (state) => state.createWorkspaceProjectId,
  );
  const activeFolder = useWorkspaceStore(selectActiveFolder);
  const chats = useWorkspaceStore((state) => state.chats);
  const activeChatId = useWorkspaceStore((state) => state.activeChatId);
  const drafts = useWorkspaceStore((state) => state.chatComposerDrafts);
  const pendingAutoSend = useWorkspaceStore((state) => state.pendingAutoSend);
  const parked = useWorkspaceStore((state) => state.parkedTurns);
  const pendingValidation = useWorkspaceStore(
    (state) => state.pendingWorkspaceValidationFolder,
  );
  const dispatch = useWorkspaceStore((state) => state.dispatch);
  return (
    <>
      <Toaster />
      <nav className="flex gap-2 p-4">
        <Button
          onClick={
            automatic
              ? () => openProject()
              : () => {
                  // Restore a pre-existing root-bound chat, not a new-project admission.
                  const saved = upsertProject({
                    repoRoot: folder,
                    isGitRepository: inspection.isRepo,
                  });
                  notifyProjectsChanged();
                  openSavedWorkspace({
                    ...buildLocalMainWorkspace(saved),
                    path: savedFolder,
                  });
                }
          }
        >
          {automatic ? "Open folder fixture" : "Restore saved folder"}
        </Button>
        {DispatcherPage && (
          <Button
            onClick={() =>
              dispatch({ type: "OPEN_CREATE_PAGE", projectId: project?.id })
            }
          >
            Show Create
          </Button>
        )}
        <Button
          onClick={() =>
            project &&
            dispatch({ type: "OPEN_REPO_PAGE", projectId: project.id })
          }
        >
          Show folder settings
        </Button>
        <Button
          onClick={() =>
            dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" })
          }
        >
          Show dashboard
        </Button>
      </nav>
      <div data-folder-workspace-surface className="flex h-[600px]">
        <HarnessSidebarColumn><AppSidebar /></HarnessSidebarColumn>
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* With no repository the app opens Create, whose start banners
              add the first one. */}
          {(page === "create" || (scratchFixture && !project)) && DispatcherPage ? (
            <DispatcherPage
              active
              initialProjectId={createProjectId}
              onOpenProject={openProject}
              onOpenGithubProject={openGithubProject}
              onQuickStart={quickStart}
            />
          ) : page === "repo" && repoProject ? (
            <RepoPage project={repoProject} />
          ) : page === "dashboard" ? (
            <DashboardPage />
          ) : SummaryContents && activeFolder ? (
            <aside aria-label="Workspace summary" className="w-72 p-3">
              <SummaryContents
                folder={activeFolder}
                active
                onNavigate={() => {}}
              />
            </aside>
          ) : WorkbenchPane && activeFolder ? (
            <WorkbenchPane onToggleWorkbench={() => {}} />
          ) : (
            <div className="p-6">Chat workspace: {activeFolder}</div>
          )}
        </main>
      </div>
      <output data-folder-state>
        {JSON.stringify({
          activeFolder,
          chats: chats.map((chat) => ({ id: chat.id, folder: chat.folder })),
          ...(automatic
            ? {
                page,
                activeChatId,
                fullChats: chats,
                drafts,
                pendingAutoSend,
                parked,
                pendingValidation,
              }
            : {}),
        })}
      </output>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <BridgeProvider>
    <AuthContext.Provider value={auth}>
      <ActionsCtx.Provider value={sessions}>
        <TooltipProvider>
          <AddProjectProvider>
            <Harness />
          </AddProjectProvider>
        </TooltipProvider>
      </ActionsCtx.Provider>
    </AuthContext.Provider>
  </BridgeProvider>,
);
