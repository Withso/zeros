import {
  isSettingsSectionAvailable,
  settingsSectionForRail,
  UNIFIED_ORGANIZATION_SECTIONS,
  UNIFIED_PERSONAL_SECTIONS,
} from "./settings-section-availability";
import { CloudRetentionRule } from "./cloud-retention-rule";
import { MachinesPanel, type OpenMachine } from "./machines-panel";
import { LocalStoragePanel } from "./local-storage-panel";
import {
  cancelLocalStorageMeasurement,
  isLocalStorageSupported,
  warmLocalStorage,
} from "./local-storage-store";
import { CloudComputerPanel } from "./cloud-computer-panel";
import { computerKey, prefetchCloudComputer, refreshCloudComputerRecipe, useCloudComputerRepositories } from "./cloud-computer-store";
import { notifyCloudWorkspaceRefresh } from "../../state/cloud-workspace-catalog";
import { CLOUD_REPOSITORY_TABS, CloudRepositoryPanel, type CloudRepositoryTab } from "./cloud-repository-panel";
import { CloudGithubSection } from "./cloud-github-section";
import { GithubConnectionGroups, PersonalProjectsSetting, evictCloudProject, patchCloudProject, useGithubLevels } from "./cloud-github-levels";
import { projectForRepository, shareCloudProject, type CloudProject } from "../../platform/cloud-github-levels";
import { EnvironmentPanel } from "./environment-panel";
import { KeepAwakeSetting } from "./keep-awake-setting";
import { QuitConfirmSetting } from "./quit-confirm-setting";
import { AgentNotificationsSetting } from "./agent-notifications-setting";
import { TerminalHistorySetting } from "./terminal-history-setting";
import { TerminalScrollbackSetting } from "./terminal-scrollback-setting";

import { createPortal } from "react-dom";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
} from "react";
import "./settings-page.css";
import { useRetainedViewKeys } from "../../shell/use-retained-view-keys";
import { useScrollMemoryRef } from "../../shell/scroll-memory";
import { useInstantViewSwitch } from "../../shared/ui/use-instant-view-switch";
import { useSettingsEscape } from "./settings-escape";
import {
  Palette,
  Settings,
  ArrowLeft,
  Astroid,
  SquareTerminal,
  Blocks,
  KeyRound,
  Box,
  FolderGit2,
  GitPullRequest,
  FlaskConical,
  CircleUser,
  CircleCheck,
  LogOut,
  UserPlus,
  Lock,
  Globe2,
  HardDrive,
  Server,
  Smartphone,
  Trash2,
  Building2,
  MousePointerClick,
  Users,
  CreditCard,
  ArrowUpRight,
  type LucideIcon,
} from "lucide-react";
import {
  useActivePage,
  useWorkspaceDispatch,
  useWorkspaceStore,
  selectActiveFolder,
} from "../../state/store";
import { useShortcutText } from "../../state/shortcuts";
import { useRecoveringRead } from "../../state/use-recovering-read";
import {
  providerMemorySettingsCache,
  PROVIDER_DIAGNOSTIC_MAX_AGE_MS,
} from "../../state/read-caches";
import { Button, GithubIcon } from "../../shared/ui";
import { isLocalDevelopment, useNativeRuntime } from "../../platform/runtime";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { cn } from "@/renderer/shared/ui/cn";
import { Switch } from "../../shared/ui/primitives/switch";
import { Avatar, AvatarFallback } from "../../shared/ui/primitives/avatar";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../shared/ui/primitives/tabs";
import {
  Dialog,
  DialogContent,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { AppearancePanel } from "./appearance-panel";
import { useOrganizationProjects } from "../../state/use-organization-projects";
import { ProvidersPanel } from "./providers-panel";
import { BrowserUsePanel } from "./browser-use-panel";
import {
  ComputerPermissionRows,
  ComputerUseSettingsSection,
} from "./computer-use-panel";
import { computerUseSectionOpen } from "./computer-use-settings";
import { SimulatorsPanel } from "./simulators-panel";
import { TerminalAgentsSection } from "./terminal-agents-section";
import { AllModelsSection, FavoritesSection } from "./models-dock";
import { useConnectedAgentModels } from "../agent/connected-agent-models";
import { AgentIcon } from "../agent/agent-icon";
import { GitDefaultsSection, TaskBranchNamesSection } from "./git-defaults-section";
import { MergingSection } from "./merging-section";
import { useExperimentalFeature } from "./experimental-features";
import {
  setShowHiddenWorkspaces,
  useShowHiddenWorkspaces,
} from "./dashboard-settings";
import { useInternalFeature, useIsInternalUser } from "./internal-features";
import { useComputersActive } from "../remote-hosts/computers-gate";
import { RemoteAccessPauseRow } from "./remote-access-pause";
import { FollowUpBehaviorSetting } from "./follow-up-behavior-setting";
import { SendKeySetting } from "./send-key-setting";
import { setShowInBetweenMessages, useShowInBetweenMessages } from "./in-between-messages";
import { setShowAllSteps, useShowAllSteps } from "./show-all-steps";
import { setResumeAtLimitReset, useResumeAtLimitReset } from "./resume-at-limit-reset";
import { FullDiskAccessRow } from "./full-disk-access-row";
import {
  setRestartAutomaticallyOnUpdate,
  useRestartAutomaticallyOnUpdate,
} from "./update-settings";
import {
  AGENT_CONTROL_FEATURE_ROWS,
  agentControlFeaturesAt,
  useAgentControlFeatureActive,
} from "./agent-control-rollout";
import type { AgentControlFeature } from "@zeros/protocol/agent-control-rollout";
import {
  isRepoSectionId,
  type RepoSectionId,
} from "../repositories/repositories-panel";
import { repoPageViewForSection } from "../repositories/repo-page";
import { GitHubSection } from "./github-section";
import { useSharedGithub } from "./use-shared-github";
import { prefetchGithubAuthSnapshot } from "./github-auth-prefetch";
import { JoinTeamDialog } from "../team/join-team-dialog";
import { OrganizationSwitcher } from "../team/organization-switcher";
import { useShellSlots } from "../../shell/shell-frame";
import { getActiveOrganizationIdSnapshot, useActiveOrganization, useTeams } from "../team/team-store";
import { isDeviceOrganizationEntry } from "../team/personal-organization";
import { organizationInvitationsOpen } from "../team/organization-summary";
import { MembersPanel } from "../team/members-panel";
import { useCloudRetention } from "../../platform/cloud-retention-state";
import { usableCloudOrganization } from "../team/cloud-owner";
import { WorkspaceApiAccessSetting } from "./workspace-api-access-setting";
import { AlwaysAllowLocalCommands } from "./local-commands-settings";
import { organizationGeneralSections, unifiedOrganizationGeneralSections } from "./organization-general";
import { hasCloudWorkspaceAccountAccess } from "../team/cloud-workspace-account-access";
import { readScopedSettingsSelection, writeScopedSettingsSelection, settingsOwnerKey } from "./settings-scope";
import { retainedDialogOpen } from "./retained-surface";
import {
  consumePendingInviteToken,
  subscribePendingInvite,
} from "../team/invite-link";
import { isAnalyticsOptedOut } from "../../platform/observability/analytics/consent";
import { setAnalyticsEnabled } from "../../platform/observability/analytics/posthog";
import { useAuth } from "../auth";
import { accountSessionKey } from "../team/control-plane";
import { AccountSessionsGroup } from "./account-sessions-group";
import {
  accountAuthenticationProvider,
  accountAuthenticationProviderLabel,
} from "./account-authentication-provider";
import { useBridge, useBridgeStatus } from "../../platform/bridge/use-bridge";
import { ensureSettingsTomlMigrated } from "./migrate-legacy";
import { subscribeUserSettingsSection } from "./settings-navigation";
import {
  SETTINGS_CARD_LIST_CLS,
  SettingsGroup,
  SettingsLinkRow,
  SettingsList,
  SettingsRow,
  SettingsSection,
} from "./settings-ui";
import { GithubIdentityHint, connectionCount } from "./github-provider-hint";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { useAgentSessions } from "../agent/sessions-hooks";
import { loadAgents } from "../agent/agents-cache";
import { useWorkspaceAgents } from "../agent/workspace-agent-registry";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { agentFamily } from "../agent/model-catalog";
import { mirrorModelsToSettings, useDefaultPlanMode } from "../agent/new-chat-defaults";
import { ClaudeProviderSettings } from "./claude-provider-settings";
import { CursorProviderSettings } from "./cursor-provider-settings";
import type { AgentMemorySettings } from "@zeros/protocol/agent-events";

import { popoverBoundaryProps } from "@/renderer/shared/ui/popover-boundary";
import { CHANNEL, isFeatureEnabled } from "../../config/release-channel";
import { PlaceLabel } from "./settings-ui";
import { ProjectPage, projectsByName, settingsProjects, type SettingsProject } from "./project-page";
import { connectSettingsHistory, replaceSettingsPage, showSettingsPage, startSettingsHistory } from "../../shell/settings-navigation-history";
import { keepSettingsInShellTab, leaveSettingsInShellTab } from "../../shell/shell-tabs-actions";
import { prefetchReadyCopy } from "./ready-copy-section";
import { MissingProject, useMissingProject } from "./saved-project";
import { CloudProjectPage, NewProjectDialog, cloudProjectSubtitle } from "./cloud-project-page";
import { DeleteCloudProjectSection } from "./delete-cloud-project-section";
import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { refreshCloudComputerRepositories, useCloudComputerV2CreateGate } from "./cloud-computer-v2-create-gate";
import { shellOpenUrl } from "../../platform/app";
import { APP_BASE_URL, organizationDashboardUrl } from "../team/organization-links";
import { CloudWorkspacePausedNotice } from "../team/cloud-workspace-pause";
type SectionId =
  | "general"
  | "computer-use"
  | "org-general"
  | "org-members"
  | "org-github"
  | "appearance"
  | "models"
  | "local-storage"
  | "providers"
  | "browser-use"
  | "machines"
  | "simulators"
  | "terminal-agents"
  | "environment"
  | "git"
  | "repos"
  | "cloud-computer"
  | "integrations"
  | "account"
  | "experimental"
  | "internal";

type NavIcon = LucideIcon | typeof GithubNavIcon;

type SectionDef = {
  id: SectionId;
  label: string;
  /** The unified rail's name for a page whose content changed. */
  unifiedLabel?: string;
  /** One line under the title for every owner. */
  description?: string;
  icon: NavIcon;
  unifiedIcon?: NavIcon;
  navClassName?: string;
  Panel: ComponentType<{ surfaceActive?: boolean; unified?: boolean; openCloudRepository?(repository: string): void; onNewProject?(): void; onConfigureIdentity?(): void; openMachine?: OpenMachine | null; onOpenMachine?(machine: OpenMachine | null): void }>;
};

function GithubNavIcon({ size }: { size?: number }) {
  return <GithubIcon width={size} height={size} />;
}

// Override every state modifier; twMerge does not replace across modifiers.
const INTERNAL_NAV_CLS =
  "text-accent-text hover:text-accent-text data-[state=active]:text-accent-text data-[state=active]:hover:text-accent-text [&>svg]:text-accent-text data-[state=active]:[&>svg]:text-accent-text";

const SECTIONS: SectionDef[] = [
  {
    id: "general",
    label: "General",
    icon: Settings,
    Panel: GeneralPanel,
  },
  {
    id: "appearance",
    label: "Appearance",
    icon: Palette,
    Panel: AppearancePanel,
  },
  {
    id: "models",
    label: "Models",
    icon: Box,
    Panel: ModelsPanel,
  },
  {
    id: "local-storage",
    label: "Local Storage",
    description: "What Zeros keeps on this Mac.",
    icon: HardDrive,
    Panel: LocalStoragePanel,
  },
  { id: "cloud-computer", label: "Cloud Computer", icon: Box, Panel: CloudComputerPanel },
  {
    id: "providers",
    label: "Agents",
    icon: Astroid,
    Panel: ProvidersPanel,
  },
  {
    id: "browser-use",
    label: "Browser",
    icon: Globe2,
    Panel: BrowserUsePanel,
  },
  { id: "machines", label: "Machines", icon: Server, Panel: MachinesPanel },
  {
    id: "simulators",
    label: "Simulators",
    icon: Smartphone,
    Panel: SimulatorsPanel,
  },
  {
    id: "terminal-agents",
    label: "Terminal Agents",
    icon: SquareTerminal,
    Panel: TerminalAgentsPanel,
  },
  {
    id: "environment",
    label: "Environment",
    icon: KeyRound,
    Panel: EnvironmentPanel,
  },
  {
    id: "git",
    label: "Git & PR",
    icon: GitPullRequest,
    Panel: GitDefaultsPanel,
  },
  {
    id: "integrations",
    label: "Integrations",
    icon: Blocks,
    Panel: IntegrationsPanel,
  },
  {
    id: "computer-use",
    label: "Computer use",
    description: "Only in local workspaces.",
    icon: MousePointerClick,
    Panel: ComputerUsePanel,
  },
  { id: "org-general", label: "General", icon: Building2, Panel: OrganizationGeneralPanel },
  { id: "org-members", label: "Members", icon: Users, Panel: OrganizationMembersPanel },
  { id: "org-github", label: "Connections", icon: GithubNavIcon, Panel: OrganizationGithubPanel },
  {
    id: "account",
    label: "Profile",
    icon: CircleUser,
    Panel: AccountPanel,
  },
  {
    id: "experimental",
    label: "Experimental",
    icon: FlaskConical,
    Panel: ExperimentalPanel,
  },
  {
    id: "internal",
    label: "Internal",
    icon: Lock,
    navClassName: INTERNAL_NAV_CLS,
    Panel: InternalPanel,
  },
];

const SECTION_GROUPS: Array<{ label: string; ids: SectionId[] }> = [
  {
    label: "Personal",
    ids: [
      "general",
      "appearance",
      "local-storage",
      "experimental",
      "account",
      "integrations",
      "internal",
    ],
  },
  {
    label: "Agents",
    ids: ["models", "providers", "browser-use", "machines", "simulators", "terminal-agents"],
  },
  { label: "Workspace", ids: ["cloud-computer", "environment", "git"] },
];

const REPO_OVERVIEW = "overview" as const;

type RepoPage = RepoSectionId | typeof REPO_OVERVIEW;

// Keep persisted selection and deep-link IDs stable across label renames.
type Selection =
  | { scope: "user"; section: SectionId }
  | { scope: "repo"; repoId: string; section: RepoPage }
  | { scope: "cloud-repo"; repository: string; tab: CloudRepositoryTab }
  | { scope: "project"; key: string };

function userSelection(section: SectionId): string {
  return `user:${section}`;
}

function repoSelection(repoId: string, section: RepoPage): string {
  return `repo:${repoId}:${section}`;
}

function cloudRepoSelection(repository: string, tab: CloudRepositoryTab): string {
  return `cloud-repo:${tab}:${repository}`;
}

function isRepoPage(value: string): value is RepoPage {
  return value === REPO_OVERVIEW || isRepoSectionId(value);
}

function isStaticSection(value: string): value is SectionId {
  return (VALID_STATIC_SECTIONS as readonly string[]).includes(value);
}

// Older installs saved bare section IDs and sectionless repo links.
function parseSelection(active: string, fallback: SectionId = "general", unified = false): Selection {
  // The unified rail's joined project page; the old rail shows its fallback without rewriting the save.
  if (active.startsWith("project:")) {
    const key = active.slice("project:".length);
    return unified && key ? { scope: "project", key } : { scope: "user", section: fallback };
  }
  if (active.startsWith("cloud-repo:")) {
    const rest = active.slice("cloud-repo:".length), colon = rest.indexOf(":");
    const tab = rest.slice(0, colon), repository = rest.slice(colon + 1);
    const known = CLOUD_REPOSITORY_TABS.find((item) => item.id === tab);
    return known && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repository)
      ? { scope: "cloud-repo", repository, tab: known.id }
      : { scope: "user", section: "cloud-computer" };
  }
  if (active.startsWith("repo:")) {
    const rest = active.slice("repo:".length);
    // The legacy empty repo sentinel means the list, not a repository.
    if (!rest) return { scope: "user", section: "repos" };
    const lastColon = rest.lastIndexOf(":");
    if (lastColon > 0) {
      const raw = rest.slice(lastColon + 1);
      // Redirect retired repository sections to Environment.
      const maybeSection =
        raw === "scripts" || raw === "run-actions" || raw === "mcp" ||
        raw === "design" || raw === "design-preferences"
          ? "environment"
          : raw;
      if (isRepoPage(maybeSection)) {
        return {
          scope: "repo",
          repoId: rest.slice(0, lastColon),
          section: maybeSection,
        };
      }
    }
    return { scope: "repo", repoId: rest, section: REPO_OVERVIEW };
  }
  const rawBare = active.startsWith("user:")
    ? active.slice("user:".length)
    : active;
  // Computer use lives in General outside the unified rail; mapping on read keeps the saved ID for either rail.
  const bare = settingsSectionForRail(rawBare, unified);
  return { scope: "user", section: isStaticSection(bare) ? bare : fallback };
}

