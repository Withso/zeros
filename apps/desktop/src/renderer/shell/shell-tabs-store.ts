// ──────────────────────────────────────────────────────────
// Workspace tabs — session store, persistence and navigation
// ──────────────────────────────────────────────────────────
//
// The model (shell-tabs-model.ts) is pure; this module observes the workspace
// store, keeps one tab list per organization in localStorage, and opens a
// tab's destination with the same actions the sidebar uses. Each tab keeps
// its own layout (sidebar and side column shown or hidden, the chat column's
// share), recorded while it is active and restored when it is shown again.

import { useSyncExternalStore } from "react";

import { getActiveTeamId, subscribeActiveTeam } from "../features/team/active-team";
import type { Workspace } from "../platform/git";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { isRemoteDestinationValue } from "../state/remote-destination";
import { remoteProjectForFolder } from "../state/remote-workspace-catalog";
import { findWorkspaceForFolder } from "../state/workspace-resolution";
import { useWorkspaceStore, type WorkspaceState } from "../state/store";
import { onConversationRatioCommit, requestConversationRatio } from "./conversation/pane-sizing";
import {
  activeShellTab,
  adjacentShellTab,
  closeShellTab,
  closeWorkspaceTabs,
  EMPTY_SHELL_TABS,
  followShellDestination,
  moveShellTab,
  NEW_TAB_DESTINATION,
  normalizeWorkspaceTabs,
  parseShellTabs,
  recordShellTabLayout,
  restoreShellTabs,
  sameTabDestination,
  serializeShellTabs,
  shellTabForNumber,
  type ShellTab,
  type ShellTabDestination,
  type ShellTabLayout,
  type ShellTabsState,
} from "./shell-tabs-model";
import { setSidebarCollapsed, sidebarCollapsed, subscribeSidebarCollapsed } from "./sidebar-collapsed";
import {
  openSidebarHistoryRoute,
  resolveSidebarDestination,
  sidebarDestinationFor,
  stepSidebarHistory,
  type SidebarDestination,
  type SidebarHistoryNavigator,
  type SidebarHistoryRoute,
  type SidebarHistoryScope,
} from "./sidebar-navigation-history";
import { openCreateSection } from "./dispatcher/create-section";
import { registerShellTabsActions, type ReopenTabs } from "./shell-tabs-actions";
import type { WorkspaceNavigationTarget } from "./prefetch-workspace-surface";
import { SHELL_TABS_STORAGE_PREFIX } from "./shell-tabs-storage";
import { requestWorkbenchLayout } from "./workbench/workbench-visibility-controller";

const NO_WORKSPACES: readonly Workspace[] = [];

let organizationKey = getActiveTeamId() ?? "personal";
let state: ShellTabsState = load(organizationKey);
const listeners = new Set<() => void>();
let navigator: SidebarHistoryNavigator | null = null;
/** Every destination a tab may hold: the organization's whole workspace list,
 * not the rows the sidebar's filters leave. */
let scope: SidebarHistoryScope | null = null;
/** Archived workspaces and those whose folder is missing. Their tabs still
 * open, as history; going back never lands on one. */
let historyWorkspaces: readonly Workspace[] = NO_WORKSPACES;
let liveWorkspaces: readonly Workspace[] = NO_WORKSPACES;
/** Both, live first: a live workspace wins a folder an archived one had. */
let listedWorkspaces: readonly Workspace[] = NO_WORKSPACES;
/** The live list has loaded: only then may a missing repository close its tab. */
let listsSettled = false;
/** So has the history list, which a missing workspace needs too. */
let historySettled = false;
/** A tab shown before the list loaded, opened once it has. */
let pendingOpenId: string | null = null;
const scopeListeners = new Set<() => void>();
let pendingNewTab = false;
/** The next page the app shows follows a boot or an organization switch. */
let syncNextDestination = false;
let workbenchCollapsed = false;
let conversationRatio: number | null = null;

function load(key: string): ShellTabsState {
  try {
    return parseShellTabs(localStorage.getItem(SHELL_TABS_STORAGE_PREFIX + key));
  } catch {
    return EMPTY_SHELL_TABS;
  }
}

/** Strips left with another computer's workspaces open. Those are never
 * saved, so an organization switch keeps the strip here and drops the tabs
 * the window no longer holds. */
const left = new Map<string, ShellTabsState>();
const remoteFolder = ({ destination }: ShellTab): string | null =>
  destination.kind === "workspace" && isRemoteDestinationValue(destination.folder) ? destination.folder : null;

