import { NAME_MATCH_TIER, nameMatchTier } from "@zeros/protocol/workspace-paths";
import { foldWords } from "../shared/lib/name-match";
import type { Workspace } from "../platform/git";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { remoteWorkspaceRow } from "../platform/bridge/remote-panel-requests";
import { isRemoteDestinationValue } from "../state/remote-destination";
import { remoteProjectForFolder } from "../state/remote-workspace-catalog";
import type { OrganizationSummary } from "../features/team/control-plane";
import { filterRowsForOrganization, localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { PERSONAL_ORGANIZATION } from "../features/team/personal-organization";
import {
  isSettingsSectionAvailable,
  type SettingsSectionAvailability,
} from "../features/settings/settings-section-availability";
import type { Project } from "../state/projects-store";
import type { OwnSection } from "../state/sidebar-sections";
import { parsePrSearch, workspaceMatchesPr } from "./pr/pr-url-match";
import { projectDisplayName } from "../state/project-identity";
import type { ShortcutId } from "../../../shared/shortcut-table";
import { shortcutText } from "../state/shortcuts";
import type { ChatThread } from "../state/store";
import { folderIsWithinRoot, projectForWorkspace } from "../state/workspace-resolution";
import { workspaceIsReadOnly } from "../state/workspace-history";
import { isLocalMainWorkspace } from "../state/local-main-workspace";
import type { DetectedOpenApp } from "../platform/open-apps";
import {
  workspacePullRequests,
  workspaceUpdatedAt,
  type SidebarPullRequest,
} from "./sidebar-view-model";
import { workspaceLabel } from "./workspace-tabs";
import { workspaceNumberName } from "../shared/lib/workspace-name";
import { branchDisplayName } from "../shared/lib/branch-name";
import { searchWorkspaceFiles } from "./workbench/quick-open";
import { textSearchObstacle } from "./file-search/text-search-obstacle";
import { AUTO_FIX_WORDS } from "../../../shared/auto-fix";
import { GIT_SHORTCUTS, type GitShortcut } from "./pr/git-shortcuts";
import type { DesignPaletteEntry, DesignPaletteIcon } from "../features/design-workspace/state/design-palette-source";

export const PALETTE_CATEGORIES = [
  /** Offered while a Design tab is in view, and chosen first from its canvas. */
  {
    id: "design",
    label: "Design",
    placeholder: "Search commands, frames and layers…",
  },
  {
    id: "all",
    label: "All",
    placeholder: "Search workspaces, chats, files, and actions…",
  },
  { id: "workspaces", label: "Workspaces", placeholder: "Search workspaces…" },
  { id: "projects", label: "Projects", placeholder: "Search projects…" },
  { id: "chats", label: "Chats", placeholder: "Search chats…" },
  {
    id: "files",
    label: "Files",
    placeholder: "Search files in this workspace…",
  },
  { id: "actions", label: "Actions", placeholder: "Search actions…" },
  { id: "settings", label: "Settings", placeholder: "Search settings…" },
] as const;
export type PaletteCategory = (typeof PALETTE_CATEGORIES)[number]["id"];
export type PaletteWorkspaceFilter = "active" | "archived" | "all";
export type PaletteIcon =
  | "workspace"
  | "cloud"
  | "remote"
  | "chat"
  | "file"
  | "home"
  | "plus"
  | "folder"
  | "settings"
  | "keyboard"
  | "feedback"
  | "sidebar"
  | "section"
  | "workbench"
  | "terminal"
  | "browser"
  | "changes"
  | "review"
  | "copy"
  | "customize"
  | "sun"
  | "moon"
  | "system"
  | "archive"
  | "unarchive"
  | "run"
  | "open"
  | "update"
  | "news"
  | "search-text"
  | DesignPaletteIcon;

export interface PaletteCapabilities {
  createWorkspace: boolean;
  localOwner: boolean;
  localNative: boolean;
  workspace: boolean;
  codeWorkspace: boolean;
  /** The text of the workspace's files can be searched. */
  searchText: boolean;
  chatSteps: boolean;
  sidebar: boolean;
  terminalAgent: boolean;
  browser: boolean;
  review: boolean;
  requestReview: boolean;
  activeFile: boolean;
  activeChat: boolean;
  revealFolder: boolean;
  feedback: boolean;
  gitCreatePr: boolean;
  gitCommitAndPush: boolean;
  gitPull: boolean;
  gitMerge: boolean;
  gitFixChecks: boolean;
  turnOnAutoFix: boolean;
  turnOffAutoFix: boolean;
  gitOpenOnGithub: boolean;
  gitShowUncommitted: boolean;
  archive: boolean;
  unarchive: boolean;
  run: boolean;
  /** The active workspace has a folder on this Mac: Local, or a synced cloud copy. */
  macFolder: boolean;
  updates: boolean;
  addRepository: boolean;
}

export function paletteCapabilities(input: {
  workspace: Workspace | null;
  folder: string | null;
  onWorkspacePage: boolean;
  loading: boolean;
  localOwner: boolean;
  native: boolean;
  cloudStatus?: string;
  cloudCanEdit: boolean;
  createWorkspace: boolean;
  terminalAgents: boolean;
  activeFile: boolean;
  /** A non-terminal chat is active; copying works in read-only history too. */
  activeChat: boolean;
  feedback: boolean;
  chatSteps: boolean;
  /** The page has a sidebar; absent counts as yes. */
  sidebar?: boolean;
  /** Git steps the side panel's PR row and Changes can take (git-shortcuts.ts). */
  gitShortcuts?: ReadonlySet<GitShortcut>;
  /** Auto-fix for the workspace's open pull request; absent where it doesn't exist. */
  autoFix?: "on" | "off" | null;
  /** The workspace's own manage right (cloud Team sharing); absent counts as yes. */
  canManage?: boolean;
  /** Another computer can archive its workspace now, and this person may. */
  archiveThere?: boolean;
  /** The workspace's default run action can start (⌘R). */
  run?: boolean;
  /** The active workspace's folder on this Mac, when it has one. */
  macFolder?: string | null;
  /** The native app can check for updates. */
  updates?: boolean;
  /** Cloud organizations add repositories in Settings › Cloud Computer. */
  addRepository?: boolean;
}): PaletteCapabilities {
  const cloud = isCloudWorkspace(input.folder ?? undefined);
  // What this Mac does itself, or another computer doesn't offer yet.
  const remote = isRemoteDestinationValue(input.folder);
  const workspace =
    input.onWorkspacePage &&
    !!input.workspace &&
    !!input.folder &&
    !input.loading &&
    !workspaceIsReadOnly(input.workspace) &&
    (!cloud ||
      (input.cloudCanEdit &&
        ["ready", "busy"].includes(input.cloudStatus ?? "")));
  const codeWorkspace = workspace && input.workspace?.kind !== "design";
  const git = (shortcut: GitShortcut) => codeWorkspace && !!input.gitShortcuts?.has(shortcut);
  const managed =
    input.onWorkspacePage && input.canManage !== false ? input.workspace : null;
  return {
    createWorkspace: input.createWorkspace,
    localOwner: input.localOwner,
    localNative: (input.localOwner || localWorkShowsEverywhere()) && input.native,
    workspace,
    codeWorkspace,
    searchText: workspace && !textSearchObstacle(input.folder!),
    chatSteps: input.onWorkspacePage && input.chatSteps,
    sidebar: input.sidebar !== false,
    terminalAgent: codeWorkspace && input.terminalAgents && !remote,
    browser: workspace && !cloud && !remote,
    review: workspace && !!input.workspace?.prNumber,
    requestReview: codeWorkspace && input.activeChat && !remote,
    activeFile: workspace && input.activeFile,
    activeChat: input.onWorkspacePage && input.activeChat,
    revealFolder: workspace && !cloud && !remote && input.native,
    feedback: input.feedback,
    gitCreatePr: git("create-pr"),
    gitCommitAndPush: git("commit-and-push"),
    gitPull: git("pull"),
    gitMerge: git("merge"),
    gitFixChecks: git("fix-checks"),
    turnOnAutoFix: codeWorkspace && input.autoFix === "off",
    turnOffAutoFix: codeWorkspace && input.autoFix === "on",
    gitOpenOnGithub: git("open-on-github"),
    gitShowUncommitted: git("show-uncommitted"),
    // The right-click menu's rules: the folder row has nothing to archive.
    archive:
      !!managed &&
      (!remote || !!input.archiveThere) &&
      !input.loading &&
      !workspaceIsReadOnly(managed) &&
      !isLocalMainWorkspace(managed),
    unarchive: managed?.archivedAt != null,
    run: codeWorkspace && !!input.run,
    macFolder:
      input.onWorkspacePage &&
      !!input.workspace &&
      !input.loading &&
      !workspaceIsReadOnly(input.workspace) &&
      !!input.macFolder &&
      input.native,
    updates: !!input.updates,
    addRepository: !!input.addRepository,
  };
}

const ACTIONS = [
  {
    id: "home",
    label: "Go to Dashboard",
    group: "Navigation",
    icon: "home",
    shortcutId: "go-home",
    keywords: ["home"],
  },
  {
    id: "next-chat-needs-you",
    label: "Next chat that needs you",
    group: "Navigation",
    icon: "chat",
    shortcutId: "next-chat-needs-you",
    keywords: ["unread", "question", "approval", "attention", "waiting"],
  },
  {
    id: "create-workspace",
    label: "Create workspace…",
    group: "Navigation",
    icon: "plus",
    when: "createWorkspace",
    keywords: ["new", "project", "agent"],
  },
  {
    id: "create-workspace-from-source",
    label: "Create workspace from branch…",
    group: "Navigation",
    icon: "plus",
    shortcutId: "create-workspace-from-source",
    when: "createWorkspace",
    keywords: ["new", "pull request", "pr", "existing"],
  },
  {
    id: "settings",
    label: "Open Settings",
    group: "Navigation",
    icon: "settings",
    shortcutId: "open-settings",
  },
  {
    id: "customize",
    label: "Open Customize",
    group: "Navigation",
    icon: "customize",
    when: "localOwner",
    keywords: ["mcp", "skills", "extensions"],
  },
  {
    id: "shortcuts",
    label: "Keyboard shortcuts",
    group: "Navigation",
    icon: "keyboard",
    shortcutId: "show-shortcuts",
    keywords: ["change", "remap", "keys", "hotkeys"],
  },
  {
    id: "feedback",
    label: "Send feedback",
    group: "Navigation",
    icon: "feedback",
    shortcutId: "send-feedback",
    when: "feedback",
  },
  {
    id: "check-updates",
    label: "Check for updates",
    group: "App",
    icon: "update",
    when: "updates",
    keywords: ["upgrade", "version", "release"],
  },
  {
    id: "whats-new",
    label: "What's new",
    group: "App",
    icon: "news",
    keywords: ["changelog", "release notes", "whats new", "updates"],
  },
  {
    id: "open-folder",
    label: "Open folder…",
    group: "Projects",
    icon: "folder",
    shortcutId: "open-folder",
    when: "localNative",
    keywords: ["add project", "import", "repository"],
  },
  {
    id: "clone-repository",
    label: "Open GitHub project…",
    group: "Projects",
    icon: "folder",
    when: "localNative",
    keywords: ["clone", "repository", "add project", "import"],
  },
  {
    id: "quick-start",
    label: "Create project…",
    group: "Projects",
    icon: "plus",
    when: "localNative",
    keywords: ["quick start", "scratch", "add project", "repository"],
  },
  {
    id: "add-repository",
    label: "Add repository…",
    group: "Projects",
    icon: "plus",
    when: "addRepository",
    keywords: ["add project", "import", "github", "cloud computer"],
  },
  {
    id: "new-chat",
    label: "New chat",
    group: "Workspace actions",
    icon: "chat",
    shortcutId: "new-chat",
    when: "codeWorkspace",
  },
  {
    id: "new-terminal-agent",
    label: "New terminal agent",
    group: "Workspace actions",
    icon: "terminal",
    shortcutId: "new-terminal-agent",
    when: "terminalAgent",
  },
  {
    id: "copy-chat",
    label: "Copy chat as Markdown",
    group: "Workspace actions",
    icon: "copy",
    shortcutId: "copy-chat",
    when: "activeChat",
    keywords: ["transcript", "clipboard", "export", "share"],
  },
  {
    id: "files",
    label: "Browse files",
    group: "Workspace actions",
    icon: "file",
    when: "workspace",
  },
  {
    id: "search-text",
    label: "Search text in files",
    group: "Workspace actions",
    icon: "search-text",
    shortcutId: "search-text",
    when: "searchText",
    keywords: ["find", "grep", "code", "content", "lines"],
  },
  {
    id: "changes",
    label: "Show changes",
    group: "Workspace actions",
    icon: "changes",
    when: "workspace",
  },
  {
    id: "review",
    label: "Review pull request",
    group: "Workspace actions",
    icon: "review",
    when: "review",
  },
  {
    id: "review-changes",
    label: "Review changes",
    group: "Workspace actions",
    icon: "review",
    when: "requestReview",
    keywords: ["code review", "/review", "audit"],
  },
  {
    id: "new-terminal",
    label: "New terminal",
    group: "Workspace actions",
    icon: "terminal",
    when: "workspace",
  },
  {
    id: "browser",
    label: "Open browser",
    group: "Workspace actions",
    icon: "browser",
    shortcutId: "open-browser",
    when: "browser",
  },
  {
    id: "copy-file-path",
    label: "Copy relative path of active file",
    group: "Workspace actions",
    icon: "copy",
    when: "activeFile",
  },
  {
    id: "reveal-folder",
    label: "Reveal workspace in Finder",
    group: "Workspace actions",
    icon: "folder",
    when: "revealFolder",
  },
  {
    id: "git-show-uncommitted",
    label: GIT_SHORTCUTS["show-uncommitted"],
    group: "Git",
    icon: "changes",
    shortcutId: "git-show-uncommitted",
    when: "gitShowUncommitted",
    keywords: ["changes", "diff", "working tree", "status"],
  },
  {
    id: "git-create-pr",
    label: GIT_SHORTCUTS["create-pr"],
    group: "Git",
    icon: "review",
    shortcutId: "git-create-pr",
    when: "gitCreatePr",
    keywords: ["pr", "open", "new"],
  },
  {
    id: "git-commit-and-push",
    label: GIT_SHORTCUTS["commit-and-push"],
    group: "Git",
    icon: "changes",
    shortcutId: "git-commit-and-push",
    when: "gitCommitAndPush",
    keywords: ["commit", "push", "publish"],
  },
  {
    id: "git-pull",
    label: GIT_SHORTCUTS.pull,
    group: "Git",
    icon: "changes",
    shortcutId: "git-pull",
    when: "gitPull",
    keywords: ["fetch", "update", "latest", "rebase"],
  },
  {
    id: "git-merge",
    label: GIT_SHORTCUTS.merge,
    group: "Git",
    icon: "review",
    shortcutId: "git-merge",
    when: "gitMerge",
    keywords: ["pr", "squash", "land"],
  },
  {
    id: "git-fix-checks",
    label: GIT_SHORTCUTS["fix-checks"],
    group: "Git",
    icon: "review",
    shortcutId: "git-fix-checks",
    when: "gitFixChecks",
    keywords: ["ci", "failing", "errors", "tests"],
  },
  {
    id: "auto-fix-on",
    label: AUTO_FIX_WORDS.turnOn,
    group: "Git",
    icon: "review",
    when: "turnOnAutoFix",
    keywords: ["ci", "failing", "checks", "tests"],
  },
  {
    id: "auto-fix-off",
    label: AUTO_FIX_WORDS.turnOff,
    group: "Git",
    icon: "review",
    when: "turnOffAutoFix",
    keywords: ["ci", "failing", "checks", "tests"],
  },
  {
    id: "git-open-on-github",
    label: GIT_SHORTCUTS["open-on-github"],
    group: "Git",
    icon: "browser",
    shortcutId: "git-open-on-github",
    when: "gitOpenOnGithub",
    keywords: ["pr", "repository", "browser", "web"],
  },
  {
    id: "run",
    label: "Run",
    group: "Workspace actions",
    icon: "run",
    shortcutId: "run",
    when: "run",
    keywords: ["build", "start", "dev", "execute"],
  },
  {
    id: "open-default-app",
    label: "Open in default app",
    group: "Workspace actions",
    icon: "open",
    shortcutId: "open-worktree",
    when: "macFolder",
    keywords: ["editor", "external", "worktree"],
  },
  {
    id: "copy-workspace-path",
    label: "Copy workspace path",
    group: "Workspace actions",
    icon: "copy",
    shortcutId: "copy-workspace-path",
    when: "macFolder",
    keywords: ["worktree", "clipboard", "directory", "folder"],
  },
  {
    id: "archive-workspace",
    label: "Archive workspace",
    group: "Workspace actions",
    icon: "archive",
    shortcutId: "archive-workspace",
    when: "archive",
    keywords: ["done", "finish", "close"],
  },
  {
    id: "unarchive-workspace",
    label: "Unarchive workspace",
    group: "Workspace actions",
    icon: "unarchive",
    when: "unarchive",
    keywords: ["restore"],
  },
  {
    id: "toggle-all-steps",
    label: "Open or fold all steps",
    group: "View",
    icon: "chat",
    shortcutId: "toggle-all-steps",
    when: "chatSteps",
    keywords: ["expand", "collapse", "work", "tool calls", "thinking"],
  },
  {
    id: "toggle-sidebar",
    label: "Toggle sidebar",
    group: "View",
    icon: "sidebar",
    shortcutId: "toggle-sidebar",
    when: "sidebar",
  },
  {
    id: "toggle-workbench",
    label: "Toggle workbench",
    group: "View",
    icon: "workbench",
    shortcutId: "toggle-right-panel",
    when: "workspace",
  },
  {
    id: "toggle-both-sides",
    label: "Toggle sidebar and right panel",
    group: "View",
    icon: "workbench",
    shortcutId: "toggle-both-sides",
    when: "workspace",
    keywords: ["both", "sides", "hide", "focus", "zen", "full width"],
  },
] as const satisfies readonly {
  id: string;
  label: string;
  group: string;
  icon: PaletteIcon;
  shortcutId?: ShortcutId;
  when?: keyof PaletteCapabilities;
  keywords?: readonly string[];
}[];
export type PaletteAction = (typeof ACTIONS)[number]["id"];

const SETTINGS = [
  {
    id: "general",
    label: "General",
    keywords: [
      "startup",
      "updates",
      "notifications",
      "computer use",
      "blocked apps",
      "agent cursor",
      "accessibility",
      "screen recording",
      "privacy",
      "resume chats",
      "usage limits reset",
      "send messages with",
      "enter key",
    ],
    unifiedKeywords: ["startup", "updates", "notifications", "privacy", "usage data", "keep awake", "resume chats", "usage limits reset", "send messages with", "enter key"],
  },
  {
    id: "appearance",
    label: "Appearance",
    keywords: ["theme", "font", "size", "colors", "chat width", "typography"],
  },
  {
    id: "models",
    label: "Models",
    keywords: ["default", "favorites", "reasoning"],
  },
  {
    id: "local-storage",
    label: "Local Storage",
    keywords: ["disk", "space", "cache", "storage", "size"],
  },
  {
    id: "providers",
    label: "Agents",
    keywords: ["claude", "codex", "cursor", "providers", "login"],
    unifiedKeywords: ["claude", "codex", "cursor", "providers", "login", "cloud", "terminal agents", "shell", "cli"],
  },
  {
    id: "cloud-computer",
    label: "Cloud Computer",
    keywords: ["recipe", "snapshot", "organization"],
  },
  { id: "browser-use", label: "Browser", keywords: ["chrome", "automation"] },
  {
    id: "simulators",
    label: "Simulators",
    keywords: ["ios", "android", "device"],
  },
  {
    id: "terminal-agents",
    label: "Terminal Agents",
    keywords: ["shell", "cli"],
  },
  {
    id: "environment",
    label: "Environment",
    keywords: ["variables", "secrets", "env"],
    unifiedKeywords: ["variables", "secrets", "env", "cloud"],
  },
  {
    id: "git",
    label: "Git & PR",
    keywords: ["branch", "commit", "pull request"],
  },
  {
    id: "integrations",
    label: "Integrations",
    unifiedLabel: "GitHub",
    keywords: ["github", "account", "connect"],
    unifiedKeywords: ["github", "account", "connect", "integrations", "cloud"],
  },
  {
    id: "computer-use",
    label: "Computer use",
    keywords: ["blocked apps", "agent cursor", "accessibility", "screen recording", "full disk access", "privacy"],
  },
  {
    id: "org-general",
    label: "Organization",
    keywords: ["general", "workspace api access", "local commands"],
  },
  { id: "org-members", label: "Members", keywords: ["organization", "people", "team", "roles"] },
  { id: "org-github", label: "Connections", keywords: ["organization", "github", "repositories", "projects"] },
  { id: "account", label: "Profile", keywords: ["account", "name"] },
  { id: "experimental", label: "Experimental", keywords: ["features"] },
] as const;
export type PaletteSettingsSection = (typeof SETTINGS)[number]["id"];

export type PaletteTarget =
  | { type: "workspace"; workspace: Workspace }
  | {
      type: "chat";
      chatId: string;
      folder: string;
      workspace: Workspace;
      /** A closed chat: opening it reopens it, as the session list does. */
      closed?: boolean;
    }
  | { type: "project"; projectId: string }
  | { type: "project-settings"; projectId: string }
  | { type: "file"; folder: string; path: string }
  | { type: "search-text"; words: string }
  | { type: "action"; action: PaletteAction }
  | { type: "settings"; section: PaletteSettingsSection }
  | { type: "theme"; mode: "light" | "dark" | "system" }
  | { type: "open-in"; app: DetectedOpenApp }
  | { type: "design" | "section"; run: () => void };

export interface PaletteEntry {
  id: string;
  category: Exclude<PaletteCategory, "all">;
  group: string;
  label: string;
  detail?: string;
  icon: PaletteIcon;
  shortcut?: string;
  keywords?: readonly string[];
  timestamp?: number;
  /** Listed only once something is typed. */
  searchOnly?: boolean;
  /** A long name, in which scattered letters are found by chance. */
  wordsOnly?: boolean;
  /** Matched outside the palette (message search): shown for any query. */
  matched?: boolean;
  /** A chat's workspace row that has its name and opens it: All lists that one alone. */
  sameAs?: string;
  target: PaletteTarget;
  /** Workspace rows: what the row draws besides its label and detail. */
  workspace?: PaletteWorkspaceMeta;
  /** ⌘Enter's action on this row, named in the footer. */
  secondary?: "unarchive";
}

export interface PaletteWorkspaceMeta {
  project: Project | null;
  /** The detail's parts; the project drops first when the palette is narrow. */
  number?: string;
  branch?: string;
  projectName: string;
  placement: string;
  state?: string;
  pulls: readonly SidebarPullRequest[];
}

/** cmdk trims values. Encode identity parts so literal trailing spaces and
 * separators remain distinct while the target keeps the original path/ID. */
function dynamicEntryId(
  kind: "workspace" | "chat" | "file" | "project" | "project-settings" | "message",
  ...parts: string[]
) {
  return [kind, ...parts.map((part) => encodeURIComponent(part))].join(":");
}

/** A persisted organization can be known before its membership snapshot arrives.
 * Never use the shared filter's null-owner fallback to expose other owners here. */
export function paletteWorkspacesForOwner(
  rows: Workspace[],
  organization: OrganizationSummary | null,
  confirmedId: string | null,
): Workspace[] {
  if (!organization && confirmedId) {
    const everywhere = localWorkShowsEverywhere();
    return filterRowsForOrganization(rows, null).filter(
      (row) =>
        row.organizationId === confirmedId ||
        (everywhere && row.organizationId == null && row.placement !== "cloud"),
    );
  }
  return filterRowsForOrganization(rows, organization ?? PERSONAL_ORGANIZATION);
}

/** The sidebar's rows on other computers that the window hasn't opened yet: it knows only the opened ones as workspaces. */
export function unopenedMachineWorkspaces(
  rows: readonly { key: string; label: string; updatedAt: number | null; archivedAt?: number; repository: { name: string } }[],
  opened: readonly Pick<Workspace, "id">[],
): { workspace: Workspace; repository: string }[] {
  const known = new Set(opened.map((workspace) => workspace.id));
  return rows.flatMap(({ key, label, updatedAt, archivedAt = null, repository }) => {
    const target = known.has(key) ? null : parseRemoteWorkspaceKey(key);
    return target ? [{ workspace: { ...remoteWorkspaceRow(target, { branch: "", title: label }), lastActiveAt: updatedAt, archivedAt }, repository: repository.name }] : [];
  });
}

export interface WorkspacePaletteOptions {
  /** The sidebar's activity clock per workspace id (chat and metadata activity). */
  activeAt?: ReadonlyMap<string, number>;
  /** The PR island's live state for a workspace's primary pull request. */
  islandOf?: (workspace: Workspace) => string | null;
  /** The name of the computer a workspace on another one runs on. */
  computerOf?: (workspace: Workspace) => string | undefined;
  /** What that computer calls its repository, where the window has no project for it. */
  repositoryOf?: (workspace: Workspace) => string | undefined;
  /** Whether ⌘Enter may unarchive this archived workspace. */
  canRestore?: (workspace: Workspace) => boolean;
}

/** The sidebar's activity time; an archive counts as the archived row's last use. */
export function paletteWorkspaceUpdatedAt(
  workspace: Workspace,
  activeAt?: number,
): number {
  return Math.max(workspaceUpdatedAt(workspace, activeAt), workspace.archivedAt ?? 0);
}

/** Every pull request number a workspace holds, as `1234` and `#1234`, and
 * every repository's branch. */
function workspaceSearchWords(workspace: Workspace): string[] {
  const words = [workspace.branch];
  const numbers = new Set<number>();
  if (workspace.prNumber != null) numbers.add(workspace.prNumber);
  for (const repository of workspace.repositories ?? []) {
    words.push(repository.branch);
    if (repository.prNumber != null) numbers.add(repository.prNumber);
  }
  for (const number of numbers) words.push(String(number), `#${number}`);
  return [...new Set(words.filter(Boolean))];
}

export function workspacePaletteEntries(
  rows: Workspace[],
  projects: readonly Project[],
  filter: PaletteWorkspaceFilter,
  /** unified-workspaces: a repository's sides read as its default folder. */
  projectGroupOf?: (projectId: string) => readonly Project[] | undefined,
  options: WorkspacePaletteOptions = {},
): PaletteEntry[] {
  const updatedAt = (workspace: Workspace) =>
    paletteWorkspaceUpdatedAt(workspace, options.activeAt?.get(workspace.id));
  return [...new Map(rows.map((row) => [row.id, row])).values()]
    .filter(
      (row) =>
        filter === "all" ||
        workspaceIsReadOnly(row) === (filter === "archived"),
    )
    .map((workspace) => ({ workspace, at: updatedAt(workspace) }))
    .sort((a, b) => b.at - a.at || a.workspace.id.localeCompare(b.workspace.id))
    .map(({ workspace, at }) => {
      const label = workspaceLabel(workspace);
      const own = projectForWorkspace(workspace, projects);
      const project = own ? (projectGroupOf?.(own.id)?.[0] ?? own) : null;
      const branch = branchDisplayName(workspace.branch);
      // Its ids name another computer, so none of them is a name to show.
      const remote = isRemoteDestinationValue(workspace.path)
        ? { project: remoteProjectForFolder(workspace.path)?.name ?? options.repositoryOf?.(workspace) ?? "", computer: options.computerOf?.(workspace) ?? "Another computer" }
        : null;
      const meta: PaletteWorkspaceMeta = {
        project,
        number: remote ? undefined : workspaceNumberName(workspace) || undefined,
        branch: branch && branch !== label ? branch : undefined,
        projectName: remote ? remote.project : project ? projectDisplayName(project, projectGroupOf) : workspace.repoSlug,
        placement: remote ? remote.computer : isCloudWorkspace(workspace.path) ? "Cloud" : localWorkShowsEverywhere() ? "This Mac" : "Local",
        state:
          workspace.present === false
            ? "Folder missing"
            : workspace.archivedAt != null
              ? "Archived"
              : undefined,
        pulls: workspacePullRequests(workspace, options.islandOf?.(workspace) ?? null),
      };
      return {
        id: dynamicEntryId("workspace", workspace.id),
        category: "workspaces" as const,
        label,
        group: workspaceIsReadOnly(workspace)
          ? "Archived workspaces"
          : "Workspaces",
        detail: [meta.number, meta.branch, meta.projectName, meta.placement, meta.state]
          .filter(Boolean)
          .join(" · "),
        keywords: [...workspaceSearchWords(workspace), ...(remote ? [remote.project, remote.computer] : [workspace.repoSlug, meta.number ?? ""])],
        icon: remote ? ("remote" as const) : isCloudWorkspace(workspace.path) ? ("cloud" as const) : ("workspace" as const),
        timestamp: at,
        target: { type: "workspace" as const, workspace },
        workspace: meta,
        ...(workspace.archivedAt != null && options.canRestore?.(workspace) !== false
          ? { secondary: "unarchive" as const }
          : {}),
      };
    });
}

/** One row per app that can open the workspace's Mac folder, as the Open in
 * menu lists them. */
export function openInPaletteEntries(
  apps: readonly DetectedOpenApp[],
): PaletteEntry[] {
  return apps.map((app) => ({
    id: `open-in:${encodeURIComponent(app.id)}`,
    category: "actions",
    group: "Workspace actions",
    label: `Open in ${app.name}`,
    icon: "open",
    keywords: ["editor", "external", app.id],
    target: { type: "open-in", app },
  }));
}

export function chatPaletteEntries(
  chats: ChatThread[],
  visibleWorkspaces: Workspace[],
  allWorkspaces: Workspace[],
  now: number,
): PaletteEntry[] {
  const visibleIds = new Set(
    visibleWorkspaces.map((workspace) => workspace.id),
  );
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const day = 86_400_000;
  const openChats = new Map<string, number>();
  const entries = chats
    .flatMap((chat) => {
      // Resolve against ALL owners before filtering. An unrelated nested
      // workspace must not be absorbed by a visible parent checkout.
      const workspace = paletteWorkspaceForFolder(chat.folder, allWorkspaces);
      if (
        !workspace ||
        !visibleIds.has(workspace.id) ||
        workspace.kind === "design" ||
        // Reopening edits the chat, which an archived workspace cannot take.
        (chat.archived && workspaceIsReadOnly(workspace))
      )
        return [];
      if (!chat.archived) openChats.set(workspace.id, (openChats.get(workspace.id) ?? 0) + 1);
      const age = today.getTime() - chat.updatedAt;
      return [
        {
          id: dynamicEntryId("chat", chat.id),
          category: "chats" as const,
          group: chat.archived
            ? "Closed chats"
            : age <= 0
              ? "Today"
              : age <= day
                ? "Yesterday"
                : age <= 7 * day
                  ? "Last 7 days"
                  : "Older",
          label: chat.title || "Untitled chat",
          detail: workspaceLabel(workspace),
          keywords: [
            chat.agentName ?? "",
            workspace.branch,
            // Another computer's row has no slug here, only its key.
            isRemoteDestinationValue(workspace.path) ? "" : workspace.repoSlug,
          ],
          wordsOnly: true,
          icon:
            chat.kind === "terminal"
              ? ("terminal" as const)
              : ("chat" as const),
          timestamp: chat.updatedAt,
          target: {
            type: "chat" as const,
            chatId: chat.id,
            folder: chat.folder,
            workspace,
            ...(chat.archived ? { closed: true } : {}),
          },
        },
      ];
    })
    .sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id))
    .map((entry): PaletteEntry & { target: typeof entry.target } => {
      const { closed, folder, workspace } = entry.target;
      const opensIt =
        !closed &&
        openChats.get(workspace.id) === 1 &&
        folder === workspace.path &&
        // Until this window opens it, only its computer knows all its chats.
        (!isRemoteDestinationValue(workspace.path) || !!remoteProjectForFolder(workspace.path));
      return opensIt && entry.label === entry.detail
        ? { ...entry, sameAs: dynamicEntryId("workspace", workspace.id) }
        : entry;
    });
  return [
    ...entries.filter((entry) => !entry.target.closed),
    ...entries.filter((entry) => entry.target.closed),
  ];
}