const PAGE_HEADING_CLS = "m-0 text-lg leading-6 font-medium text-fg1";
const PROJECT_HEADING_CLS = cn(PAGE_HEADING_CLS, "wrap-anywhere select-text");
const NO_CLOUD_REPOSITORIES: readonly string[] = [];
const NO_SETTINGS_PROJECTS: SettingsProject[] = [];
const NO_CLOUD_PROJECTS: CloudProject[] = [];

const HINT_CLS = "m-0 text-3xxs leading-4 text-fg3";

const VALID_STATIC_SECTIONS: SectionId[] = SECTIONS.map((s) => s.id);

function loadInitialSection(owner: string, personal: boolean, unified: boolean): string {
  const sel = parseSelection(
    readScopedSettingsSelection(owner, "section", personal ? "user:general" : "user:providers"),
    personal ? "general" : "providers",
    unified,
  );
  return sel.scope === "user"
    ? userSelection(sel.section)
    : sel.scope === "repo"
      ? repoSelection(sel.repoId, sel.section)
      : sel.scope === "project"
        ? `project:${sel.key}`
        : cloudRepoSelection(sel.repository, sel.tab);
}

const SIDEBAR_ENTRY_CLS =
  "flex h-8 w-full min-w-0 items-center justify-start gap-2 rounded-md border-0 bg-transparent px-2 py-0 text-left text-xs leading-4.5 font-normal text-fg2 transition-colors duration-fast ease-out hover:bg-bg1-raised-hover hover:text-fg1 data-[state=active]:bg-selected-bg data-[state=active]:text-fg1 data-[state=active]:hover:bg-selected-bg [&_svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-fg3 data-[state=active]:[&>svg]:text-fg2";

const SETTINGS_GROUP_HEADER_CLS =
  "select-none px-2 pt-4 pb-1 text-3xxs leading-4 font-medium text-fg3";

const SETTINGS_GROUP_RULE_CLS = "bg-border1 mx-2 my-2 h-px shrink-0";

const ORGANIZATION_SECTION_DESCRIPTIONS: Partial<Record<SectionId, string>> = {
  providers: "Your accounts are private to you.",
};

export function SettingsPage() {
  const organization = useActiveOrganization();
  const { me } = useTeams();
  const organizationId = organization ? isDeviceOrganizationEntry(organization) ? null : organization.id : getActiveOrganizationIdSnapshot();
  const owner = settingsOwnerKey(me?.user.id ?? "pending", organizationId);
  // Remount on owner changes so retained panels, secrets and drafts cannot cross owners.
  // Only the device entry is Personal; a default organization has an organization's pages.
  return <ScopedSettingsPage key={owner} owner={owner} personal={owner === "local"} />;
}

