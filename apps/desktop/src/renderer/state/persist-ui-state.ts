// ──────────────────────────────────────────────────────────
// persist-ui-state.ts — Workspace store reload-state snapshot
// ──────────────────────────────────────────────────────────

import type {
  HomePage,
  RepoPageView,
  WorkspacePage,
  WorkspaceState,
} from "./store";
import {
  parseWorkspaceListFilter,
  type WorkspaceListFilter,
} from "./workspace-list-filter";
import { isRemoteDestinationValue } from "./remote-destination";

const STORAGE_KEY = "zeros:ui-state:v1";
const DEBOUNCE_MS = 300;

export interface PersistedUiState {
  activePage: WorkspacePage;
  workspaceListFilter: WorkspaceListFilter;
  /** Deliberate action clock used only by the Active workspace filter. */
  workspaceActivityByFolder: Record<string, number>;
  createWorkspaceProjectId: string | null;
  /** Exact chat identity paired with the workspace route in this snapshot. */
  activeChatId: string | null;
  /** Last complete destination under Home; `repo` is paired with activeRepoId. */
  lastHomePage: HomePage;
  /** The repo page's target project id — restored alongside activePage so a
   *  reload on a repo page reopens the same repo. Paired on read: a persisted
   *  "repo" page with no id degrades to the Dashboard. */
  activeRepoId: string | null;
  /** Per-repository hub tab, keyed by stable project id. */
  repoPageViewByProject: Record<string, RepoPageView>;
  /** Per-workspace current repository, keyed by workspace key. */
  currentRepositoryByWorkspace: Record<string, string>;
  newAgentFolder: string | null;
  /** The workspace folder the user was last viewing — restored on boot so the
   *  app reopens on the same workspace instead of "No workspace selected". */
  lastWorkspaceFolder: string | null;
  /** Per-repository last workspace folder, keyed by primary checkout root. */
  lastWorkspaceByRepoRoot: Record<string, string>;
  /** Per-workspace last-active chat: { [folderPath]: chatId }. Restored on boot
   *  so switching back to a workspace lands on the chat the user was viewing
   *  there (not the most-recently-edited one). */
  activeChatByFolder: Record<string, string>;
}

const VALID_PAGES = new Set<WorkspacePage>([
  "workspace",
  "create",
  "settings",
  "dashboard",
  "customize",
  "bots",
  "repo",
]);
const VALID_REPO_VIEWS = new Set<RepoPageView>([
  "workspaces",
  "environment",
  "git",
  "actions",
  "files",
  "paths",
]);
/** Persisted navigation identity is useful, but must not grow forever. */
const MAX_SCOPED_NAV_ENTRIES = 128;
const MAX_ACTIVE_CHAT_ENTRIES = 512;
const MAX_WORKSPACE_ACTIVITY_ENTRIES = 512;

function parsePage(raw: unknown, fallback: WorkspacePage): WorkspacePage {
  if (raw === "design" || raw === "themes") return "workspace";
  // History was folded into the Dashboard (archived workspaces are a column
  // there now) — send anyone who had History persisted to the Dashboard.
  if (raw === "history") return "dashboard";
  return typeof raw === "string" && VALID_PAGES.has(raw as WorkspacePage)
    ? (raw as WorkspacePage)
    : fallback;
}

function parseStringOrNull(raw: unknown): string | null {
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/** Validate a persisted { [folder]: chatId } map. Drops any entry whose key or
 *  value isn't a non-empty string, so a corrupt/legacy blob can never seed a
 *  bad folder→chat mapping (it just falls back to an empty map). */
function parseStringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  // Define own data properties: persisted names must never invoke inherited
  // setters (notably __proto__) while rebuilding a navigation dictionary.
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, string] =>
        entry[0].length > 0 &&
        typeof entry[1] === "string" &&
        entry[1].length > 0,
    ),
  );
}

/** Keep the newest valid entries from a persisted string map. Object insertion
 * order is maintained by each writer, which moves a touched key to the tail. */
function parseBoundedStringMap(
  raw: unknown,
  limit: number,
): Record<string, string> {
  const entries = Object.entries(parseStringMap(raw)).slice(-limit);
  return Object.fromEntries(entries);
}

function parseRepoView(raw: unknown): RepoPageView | null {
  return typeof raw === "string" && VALID_REPO_VIEWS.has(raw as RepoPageView)
    ? (raw as RepoPageView)
    : null;
}

/** Retired Design tabs restore this repository's last Code destination. Keep
 * the old mode map as migration input only, with Environment as the fallback. */