/** The chats on this computer that `chatPaletteEntries` lists, sorted by id.
 * Message search looks in these only, so no place goes to a chat without a row. */
export function openableLocalChatIds(entries: readonly PaletteEntry[]): string[] {
  return entries.flatMap(({ target }) =>
    target.type === "chat" && !isCloudWorkspace(target.folder) && !isRemoteDestinationValue(target.folder)
      ? [target.chatId]
      : [],
  ).sort();
}

/** A message search hit, already resolved to a visible chat. */
export interface PaletteMessageHit {
  chatId: string;
  msgId: string;
  /** The matching line of the message. */
  line: string;
  createdAt: number;
  /** Its chat, as another computer names it: this window usually hasn't loaded it. */
  chat?: ChatThread;
}

/** One row per chat, newest message first. A chat on this computer comes with
 * its best match only; of one searched by its workspace, the newest hit shows. */
export function messagePaletteEntries(
  hits: readonly PaletteMessageHit[],
  chats: readonly ChatThread[],
  visibleWorkspaces: readonly Workspace[],
  allWorkspaces: readonly Workspace[],
): PaletteEntry[] {
  const visibleIds = new Set(visibleWorkspaces.map((workspace) => workspace.id));
  const byId = new Map(chats.map((chat) => [chat.id, chat]));
  const seen = new Set<string>();
  const entries: PaletteEntry[] = [];
  for (const hit of [...hits].sort(
    (a, b) => b.createdAt - a.createdAt || a.msgId.localeCompare(b.msgId),
  )) {
    const chat = byId.get(hit.chatId) ?? hit.chat;
    if (!chat || seen.has(chat.id)) continue;
    const workspace = paletteWorkspaceForFolder(chat.folder, allWorkspaces);
    if (
      !workspace ||
      !visibleIds.has(workspace.id) ||
      workspace.kind === "design" ||
      (chat.archived && workspaceIsReadOnly(workspace))
    )
      continue;
    seen.add(chat.id);
    entries.push({
      id: dynamicEntryId("message", chat.id, hit.msgId),
      category: "chats",
      group: "Messages",
      label: chat.title || "Untitled chat",
      detail: hit.line,
      // The engine matched the text; the query need not appear in the row.
      matched: true,
      icon: chat.kind === "terminal" ? "terminal" : "chat",
      timestamp: hit.createdAt,
      target: {
        type: "chat",
        chatId: chat.id,
        folder: chat.folder,
        workspace,
        ...(chat.archived ? { closed: true } : {}),
      },
    });
  }
  return entries;
}