function ScopedSettingsPage({ owner, personal }: { owner: string; personal: boolean }) {
  const local = personal;
  const cloudEnabled = isFeatureEnabled("cloud-workspaces");
  const unified = isFeatureEnabled("unified-workspaces");
  const organization = useActiveOrganization();
  const { me } = useTeams();
  const pageSurfaceRef = useRef<HTMLDivElement | null>(null);
  const dispatch = useWorkspaceDispatch();
  const pageActive = useActivePage() === "settings";
  const { sidebarNav } = useShellSlots();
  const { projects } = useOrganizationProjects();
  const [active, setActiveState] = useState<string>(() => loadInitialSection(owner, personal, unified));
  const [providerDirectory, showProviderDirectory] = useState<SectionId | null>(null);
  const [openMachine, setOpenMachine] = useState<OpenMachine | null>(null);
  const setActive = useCallback((next: string) => {
    showProviderDirectory(null);
    setActiveState(next);
    writeScopedSettingsSelection(owner, "section", next);
  }, [owner]);
  const chosen = parseSelection(active, local ? "general" : "providers", unified);
  useInstantViewSwitch(`settings:${owner}:${active}`, pageSurfaceRef);

  // The title bar's Back/Forward step through the pages opened this visit.
  const shownPage = useRef<string | null>(null);
  useEffect(() => {
    if (!pageActive) {
      shownPage.current = null;
      return;
    }
    if (shownPage.current === null) startSettingsHistory(active);
    else showSettingsPage(active);
    shownPage.current = active;
  }, [pageActive, active]);
  useEffect(() => connectSettingsHistory({
    open: setActive,
    leave: () => {
      if (!leaveSettingsInShellTab()) dispatch({ type: "RETURN_FROM_SETTINGS" });
    },
  }), [setActive, dispatch]);

  // A retained page will not reread persisted selection when a deep link opens it.
  useEffect(
    () =>
      subscribeUserSettingsSection((section) => {
        if (isStaticSection(section)) {
          showProviderDirectory(null);
          setOpenMachine(null);
          setActiveState(userSelection(section));
        }
      }, owner),
    [owner],
  );

  const [joinTeamOpen, setJoinTeamOpen] = useState(false);
  const [joinToken, setJoinToken] = useState("");

  // Consume a legacy invite link whether it arrives before or after mount.
  useEffect(() => {
    const takePending = () => {
      const token = consumePendingInviteToken();
      if (!token) return;
      setJoinToken(token);
      setJoinTeamOpen(true);
    };
    takePending();
    return subscribePendingInvite(takePending);
  }, []);

  const bridge = useBridge();
  useEffect(() => {
    // The engine guards this legacy import and preserves existing TOML values.
    if (local || unified) void ensureSettingsTomlMigrated(bridge);
  }, [bridge, local, unified]);

  const prevProjectsLenRef = useRef(projects.length);
  useEffect(() => {
    const prevLen = prevProjectsLenRef.current;
    prevProjectsLenRef.current = projects.length;
    const sel = parseSelection(active, "general", unified);
    // The unified rail opens a saved repository on its project page instead.
    if (sel.scope !== "repo" || !local || unified) return;
    // Keep a saved repo route until the project list can resolve it.
    if (projects.length === 0 && prevLen === 0) return;
    const project = projects.find((p) => p.id === sel.repoId);
    if (project) {
      dispatch({
        type: "OPEN_REPO_PAGE",
        projectId: project.id,
        view: repoPageViewForSection(sel.section),
      });
    }
    setActive(userSelection("general"));
  }, [projects, active, dispatch, local, setActive, unified]);

  // Startup restore normalizes legacy MCP to the owner's fallback; only raw routes can redirect.
  useEffect(() => {
    const bare = active.startsWith("user:")
      ? active.slice("user:".length)
      : active;
    if (bare !== "mcp") return;
    setActive(userSelection("general"));
    dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" });
  }, [active, dispatch, setActive]);
  const [terminalAgentsEnabled] = useExperimentalFeature("terminalAgents");
  const internalUser = useIsInternalUser();
  const computers = useComputersActive();
  const computerUseSectionActive = computerUseSectionOpen({
    computerUse: useAgentControlFeatureActive("computerUse"),
    zerosBrowser: useAgentControlFeatureActive("zerosBrowser"),
  });
  const simulatorsActive = useAgentControlFeatureActive("simulators");
  const localStorageSupported = useNativeRuntime().ready && isLocalStorageSupported();
  // A walk started by hovering the entry stops when Settings closes.
  useEffect(() => {
    if (!pageActive) cancelLocalStorageMeasurement();
  }, [pageActive]);
  // Two GitHub levels: the organization's own page, unless it is one person (then one page, under Personal).
  // The cloud owner of this settings scope: the organization while it may hold cloud work here.
  const cloudOrganization = usableCloudOrganization(organization);
  // Unknown until the account snapshot names the organization: as before, yes.
  const organizationCloud = !local && (!organization || !!cloudOrganization);
  const levelsAvailable = cloudEnabled && !!cloudOrganization?.workspaceCapabilities?.cloud;
  const githubLevels = useGithubLevels(me?.user.id ?? "", cloudOrganization?.id ?? "",
    pageActive && unified && levelsAvailable && organizationCloud && !!me);
  const organizationGithub = !local && levelsAvailable && !!githubLevels.connections && !githubLevels.connections.solo;
  /** Projects: a repository's cloud settings are its one-repository project's, the organization's unless only the caller's. */
  // A project kept for one member says only "Only you"; "Share with" appears only where it can succeed.
  const projectSharing = (project: SettingsProject) => {
    const found = projectForRepository(githubLevels.projects, project.cloudRepository);
    if (!found || !organization || local || githubLevels.connections?.solo === true) return null;
    return { level: found.level === "personal" ? "private" as const : "shared" as const, organizationName: organization.name, canShare: found.canShare === true,
      onShare: () => { if (found.level === "personal") void shareCloudProject(organization.id, found.id).then(githubLevels.refresh, cause => toast.error(cause instanceof Error ? cause.message : String(cause))); } };
  };
  // Cloud projects no joined page shows: several repositories, or one kept only for this member that no Mac folder joins.
  const [newProject, setNewProject] = useState(false);
  const canCreateProject = !!githubLevels.projects && (githubLevels.projects.canCreateOrganization || githubLevels.projects.personalAllowed);
  // An organization's General also states its cloud retention rule, so a
  // default organization without the cloud-only rows still has the page then.
  const cloudRetention = useCloudRetention(organizationCloud ? cloudOrganization?.id : null);
  const organizationGeneral =
    unified &&
    (unifiedOrganizationGeneralSections(
      organization,
      !!organization && hasCloudWorkspaceAccountAccess(organization.id),
    ).length > 0 || cloudRetention);
  // An organization that takes no invitations yet (D58) lists its members
  // here; the web dashboard manages the others'.
  const organizationMembers = unified && !local && !!organization && !organizationInvitationsOpen(organization);
  // Enforce feature gates on restored and deep-linked routes, not just sidebar rows.
  const availableSections = useMemo(
    () =>
      SECTIONS.filter((section) => isSettingsSectionAvailable(section.id, {
        local, cloudEnabled, terminalAgentsEnabled, computerUseSectionActive,
        simulatorsActive, internalUser, computers, localStorageSupported, unified, organizationGeneral, organizationGithub, organizationCloud,
        organizationMembers,
      })),
    [
      terminalAgentsEnabled, internalUser, computers, local, cloudEnabled,
      computerUseSectionActive, simulatorsActive, localStorageSupported, unified, organizationGeneral, organizationGithub, organizationCloud,
      organizationMembers,
    ],
  );
  const fallbackSection =
    availableSections.find((s) => s.id === (local ? "general" : "providers")) ??
    availableSections[0];
  // Where no list of cloud projects exists, show the first page and keep the choice: no answer says the project is gone.
  const chosenCloudProject = unified && chosen.scope === "project" && chosen.key.startsWith("cloud:");
  const noCloudProjects = local || !!organization && (!levelsAvailable || !githubLevels.projects && (githubLevels.connections === null || githubLevels.projects === null));
  const selection: Selection = chosenCloudProject && noCloudProjects && fallbackSection ? { scope: "user", section: fallbackSection.id } : chosen;
  const leaveGoneProject = () => {
    if (!fallbackSection) return;
    replaceSettingsPage(active, userSelection(fallbackSection.id));
    setActive(userSelection(fallbackSection.id));
  };
  const leaveDeletedCloudProject = useLatestCallback((key: string, projectId: string) => {
    if (key === githubLevels.key && active === `project:cloud:${projectId}`) leaveGoneProject();
  });
  const onCloudProjectDeleted = (project: Pick<CloudProject, "id" | "level">) => {
    leaveDeletedCloudProject(githubLevels.key, project.id);
    evictCloudProject(githubLevels.key, project.id);
    githubLevels.refresh();
    if (cloudOrganization && me) {
      const organizationId = cloudOrganization.id;
      if (project.level === "organization") refreshCloudComputerRecipe(computerKey(me.user.id, organizationId), organizationId);
      refreshCloudComputerRepositories(me.user.id, organizationId);
      notifyCloudWorkspaceRefresh(new Set([organizationId]));
    }
  };
  const availableSectionIds = useMemo(
    () => new Set(availableSections.map((section) => section.id)),
    [availableSections],
  );
  const { repositories: cloudRepositories, list: recipeList } = useCloudComputerRepositories(me?.user.id ?? null,
    availableSectionIds.has("cloud-computer") ? cloudOrganization : null, pageActive);
  // unified-workspaces: one page per joined project. Members read the installed
  // repositories; owners and admins also see what their recipe adds.
  const { repositories: installedCloud, list: installedList } = useCloudComputerV2CreateGate(pageActive && unified && organizationCloud);
  const projectCloudKey = unified && organizationCloud
    ? [...new Set([...cloudRepositories, ...(installedCloud ?? []).map(row => `${row.owner}/${row.name}`)])].join("\n")
    : "";
  const projectCloudNames = useMemo(() => (projectCloudKey ? projectCloudKey.split("\n") : NO_CLOUD_REPOSITORIES), [projectCloudKey]);
  const joinedProjects = useMemo(
    () => (unified ? projectsByName(settingsProjects(projects, projectCloudNames), githubLevels.projects) : NO_SETTINGS_PROJECTS),
    [unified, projects, projectCloudNames, githubLevels.projects],
  );
  // A cloud project gets its own page unless a joined page already shows it (one repository, the one its page names).
  const cloudOnlyProjects = useMemo(() => !unified || !githubLevels.projects ? NO_CLOUD_PROJECTS
    : githubLevels.projects.projects.filter(project => !joinedProjects.some(joined =>
      projectForRepository(githubLevels.projects, joined.cloudRepository ?? joined.github)?.id === project.id)),
  [unified, githubLevels.projects, joinedProjects]);
  const currentCloudProject = unified && selection.scope === "project" && selection.key.startsWith("cloud:")
    ? githubLevels.projects?.projects.find(project => project.id === selection.key.slice("cloud:".length)) : undefined;
  const currentProject: SettingsProject | undefined = !unified ? undefined
    : selection.scope === "project" ? joinedProjects.find(project => project.key === selection.key)
    : selection.scope === "repo" ? joinedProjects.find(project => project.local.some(folder => folder.id === selection.repoId))
    : selection.scope === "cloud-repo"
      ? joinedProjects.find(project => project.cloudRepository?.toLowerCase() === selection.repository.toLowerCase())
      : undefined;
  const missingProject = useMissingProject(
    unified && pageActive && selection.scope !== "user" && !currentProject && !currentCloudProject ? active : null,
    local ? [] : !organization || !me ? null
      : chosenCloudProject ? [githubLevels.projectList]
      : selection.scope === "repo" ? [] : [installedList, recipeList].filter(list => list !== null),
    leaveGoneProject,
  );
  const joinedCloudProject = projectForRepository(githubLevels.projects, currentProject?.cloudRepository ?? currentProject?.github);
  // A non-default clone is chosen by its folder selection, so a link or a saved choice reopens it.
  const projectFolderId = currentProject && selection.scope === "repo" ? selection.repoId : null;
  // A link to the organization's GitHub connections lands on Personal's
  // GitHub when the organization is one person (no org-github section then).
  const userSection = (id: string) => availableSections.find((s) => s.id === id) ??
    (id === "org-github" ? availableSections.find((s) => s.id === "integrations") : undefined);
  const activeSection: SectionDef | null =
    selection.scope === "user"
      ? (userSection(selection.section) ??
        fallbackSection)
      : unified ? null
      : local || selection.scope === "cloud-repo" ? null : fallbackSection;
  // Persist the fallback so reopening a gate cannot restore a retired selection.
  const selectedSection = selection.scope === "cloud-repo" || selection.scope === "project" ? null : selection.section;
  useEffect(() => {
    // A saved project may resolve once its lists load; keep it rather than rewrite it.
    if (unified && selection.scope !== "user") return;
    if (selection.scope === "repo" && local) return;
    if (selection.scope === "user" && availableSections.some((s) => s.id === selectedSection ||
      (selectedSection === "org-github" && s.id === "integrations"))) return;
    if (selection.scope === "cloud-repo" && availableSections.some((s) => s.id === "cloud-computer")) return;
    const fallback = fallbackSection?.id;
    if (fallback) setActive(userSelection(fallback));
  }, [availableSections, fallbackSection, selection.scope, selectedSection, local, setActive, unified]);
  const openCloudRepository = useCallback((repository: string) => setActive(cloudRepoSelection(repository, "git")), [setActive]);
  // Keep visited panels mounted to preserve drafts across navigation.
  const sectionIdsToRender = useRetainedViewKeys(
    activeSection?.id ?? null,
    availableSections.length,
    availableSectionIds,
  );

  // One scroller hosts every page, and hiding a panel clamps it, so restore offsets by page.
  // A repository's second folder is a page of its own; its default folder is the project's.
  const otherFolder = projectFolderId !== currentProject?.local[0]?.id ? projectFolderId : null;
  // A saved project whose list is still loading shows no page yet.
  const detailPage = activeSection ? selection.scope === "user" ? activeSection.id : null
    : currentProject ? `project:${currentProject.key}${otherFolder ? `|${otherFolder}` : ""}`
    : currentCloudProject ? `project:cloud:${currentCloudProject.id}`
    : !unified && selection.scope === "cloud-repo" ? `cloud-repo:${selection.repository}:${selection.tab}`
    : null;
  const detailScrollRef = useScrollMemoryRef(detailPage && `settings:${owner}:${detailPage}`, !activeSection);

  const handleBack = () => {
    if (!leaveSettingsInShellTab()) dispatch({ type: "RETURN_FROM_SETTINGS" });
  };
  // Escape mirrors the visible back control: a GitHub provider page returns
  // to its section's directory first, as its own back button does.
  useSettingsEscape(pageActive, () => {
    const section = activeSection?.id;
    if (unified && selection.scope === "user" && (section === "integrations" || section === "org-github") &&
      providerDirectory !== section) {
      showProviderDirectory(section);
      return;
    }
    if (selection.scope === "user" && section === "machines" && openMachine) {
      setOpenMachine(null);
      return;
    }
    handleBack();
  });

  const buildForProject = (project: SettingsProject) => {
    const found = cloudOrganization && projectForRepository(githubLevels.projects, project.cloudRepository);
    return found && cloudOrganization ? { organizationId: cloudOrganization.id, projectId: found.id, canEdit: found.canEdit } : null;
  };

  const renderSectionNav = (section: SectionDef) => (
    <SectionNavButton
      key={section.id}
      icon={(unified && section.unifiedIcon) || section.icon}
      label={(unified && section.unifiedLabel) || section.label}
      className={section.navClassName}
      isActive={
        selection.scope === "user" &&
        activeSection?.id === section.id
      }
      onClick={() => {
        setActive(userSelection(section.id));
        setOpenMachine(null);
        if (unified && (section.id === "integrations" || section.id === "org-github")) showProviderDirectory(section.id);
      }}
      onIntent={
        section.id === "integrations"
          ? () => prefetchGithubAuthSnapshot(undefined, me?.user.id)
          : section.id === "local-storage"
            ? warmLocalStorage
          : section.id === "cloud-computer" && cloudOrganization && me
            ? () => prefetchCloudComputer(me.user.id, cloudOrganization)
          : undefined
      }
    />
  );
  const renderCloudRepositoryNav = (repository: string) => {
    const current = selection.scope === "cloud-repo" && selection.repository === repository;
    return (
      <SectionNavButton key={repository} icon={FolderGit2} label={repository} isActive={current}
        onClick={() => setActive(cloudRepoSelection(repository, current ? selection.tab : "git"))} />
    );
  };
  const unifiedGroups: Array<{ key: string; label: string; ids: readonly string[] }> = [
    { key: "personal", label: "Personal", ids: UNIFIED_PERSONAL_SECTIONS },
    ...(local
      ? []
      : [{ key: "organization", label: organization?.name ?? "Organization", ids: UNIFIED_ORGANIZATION_SECTIONS }]),
  ];

  return (
    <div
      ref={pageSurfaceRef}
      className="bg-bg1 flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
    >
      {/* The section nav fills the app sidebar's column (shell-frame.tsx), so
          it shares the sidebar's width, seam and collapse. */}
      {sidebarNav && createPortal(
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-settings-nav="">
          <div data-tauri-drag-region className="flex h-10 shrink-0 items-center px-3">
            <Button
              variant="ghost"
              size="compact"
              className="text-fg2 hover:bg-bg1-raised-hover hover:text-fg1"
              onClick={handleBack}
            >
              <ArrowLeft strokeWidth={1.5} />
              <span>Back</span>
            </Button>
          </div>
          <nav
            className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pt-2 pb-2"
            role="tablist"
            aria-label="Settings sections"
          >
            <OrganizationSwitcher onOrganizationChanged={keepSettingsInShellTab} />
            {unified ? (
              <>
                {unifiedGroups.map((group) => {
                  const sections = group.ids.flatMap((id) => {
                    const section = availableSections.find((s) => s.id === id);
                    return section ? [section] : [];
                  });
                  const members = group.key === "organization" && organization && !organizationMembers;
                  // The web dashboard offers API keys and Billing to members of a
                  // real organization only; a default organization has neither.
                  const webPages = group.key === "organization" && organization && !organization.isPersonal;
                  if (sections.length === 0 && !members && !webPages) return null;
                  return (
                    <React.Fragment key={group.key}>
                      <div className={SETTINGS_GROUP_HEADER_CLS}>{group.label}</div>
                      <div className="flex flex-col gap-0.5">
                        {sections.filter((section) => section.id === "org-general").map((section) => renderSectionNav(section))}
                        {members && (
                          <SectionNavButton icon={Users} label="Members" isActive={false} external
                            onClick={() => void shellOpenUrl(organizationDashboardUrl(APP_BASE_URL, { organizationId: organization.id, section: "members" }))} />
                        )}
                        {webPages && (
                          <>
                            <SectionNavButton icon={KeyRound} label="API keys" isActive={false} external
                              onClick={() => void shellOpenUrl(organizationDashboardUrl(APP_BASE_URL, { organizationId: organization.id, section: "api-keys" }))} />
                            <SectionNavButton icon={CreditCard} label="Billing" isActive={false} external
                              onClick={() => void shellOpenUrl(organizationDashboardUrl(APP_BASE_URL, { organizationId: organization.id, section: "billing" }))} />
                          </>
                        )}
                        {sections.filter((section) => section.id !== "org-general").map((section) => renderSectionNav(section))}
                      </div>
                    </React.Fragment>
                  );
                })}
                {(joinedProjects.length > 0 || cloudOnlyProjects.length > 0) && (
                  <>
                    <div className={SETTINGS_GROUP_HEADER_CLS}>Projects</div>
                    <div className="flex flex-col gap-0.5">
                      {joinedProjects.map((project) => (
                        <SectionNavButton key={project.key} icon={FolderGit2} label={project.label}
                          isActive={currentProject?.key === project.key}
                          onIntent={() => {
                            const build = buildForProject(project);
                            if (pageActive && build) prefetchReadyCopy(build.organizationId, build.projectId);
                          }}
                          onClick={() => setActive(`project:${project.key}`)} />
                      ))}
                      {cloudOnlyProjects.map((project) => (
                        <SectionNavButton key={project.id} icon={FolderGit2} label={project.name}
                          isActive={currentCloudProject?.id === project.id}
                          onIntent={() => {
                            if (pageActive && cloudOrganization) prefetchReadyCopy(cloudOrganization.id, project.id);
                          }}
                          onClick={() => setActive(`project:cloud:${project.id}`)} />
                      ))}
                    </div>
                  </>
                )}
              </>
            ) : (
              <>
                {SECTION_GROUPS.map((group, groupIndex) => {
                  const sections = group.ids.flatMap((id) => {
                    const section = availableSections.find((s) => s.id === id);
                    return section ? [section] : [];
                  });
                  if (sections.length === 0) return null;
                  return (
                    <React.Fragment key={group.label}>
                      {groupIndex === 0 || sections.length === 1 ? (
                        <div className={SETTINGS_GROUP_RULE_CLS} aria-hidden="true" />
                      ) : (
                        <div className={SETTINGS_GROUP_HEADER_CLS}>{group.label}</div>
                      )}
                      <div className="flex flex-col gap-0.5">
                        {sections.map((section) => renderSectionNav(section))}
                      </div>
                    </React.Fragment>
                  );
                })}
                {cloudRepositories.length > 0 && (
                  <>
                    {cloudRepositories.length === 1 ? (
                      <div className={SETTINGS_GROUP_RULE_CLS} aria-hidden="true" />
                    ) : (
                      <div className={SETTINGS_GROUP_HEADER_CLS}>Repositories</div>
                    )}
                    <div className="flex flex-col gap-0.5">
                      {cloudRepositories.map((repository) => renderCloudRepositoryNav(repository))}
                    </div>
                  </>
                )}
              </>
            )}
          </nav>
        </div>,
        sidebarNav,
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div className="h-10 shrink-0" data-tauri-drag-region aria-hidden="true" />
          {/* Use native macOS overlay scrollbars; the padding keeps the column cap content-only. */}
          <div
            ref={detailScrollRef}
            className="min-h-0 flex-1 overflow-y-auto px-6"
          >
            <div
              {...popoverBoundaryProps}
              className="settings-type-scale mx-auto w-full max-w-160 pt-2 pb-12"
            >
              {/* Legacy Local repo links redirect without mounting a Settings panel. */}
              {currentProject && (
                <div className="flex flex-col gap-8">
                  <header className="flex min-w-0 flex-col gap-1">
                    <h1 className={PROJECT_HEADING_CLS}>{currentProject.label}</h1>
                    <p className="text-fg2 m-0 truncate text-xs leading-4.5">{currentProject.subtitle}</p>
                  </header>
                  <ProjectPage key={`${currentProject.key}|${projectFolderId ?? ""}`} project={currentProject} surfaceActive={pageActive}
                    initialFolderId={projectFolderId}
                    onFolderChange={folderId => setActive(repoSelection(folderId, REPO_OVERVIEW))}
                    cloudAvailable={organizationCloud && availableSectionIds.has("cloud-computer")}
                    canManageCloud={organization?.role === "owner" || organization?.role === "admin"}
                    sharing={projectSharing(currentProject)}
                    readyCopy={buildForProject(currentProject)}
                    deleteCloudProject={joinedCloudProject?.canEdit && cloudOrganization && (
                      <DeleteCloudProjectSection key={joinedCloudProject.id} organization={cloudOrganization} project={joinedCloudProject}
                        active={pageActive} matchedMacFolder={currentProject.local.length > 0} onDeleted={onCloudProjectDeleted} onDeleteFailed={githubLevels.refresh} />
                    )}
                    onAddToCloud={() => setActive(userSelection(!githubLevels.connections ? "cloud-computer"
                      : organizationGithub ? "org-github" : "integrations"))}
                    onOpenCloudComputer={() => setActive(userSelection("cloud-computer"))}
                    onOpenEnvironment={() => setActive(userSelection("environment"))} />
                </div>
              )}
              {currentCloudProject && cloudOrganization && githubLevels.projects && (
                <div className="flex flex-col gap-8">
                  <header className="flex min-w-0 flex-col gap-1">
                    <h1 className={PROJECT_HEADING_CLS}>{currentCloudProject.name}</h1>
                    <p className="text-fg2 m-0 truncate text-xs leading-4.5">{cloudProjectSubtitle(currentCloudProject, cloudOrganization.name, githubLevels.connections?.solo === true)}</p>
                  </header>
                  <CloudProjectPage key={currentCloudProject.id} project={currentCloudProject} organization={cloudOrganization}
                    canManage={organization?.role === "owner" || organization?.role === "admin"} userKey={githubLevels.key}
                    connections={githubLevels.connections} limits={githubLevels.projects.limits} localProjects={projects} active={pageActive}
                    onChanged={next => { if (next) patchCloudProject(githubLevels.key, next); githubLevels.refresh(); }}
                    onDeleted={onCloudProjectDeleted}
                    onOpenFolder={folder => setActive(repoSelection(folder.id, REPO_OVERVIEW))} />
                </div>
              )}
              {missingProject.state && (
                <MissingProject failed={missingProject.state === "failed"} retrying={missingProject.retrying} onRetry={missingProject.retry} />
              )}
              {newProject && cloudOrganization && githubLevels.projects && (
                <NewProjectDialog organization={cloudOrganization} canManage={organization?.role === "owner" || organization?.role === "admin"} userKey={githubLevels.key} connections={githubLevels.connections}
                  projects={githubLevels.projects} active={pageActive} onClose={() => setNewProject(false)}
                  onCreated={created => { setNewProject(false); patchCloudProject(githubLevels.key, created); githubLevels.refresh(); setActive(`project:cloud:${created.id}`); }} />
              )}
              {!unified && selection.scope === "cloud-repo" && (
                <div className="flex flex-col gap-8">
                  <header className="flex min-w-0 flex-col gap-1">
                    <h1 className={PAGE_HEADING_CLS}>{selection.repository}</h1>
                  </header>
                  <CloudRepositoryPanel key={selection.repository} repository={selection.repository} tab={selection.tab}
                    onTabChange={(tab) => setActive(cloudRepoSelection(selection.repository, tab))}
                    onOpenComputer={() => setActive(userSelection("cloud-computer"))} surfaceActive={pageActive} />
                </div>
              )}
              {sectionIdsToRender.map((sectionId) => {
                const section = availableSections.find(
                  (candidate) => candidate.id === sectionId,
                );
                if (!section) return null;
                const isActive =
                  selection.scope === "user" &&
                  activeSection?.id === section.id;
                const Panel = section.Panel;
                const provider = unified && (section.id === "integrations" || section.id === "org-github");
                const directory = providerDirectory === section.id;
                const description =
                  (unified && section.id === "org-general" && organization?.name) ||
                  ((unified || (!local && cloudEnabled)) && ORGANIZATION_SECTION_DESCRIPTIONS[section.id]) ||
                  section.description;
                return (
                  <div
                    key={section.id}
                    {...(!isActive ? { inert: "" } : {})}
                    className={isActive ? "flex flex-col gap-8" : "hidden"}
                    aria-hidden={!isActive}
                  >
                    <header className="flex items-start justify-between gap-4">
                      <div className="flex min-w-0 flex-col gap-1">
                        {provider && !directory ? (
                          <div className="flex min-w-0 items-center gap-2">
                            <IconButton size="compact" label={`Back to ${section.label}`} onClick={() => showProviderDirectory(section.id)}>
                              <ArrowLeft aria-hidden />
                            </IconButton>
                            <h1 className={cn(PAGE_HEADING_CLS, "flex items-center gap-2")}><GithubIcon aria-hidden />GitHub</h1>
                          </div>
                        ) : section.id === "machines" && openMachine ? (
                          <h1 className={cn(PAGE_HEADING_CLS, "truncate")}>{openMachine.name}</h1>
                        ) : <h1 className={PAGE_HEADING_CLS}>{(unified && section.unifiedLabel) || section.label}</h1>}
                        {description && (
                          <p className="text-fg2 m-0 text-xs leading-4.5">{description}</p>
                        )}
                      </div>
                    </header>
                    {!local && !cloudEnabled && <CloudWorkspacePausedNotice />}
                    {provider && directory ? (
                      <SettingsList>
                        <SettingsLinkRow label="GitHub" leading={<GithubIcon className="text-fg2 size-4" aria-hidden />}
                          hint={section.id === "integrations" ? <GithubIdentityHint accountId={me?.user.id} />
                            : githubLevels.connections ? connectionCount(githubLevels.connections) : undefined}
                          aria-label={section.id === "integrations" ? "Open GitHub integration" : "Open GitHub connections"}
                          onClick={() => showProviderDirectory(null)} />
                      </SettingsList>
                    ) : <Panel surfaceActive={pageActive && isActive} unified={unified} openCloudRepository={openCloudRepository}
                      onConfigureIdentity={() => setActive(userSelection("integrations"))} openMachine={openMachine} onOpenMachine={setOpenMachine}
                      onNewProject={canCreateProject ? () => setNewProject(true) : undefined} />}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <JoinTeamDialog
        open={joinTeamOpen}
        initialToken={joinToken}
        onOpenChange={setJoinTeamOpen}
        onJoined={() => setActive(userSelection("general"))}
      />
    </div>
  );
}

function SectionNavButton({
  icon: Icon,
  label,
  isActive,
  className,
  onClick,
  onIntent,
  external = false,
}: {
  icon: NavIcon;
  label: string;
  isActive: boolean;
  className?: string;
  onClick: () => void;
  onIntent?: () => void;
  /** Opens a page outside the app. */
  external?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      role="tab"
      aria-selected={isActive}
      aria-description={external ? "Opens in your browser" : undefined}
      data-state={isActive ? "active" : "inactive"}
      className={cn(SIDEBAR_ENTRY_CLS, className)}
      onClick={onClick}
      // A React event must not reach prefetch as its optional fetcher.
      onPointerEnter={() => onIntent?.()}
      onFocus={() => onIntent?.()}
    >
      <Icon size={14} />
      <span className="truncate">{label}</span>
      {external && <ArrowUpRight className="ml-auto" aria-hidden />}
    </Button>
  );
}

function GeneralPanel({ surfaceActive = true, unified = false }: { surfaceActive?: boolean; unified?: boolean }) {
  const organization = useActiveOrganization();
  // useActiveOrganization re-renders this panel on every team-store change.
  const cloudAccess = !!organization && hasCloudWorkspaceAccountAccess(organization.id);
  if (unified) return <PersonalGeneralPanel surfaceActive={surfaceActive} />;
  if (organization ? !organization.isPersonal : Boolean(getActiveOrganizationIdSnapshot())) {
    const sections = organizationGeneralSections(organization, cloudAccess);
    return (
      <div className="flex flex-col gap-8">
        {sections.includes("workspace-api-access") && <WorkspaceApiAccessSetting organizationId={organization!.id} surfaceActive={surfaceActive} />}
        <ComputerUseSettingsSection surfaceActive={surfaceActive} withPermissions />
        {sections.includes("always-allow-local-commands") && <AlwaysAllowLocalCommands surfaceActive={surfaceActive} />}
        <CloudRetentionRule organizationId={organization?.id} />
      </div>
    );
  }
  return <LocalGeneralPanel surfaceActive={surfaceActive} />;
}

function LocalGeneralPanel({ surfaceActive }: { surfaceActive: boolean }) {
  return (
    <div className="flex flex-col gap-8">
      <SettingsGroup>
        <SendKeySetting />
        <FollowUpBehaviorSetting />
        <ShowInBetweenMessagesRow />
        <ShowAllStepsRow />
        <ResumeAtLimitResetRow />
        <KeepAwakeSetting />
        <ShowHiddenWorkspacesRow />
        <AgentNotificationsSetting />
        <RestartOnUpdateRow />
        <QuitConfirmSetting surfaceActive={surfaceActive} />
        <TerminalScrollbackSetting />
        <TerminalHistorySetting surfaceActive={surfaceActive} />
      </SettingsGroup>
      <ComputerUseSettingsSection surfaceActive={surfaceActive} />
      <PrivacyGroup surfaceActive={surfaceActive} />
    </div>
  );
}

/** The same page under every owner: personal rows, then this Mac's. */
function PersonalGeneralPanel({ surfaceActive }: { surfaceActive: boolean }) {
  return (
    <div className="flex flex-col gap-8">
      <SettingsGroup title="Chat">
        <SendKeySetting />
        <FollowUpBehaviorSetting />
        <ShowInBetweenMessagesRow />
        <ShowAllStepsRow />
        <ResumeAtLimitResetRow />
      </SettingsGroup>
      <SettingsGroup title="Dashboard">
        <ShowHiddenWorkspacesRow />
      </SettingsGroup>
      <SettingsGroup title="System">
        <KeepAwakeSetting />
        <AgentNotificationsSetting />
        <RestartOnUpdateRow />
        <QuitConfirmSetting surfaceActive={surfaceActive} />
        <AnalyticsRow />
        <FullDiskAccessRow surfaceActive={surfaceActive} />
        <TerminalScrollbackSetting />
        <TerminalHistorySetting surfaceActive={surfaceActive} />
      </SettingsGroup>
    </div>
  );
}

function ShowInBetweenMessagesRow() {
  const showInBetween = useShowInBetweenMessages();
  return (
    <SettingsRow
      label="In-between messages"
      hint="When off, they fold into the tool calls."
      htmlFor="show-in-between-messages"
    >
      <Switch
        id="show-in-between-messages"
        checked={showInBetween}
        onCheckedChange={setShowInBetweenMessages}
      />
    </SettingsRow>
  );
}

function ShowAllStepsRow() {
  const showAllSteps = useShowAllSteps();
  const keys = useShortcutText("toggle-all-steps");
  return (
    <SettingsRow
      label="Show all steps"
      hint={`Work groups start open.${keys ? ` ${keys} opens or folds them all.` : ""}`}
      htmlFor="show-all-steps"
    >
      <Switch
        id="show-all-steps"
        checked={showAllSteps}
        onCheckedChange={setShowAllSteps}
      />
    </SettingsRow>
  );
}

function ResumeAtLimitResetRow() {
  const resume = useResumeAtLimitReset();
  return (
    <SettingsRow
      label="Resume chats when usage limits reset"
      hint="Claude and Codex continue by themselves. Zeros must be open."
      htmlFor="resume-at-limit-reset"
    >
      <Switch
        id="resume-at-limit-reset"
        checked={resume}
        onCheckedChange={setResumeAtLimitReset}
      />
    </SettingsRow>
  );
}

function ShowHiddenWorkspacesRow() {
  const showHidden = useShowHiddenWorkspaces();
  return (
    <SettingsRow
      label="Hidden workspaces"
      hint="Show in the Archived list."
    >
      <Switch
        checked={showHidden}
        onCheckedChange={setShowHiddenWorkspaces}
        aria-label="Hidden workspaces"
      />
    </SettingsRow>
  );
}

function RestartOnUpdateRow() {
  const restartAutomatically = useRestartAutomaticallyOnUpdate();
  return (
    <SettingsRow
      label="Restart on update"
      hint="After 10 minutes away."
      htmlFor="restart-automatically-on-update"
    >
      <Switch
        id="restart-automatically-on-update"
        checked={restartAutomatically}
        onCheckedChange={setRestartAutomaticallyOnUpdate}
      />
    </SettingsRow>
  );
}

function ComputerUsePanel({ surfaceActive = true }: { surfaceActive?: boolean }) {
  return (
    <div className="flex flex-col gap-8">
      <ComputerUseSettingsSection surfaceActive={surfaceActive} device withPermissions />
    </div>
  );
}

/** Members of an organization that takes no invitations yet, as the server
 * lets this member see and change them. */
function OrganizationMembersPanel({ surfaceActive = true }: { surfaceActive?: boolean }) {
  return <MembersPanel surfaceActive={surfaceActive} settingsPage />;
}

function OrganizationGeneralPanel({ surfaceActive = true }: { surfaceActive?: boolean }) {
  const organization = useActiveOrganization();
  const cloudAccess = !!organization && hasCloudWorkspaceAccountAccess(organization.id);
  const sections = unifiedOrganizationGeneralSections(organization, cloudAccess);
  if (!organization) return null;
  return (
    <div className="flex flex-col gap-8">
      {sections.includes("workspace-api-access") && <WorkspaceApiAccessSetting organizationId={organization.id} surfaceActive={surfaceActive} />}
      {sections.includes("always-allow-local-commands") && <AlwaysAllowLocalCommands surfaceActive={surfaceActive} />}
      <CloudRetentionRule organizationId={organization.id} />
    </div>
  );
}


function SignInMethodRow({
  label,
  desc,
  connected,
}: {
  label: string;
  desc: string;
  connected: boolean;
}) {
  return (
    <SettingsRow label={label} hint={desc}>
      {connected ? (
        <span className="text-green-text flex shrink-0 items-center gap-1.5 text-xs leading-4.5 font-medium">
          <CircleCheck className="size-3.5" aria-hidden />
          Connected
        </span>
      ) : (
        // Keep this status passive until there is an account-linking flow.
        <span className="text-fg3 shrink-0 text-3xxs leading-4">Not linked</span>
      )}
    </SettingsRow>
  );
}

function AccountPanel({ surfaceActive = true }: { surfaceActive?: boolean }) {
  const {
    email,
    session,
    storedUser,
    status,
    signOut,
    signOutEverywhere,
    accounts = [],
    switchAccount,
    signOutAccount,
    startBrowserSignIn,
    cancelPendingOAuth,
  } = useAuth();
  const otherAccounts = accounts.filter((account) => !account.active);
  const [accountAction, setAccountAction] = useState<string | null>(null);
  const runAccountAction = async (key: string, action: () => Promise<unknown>) => {
    if (accountAction) return;
    setAccountAction(key);
    try {
      await action();
    } finally {
      setAccountAction(null);
    }
  };
  const handleAddAccount = () => runAccountAction("add", async () => {
    const result = await startBrowserSignIn({ addAccount: true });
    if (!result.ok) toast.error(result.error ?? "Couldn't start sign-in.");
    else toast.info("Continue in your browser to add an account.", {
      action: { label: "Cancel", onClick: cancelPendingOAuth },
    });
  });
  const authed = status === "authenticated" && !!email;
  const sessionKey = authed ? accountSessionKey(storedUser ?? session?.user) : null;
  const primaryProvider = accountAuthenticationProvider(
    session?.user.authenticationMethod,
  );
  const primaryProviderLabel =
    accountAuthenticationProviderLabel(primaryProvider);
  const linked = new Set(primaryProvider ? [primaryProvider] : []);
  const displayName = session?.user.name ?? null;
  const initial = (email?.[0] ?? "?").toUpperCase();

  return (
    <div className="flex flex-col gap-8">
      {authed ? (
        <>
          {/* Use initials so opening Settings never contacts an avatar provider. */}
          <SettingsGroup>
            <div className="flex items-center gap-3">
              <Avatar size="lg" aria-hidden>
                <AvatarFallback>{initial}</AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-col gap-0.5 text-xs leading-4.5">
                {displayName && (
                  <div className="text-fg1 truncate font-medium">
                    {displayName}
                  </div>
                )}
                <div
                  className={cn(
                    "truncate",
                    displayName ? "text-fg2" : "text-fg1 font-medium",
                  )}
                >
                  {email}
                </div>
                {primaryProviderLabel && (
                  <div className="text-fg2">
                    Signed in with {primaryProviderLabel}
                  </div>
                )}
              </div>
            </div>
          </SettingsGroup>

          <SettingsGroup
            title="Sign-in methods"
            description="More providers later."
          >
            <SignInMethodRow
              label="GitHub"
              desc="Sign in with one click."
              connected={linked.has("github")}
            />
            <SignInMethodRow
              label="Google"
              desc="Sign in with one click."
              connected={linked.has("google")}
            />
          </SettingsGroup>

          <SettingsGroup
            title="Accounts on this Mac"
            description="Switch accounts without signing out. Local workspaces stay the same for every account."
          >
            {otherAccounts.map((account) => (
              <SettingsRow
                key={account.accountId}
                label={account.email}
                hint={account.name ?? undefined}
              >
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    loading={accountAction === `switch:${account.accountId}`}
                    disabled={accountAction !== null}
                    onClick={() => runAccountAction(`switch:${account.accountId}`, () => switchAccount(account.accountId))}
                  >
                    Switch
                  </Button>
                  <Button
                    variant="secondary"
                    loading={accountAction === `sign-out:${account.accountId}`}
                    disabled={accountAction !== null}
                    onClick={() => runAccountAction(`sign-out:${account.accountId}`, () => signOutAccount(account.accountId))}
                  >
                    <LogOut size={14} />
                    Sign out
                  </Button>
                </div>
              </SettingsRow>
            ))}
            <SettingsRow
              label="Add account"
              hint="Sign in to another Zeros account in your browser."
            >
              <Button
                variant="secondary"
                loading={accountAction === "add"}
                disabled={accountAction !== null}
                onClick={handleAddAccount}
              >
                <UserPlus size={14} />
                Add account
              </Button>
            </SettingsRow>
          </SettingsGroup>

          <AccountSessionsGroup key={sessionKey} active={surfaceActive} sessionKey={sessionKey}
            signOut={signOut} signOutEverywhere={signOutEverywhere} />
        </>
      ) : (
        <p className={HINT_CLS}>
          {isLocalDevelopment()
            ? "Zeros Local runs without a Zeros account. Use Zeros Dev to test sign-in."
            : "You're not signed in."}
        </p>
      )}
    </div>
  );
}


// Privacy controls are device-scoped; analytics is metadata-only and macOS owns Full Disk Access.
function PrivacyGroup({ surfaceActive }: { surfaceActive: boolean }) {
  return (
    <SettingsGroup title="Privacy">
      <FullDiskAccessRow surfaceActive={surfaceActive} />
      <ComputerPermissionRows surfaceActive={surfaceActive} />
      <AnalyticsRow />
    </SettingsGroup>
  );
}

function AnalyticsRow() {
  const [optedOut, setOptedOut] = useState<boolean>(() =>
    isAnalyticsOptedOut(),
  );
  const toggle = (enabled: boolean) => {
    setOptedOut(!enabled);
    void setAnalyticsEnabled(enabled);
  };
  return (
    <SettingsRow
      label="Share anonymous usage data"
      hint="Never code, prompts or keys."
    >
      <Switch
        checked={!optedOut}
        onCheckedChange={toggle}
        aria-label="Share anonymous usage data"
      />
    </SettingsRow>
  );
}

/** The organization's GitHub: owners and admins manage its connections; members read them. */
function OrganizationGithubPanel({ surfaceActive = true, onConfigureIdentity }: { surfaceActive?: boolean; onConfigureIdentity?(): void }) {
  const organization = useActiveOrganization();
  const { me } = useTeams();
  if (!organization || isDeviceOrganizationEntry(organization) || !me) return null;
  const canManage = organization.role === "owner" || organization.role === "admin";
  return <div className="flex flex-col gap-8">
    <GithubConnectionGroups key={JSON.stringify([me.user.id, organization.id, canManage])}
      userId={me.user.id} organizationId={organization.id} organizationName={organization.name} canManage={canManage}
      active={surfaceActive} onConfigureIdentity={onConfigureIdentity} />
    {canManage && <PersonalProjectsSetting userId={me.user.id} organizationId={organization.id} canManage active={surfaceActive} />}
    <SettingsList>
      <SettingsLinkRow label="Configure account identity" hint="The GitHub sign-in agents use on this Mac and in Cloud."
        onClick={() => onConfigureIdentity?.()} />
    </SettingsList>
  </div>;
}

function IntegrationsPanel({ surfaceActive = true, unified = false }: { surfaceActive?: boolean; unified?: boolean }) {
  const organization = useActiveOrganization();
  const { me } = useTeams();
  // Personal's cloud GitHub is its own Personal cloud's, with Pro.
  const cloudOrganization = usableCloudOrganization(organization);
  const organizationId = organization
    ? (cloudOrganization?.workspaceCapabilities?.cloud ? cloudOrganization.id : null)
    : getActiveOrganizationIdSnapshot();
  const cloud = !!organizationId && isFeatureEnabled("cloud-workspaces") && !!me;
  const levels = useGithubLevels(me?.user.id ?? "", organizationId ?? "", surfaceActive && unified && cloud);
  const githubOwner = cloud ? { userId: me!.user.id, organizationId: organizationId!, name: organization?.name ?? "this organization" } : undefined;
  const github = useSharedGithub(githubOwner, surfaceActive);
  // Older control planes and reference-only Dev retain their credential adapters.
  const separate = !!github.read.data && github.read.data.sharedDesktopApp !== true;
  const canManage = organization?.role === "owner" || organization?.role === "admin";
  const page = useRef<HTMLDivElement>(null);
  // The identity controls are on this page: bring the Cloud method into view instead of navigating.
  const configureIdentity = useCallback(() => {
    // The separate adapter's method group isn't focusable itself; take its first enabled control.
    const target = page.current?.querySelector<HTMLElement>('[aria-label="Cloud method"], [aria-label="Cloud GitHub authentication method"] button:not([disabled])');
    target?.scrollIntoView({ block: "center" });
    target?.focus({ preventScroll: true });
  }, []);
  return <div ref={page} className="flex flex-col gap-8">
      {(unified || !cloud || !separate) && (
        <GitHubSection
          key={JSON.stringify([me?.user.id, organizationId, separate])}
          surfaceActive={surfaceActive}
          workspaceIdentity={unified && !separate}
          // Identity, not a mode: the account's own GitHub App connection is
          // stored on its default organization's row.
          personalCloud={!!organization?.isPersonal}
          {...(me ? { accountId: me.user.id } : {})}
          title={cloud && !separate ? "Authentication" : unified ? <PlaceLabel place="mac" /> : "GitHub"}
          {...(githubOwner && !separate ? { owner: githubOwner } : {})}
        />
      )}
      {githubOwner && separate && <CloudGithubSection key={organizationId} personal={levels.connections?.solo === true}
        userId={githubOwner.userId} organizationId={githubOwner.organizationId} surfaceActive={surfaceActive}
        title={unified ? <PlaceLabel place="cloud" /> : "GitHub"} />}
      {/* A one-person organization shows both GitHub levels here, as one page. */}
      {unified && cloud && levels.connections?.solo && (
        <GithubConnectionGroups key={JSON.stringify([me!.user.id, organizationId, canManage])} userId={me!.user.id} organizationId={organizationId!}
          organizationName={organization?.name ?? "Organization"} personal
          canManage={canManage} active={surfaceActive} onConfigureIdentity={configureIdentity} />
      )}
    </div>;
}



const MODELS_SECTION_CLS = SETTINGS_CARD_LIST_CLS;
const PROVIDER_TAB_LABELS = { claude: "Claude", codex: "Codex", cursor: "Cursor" } as const;

function ModelsPanel({ surfaceActive = false }: { surfaceActive?: boolean }) {
  const sessions = useAgentSessions();
  const bridgeStatus = useBridgeStatus();
  const [providerSettingsTab, setProviderSettingsTab] = useState<
    "claude" | "codex" | "cursor"
  >("claude");
  const [codexMemoryBusy, setCodexMemoryBusy] = useState(false);
  const [resetMemoryOpen, setResetMemoryOpen] = useState(false);
  const workspaceFolder = useWorkspaceStore(selectActiveFolder);
  const agents = useWorkspaceAgents(workspaceFolder, surfaceActive);

  useEffect(() => {
    if (!surfaceActive) setResetMemoryOpen(false);
  }, [surfaceActive]);

  // Warm the same registry cache the New Chat menu uses.
  const listAgentsRef = useRef(sessions.listAgents);
  useEffect(() => {
    listAgentsRef.current = sessions.listAgents;
  }, [sessions]);
  useEffect(() => {
    if (!surfaceActive || bridgeStatus !== "connected" || isCloudWorkspace(workspaceFolder)) return;
    loadAgents((force) => listAgentsRef.current(force)).catch(() => {
      /* engine respawn / bridge blip — the next connect re-runs */
    });
  }, [bridgeStatus, surfaceActive, workspaceFolder]);

  const codexDiagnosticsActive =
    surfaceActive &&
    providerSettingsTab === "codex" &&
    bridgeStatus === "connected";
  const memoryRead = useRecoveringRead(
    providerMemorySettingsCache,
    codexDiagnosticsActive ? "codex" : null,
    (agentId) => sessions.readMemorySettings(agentId),
    { maxAgeMs: PROVIDER_DIAGNOSTIC_MAX_AGE_MS, connected: bridgeStatus === "connected" },
  );
  const codexMemory = memoryRead.data ?? null;

  const [planDefault, setPlanDefault] = useDefaultPlanMode();
  // Reliability settings are global, but already-loaded Claude chats hold an
  // engine session. Push the same full env encoder those sessions use so a
  // timeout change takes effect now instead of waiting for the next restart.
  const applyClaudeSettings = () => {
    mirrorModelsToSettings();
    for (const chat of useWorkspaceStore.getState().chats) {
      if (agentFamily(chat.agentId) === "claude")
        sessions.updateConfig(chat.id);
    }
  };

  // Local Cursor rereads its config each run; cloud chats take the new
  // choice with their next configuration.
  const applyCursorSettings = () => {
    for (const chat of useWorkspaceStore.getState().chats) {
      if (agentFamily(chat.agentId) === "cursor" && isCloudWorkspace(chat.folder))
        sessions.updateConfig(chat.id);
    }
  };

  const updateCodexMemory = async (
    settings: Partial<
      Pick<
        AgentMemorySettings,
        "localMemoriesEnabled" | "toolAssistedGenerationEnabled"
      >
    >,
  ) => {
    if (!codexMemory || codexMemoryBusy) return;
    const previous = codexMemory;
    providerMemorySettingsCache.setData("codex", {
      ...codexMemory,
      ...settings,
    });
    setCodexMemoryBusy(true);
    try {
      providerMemorySettingsCache.setData(
        "codex",
        await sessions.updateMemorySettings("codex", settings),
      );
    } catch (error) {
      providerMemorySettingsCache.setData("codex", previous);
      toast.error("Couldn't update Codex memory", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setCodexMemoryBusy(false);
    }
  };

  const deleteCodexMemories = async () => {
    if (codexMemoryBusy) return;
    setCodexMemoryBusy(true);
    try {
      await sessions.resetMemory("codex");
      setResetMemoryOpen(false);
    } catch (error) {
      toast.error("Couldn't delete Codex memories", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setCodexMemoryBusy(false);
    }
  };
  // One card per connected agent, in the default order.
  const { connected: providers } = useConnectedAgentModels(agents);

  return (
    <div className="flex flex-col gap-8">
      <FavoritesSection providers={providers} />
      <AllModelsSection providers={providers} />

      <SettingsSection title="New chats">
        <SettingsList className={MODELS_SECTION_CLS}>
          <SettingsRow label="Start in plan mode" hint="New chats plan before they change files">
            <Switch
              checked={planDefault}
              onCheckedChange={setPlanDefault}
              aria-label="Start in plan mode"
            />
          </SettingsRow>
        </SettingsList>
      </SettingsSection>

      <SettingsSection>
        <Tabs
          value={providerSettingsTab}
          onValueChange={(value) =>
            setProviderSettingsTab(value as "claude" | "codex" | "cursor")
          }
        >
          <TabsList variant="chrome" aria-label="Provider settings" className="mb-2">
            {(["claude", "codex", "cursor"] as const).map((id) => (
              <TabsTrigger key={id} variant="chrome" value={id}>
                <AgentIcon agentId={id} iconUrl={null} size={14} />
                {PROVIDER_TAB_LABELS[id]}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="claude" className="mt-0">
            <SettingsList className={MODELS_SECTION_CLS}>
              <ClaudeProviderSettings onChange={applyClaudeSettings} />
            </SettingsList>
          </TabsContent>
          <TabsContent value="codex" className="mt-0">
            <SettingsList className={MODELS_SECTION_CLS}>
              {memoryRead.error && (
                <SettingsRow label="Couldn't read memory settings">
                  <Button variant="ghost" onClick={memoryRead.refresh}>
                    Retry
                  </Button>
                </SettingsRow>
              )}
              <SettingsRow
                label="Local memories"
                hint="Learns project context on this device"
              >
                <Switch
                  checked={codexMemory?.localMemoriesEnabled ?? false}
                  disabled={
                    bridgeStatus !== "connected" ||
                    !codexMemory ||
                    codexMemoryBusy
                  }
                  onCheckedChange={(enabled) =>
                    void updateCodexMemory({ localMemoriesEnabled: enabled })
                  }
                  aria-label="Codex local memories"
                />
              </SettingsRow>
              <SettingsRow
                label="Learn from tool-assisted chats"
                hint="Chats that use tools add memories"
              >
                <Switch
                  checked={codexMemory?.toolAssistedGenerationEnabled ?? false}
                  disabled={
                    bridgeStatus !== "connected" ||
                    !codexMemory ||
                    !codexMemory.localMemoriesEnabled ||
                    codexMemoryBusy
                  }
                  onCheckedChange={(enabled) =>
                    void updateCodexMemory({
                      toolAssistedGenerationEnabled: enabled,
                    })
                  }
                  aria-label="Codex tool-assisted memory generation"
                />
              </SettingsRow>
              <SettingsRow
                label="Delete local memories"
                hint="Removes Codex’s local memories"
              >
                <Button
                  variant="ghost"
                  disabled={
                    bridgeStatus !== "connected" ||
                    !codexMemory?.canReset ||
                    codexMemoryBusy
                  }
                  onClick={() => setResetMemoryOpen(true)}
                >
                  <Trash2 className="size-3.5" />
                  Delete
                </Button>
              </SettingsRow>
            </SettingsList>
          </TabsContent>
          <TabsContent value="cursor" className="mt-0">
            <SettingsList className={MODELS_SECTION_CLS}>
              <CursorProviderSettings
                active={surfaceActive && providerSettingsTab === "cursor"}
                onChange={applyCursorSettings}
              />
            </SettingsList>
          </TabsContent>
        </Tabs>
      </SettingsSection>

      <Dialog
        open={retainedDialogOpen(surfaceActive, resetMemoryOpen)}
        onOpenChange={setResetMemoryOpen}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Codex memories?</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>Your Zeros chats aren’t affected.</DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setResetMemoryOpen(false)}
              disabled={codexMemoryBusy}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              loading={codexMemoryBusy}
              onClick={() => void deleteCodexMemories()}
            >
              Delete memories
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// Branch naming and merge defaults are personal; remote and base branch belong to the repository.
function GitDefaultsPanel() {
  return (
    <div className="flex flex-col gap-8">
      <GitDefaultsSection />
      <TaskBranchNamesSection />
      <MergingSection />
    </div>
  );
}

function TerminalAgentsPanel() {
  return <TerminalAgentsSection />;
}

function ExperimentalPanel() {
  const [terminalAgents, setTerminalAgents] =
    useExperimentalFeature("terminalAgents");
  const [hideArchived, setHideArchived] = useExperimentalFeature(
    "hideArchivedWorkspacesAfter15Days",
  );
  const [gibberishThinking, setGibberishThinking] = useExperimentalFeature("gibberishAgentThinking");
  return (
    <div className="flex flex-col gap-8">
      <p className={HINT_CLS}>Still in development; may change.</p>
      <SettingsGroup>
        <SettingsRow
          label="Terminal Agents"
          hint="Set up coding CLIs for the terminal."
        >
          <Switch
            checked={terminalAgents}
            onCheckedChange={setTerminalAgents}
            aria-label="Show the Terminal Agents tab"
          />
        </SettingsRow>
        <SettingsRow
          label="Hide archived workspaces after 15 days"
          hint="After 15 days. Chats and snapshots stay."
        >
          <Switch
            checked={hideArchived}
            onCheckedChange={setHideArchived}
            aria-label="Hide archived workspaces after 15 days"
          />
        </SettingsRow>
        <SettingsRow
          label="Gibberish agent thinking"
          hint="A playful word beside the timer while the agent works."
        >
          <Switch
            checked={gibberishThinking}
            onCheckedChange={setGibberishThinking}
            aria-label="Show gibberish agent thinking"
          />
        </SettingsRow>
        {agentControlFeaturesAt("experimental").map((feature) => (
          <ExperimentalAgentControlRow key={feature} feature={feature} />
        ))}
      </SettingsGroup>
    </div>
  );
}

function ExperimentalAgentControlRow({
  feature,
}: {
  feature: AgentControlFeature;
}) {
  const [on, setOn] = useExperimentalFeature(feature);
  const row = AGENT_CONTROL_FEATURE_ROWS[feature];
  return (
    <SettingsRow label={row.label} hint={row.hint}>
      <Switch checked={on} onCheckedChange={setOn} aria-label={row.label} />
    </SettingsRow>
  );
}

function InternalAgentControlRow({ feature }: { feature: AgentControlFeature }) {
  const [on, setOn] = useInternalFeature(feature);
  const row = AGENT_CONTROL_FEATURE_ROWS[feature];
  return (
    <SettingsRow label={row.label} hint={row.hint}>
      <Switch checked={on} onCheckedChange={setOn} aria-label={row.label} />
    </SettingsRow>
  );
}

// Internal flags are staff-gated and stored separately by app channel.
function InternalPanel({ surfaceActive = true }: { surfaceActive?: boolean }) {
  const [copyLogs, setCopyLogs] = useInternalFeature("copyLogs");
  const [resourceSummary, setResourceSummary] = useInternalFeature("resourceSummary");
  const [designGpuCanvas, setDesignGpuCanvas] = useInternalFeature("designGpuCanvas");
  const [newDesignTab, setNewDesignTab] = useInternalFeature("newDesignTab");
  const [releaseCandidates, setReleaseCandidates] = useInternalFeature("releaseCandidates");
  const [drive, setDrive] = useInternalFeature("drive");
  const [driveCloud, setDriveCloud] = useInternalFeature("driveCloud");
  const [bots, setBots] = useInternalFeature("bots");
  const [remoteChatFocus, setRemoteChatFocus] = useInternalFeature("remoteChatFocus");
  const [remoteUpdateDetails, setRemoteUpdateDetails] = useInternalFeature("remoteUpdateDetails");
  const [remoteWorkspaces, setRemoteWorkspaces] = useInternalFeature("remoteWorkspaces");
  const agentControlFeatures = agentControlFeaturesAt("internal");
  return (
    <div className="flex flex-col gap-8">
      <SettingsGroup>
        <SettingsRow
          label="Copy logs"
          hint="⇧⌘L copies recent app logs to the clipboard."
        >
          <Switch
            checked={copyLogs}
            onCheckedChange={setCopyLogs}
            aria-label="Enable the copy-logs shortcut"
          />
        </SettingsRow>
        <SettingsRow
          label="Resource summary"
          hint="Show live app memory in the sidebar and inspect resource usage."
        >
          <Switch
            checked={resourceSummary}
            onCheckedChange={setResourceSummary}
            aria-label="Show resource summary"
          />
        </SettingsRow>
        <SettingsRow
          label="Recorded Design canvas"
          hint="Draw Local Design frames from recorded pictures on the GPU."
        >
          <Switch
            checked={designGpuCanvas}
            onCheckedChange={setDesignGpuCanvas}
            aria-label="Draw Design frames from recordings"
          />
        </SettingsRow>
        <SettingsRow
          label="New Design tab"
          hint="Small tools beside what you select."
        >
          <Switch
            checked={newDesignTab}
            onCheckedChange={setNewDesignTab}
            aria-label="New Design tab"
          />
        </SettingsRow>
        {isLocalDevelopment() && (
          <SettingsRow
            label="Remote workspaces"
            hint="Open and run workspaces on other computers."
          >
            <Switch
              checked={remoteWorkspaces}
              onCheckedChange={setRemoteWorkspaces}
              aria-label="Remote workspaces"
            />
          </SettingsRow>
        )}
        <SettingsRow
          label="Stream visible remote chats"
          hint="Load other chats when you open them. Questions and notifications still arrive."
        >
          <Switch
            checked={remoteChatFocus}
            onCheckedChange={setRemoteChatFocus}
            aria-label="Stream visible remote chats"
          />
        </SettingsRow>
        <SettingsRow
          label="Remote update details"
          hint="Show what an update on another computer is waiting for."
        >
          <Switch
            checked={remoteUpdateDetails}
            onCheckedChange={setRemoteUpdateDetails}
            aria-label="Remote update details"
          />
        </SettingsRow>
        <RemoteAccessPauseRow surfaceActive={surfaceActive} />
        <SettingsRow label="Drive" hint="Share project files across Local workspaces on this Mac.">
          <Switch checked={drive} onCheckedChange={setDrive} aria-label="Enable Drive" />
        </SettingsRow>
        <SettingsRow label="Cloud Drive" hint="Sync Drive with Cloud workspaces.">
          <Switch checked={driveCloud} onCheckedChange={setDriveCloud} aria-label="Enable cloud Drive" />
        </SettingsRow>
        <SettingsRow
          label="Bots"
          hint="Show Bots in the sidebar of Cloud organizations."
        >
          <Switch
            checked={bots}
            onCheckedChange={setBots}
            aria-label="Show Bots"
          />
        </SettingsRow>
        {CHANNEL === "stable" ? (
          <SettingsRow
            label="Release candidates"
            hint="Update this app to each release before it reaches everyone. Turning this off keeps the current version until a newer release."
          >
            <Switch
              checked={releaseCandidates}
              onCheckedChange={setReleaseCandidates}
              aria-label="Receive release candidates"
            />
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      {agentControlFeatures.length > 0 ? (
        <SettingsGroup title="Agent control">
          {agentControlFeatures.map((feature) => (
            <InternalAgentControlRow key={feature} feature={feature} />
          ))}
        </SettingsGroup>
      ) : null}
    </div>
  );
}