function returnTo(key: string): ShellTabsState {
  const kept = left.get(key);
  if (!kept) return load(key);
  const tabs = kept.tabs.filter((tab) => {
    const folder = remoteFolder(tab);
    return !folder || !!remoteProjectForFolder(folder);
  });
  return { tabs, activeId: tabs.some((tab) => tab.id === kept.activeId) ? kept.activeId : tabs.at(-1)?.id ?? null };
}

function save(key = organizationKey, strip = state): void {
  try {
    localStorage.setItem(SHELL_TABS_STORAGE_PREFIX + key, serializeShellTabs(strip));
  } catch {
    /* persistence is best-effort */
  }
}

function makeId(): string {
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function liveLayout(): ShellTabLayout {
  return { sidebarCollapsed: sidebarCollapsed(), workbenchCollapsed, conversationRatio };
}

/** The workspace tab most recently on screen, and what it showed, for the
 * rail's Workspaces. A tab can move on to Customize or Settings since. */
let lastWorkspaceTabId: string | null = null;
let lastWorkspaceDestination: ShellTabDestination | null = null;
/** The tab whose page the workspace store captured as Settings' return
 * origin. Showing a tab that already sits on Settings captures the previous
 * tab's page instead, so that tab is not the owner. */
let settingsReturnTabId: string | null = null;
let observedPage: WorkspaceState["activePage"] | null = null;
let showingTabId: string | null = null;

function holdsWorkspaces(tab: ShellTab): boolean {
  const kind = tab.destination.kind;
  return kind === "workspace" || kind === "create" || kind === "repo";
}

function publish(next: ShellTabsState): void {
  // Noted even when nothing changed: a restored tab that already shows the
  // page on screen is still the workspace the rail's Workspaces returns to.
  const shown = activeShellTab(next);
  if (shown && holdsWorkspaces(shown)) {
    lastWorkspaceTabId = shown.id;
    lastWorkspaceDestination = shown.destination;
  }
  if (next === state) return;
  state = next;
  save();
  for (const listener of [...listeners]) listener();
}

/** Restore a tab's layout when it comes on screen. */
function applyLayout(tab: ShellTab | null): void {
  if (!tab) return;
  setSidebarCollapsed(tab.layout.sidebarCollapsed, { instant: true });
  if (tab.layout.workbenchCollapsed !== workbenchCollapsed) requestWorkbenchLayout(tab.layout.workbenchCollapsed);
  if (tab.layout.conversationRatio !== null && tab.layout.conversationRatio !== conversationRatio) {
    requestConversationRatio(tab.layout.conversationRatio);
  }
}

/** Each organization keeps its own strip. Switch before folding a route the
 * new organization's sidebar opened. */
function followOrganization(): void {
  const next = getActiveTeamId() ?? "personal";
  if (next === organizationKey) return;
  // The switch's own restore follows at once; if it changes nothing the
  // store never reports it, so the sync ends with this task either way and
  // the next ordinary navigation replaces the tab on screen.
  syncNextDestination = true;
  setTimeout(() => {
    syncNextDestination = false;
  }, 0);
  lastWorkspaceTabId = null;
  lastWorkspaceDestination = null;
  if (state.tabs.some(remoteFolder)) left.set(organizationKey, state);
  else left.delete(organizationKey);
  organizationKey = next;
  state = returnTo(next);
  settingsReturnTabId = null;
  pendingOpenId = null;
  for (const listener of [...listeners]) listener();
  applyLayout(activeShellTab(state));
}

/** The workspace a folder belongs to; a chat can run in a subdirectory. */
function workspaceRootOf(folder: string): string | null {
  return findWorkspaceForFolder(folder, listedWorkspaces)?.path ?? null;
}

function shownDestination(store: WorkspaceState): ShellTabDestination | null {
  const shown = store.activePage === "settings" ? { kind: "settings" as const } : sidebarDestinationFor(store);
  if (shown?.kind !== "workspace") return shown;
  return { kind: "workspace", folder: workspaceRootOf(shown.folder) ?? shown.folder };
}

function observe(store: WorkspaceState): void {
  followOrganization();
  const enteringSettings = store.activePage === "settings" && observedPage !== "settings";
  observedPage = store.activePage;
  const shown = shownDestination(store);
  if (!shown) return;
  const sync = syncNextDestination;
  syncNextDestination = false;
  const previous = state;
  const newTab = pendingNewTab;
  pendingNewTab = false;
  pendingOpenId = null;
  // Everything opens in the tab on screen. Only a boot or an organization
  // switch brings a tab that already shows the page forward.
  publish(followShellDestination(state, shown, { newTab, focusOpen: sync, layout: liveLayout(), makeId }));
  if (enteringSettings) {
    settingsReturnTabId = store.settingsReturn && showingTabId === null ? state.activeId : null;
  }
  if (state.activeId !== previous.activeId && previous.tabs.some((tab) => tab.id === state.activeId)) {
    applyLayout(activeShellTab(state));
  }
}

let stopObserving: (() => void) | null = null;

/** Start following the app once the sidebar connects, so a module that only
 * imports an action (archive) subscribes to nothing. */
function startObserving(): void {
  if (stopObserving) return;
  syncNextDestination = true;
  observe(useWorkspaceStore.getState());
  const stops = [
    useWorkspaceStore.subscribe((next, prev) => {
      if (
        next.activePage === prev.activePage &&
        next.activeRepoId === prev.activeRepoId &&
        next.createWorkspaceProjectId === prev.createWorkspaceProjectId &&
        next.activeChatId === prev.activeChatId &&
        next.newAgentFolder === prev.newAgentFolder &&
        next.lastWorkspaceFolder === prev.lastWorkspaceFolder
      ) {
        return;
      }
      observe(next);
    }),
    subscribeActiveTeam(followOrganization),
    subscribeSidebarCollapsed(() => publish(recordShellTabLayout(state, { sidebarCollapsed: sidebarCollapsed() }))),
    onConversationRatioCommit((ratio) => {
      conversationRatio = ratio;
      publish(recordShellTabLayout(state, { conversationRatio: ratio }));
    }),
  ];
  registerShellTabsActions({ closeTabsForWorkspace, showTabNumber, goBack, openWorkspace, keepSettings, leaveSettings });
  stopObserving = () => {
    registerShellTabsActions(null);
    for (const stop of stops) stop();
    stopObserving = null;
  };
}
if (import.meta.hot) import.meta.hot.dispose(() => stopObserving?.());

// --- CONNECTIONS ---

/** The sidebar publishes every destination a tab may hold, whether its
 * workspace list has loaded, and how it opens a destination. */
export function connectShellTabs(next: {
  scope: SidebarHistoryScope;
  workspaces: readonly Workspace[];
  history?: { readonly workspaces: readonly Workspace[]; readonly loading: boolean };
  loading: boolean;
  navigator: SidebarHistoryNavigator;
}): void {
  navigator = next.navigator;
  startObserving();
  const settled = !next.loading;
  const history = next.history?.workspaces ?? NO_WORKSPACES;
  const historyLoaded = !next.history?.loading;
  if (
    scope === next.scope && liveWorkspaces === next.workspaces && listsSettled === settled &&
    historyWorkspaces === history && historySettled === historyLoaded
  ) return;
  scope = next.scope;
  if (liveWorkspaces !== next.workspaces || historyWorkspaces !== history) {
    listedWorkspaces = history.length ? [...next.workspaces, ...history] : next.workspaces;
  }
  liveWorkspaces = next.workspaces;
  historyWorkspaces = history;
  listsSettled = settled;
  historySettled = historyLoaded;
  publish(normalizeWorkspaceTabs(state, workspaceRootOf));
  for (const listener of [...scopeListeners]) listener();
  const waiting = pendingOpenId ? activeShellTab(state) : null;
  if (waiting?.id === pendingOpenId) {
    const result = open(waiting.destination);
    if (result !== "waiting") pendingOpenId = null;
    if (result === "missing") closeShellTabById(waiting.id);
  }
}

function subscribeScope(listener: () => void): () => void {
  scopeListeners.add(listener);
  return () => scopeListeners.delete(listener);
}

function readListedWorkspaces(): readonly Workspace[] {
  return listedWorkspaces;
}

/** The organization's workspaces, archived ones too, for tab titles and marks. */
export function useShellTabsWorkspaces(): readonly Workspace[] {
  return useSyncExternalStore(subscribeScope, readListedWorkspaces, readListedWorkspaces);
}

/** The shell router reports the side column as it holds it. */
export function recordShellTabWorkbench(collapsed: boolean): void {
  workbenchCollapsed = collapsed;
  publish(recordShellTabLayout(state, { workbenchCollapsed: collapsed }));
}

// --- ACTIONS ---

type OpenResult = "opened" | "waiting" | "missing";

function resolveTab(destination: SidebarDestination): SidebarHistoryRoute | null {
  if (!scope) return null;
  if (destination.kind === "workspace") {
    const workspace = findWorkspaceForFolder(destination.folder, historyWorkspaces);
    // The longest root owns the folder, whichever list holds it.
    if (workspace && findWorkspaceForFolder(destination.folder, listedWorkspaces) === workspace) return { kind: "workspace", workspace };
  }
  return resolveSidebarDestination(destination, scope);
}

function open(destination: ShellTabDestination): OpenResult {
  if (!navigator) return "waiting";
  if (destination.kind === "settings") {
    navigator.dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
    return "opened";
  }
  const route = resolveTab(destination);
  if (route) {
    openSidebarHistoryRoute(route, navigator);
    return "opened";
  }
  // Only loaded lists prove a workspace is gone. A cloud row can also be
  // missing while offline; archiving is what closes its tab.
  if (!listsSettled || (destination.kind === "workspace" && (!historySettled || isCloudWorkspace(destination.folder)))) return "waiting";
  return "missing";
}

/** Show a tab: its layout first, then its destination. A tab whose
 * repository or workspace is gone closes instead. */
export function showShellTab(id: string): void {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (!tab) return;
  publish({ ...state, activeId: id });
  applyLayout(tab);
  showingTabId = id;
  let result: OpenResult;
  try {
    result = open(tab.destination);
  } finally {
    showingTabId = null;
  }
  pendingOpenId = result === "waiting" ? id : null;
  if (result === "missing") closeShellTabById(id);
}

export function closeShellTabById(id: string): void {
  let closing: string | null = id;
  // A neighbour whose workspace is gone too closes in turn; each pass removes
  // a tab, and the last leaves a new tab page, which always opens.
  while (closing) {
    const result = closeShellTab(state, closing, { layout: liveLayout(), makeId });
    publish(result.state);
    closing = null;
    if (!result.show) return;
    applyLayout(result.show);
    if (result.show.destination === NEW_TAB_DESTINATION) openCreateSection();
    const opened = open(result.show.destination);
    pendingOpenId = opened === "waiting" ? result.show.id : null;
    if (opened === "missing" && result.show.destination !== NEW_TAB_DESTINATION) closing = result.show.id;
  }
}

export function closeActiveShellTab(): void {
  if (state.activeId) closeShellTabById(state.activeId);
}

/** + and ⌘N: a new tab on the Create page, in the current layout. */
export function openNewShellTab(projectId: string | null = null): void {
  if (!navigator) return;
  openCreateSection();
  pendingNewTab = true;
  navigator.dispatch({ type: "OPEN_CREATE_PAGE", projectId });
  // Already on Create: the store published nothing to follow.
  if (pendingNewTab) {
    pendingNewTab = false;
    publish(followShellDestination(state, { kind: "create", projectId }, { newTab: true, layout: liveLayout(), makeId }));
  }
}

function goBack(): boolean {
  if (!navigator || !scope) return false;
  return stepSidebarHistory(-1, scope, navigator);
}

/** ⌘-click or "Open in new tab": always a new tab, even for a workspace
 * another tab shows (17 Dec). */
export function openWorkspaceInNewShellTab(folder: string): void {
  if (!navigator || !scope) return;
  const route = resolveTab({ kind: "workspace", folder });
  if (!route) return;
  pendingNewTab = true;
  openSidebarHistoryRoute(route, navigator);
  // The workspace was already on screen: the store published nothing.
  if (pendingNewTab) {
    pendingNewTab = false;
    const root = workspaceRootOf(folder) ?? folder;
    publish(followShellDestination(state, { kind: "workspace", folder: root }, { newTab: true, layout: liveLayout(), makeId }));
  }
}

/** The rail's Workspaces from a page without the sidebar: back to the
 * workspace tab last on screen. If that tab has moved on (to Customize or
 * Settings), its workspace opens in the tab on screen; else the last
 * workspace tab in the strip, else Create in this tab. */
export function showLastWorkspaceTab(): void {
  const last = state.tabs.find((candidate) => candidate.id === lastWorkspaceTabId && holdsWorkspaces(candidate));
  if (last) {
    if (last.id !== state.activeId) showShellTab(last.id);
    return;
  }
  if (lastWorkspaceDestination && open(lastWorkspaceDestination) === "opened") return;
  const tab = [...state.tabs].reverse().find(holdsWorkspaces);
  if (tab) {
    if (tab.id !== state.activeId) showShellTab(tab.id);
    return;
  }
  openCreateSection();
  navigator?.dispatch({ type: "OPEN_CREATE_PAGE", projectId: null });
}

function showTabNumber(digit: number): boolean {
  const tab = shellTabForNumber(state.tabs, digit);
  if (!tab) return false;
  if (tab.id !== state.activeId) showShellTab(tab.id);
  return true;
}

export function showAdjacentShellTab(direction: -1 | 1): boolean {
  const tab = adjacentShellTab(state, direction);
  if (!tab) return false;
  showShellTab(tab.id);
  return true;
}

export function moveShellTabTo(id: string, index: number): void {
  publish(moveShellTab(state, id, index));
}

/** Archiving a workspace closes its tabs. Returns an undo that puts them back
 * into the strip they came from. */
function closeTabsForWorkspace(folder: string): ReopenTabs | null {
  const key = organizationKey;
  const root = workspaceRootOf(folder) ?? folder;
  // The rail's Workspaces doesn't return to what was just archived.
  if (lastWorkspaceDestination?.kind === "workspace" && lastWorkspaceDestination.folder === root) lastWorkspaceDestination = null;
  const result = closeWorkspaceTabs(state, root);
  if (result.removed.length === 0) return null;
  const front = result.removed.find((entry) => entry.tab.id === state.activeId)?.tab ?? null;
  publish(result.state);
  // The tab the app opens in an emptied strip only stands in for the closed one.
  let standIn: ShellTab | undefined;
  if (state.tabs.length === 0) {
    const stop = subscribe(() => {
      stop();
      standIn = state.tabs[0];
    });
  }
  if (front) {
    const next = activeShellTab(state);
    if (next) {
      applyLayout(next);
      open(next.destination);
    }
  }
  return (show) => {
    if (key !== organizationKey) {
      const strip = restoreShellTabs(returnTo(key), result.removed);
      if (left.has(key)) left.set(key, strip);
      save(key, strip);
      // Opened here, it would take the place of a tab of the organization on screen.
      return;
    }
    if (show && front) {
      const [only] = state.tabs;
      const stoodIn = state.tabs.length === 1 && only.id === standIn?.id && sameTabDestination(only.destination, standIn.destination);
      publish({ ...restoreShellTabs(stoodIn ? EMPTY_SHELL_TABS : state, result.removed), activeId: front.id });
      applyLayout(front);
    } else {
      publish(restoreShellTabs(state, result.removed));
    }
    if (show) openWorkspace(show);
  };
}

// Only the switcher inside Settings keeps the current page. The rail
// restores the destination itself, even when it starts on Settings.
function keepSettings(): void {
  const store = useWorkspaceStore.getState();
  if (syncNextDestination && store.activePage === "settings") observe(store);
}

function leaveSettings(): boolean {
  const tab = activeShellTab(state);
  if (!navigator || tab?.destination.kind !== "settings" || tab.id === settingsReturnTabId) return false;
  if (tab.beforeSettings && open(tab.beforeSettings) === "opened") return true;
  navigator.dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
  return true;
}

function openWorkspace(workspace: WorkspaceNavigationTarget): boolean {
  if (!navigator) return false;
  navigator.openWorkspace(workspace);
  return true;
}

// --- READS ---

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getShellTabs(): ShellTabsState {
  return state;
}

export function useShellTabs(): ShellTabsState {
  return useSyncExternalStore(subscribe, getShellTabs, getShellTabs);
}

export function shellTabShows(tab: ShellTab, destination: ShellTabDestination): boolean {
  return sameTabDestination(tab.destination, destination);
}

/** Test-only: start over for another organization or a fresh window. */
export function resetShellTabsForTests(): void {
  lastWorkspaceTabId = null;
  lastWorkspaceDestination = null;
  settingsReturnTabId = null;
  observedPage = null;
  showingTabId = null;
  syncNextDestination = false;
  stopObserving?.();
  organizationKey = getActiveTeamId() ?? "personal";
  state = load(organizationKey);
  navigator = null;
  scope = null;
  liveWorkspaces = historyWorkspaces = listedWorkspaces = NO_WORKSPACES;
  listsSettled = false;
  historySettled = false;
  pendingOpenId = null;
  pendingNewTab = false;
  workbenchCollapsed = false;
  conversationRatio = null;
}