/** The line of a message that holds the first query word, trimmed around it. */
export function messageMatchLine(text: string, query: string): string {
  const word = foldSearchText(query.trim().split(/\s+/)[0] ?? "");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line =
    (word && lines.find((row) => foldSearchText(row).includes(word))) ??
    lines[0] ??
    "";
  const at = word ? foldSearchText(line).indexOf(word) : -1;
  const start = at > 40 ? at - 30 : 0;
  const clipped = line.slice(start, start + 120);
  return `${start > 0 ? "…" : ""}${clipped}${start + 120 < line.length ? "…" : ""}`;
}

/** Projects by name. Enter opens Create on the project. */
export function projectPaletteEntries(
  projects: readonly Project[],
  canCreateIn: (project: Project) => boolean,
  projectGroupOf?: (projectId: string) => readonly Project[] | undefined,
): PaletteEntry[] {
  return projects.filter(canCreateIn).map((project) => {
    const cloud = isCloudWorkspace(project.repoRoot);
    return {
      id: dynamicEntryId("project", project.id),
      category: "projects",
      group: "Projects",
      label: projectDisplayName(project, projectGroupOf),
      detail: [project.repoSlug, cloud ? "Cloud" : localWorkShowsEverywhere() ? "This Mac" : "Local"]
        .filter(Boolean)
        .join(" · "),
      keywords: [project.name],
      icon: cloud ? "cloud" : "folder",
      target: { type: "project", projectId: project.id },
    };
  });
}