function parseRepoViewMap(
  raw: unknown,
  legacyModes: unknown,
): Record<string, RepoPageView> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const modeMap =
    legacyModes &&
    typeof legacyModes === "object" &&
    !Array.isArray(legacyModes)
      ? (legacyModes as Record<string, unknown>)
      : {};
  const entries: Array<[string, RepoPageView]> = [];
  for (const [projectId, value] of Object.entries(raw)) {
    if (!projectId) continue;
    let view = parseRepoView(value);
    if (value === "design" || value === "design-preferences") {
      const modes = Object.hasOwn(modeMap, projectId)
        ? modeMap[projectId]
        : null;
      const code =
        modes && typeof modes === "object" && !Array.isArray(modes)
          ? (modes as Record<string, unknown>).code
          : null;
      view = parseRepoView(code) ?? "environment";
    }
    if (view) entries.push([projectId, view]);
  }
  return Object.fromEntries(entries.slice(-MAX_SCOPED_NAV_ENTRIES));
}

function parseBoundedTimestampMap(
  raw: unknown,
  limit: number,
): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>)
      .filter(
        (entry): entry is [string, number] =>
          entry[0].length > 0 &&
          typeof entry[1] === "number" &&
          Number.isFinite(entry[1]) &&
          entry[1] >= 0,
      )
      .slice(-limit),
  );
}

/** A remote host's folder or chat is never written here and never restored:
 * this snapshot seeds the Local workspace route on boot. Older snapshots may
 * still hold one, so reads prune them too. */
function withoutRemoteDestinations<T extends Partial<PersistedUiState>>(state: T): T {
  const out: Record<string, unknown> = { ...state };
  for (const [key, value] of Object.entries(out)) {
    if (isRemoteDestinationValue(value)) out[key] = null;
    else if (value && typeof value === "object" && !Array.isArray(value))
      out[key] = Object.fromEntries(Object.entries(value).filter(
        ([entryKey, entryValue]) => !isRemoteDestinationValue(entryKey) && !isRemoteDestinationValue(entryValue),
      ));
  }
  return out as T;
}

function readLegacySettingString(key: string): string {
  try {
    const raw = localStorage.getItem(`zeros-${key}`);
    if (!raw) return "";
    try {
      const parsed = JSON.parse(raw) as unknown;
      return typeof parsed === "string" ? parsed : "";
    } catch {
      return raw;
    }
  } catch {
    return "";
  }
}

/** Attribute the former app-global repo view to the repo that owned the route
 * during upgrade. It cannot recover older per-repo choices, but it avoids
 * resetting the user's current destination while the new scoped map takes over. */
function readLegacyRepoView(): RepoPageView | null {
  const raw = readLegacySettingString("repo-page:view");
  if (
    raw === "scripts" ||
    raw === "run-actions" ||
    raw === "design" ||
    raw === "design-preferences"
  )
    return "environment";
  if (VALID_REPO_VIEWS.has(raw as RepoPageView)) return raw as RepoPageView;
  if (readLegacySettingString("repo-page:tab") !== "settings") return null;
  const section = readLegacySettingString("repo-page:section");
  if (section === "scripts" || section === "run-actions") return "environment";
  if (
    section === "environment" ||
    section === "git" ||
    section === "actions" ||
    section === "paths"
  ) {
    return section;
  }
  return "environment";
}

