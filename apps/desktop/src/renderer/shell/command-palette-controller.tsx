import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isFeatureEnabled } from "../config/release-channel";
import { useAgentSessions } from "../features/agent/sessions-hooks";
import { toggleActiveChatSteps, useHasActiveChatSteps } from "../features/agent/step-disclosures";
import { isFeedbackConfigured } from "../features/feedback/submit-feedback";
import {
  agentControlAvailability,
  isAgentControlFeatureActive,
  useAgentControlFeatureActive,
} from "../features/settings/agent-control-rollout";
import { computerUseSectionOpen } from "../features/settings/computer-use-settings";
import { isLocalStorageSupported } from "../features/settings/local-storage-store";
import {
  isExperimentalEnabled,
  useExperimentalFeature,
} from "../features/settings/experimental-features";
import { requestUserSettingsSection } from "../features/settings/settings-navigation";
import { canCreateWorkspaceIn, localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { usableCloudOrganization } from "../features/team/cloud-owner";
import { hasCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { unifiedOrganizationGeneralSections } from "../features/settings/organization-general";
import { useGithubLevels } from "../features/settings/cloud-github-levels";
import { DEFAULT_REPO_SETTINGS_VIEW } from "../features/repositories/repo-page";
import { organizationInvitationsOpen } from "../features/team/organization-summary";
import { editChat } from "../state/cloud-chat-edits";
import { projectGroupLookup } from "../state/project-identity";
import { useOrganizationProjects } from "../state/use-organization-projects";
import {
  getActiveOrganizationIdSnapshot,
  getOrganizationStoreGeneration,
  getTeamStoreState,
  useActiveOrganization,
  useTeams,
} from "../features/team/team-store";
import { openAppFailure } from "./open-app-actions";
import { canOpenPathLocally, revealInFinder } from "../platform/app";
import { remoteTargetForValue } from "@zeros/protocol/remote-host";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { useMachineWorkspaceList } from "../features/remote-hosts/machine-workspaces";
import { openRemoteWorkspace, remoteChatThread } from "../features/remote-hosts/open-remote-workspace";
import { knownRemoteChats } from "../features/remote-hosts/remote-preview";
import { useRemoteMachines } from "../features/remote-hosts/remote-workspaces-sync";
import { isRemoteDestinationValue } from "../state/remote-destination";
import { useRemoteChange } from "../state/use-remote-change";
import { remoteProjectForFolder } from "../state/remote-workspace-catalog";
import type { Workspace } from "../platform/git";
import {
  FINDER_APP_ID,
  TERMINAL_APP_ID,
  detectedIdeApps,
  findOpenApp,
  getDetectedOpenApps,
  getOpenInDefaultId,
  openPathWithApp,
  refreshDetectedOpenApps,
  resolveOpenInDefault,
  useDetectedOpenApps,
  type DetectedOpenApp,
} from "../platform/open-apps";
import { isElectron, isNativeRuntime } from "../platform/runtime";
import {
  startWorkspaceSyncStatus,
  useWorkspaceSyncStatus,
} from "../platform/workspace-sync";
import { availableWorkspaceSyncFolder } from "../../../shared/workspace-sync";
import { isSettingsSectionAvailable } from "../features/settings/settings-section-availability";
import {
  canRequestUpdateCheck,
  requestUpdateCheck,
} from "../features/update/update-actions";
import { openChangelog } from "../features/update/changelog";
import { copyToClipboardWithFallback } from "../shared/lib/clipboard";
import { readDesignPalette } from "../features/design-workspace/state/design-palette-source";
import { setPrefs } from "../shared/theme/store";
import { toast } from "../shared/ui/primitives/elements";
import {
  cloudWorkspaceDocument,
  getCloudWorkspaceDocuments,
  subscribeCloudWorkspaces,
} from "../state/cloud-workspace-catalog";
import { workspaceCanManage } from "../state/cloud-workspace-creators";
import { requestCloudWorkspaceOpen } from "../state/cloud-workspace-open-intent";
import { useLiveVisible } from "../state/live-workspace-selectors";
import { usePendingWorkspacesStore } from "../state/pending-workspaces";
import { moveToSection, removeFromSection, setSectionsOff, startNewSection, useShownSections } from "../state/sidebar-section-actions";
import { useArrangedOwnSections, useSectionLayout } from "../state/sidebar-section-layout";
import { ownSectionLookup, sectionWorkspaceId } from "../state/sidebar-sections";
import { workspacePinned } from "../state/cloud-workspace-creators";
import { spawnNewChatTab } from "../state/spawn-default-chat";
import { spawnTerminalTab } from "../state/spawn-terminal-tab";
import {
  selectActiveFolder,
  useWorkspaceActivityByFolder,
  useActivePage,
  useActiveWorkbenchTabId,
  useChats,
  useWorkbenchTabs,
  useWorkspaceDispatch,
  useWorkspaceStore,
} from "../state/store";
import { useActiveWorkspace } from "../state/use-active-workspace";
import {
  restoreWorkspaceWithFeedback,
  useArchiveWorkspace,
} from "../state/archive-actions";
import { pullRequestTarget } from "../state/workspace-repositories";
import {
  cloudWorkspaceCanEdit,
  useCloudWorkspaceCanEdit,
} from "../state/use-cloud-workspace-can-edit";
import { useFolderWorkspaces } from "../state/use-folder-workspaces";
import { useOpenWorkspace } from "../state/use-open-workspace";
import {
  peekWorkspacesFor,
  useArchivedWorkspaces,
  useLiveWorkspaces,
  useProjects,
} from "../state/use-projects";
import {
  selectWorkspaceHistory,
  workspaceIsReadOnly,
} from "../state/workspace-history";
import { workbenchScopeForFolder } from "../state/workspace-store";
import { useAddProject } from "./add-project-provider";
import { chatToCopy, copyActiveChat } from "./use-copy-chat-hotkey";
import { CommandPalette } from "./command-palette";
import { useRequestReview } from "./pr/use-request-review";
import { useCommandPaletteFiles } from "./command-palette-files";
import { MESSAGE_SEARCH_MIN_LENGTH, MESSAGE_SEARCH_REMOTE_WORKSPACES, useCommandPaletteMessages } from "./command-palette-messages";
import {
  actionPaletteEntries,
  chatPaletteEntries,
  designActionEntries,
  filePaletteEntries,
  messagePaletteEntries,
  openableLocalChatIds,
  openInPaletteEntries,
  sectionPaletteEntries,
  paletteCapabilities,
  paletteWorkspaceForFolder,
  paletteWorkspacesForOwner,
  projectPaletteEntries,
  projectSettingsPaletteEntries,
  searchTextPaletteEntries,
  settingsPaletteEntries,
  unopenedMachineWorkspaces,
  workspacePaletteEntries,
  type PaletteAction,
  type PaletteCategory,
  type PaletteEntry,
  type PaletteWorkspaceFilter,
} from "./command-palette-model";
import { prepareChatView } from "./conversation/chat-intent";
import { requestCreateFromSource } from "./dispatcher/create-source-request";
import { openNextChatNeedingYou } from "./next-chat-needs-you";
import { requestTextSearch } from "./palette-requests";
import { requestFeedbackDialog } from "./feedback-controller";
import { prefetchWorkspaceSurface } from "./prefetch-workspace-surface";
import { getPrIslandKind, usePrIslandKindsVersion } from "./pr/pr-island-state-store";
import { toggleBothSides } from "./both-sides";
import { toggleSidebar, useSidebarOnPage } from "./sidebar-peek";
import { sidebarWorkspaceActivity } from "./sidebar-workspace-activity";
import { canRequestRun, requestRun } from "./terminal/run-shortcut-request";
import { addWorkbenchTerminal } from "./workbench/open-terminal";
import { workspaceLabel } from "./workspace-tabs";
import { openWorkspaceFile } from "./workbench/open-workspace-file";
import {
  createChangesTab,
  createEmptyFilesTab,
  createReviewTab,
  defaultScopeFor,
} from "./workbench/tab-model";
import { useOpenBrowserInWorkbench } from "./workbench/use-open-browser";
import { repositoryOriginUrl } from "./workbench/repository-switcher";
import { useRemoteCheckout } from "./pr/remote-checkout";
import { chatForAutoFix, getAutoFix, setAutoFix, useAutoFix } from "./pr/auto-fix";
import { useGitShortcutTarget } from "./use-git-shortcut-keys";
import { gitShortcutsFor, runGitShortcut, type GitShortcut } from "./pr/git-shortcuts";

const GIT_ACTIONS: Partial<Record<PaletteAction, GitShortcut>> = {
  "git-show-uncommitted": "show-uncommitted",
  "git-create-pr": "create-pr",
  "git-commit-and-push": "commit-and-push",
  "git-pull": "pull",
  "git-merge": "merge",
  "git-fix-checks": "fix-checks",
  "git-open-on-github": "open-on-github",
};

interface Props {
  /** "files" opens on Files only while the workspace can list them. */
  initialCategory?: "all" | "files";
  onDismiss: () => void;
  onShowShortcuts: () => void;
  revealWorkbench: () => void;
  toggleWorkbench: () => void;
}

/** Also read at activation time: a stale row cannot navigate after an owner,
 * account, or route change that has not reached React's next commit yet. */
export function commandPaletteIdentity(): string {
  const state = useWorkspaceStore.getState();
  return JSON.stringify([
    getOrganizationStoreGeneration(),
    getTeamStoreState().me?.user.id ?? null,
    getActiveOrganizationIdSnapshot(),
    state.activePage,
    selectActiveFolder(state),
  ]);
}

const openElsewhere = (key: string) => void openRemoteWorkspace(key);

function joinPath(folder: string, path: string): string {
  return path ? `${folder.replace(/\/+$/, "")}/${path}` : folder;
}

/** The identity as it changes. As a key it resets a palette's search, async
 * consumers and selection synchronously on every destination change. */
export function usePaletteIdentity(): string {
  useTeams();
  useActiveOrganization();
  useActivePage();
  useWorkspaceStore(selectActiveFolder);
  return commandPaletteIdentity();
}

export function CommandPaletteController(props: Props) {
  // Subscriptions belong to the open overlay only.
  const identity = usePaletteIdentity();
  return (
    <CommandPaletteSession key={identity} identity={identity} {...props} />
  );
}

function CommandPaletteSession({
  identity,
  initialCategory = "all",
  onDismiss,
  onShowShortcuts,
  revealWorkbench,
  toggleWorkbench,
}: Props & { identity: string }) {
  const [query, setQuery] = useState("");
  const [design] = useState(readDesignPalette);
  const [designEntries] = useState(() => designActionEntries(design.entries));
  const [chosenCategory, setCategory] = useState<PaletteCategory | null>(
    () => initialCategory === "files" ? null : design.focused && designEntries.length ? "design" : "all",
  );
  const [workspaceFilter, setWorkspaceFilter] =
    useState<PaletteWorkspaceFilter>("active");
  const [openedAt] = useState(Date.now);
  const dispatch = useWorkspaceDispatch();
  const sessions = useAgentSessions();
  const addProject = useAddProject();
  const openWorkspace = useOpenWorkspace();
  const archiveWorkspace = useArchiveWorkspace();
  const openBrowser = useOpenBrowserInWorkbench(revealWorkbench);
  const organization = useActiveOrganization();
  const ownerId = getActiveOrganizationIdSnapshot();
  // Only the device entry is Personal; a default organization is an organization.
  const localOwner = ownerId === null;
  const { projects } = useProjects();
  const { projects: organizationProjects } = useOrganizationProjects();
  const live = useLiveWorkspaces();
  const archives = useArchivedWorkspaces();
  const listed = useFolderWorkspaces(live.workspaces, projects);
  const active = useActiveWorkspace();
  const page = useActivePage();
  const chats = useChats();
  const activityByFolder = useWorkspaceActivityByFolder();
  const prIslandVersion = usePrIslandKindsVersion();
  const detectedApps = useDetectedOpenApps();
  const tabs = useWorkbenchTabs();
  const activeTabId = useActiveWorkbenchTabId();
  const activeFile = tabs.find((tab) => tab.id === activeTabId)?.filePath;
  const activeChat = useWorkspaceStore((state) => chatToCopy(state) !== null);
  const [terminalAgents] = useExperimentalFeature("terminalAgents");
  const chatSteps = useHasActiveChatSteps();
  const sidebar = useSidebarOnPage();
  const computerUseSectionActive = computerUseSectionOpen({
    computerUse: useAgentControlFeatureActive("computerUse"),
    zerosBrowser: useAgentControlFeatureActive("zerosBrowser"),
  });
  const simulatorsActive = useAgentControlFeatureActive("simulators");
  useSyncExternalStore(
    subscribeCloudWorkspaces,
    getCloudWorkspaceDocuments,
    getCloudWorkspaceDocuments,
  );
  const canEdit = useCloudWorkspaceCanEdit(active.folder ?? undefined);
  const cloudTarget = parseCloudWorkspaceKey(active.folder ?? undefined);
  const cloudStatus = cloudTarget
    ? cloudWorkspaceDocument(cloudTarget)?.status
    : undefined;

  const allWorkspaces = useMemo(() => {
    const history = selectWorkspaceHistory(listed, archives.workspaces);
    return [
      ...new Map(
        [
          ...(active.workspace ? [active.workspace] : []),
          ...history,
          ...listed,
        ].map((workspace) => [workspace.id, workspace]),
      ).values(),
    ];
  }, [listed, archives.workspaces, active.workspace]);
  const owned = useMemo(
    () => paletteWorkspacesForOwner(allWorkspaces, organization, ownerId),
    [allWorkspaces, organization, ownerId],
  );
  const visibleLive = useLiveVisible(owned);
  const visible = useMemo(
    () => [...visibleLive, ...owned.filter(workspaceIsReadOnly)],
    [visibleLive, owned],
  );
  const resolvedActive = active.folder
    ? paletteWorkspaceForFolder(active.folder, allWorkspaces)
    : null;
  const ownedActive =
    resolvedActive && visible.some((row) => row.id === resolvedActive.id)
      ? resolvedActive
      : null;
  // The repository the side panel's PR row shows.
  const computer = useRemoteCheckout(active.repositoryWorkspace, false);
  const gitTarget = useGitShortcutTarget(
    ownedActive && active.repositoryWorkspace
      ? computer ?? {
          workspace: active.repositoryWorkspace,
          originUrl: repositoryOriginUrl(active.workspace, active.repositoryWorkspace, active.project?.originUrl ?? null),
        }
      : null,
  );
  const { id: workspaceId = "", prNumber = null, prState = null } = gitTarget?.workspace ?? {};
  const autoFixTarget = prNumber !== null && prState !== "merged" && prState !== "closed" ? { workspaceId, prNumber } : null;
  const autoFix = useAutoFix(autoFixTarget?.workspaceId ?? "", gitTarget?.workspace.path, autoFixTarget?.prNumber ?? null, true);
  // The workspace's folder on this Mac: a Local checkout, or a cloud
  // workspace's synced copy (as the Files tree's Open in uses it).
  const activeCloud = parseCloudWorkspaceKey(ownedActive?.path);
  const syncStatus = useWorkspaceSyncStatus(activeCloud?.workspaceId ?? null);
  const syncWorkspaceId = activeCloud?.workspaceId ?? null;
  useEffect(
    () => (syncWorkspaceId ? startWorkspaceSyncStatus() : undefined),
    [syncWorkspaceId],
  );
  const replica = availableWorkspaceSyncFolder(syncStatus);
  const macFolder = activeCloud
    ? replica && replica.startsWith("/")
      ? joinPath(replica, activeCloud.relativePath)
      : null
    : ownedActive && canOpenPathLocally(ownedActive.path)
      ? ownedActive.path
      : null;
  useEffect(() => {
    if (macFolder && getDetectedOpenApps() === null)
      void refreshDetectedOpenApps();
  }, [macFolder]);
  const unifiedSettings = isFeatureEnabled("unified-workspaces");
  const cloudEnabled = isFeatureEnabled("cloud-workspaces");
  const { me } = useTeams();
  // Settings' own rule for the organization's Connections page.
  const cloudOrganization = usableCloudOrganization(organization);
  const organizationCloud = !localOwner && (!organization || !!cloudOrganization);
  const levelsAvailable = cloudEnabled && !!cloudOrganization?.workspaceCapabilities?.cloud;
  const githubLevels = useGithubLevels(me?.user.id ?? "", cloudOrganization?.id ?? "",
    unifiedSettings && levelsAvailable && organizationCloud && !!me);
  const settingsAvailability = {
    unified: unifiedSettings,
    organizationGeneral:
      unifiedSettings &&
      unifiedOrganizationGeneralSections(
        organization,
        !!organization && hasCloudWorkspaceAccountAccess(organization.id),
      ).length > 0,
    local: localOwner,
    organizationCloud,
    organizationMembers:
      unifiedSettings && !localOwner && !!organization && !organizationInvitationsOpen(organization),
    organizationGithub:
      !localOwner && levelsAvailable && !!githubLevels.connections && !githubLevels.connections.solo,
    cloudEnabled,
    terminalAgentsEnabled: terminalAgents,
    computerUseSectionActive,
    simulatorsActive,
    internalUser: false,
    localStorageSupported: isLocalStorageSupported(),
  };
  const archiveThere = useRemoteChange(ownedActive?.path ?? "", "workspace.archive") === "yes";
  const capabilityInput = {
    workspace: ownedActive,
    folder: active.folder,
    onWorkspacePage: page === "workspace",
    loading: active.loading,
    // Customize serves every owner where device work shows everywhere.
    localOwner: localOwner || localWorkShowsEverywhere(),
    native: isNativeRuntime(),
    cloudCanEdit: canEdit,
    cloudStatus,
    createWorkspace: localOwner || localWorkShowsEverywhere() || canCreateWorkspaceIn(organization, "cloud"),
    terminalAgents,
    activeFile: !!activeFile,
    activeChat,
    feedback: isFeedbackConfigured(),
    chatSteps,
    sidebar,
    gitShortcuts: gitShortcutsFor(gitTarget),
    autoFix,
    canManage: !ownedActive || workspaceCanManage(ownedActive),
    archiveThere,
    run: canRequestRun(),
    macFolder,
    updates: isElectron() && canRequestUpdateCheck(),
    // Cloud organizations add repositories in Settings › Cloud Computer, like
    // Create's Add repository item.
    addRepository:
      !localOwner && isSettingsSectionAvailable("cloud-computer", settingsAvailability),
  };
  const capabilities = paletteCapabilities(capabilityInput);
  // The repository the side area shows, as its own Review button asks.
  const review = useRequestReview(ownedActive && (active.repositoryWorkspace ?? ownedActive), capabilities.requestReview);
  const category =
    chosenCategory ?? (capabilities.workspace ? "files" : "all");
  const filesEnabled =
    capabilities.workspace && (category === "all" || category === "files");
  const files = useCommandPaletteFiles(active.folder, filesEnabled);
  const recentFiles = useMemo(
    () => tabs.flatMap((tab) => (tab.filePath ? [tab.filePath] : [])),
    [tabs],
  );
  const activeAt = useMemo(
    () => sidebarWorkspaceActivity(visible, chats, activityByFolder),
    [visible, chats, activityByFolder],
  );
  const { rows: machines, archived } = useMachineWorkspaceList(undefined, openElsewhere) ?? {};
  const unopened = useMemo(() => unopenedMachineWorkspaces(machines ?? [], allWorkspaces), [machines, allWorkspaces]);
  // Also one this window had open: its computer says that it is archived.
  const archivedElsewhere = useMemo(() => unopenedMachineWorkspaces(archived ?? [], []), [archived]);
  const computers = useRemoteMachines();
  const answering = useMemo(() => {
    const connected = new Set(computers.filter((computer) => computer.connected).map((computer) => computer.hostId));
    return (machines ?? []).filter((row) => connected.has(remoteTargetForValue(row.key)?.hostId ?? ""));
  }, [computers, machines]);
  // The window has loaded no chat of a workspace it hasn't opened, but knows their names.
  const elsewhere = useMemo(() => {
    const rows = unopened.map(({ workspace }) => workspace), bridge = activeRemoteHostBridge();
    return { rows, chats: rows.flatMap((row) => knownRemoteChats(bridge, row.path).map((chat) => remoteChatThread(row.path, chat))) };
  }, [unopened]);
  const workspaceEntries = useMemo(() => {
    void prIslandVersion;
    const there = [...unopened, ...archivedElsewhere], repositories = new Map(there.map(({ workspace, repository }) => [workspace.id, repository]));
    return workspacePaletteEntries(
      [...visible, ...there.map(({ workspace }) => workspace)],
      projects,
      category === "workspaces" ? workspaceFilter : "active",
      localWorkShowsEverywhere() ? projectGroupLookup(organizationProjects) : undefined,
      {
        activeAt,
        islandOf: (workspace) =>
          getPrIslandKind(pullRequestTarget(workspace), workspace.prNumber),
        computerOf: (workspace) => {
          const target = remoteTargetForValue(workspace.path);
          return target ? activeRemoteHostBridge()?.host(target.hostId)?.name : undefined;
        },
        repositoryOf: (workspace) => repositories.get(workspace.id),
        canRestore: workspaceCanManage,
      },
    );
  }, [visible, unopened, archivedElsewhere, projects, organizationProjects, category, workspaceFilter, activeAt, prIslandVersion]);
  const openInApps = useMemo(() => {
    const apps = [
      // "Reveal workspace in Finder" already covers Finder for a Local folder.
      ...(capabilities.revealFolder ? [] : [findOpenApp(detectedApps, FINDER_APP_ID)]),
      ...detectedIdeApps(detectedApps),
      findOpenApp(detectedApps, TERMINAL_APP_ID),
    ];
    return apps.filter((app): app is DetectedOpenApp => !!app);
  }, [detectedApps, capabilities.revealFolder]);
  const chatEntries = useMemo(
    () => chatPaletteEntries([...chats, ...elsewhere.chats], [...visible, ...elsewhere.rows], [...allWorkspaces, ...elsewhere.rows], openedAt),
    [chats, elsewhere, visible, allWorkspaces, openedAt],
  );
  const localChatIds = useMemo(() => openableLocalChatIds(chatEntries), [chatEntries]);
  const messages = useCommandPaletteMessages(
    query,
    category === "all" || category === "chats",
    visible,
    answering,
    localChatIds,
  );
  const messageEntries = useMemo(
    () => messagePaletteEntries(messages.hits, chats, [...visible, ...elsewhere.rows], [...allWorkspaces, ...elsewhere.rows]),
    [messages.hits, chats, elsewhere, visible, allWorkspaces],
  );
  const groupProjects = localWorkShowsEverywhere();
  const projectGroupOf = useMemo(
    () => (groupProjects ? projectGroupLookup(organizationProjects) : undefined),
    [groupProjects, organizationProjects],
  );
  const projectEntries = useMemo(
    () =>
      projectPaletteEntries(
        organizationProjects,
        // Create's own rules: cloud projects only where this owner may create.
        (project) =>
          isCloudWorkspace(project.repoRoot)
            ? cloudEnabled && canCreateWorkspaceIn(organization, "cloud")
            : localOwner || localWorkShowsEverywhere(),
        projectGroupOf,
      ),
    [organizationProjects, organization, localOwner, cloudEnabled, projectGroupOf],
  );
  const projectSettingsEntries = useMemo(
    () => projectSettingsPaletteEntries(organizationProjects, projectGroupOf),
    [organizationProjects, projectGroupOf],
  );
  const fileEntries = useMemo(
    () =>
      filesEnabled && active.folder
        ? filePaletteEntries(active.folder, files.files, query, recentFiles)
        : [],
    [filesEnabled, active.folder, files.files, query, recentFiles],
  );
  const { owner: sectionOwner, onPage: listOnPage } = useShownSections();
  const sections = useArrangedOwnSections(sectionOwner);
  const { off: sectionsOff } = useSectionLayout(sectionOwner);
  const placedIn = ownedActive && !sectionsOff && !workspacePinned(ownedActive) ? ownSectionLookup(sections)(ownedActive) : null;
  const currentSection = sections.find((section) => section.id === placedIn) ?? null;
  const entries = [
    ...designEntries,
    ...workspaceEntries,
    ...projectEntries,
    ...chatEntries,
    ...messageEntries,
    ...fileEntries,
    ...(category === "files" && capabilities.searchText && files.files.length > 0
      ? searchTextPaletteEntries(query, fileEntries.length > 0)
      : []),
    ...actionPaletteEntries(capabilities),
    ...sectionPaletteEntries({
      sections,
      current: currentSection,
      off: sectionsOff,
      movable: !!ownedActive && page === "workspace" && !workspaceIsReadOnly(ownedActive) && sectionWorkspaceId(ownedActive) !== null,
      nameable: listOnPage,
      create: () => startNewSection(sectionOwner),
      move: (section) => ownedActive && moveToSection(sectionOwner, ownedActive, section),
      remove: (section) => ownedActive && removeFromSection(sectionOwner, ownedActive, section),
      setOff: (off) => setSectionsOff(sectionOwner, off),
    }),
    ...(capabilities.macFolder ? openInPaletteEntries(openInApps) : []),
    ...settingsPaletteEntries(settingsAvailability),
    ...projectSettingsEntries,
  ];
  const current = () => identity === commandPaletteIdentity();

  const openIn = async (app: DetectedOpenApp, path: string) => {
    try {
      await openPathWithApp(app.id, path);
    } catch (error) {
      openAppFailure(app, "folder", error);
    }
  };
  const unarchive = (workspace: Workspace) =>
    restoreWorkspaceWithFeedback(workspace, {
      label: workspaceLabel(workspace),
      onRestored: (result) => isRemoteDestinationValue(workspace.path) ? openElsewhere(workspace.path) : openWorkspace(result.workspace),
    });

  const runAction = (action: PaletteAction): unknown => {
    const folder = active.folder;
    const scope = workbenchScopeForFolder(folder);
    const workbench =
      useWorkspaceStore.getState().workbenchByScope[scope] ??
      defaultScopeFor(scope);
    switch (action) {
      case "home":
        return dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
      case "next-chat-needs-you":
        return openNextChatNeedingYou();
      case "create-workspace":
        return addProject.openDispatcher();
      case "create-workspace-from-source":
        requestCreateFromSource(null);
        return addProject.openDispatcher();
      case "settings":
        return dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      case "customize":
        return dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" });
      case "shortcuts":
        return onShowShortcuts();
      case "search-text":
        return requestTextSearch();
      case "feedback":
        return requestFeedbackDialog();
      case "open-folder":
        return addProject.openProject();
      case "clone-repository":
        return addProject.openGithubProject();
      case "quick-start":
        return addProject.quickStart();
      case "new-chat":
        return folder && spawnNewChatTab({ folder, sessions, dispatch });
      case "new-terminal-agent":
        return folder && !isRemoteDestinationValue(folder) && spawnTerminalTab({ folder, dispatch });
      case "new-terminal": {
        if (!folder) return;
        addWorkbenchTerminal(folder, "tab", scope);
        return revealWorkbench();
      }
      case "files":
      case "changes":
      case "review": {
        const existing = workbench.tabs.find(
          (tab) => tab.type === action && (action !== "files" || tab.fixed),
        );
        if (existing)
          dispatch({
            type: "OPEN_WORKBENCH_TAB",
            scope,
            id: existing.id,
            ...(action === "files"
              ? { updates: { fileTreeVisible: true } }
              : {}),
          });
        else
          dispatch({
            type: "ADD_WORKBENCH_TAB",
            scope,
            tab:
              action === "files"
                ? createEmptyFilesTab()
                : action === "changes"
                  ? createChangesTab()
                  : createReviewTab(),
          });
        return revealWorkbench();
      }
      case "browser":
        return openBrowser();
      case "copy-file-path": {
        const path = workbench.tabs.find(
          (tab) => tab.id === workbench.activeId,
        )?.filePath;
        if (!path) return;
        return copyToClipboardWithFallback(path).then((copied) => {
          if (!copied && current()) toast.error("Couldn't copy the file path");
        });
      }
      case "review-changes":
        if (review.disabledReason) return toast.error("Couldn't start a review", { description: review.disabledReason });
        return review.request();
      case "copy-chat":
        return copyActiveChat();
      case "auto-fix-on":
      case "auto-fix-off": {
        const { chats, activeChatId } = useWorkspaceStore.getState();
        return autoFixTarget && setAutoFix({ ...autoFixTarget, chatId: chatForAutoFix(chats, activeChatId), on: action === "auto-fix-on" });
      }
      case "reveal-folder":
        return folder && revealInFinder(folder, { open: true });
      case "run":
        return requestRun();
      case "open-default-app":
        return (
          macFolder &&
          openIn(
            resolveOpenInDefault(getDetectedOpenApps(), getOpenInDefaultId()),
            macFolder,
          )
        );
      case "copy-workspace-path":
        if (!macFolder) return;
        return copyToClipboardWithFallback(macFolder).then((copied) => {
          if (copied) toast.success("Path copied");
          else if (current()) toast.error("Couldn't copy the workspace path");
        });
      case "archive-workspace":
        return (
          ownedActive &&
          archiveWorkspace(ownedActive, { label: workspaceLabel(ownedActive) })
        );
      case "unarchive-workspace":
        return ownedActive && unarchive(ownedActive);
      case "check-updates":
        return requestUpdateCheck();
      case "whats-new":
        return openChangelog();
      case "add-repository":
        requestUserSettingsSection("cloud-computer");
        return dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      case "toggle-sidebar":
        return toggleSidebar();
      case "toggle-workbench":
        return toggleWorkbench();
      case "toggle-both-sides":
        return toggleBothSides();
      case "toggle-all-steps":
        return toggleActiveChatSteps();
      default: {
        const shortcut = GIT_ACTIONS[action];
        if (shortcut) runGitShortcut(shortcut, gitTarget);
        return;
      }
    }
  };

  const select = (selected: PaletteEntry): boolean => {
    if (!current()) return false;
    const entry = entries.find((row) => row.id === selected.id);
    if (!entry) return false;
    // Recheck mutable gates at the event boundary, including a VM stopped or
    // an archive started between the last render and the key/click event.
    const latestWorkspace =
      ownedActive &&
      (peekWorkspacesFor(ownedActive.repoSlug)?.find(
        (row) => row.id === ownedActive.id,
      ) ??
        ownedActive);
    const currentCapabilities = paletteCapabilities({
      ...capabilityInput,
      workspace: latestWorkspace,
      loading:
        active.loading ||
        !!(
          ownedActive &&
          ownedActive.id in usePendingWorkspacesStore.getState().archiveIntents
        ),
      cloudCanEdit: cloudWorkspaceCanEdit(active.folder ?? undefined),
      cloudStatus: cloudTarget
        ? cloudWorkspaceDocument(cloudTarget)?.status
        : undefined,
      terminalAgents: isExperimentalEnabled("terminalAgents"),
      activeChat: chatToCopy(useWorkspaceStore.getState()) !== null,
      autoFix: autoFix && autoFixTarget && getAutoFix(autoFixTarget.workspaceId, autoFixTarget.prNumber),
      canManage: !latestWorkspace || workspaceCanManage(latestWorkspace),
      run: canRequestRun(),
      updates: isElectron() && canRequestUpdateCheck(),
    });
    const target = entry.target;
    if (
      target.type === "action" &&
      !actionPaletteEntries(currentCapabilities).some(
        (row) => row.id === entry.id,
      )
    )
      return false;
    if (target.type === "open-in" && !currentCapabilities.macFolder)
      return false;
    if (
      target.type === "file" &&
      (!currentCapabilities.workspace || target.folder !== active.folder)
    )
      return false;
    if (target.type === "search-text" && !currentCapabilities.searchText)
      return false;
    if (
      target.type === "settings" &&
      !settingsPaletteEntries({
        ...settingsAvailability,
        terminalAgentsEnabled: isExperimentalEnabled("terminalAgents"),
        computerUseSectionActive: computerUseSectionOpen(agentControlAvailability()),
        simulatorsActive: isAgentControlFeatureActive("simulators"),
      }).some((row) => row.id === entry.id)
    )
      return false;
    const run = (): unknown => {
      switch (target.type) {
        case "workspace":
          if (!isRemoteDestinationValue(target.workspace.path)) return openWorkspace(target.workspace);
          // Nothing of an archived one can be read there.
          if (target.workspace.archivedAt != null) return unarchive(target.workspace);
          // The window learns a workspace on another computer by opening it.
          return remoteProjectForFolder(target.workspace.path) ? openWorkspace(target.workspace) : openElsewhere(target.workspace.id);
        case "chat": {
          const chat = useWorkspaceStore
            .getState()
            .chats.find(
              (row) => row.id === target.chatId && row.folder === target.folder,
            );
          // One this window hasn't loaded opens by its id, with its workspace.
          if (!chat && isRemoteDestinationValue(target.folder)) return openElsewhere(target.chatId);
          if (!chat || (chat.archived && workspaceIsReadOnly(target.workspace)))
            return;
          // A closed chat reopens, as the session list's open does.
          if (chat.archived) editChat(dispatch, chat.id, { archived: false });
          prepareChatView(chat.id);
          void sessions.hydrateChat(chat.id);
          dispatch({
            type: "OPEN_WORKSPACE",
            folder: target.folder,
            repoRoot: target.workspace.repoRoot,
            chatId: chat.id,
          });
          const cloud = parseCloudWorkspaceKey(target.folder);
          if (
            cloud &&
            !workspaceIsReadOnly(target.workspace) &&
            hasCloudWorkspaceAccountAccess(cloud.organizationId)
          )
            requestCloudWorkspaceOpen(target.folder);
          return;
        }
        case "file": {
          openWorkspaceFile(dispatch, target.folder, target.path);
          return revealWorkbench();
        }
        case "search-text":
          return requestTextSearch(target.words);
        case "project":
          return addProject.openDispatcher(target.projectId);
        case "project-settings":
          return dispatch({
            type: "OPEN_REPO_PAGE",
            projectId: target.projectId,
            view: DEFAULT_REPO_SETTINGS_VIEW,
          });
        case "action":
          return runAction(target.action);
        case "settings":
          requestUserSettingsSection(target.section);
          return dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
        case "theme":
          return setPrefs({ mode: target.mode });
        case "open-in":
          return macFolder && openIn(target.app, macFolder);
        case "design":
        case "section":
          // Its keys go to the canvas, or to a new section's name field, which has them once this dialog is gone.
          window.setTimeout(target.run);
          return;
      }
    };
    try {
      void Promise.resolve(run()).catch(() => {
        if (current())
          toast.error("Couldn't complete that command. Please try again.");
      });
      return true;
    } catch {
      toast.error("Couldn't complete that command. Please try again.");
      return false;
    }
  };

  // ⌘Enter on an archived workspace restores it with the sidebar's feedback,
  // then opens it.
  const selectSecondary = (selected: PaletteEntry): boolean => {
    if (!current()) return false;
    const entry = entries.find((row) => row.id === selected.id);
    if (entry?.secondary !== "unarchive" || entry.target.type !== "workspace")
      return false;
    const workspace = entry.target.workspace;
    if (workspace.archivedAt == null || !workspaceCanManage(workspace))
      return false;
    void unarchive(workspace);
    return true;
  };

  let notice: string | undefined;
  let retry: (() => void) | undefined;
  if (category === "files" && !capabilities.workspace)
    notice = "Open an available workspace to search its files.";
  else if (filesEnabled && files.error) {
    notice = files.files.length
      ? "Couldn't refresh files. Showing the last available list."
      : "Couldn't load files.";
    retry = files.retry;
  } else if (messages.failed && category === "chats") {
    notice = "Couldn't search messages.";
    retry = messages.retry;
  } else if (
    category === "workspaces" &&
    workspaceFilter !== "active" &&
    archives.error
  ) {
    notice = "Couldn't refresh archived workspaces.";
    retry = archives.refresh;
  }
  return (
    <CommandPalette
      entries={entries}
      query={query}
      onQueryChange={setQuery}
      category={category}
      onCategoryChange={setCategory}
      workspaceFilter={workspaceFilter}
      onWorkspaceFilterChange={setWorkspaceFilter}
      loading={
        category === "files"
          ? files.loading
          : live.loading || archives.loading || (category === "chats" && messages.loading)
      }
      notice={notice}
      layersUnread={design.partial && (category === "all" || category === "design")}
      chatsElsewhere={(category === "all" || category === "chats") && query.trim().length >= MESSAGE_SEARCH_MIN_LENGTH &&
        (messages.missed || answering.length > MESSAGE_SEARCH_REMOTE_WORKSPACES || answering.length < (machines?.length ?? 0))}
      onRetry={retry}
      onDismiss={onDismiss}
      onSelect={select}
      onSecondarySelect={selectSecondary}
      onIntent={(entry) => {
        if (!current()) return;
        if (entry.target.type === "workspace" || entry.target.type === "chat")
          prefetchWorkspaceSurface(entry.target.workspace);
        if (entry.target.type === "chat") prepareChatView(entry.target.chatId);
      }}
    />
  );
}