/** Each project's own settings, as the sidebar's Repository Settings opens. */
export function projectSettingsPaletteEntries(
  projects: readonly Project[],
  projectGroupOf?: (projectId: string) => readonly Project[] | undefined,
): PaletteEntry[] {
  return projects.map((project) => ({
    id: dynamicEntryId("project-settings", project.id),
    category: "settings",
    group: "Project settings",
    label: projectDisplayName(project, projectGroupOf),
    detail: isCloudWorkspace(project.repoRoot) ? "Cloud" : undefined,
    keywords: [project.name, project.repoSlug, "repository", "environment", "setup script"],
    icon: "settings",
    target: { type: "project-settings", projectId: project.id },
  }));
}

/** Resolve the most specific registered owner before applying visibility. */
export function paletteWorkspaceForFolder(
  folder: string,
  workspaces: readonly Workspace[],
): Workspace | null {
  let owner: Workspace | null = null;
  for (const workspace of workspaces) {
    if (
      folderIsWithinRoot(folder, workspace.path) &&
      (!owner || folderIsWithinRoot(workspace.path, owner.path))
    )
      owner = workspace;
  }
  return owner;
}

export function filePaletteEntries(
  folder: string,
  paths: string[],
  query: string,
  recent: string[],
): PaletteEntry[] {
  const candidates = query.trim()
    ? searchWorkspaceFiles(paths, query, 80).map((result) => result.path)
    : [
        ...new Set([
          ...recent.filter((path) => paths.includes(path)),
          ...paths,
        ]),
      ].slice(0, 80);
  return candidates.map((path) => {
    const slash = path.lastIndexOf("/");
    return {
      id: dynamicEntryId("file", folder, path),
      category: "files",
      group: "Files",
      label: path.slice(slash + 1),
      detail: slash < 0 ? undefined : path.slice(0, slash),
      icon: "file",
      target: { type: "file", folder, path },
    };
  });
}