export function loadPersistedUiState(): Partial<PersistedUiState> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Partial<PersistedUiState> = {};
    if ("activePage" in parsed) {
      out.activePage = parsePage(parsed.activePage, "workspace");
    }
    if ("activeChatId" in parsed) {
      out.activeChatId = parseStringOrNull(parsed.activeChatId);
    }
    if ("workspaceListFilter" in parsed) {
      out.workspaceListFilter = parseWorkspaceListFilter(
        parsed.workspaceListFilter,
      );
    }
    if ("workspaceActivityByFolder" in parsed) {
      out.workspaceActivityByFolder = parseBoundedTimestampMap(
        parsed.workspaceActivityByFolder,
        MAX_WORKSPACE_ACTIVITY_ENTRIES,
      );
    }
    if ("createWorkspaceProjectId" in parsed) {
      out.createWorkspaceProjectId = parseStringOrNull(
        parsed.createWorkspaceProjectId,
      );
    }
    if ("lastHomePage" in parsed) {
      const page = parsePage(parsed.lastHomePage, "dashboard");
      out.lastHomePage =
        page === "workspace" || page === "create" ? "dashboard" : page;
    }
    if ("activeRepoId" in parsed) {
      out.activeRepoId = parseStringOrNull(parsed.activeRepoId);
    }
    // Pair invariant: the repo page is meaningless without a target repo — a
    // stale/corrupt blob that persisted "repo" with no id lands on the
    // Dashboard instead of a dead page.
    if (out.activePage === "repo" && !out.activeRepoId) {
      out.activePage = "dashboard";
    }
    if (
      !out.lastHomePage &&
      out.activePage &&
      out.activePage !== "workspace" &&
      out.activePage !== "create"
    ) {
      out.lastHomePage = out.activePage;
    }
    if (out.lastHomePage === "repo" && !out.activeRepoId) {
      out.lastHomePage = "dashboard";
    }
    if ("repoPageViewByProject" in parsed) {
      out.repoPageViewByProject = parseRepoViewMap(
        parsed.repoPageViewByProject,
        parsed.repoPageViewByModeByProject,
      );
    }
    if (
      (!out.repoPageViewByProject ||
        Object.keys(out.repoPageViewByProject).length === 0) &&
      out.activeRepoId
    ) {
      const legacyView = readLegacyRepoView();
      if (legacyView) {
        out.repoPageViewByProject = Object.fromEntries([
          [out.activeRepoId, legacyView],
        ]);
      }
    }
    if ("currentRepositoryByWorkspace" in parsed) {
      out.currentRepositoryByWorkspace = Object.fromEntries(Object.entries(parseBoundedStringMap(
        parsed.currentRepositoryByWorkspace,
        MAX_SCOPED_NAV_ENTRIES,
      )).filter(([, repository]) => /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/.test(repository)));
    }
    if ("newAgentFolder" in parsed) {
      out.newAgentFolder = parseStringOrNull(parsed.newAgentFolder);
    }
    if ("lastWorkspaceFolder" in parsed) {
      out.lastWorkspaceFolder = parseStringOrNull(parsed.lastWorkspaceFolder);
    }
    if ("lastWorkspaceByRepoRoot" in parsed) {
      out.lastWorkspaceByRepoRoot = parseBoundedStringMap(
        parsed.lastWorkspaceByRepoRoot,
        MAX_SCOPED_NAV_ENTRIES,
      );
    }
    if ("activeChatByFolder" in parsed) {
      out.activeChatByFolder = parseBoundedStringMap(
        parsed.activeChatByFolder,
        MAX_ACTIVE_CHAT_ENTRIES,
      );
    }
    return withoutRemoteDestinations(out);
  } catch {
    return {};
  }
}

function writeNow(snapshot: PersistedUiState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    /* quota / private mode */
  }
}

let pendingTimer: number | null = null;
let pendingSnapshot: PersistedUiState | null = null;

function flushPending(): void {
  if (pendingTimer !== null) {
    window.clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  if (pendingSnapshot !== null) {
    writeNow(pendingSnapshot);
    pendingSnapshot = null;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushPending);
}

export function schedulePersistUiState(state: WorkspaceState): void {
  // Renderer state is also imported by pure Node/Vitest consumers (terminal
  // store, reducers). Persistence is a browser concern; keep those imports
  // side-effect-free instead of requiring every test/runtime to fake Window.
  if (typeof window === "undefined") return;
  pendingSnapshot = withoutRemoteDestinations({
    activePage: state.activePage,
    workspaceListFilter: state.workspaceListFilter,
    workspaceActivityByFolder: state.workspaceActivityByFolder,
    createWorkspaceProjectId: state.createWorkspaceProjectId,
    activeChatId: state.activeChatId,
    lastHomePage: state.lastHomePage,
    activeRepoId: state.activeRepoId,
    repoPageViewByProject: state.repoPageViewByProject,
    currentRepositoryByWorkspace: state.currentRepositoryByWorkspace,
    newAgentFolder: state.newAgentFolder,
    lastWorkspaceFolder: state.lastWorkspaceFolder,
    lastWorkspaceByRepoRoot: state.lastWorkspaceByRepoRoot,
    activeChatByFolder: state.activeChatByFolder,
  });
  if (pendingTimer !== null) return;
  pendingTimer = window.setTimeout(() => {
    pendingTimer = null;
    if (pendingSnapshot) {
      writeNow(pendingSnapshot);
      pendingSnapshot = null;
    }
  }, DEBOUNCE_MS);
}

export function _resetPersistUiStateForTests(): void {
  if (pendingTimer !== null) {
    window.clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingSnapshot = null;
}