/** Below the files with these words in their name: the way to those with them in their text. */
export function searchTextPaletteEntries(query: string, named: boolean): PaletteEntry[] {
  const words = query.trim();
  if (!words) return [];
  return [{
    id: "search-text",
    category: "files",
    group: named ? "Files" : "No file has this name",
    label: `Search text in files for “${words}”`,
    icon: "search-text",
    shortcut: shortcutText("search-text"),
    target: { type: "search-text", words },
  }];
}

export function designActionEntries(found: readonly DesignPaletteEntry[]): PaletteEntry[] {
  return found.map(({ first, run, ...entry }) => ({
    ...entry,
    category: "design",
    searchOnly: !first,
    target: { type: "design", run },
  }));
}

export function actionPaletteEntries(
  capabilities: PaletteCapabilities,
): PaletteEntry[] {
  return ACTIONS.filter(
    (action) => !("when" in action) || capabilities[action.when],
  ).map((action) => ({
    ...action,
    ...("shortcutId" in action ? { shortcut: shortcutText(action.shortcutId) } : {}),
    id: `action:${action.id}`,
    category: "actions",
    target: { type: "action", action: action.id },
  }));
}

/** The person's own sidebar sections: a new one, where the page has the list to
 * name it in, and the open workspace into or out of one. */
export function sectionPaletteEntries({ sections, current, off, movable, nameable, create, move, remove, setOff }: {
  sections: readonly OwnSection[];
  /** The section the open workspace is in. */
  current: OwnSection | null;
  /** Show sections is off. */
  off: boolean;
  /** The open workspace can go in a section. */
  movable: boolean;
  nameable: boolean;
  create: () => void;
  move: (section: OwnSection) => void;
  remove: (section: OwnSection) => void;
  setOff: (off: boolean) => void;
}): PaletteEntry[] {
  const entry = (id: string, label: string, run: () => void, extra?: Partial<PaletteEntry>): PaletteEntry =>
    ({ id: `section:${id}`, category: "actions", group: "Workspace actions", label, icon: "section", keywords: ["sidebar section"], searchOnly: true, target: { type: "section", run }, ...extra });
  return [
    ...(nameable ? [entry("new", "New section", create, { group: "View", searchOnly: false, keywords: ["sidebar", "group", "folder", "label"] })] : []),
    ...(sections.length ? [entry("show", off ? "Show sections" : "Hide sections", () => setOff(!off), { group: "View" })] : []),
    ...(movable ? sections.filter(section => section !== current).map(section =>
      entry(`move:${section.id}`, `Move workspace to ${section.name}`, () => move(section))) : []),
    ...(movable && current ? [entry("remove", `Remove workspace from ${current.name}`, () => remove(current))] : []),
  ];
}

export function settingsPaletteEntries(
  context: SettingsSectionAvailability,
): PaletteEntry[] {
  const entries: PaletteEntry[] = SETTINGS.filter((section) =>
    isSettingsSectionAvailable(section.id, context),
  ).map((section) => ({
    label:
      context.unified && "unifiedLabel" in section
        ? section.unifiedLabel
        : section.label,
    keywords:
      context.unified && "unifiedKeywords" in section
        ? section.unifiedKeywords
        : section.keywords,
    id: `settings:${section.id}`,
    category: "settings",
    group: "Settings",
    icon: "settings",
    target: { type: "settings", section: section.id },
  }));
  for (const mode of ["light", "dark", "system"] as const) {
    entries.push({
      id: `theme:${mode}`,
      category: "settings",
      group: "Appearance",
      label: `${mode[0].toUpperCase()}${mode.slice(1)} theme`,
      icon: mode === "light" ? "sun" : mode === "dark" ? "moon" : "system",
      keywords: ["appearance", "color"],
      target: { type: "theme", mode },
    });
  }
  return entries;
}

const foldSearchText = (value: string) => value.normalize("NFC").toLowerCase();

interface PaletteSearchText {
  label: string;
  secondary: string[];
}

const searchTexts = new WeakMap<PaletteEntry, PaletteSearchText>();

function paletteSearchText(entry: PaletteEntry): PaletteSearchText {
  let text = searchTexts.get(entry);
  if (!text) {
    const fold = entry.wordsOnly ? foldWords : foldSearchText;
    text = {
      label: fold(entry.label),
      // Where a layer lies is no name of it.
      secondary: [...(entry.category === "design" ? [] : [entry.detail ?? "", entry.group]), ...(entry.keywords ?? [])]
        .filter(Boolean)
        .map(fold),
    };
    searchTexts.set(entry, text);
  }
  return text;
}

/** Label matches lead detail and keyword matches; every scattered match
 * follows every contiguous one. */
function fieldRank(tier: number, secondary: boolean): number {
  const fuzzy = NAME_MATCH_TIER.fuzzy;
  if (tier < fuzzy) return secondary ? tier + fuzzy : tier;
  return secondary ? 2 * fuzzy + 1 : 2 * fuzzy;
}

const SCATTERED = 2 * NAME_MATCH_TIER.fuzzy;
const UNRANKED = 2 * NAME_MATCH_TIER.fuzzy + 2;

/** The @-mention name tiers. A label that is or starts with the whole query
 * ranks by that; otherwise every word must match some field and the worst word
 * decides the rank. Lower is better. */
function paletteMatchRank(
  phrase: string,
  words: readonly string[],
  text: PaletteSearchText,
): number | null {
  const whole = words.length > 1 ? nameMatchTier(phrase, text.label, false) : null;
  if (whole !== null && whole <= NAME_MATCH_TIER.prefix) return whole;
  let worst = 0;
  for (const word of words) {
    const label = nameMatchTier(word, text.label);
    let wordBest = label === null ? Infinity : fieldRank(label, false);
    for (const value of text.secondary) {
      if (wordBest <= NAME_MATCH_TIER.substring) break;
      const tier = nameMatchTier(word, value);
      if (tier !== null) wordBest = Math.min(wordBest, fieldRank(tier, true));
    }
    if (wordBest === Infinity) return null;
    worst = Math.max(worst, wordBest);
  }
  return worst;
}

/** Filter before rendering: cmdk supplies selection/navigation while even a
 * large workspace/file catalog creates at most 100 interactive DOM rows. */
export function selectPaletteEntries(
  entries: PaletteEntry[],
  category: PaletteCategory,
  query: string,
): PaletteEntry[] {
  const pr = parsePrSearch(query);
  const words = foldSearchText(query).split(/\s+/).filter(Boolean);
  const phrase = words.join(" ");
  const searching = words.length > 0;
  // Typing in Design goes on to everything else, below what the tab has.
  const everywhere = category === "all" || (category === "design" && searching);
  // Files keep the shared quick-open order. On All, the group follows other
  // matches of its best file's tier, so it neither ties exact names nor reorders.
  let fileRank = 0;
  if (searching && everywhere) {
    fileRank = UNRANKED;
    for (const entry of entries)
      if (entry.category === "files")
        fileRank = Math.min(
          fileRank,
          paletteMatchRank(phrase, words, paletteSearchText(entry)) ?? UNRANKED,
        );
    fileRank += 0.5;
  }
  const matches: Array<{ entry: PaletteEntry; index: number; rank: number }> =
    [];
  for (const entry of entries) {
    if (!everywhere && entry.category !== category) continue;
    if (!searching && (entry.searchOnly || (everywhere && entry.category === "design"))) continue;
    if (pr && entry.target.type === "workspace") {
      if (workspaceMatchesPr(pr, entry.target.workspace, entry.workspace?.project?.originUrl))
        matches.push({ entry, index: matches.length, rank: -1 });
      continue;
    }
    let rank = !searching
      ? 0
      : entry.matched
        ? 2 * UNRANKED
        : entry.category === "files"
          ? fileRank
          : paletteMatchRank(entry.wordsOnly ? foldWords(phrase) : phrase, entry.wordsOnly ? words.map(foldWords) : words, paletteSearchText(entry));
    if (rank === null || (entry.wordsOnly && rank >= SCATTERED)) continue;
    // Open chats, then closed chats, then message matches.
    if (searching && entry.target.type === "chat" && entry.target.closed && !entry.matched)
      rank += UNRANKED;
    if (category === "design" && entry.category !== "design") rank += 4 * UNRANKED;
    matches.push({ entry, index: matches.length, rank });
  }
  // On All, Enter keeps doing what it does without a Design tab in view.
  if (searching && category === "all") {
    let lead = SCATTERED;
    for (const { entry, rank } of matches) if (entry.category !== "design") lead = Math.min(lead, rank);
    if (lead === SCATTERED) lead = 0;
    for (const match of matches) if (match.entry.category === "design") match.rank = Math.max(match.rank, lead) + 0.75;
  }
  if (searching) matches.sort((a, b) => a.rank - b.rank || a.index - b.index);
  const listed = withinLimits(matches.map(({ entry }) => entry), everywhere, searching);
  if (category !== "all") return listed;
  const rows = new Set(listed.map((entry) => entry.id));
  const once = matches.flatMap(({ entry }) => entry.sameAs && rows.has(entry.sameAs) ? [] : [entry]);
  return once.length === matches.length ? listed : withinLimits(once, everywhere, searching);
}

function withinLimits(entries: readonly PaletteEntry[], everywhere: boolean, searching: boolean): PaletteEntry[] {
  const counts = new Map<string, number>();
  return entries
    .filter((entry) => {
      // Message matches have their own budget beside the chats found by name.
      const key = entry.matched ? "messages" : entry.category === "design" ? entry.group : entry.category;
      const count = counts.get(key) ?? 0;
      const limit =
        !everywhere
          ? 100
          : searching
            ? 20
            : ["workspaces", "projects", "chats", "files"].includes(entry.category)
              ? 5
              : 30;
      counts.set(key, count + 1);
      return count < limit;
    })
    .slice(0, 100);
}
