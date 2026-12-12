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
  type SidebarHistoryNavigator,
  type SidebarHistoryScope,
} from "./sidebar-navigation-history";
import { registerShellTabsActions } from "./shell-tabs-actions";
import { SHELL_TABS_STORAGE_PREFIX } from "./shell-tabs-storage";
import { requestWorkbenchLayout } from "./workbench/workbench-visibility-controller";


let organizationKey = getActiveTeamId() ?? "personal";
let state: ShellTabsState = load(organizationKey);
const listeners = new Set<() => void>();
let navigator: SidebarHistoryNavigator | null = null;
let scope: SidebarHistoryScope | null = null;
let listedWorkspaces: readonly Workspace[] = [];
const scopeListeners = new Set<() => void>();
let pendingNewTab = false;
let workbenchCollapsed = false;
let conversationRatio: number | null = null;

function load(key: string): ShellTabsState {
  try {
    return parseShellTabs(localStorage.getItem(SHELL_TABS_STORAGE_PREFIX + key));
  } catch {
    return EMPTY_SHELL_TABS;
  }
}

function save(): void {
  try {
    localStorage.setItem(SHELL_TABS_STORAGE_PREFIX + organizationKey, serializeShellTabs(state));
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

function publish(next: ShellTabsState): void {
  if (next === state) return;
  state = next;
  save();
  for (const listener of [...listeners]) listener();
}

/** Restore a tab's layout when it comes on screen. */
function applyLayout(tab: ShellTab | null): void {
  if (!tab) return;
  setSidebarCollapsed(tab.layout.sidebarCollapsed);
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
  organizationKey = next;
  state = load(next);
  for (const listener of [...listeners]) listener();
}

function shownDestination(store: WorkspaceState): ShellTabDestination | null {
  return store.activePage === "settings" ? { kind: "settings" } : sidebarDestinationFor(store);
}

function observe(store: WorkspaceState): void {
  followOrganization();
  const shown = shownDestination(store);
  if (!shown) return;
  const before = state.activeId;
  const newTab = pendingNewTab;
  pendingNewTab = false;
  publish(followShellDestination(state, shown, { newTab, layout: liveLayout(), makeId }));
  // Focusing an already open tab (or returning from Settings) brings back its
  // layout; a replaced or brand-new tab keeps the one on screen.
  if (!newTab && state.activeId !== before) applyLayout(activeShellTab(state));
}

let stopObserving: (() => void) | null = null;

/** Start following the app once the sidebar connects, so a module that only
 * imports an action (archive) subscribes to nothing. */
function startObserving(): void {
  if (stopObserving) return;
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
  registerShellTabsActions({ closeTabsForWorkspace, showTabNumber });
  stopObserving = () => {
    registerShellTabsActions(null);
    for (const stop of stops) stop();
    stopObserving = null;
  };
}
if (import.meta.hot) import.meta.hot.dispose(() => stopObserving?.());

// --- CONNECTIONS ---

/** The sidebar publishes what it lists and how it opens a destination. */
export function connectShellTabs(next: {
  scope: SidebarHistoryScope;
  workspaces: readonly Workspace[];
  navigator: SidebarHistoryNavigator;
}): void {
  navigator = next.navigator;
  startObserving();
  if (scope === next.scope && listedWorkspaces === next.workspaces) return;
  scope = next.scope;
  listedWorkspaces = next.workspaces;
  for (const listener of [...scopeListeners]) listener();
}

function subscribeScope(listener: () => void): () => void {
  scopeListeners.add(listener);
  return () => scopeListeners.delete(listener);
}

function readListedWorkspaces(): readonly Workspace[] {
  return listedWorkspaces;
}

/** The workspace rows the sidebar lists, for tab titles and marks. */
export function useShellTabsWorkspaces(): readonly Workspace[] {
  return useSyncExternalStore(subscribeScope, readListedWorkspaces, readListedWorkspaces);
}

/** The shell router reports the side column as it holds it. */
export function recordShellTabWorkbench(collapsed: boolean): void {
  workbenchCollapsed = collapsed;
  publish(recordShellTabLayout(state, { workbenchCollapsed: collapsed }));
}

// --- ACTIONS ---

function open(destination: ShellTabDestination): boolean {
  if (!navigator) return false;
  if (destination.kind === "settings") {
    navigator.dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
    return true;
  }
  const route = scope ? resolveSidebarDestination(destination, scope) : null;
  if (!route) return false;
  openSidebarHistoryRoute(route, navigator);
  return true;
}

/** Show a tab: its layout first, then its destination. A tab whose
 * repository or workspace is gone closes instead. */
export function showShellTab(id: string): void {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (!tab) return;
  publish({ ...state, activeId: id });
  applyLayout(tab);
  if (!open(tab.destination)) closeShellTabById(id);
}

export function closeShellTabById(id: string): void {
  const result = closeShellTab(state, id, { layout: liveLayout(), makeId });
  publish(result.state);
  if (!result.show) return;
  applyLayout(result.show);
  if (!open(result.show.destination) && result.show.destination !== NEW_TAB_DESTINATION) {
    closeShellTabById(result.show.id);
  }
}

export function closeActiveShellTab(): void {
  if (state.activeId) closeShellTabById(state.activeId);
}

/** + and ⌘N: a new tab on the Create page, in the current layout. */
export function openNewShellTab(projectId: string | null = null): void {
  if (!navigator) return;
  pendingNewTab = true;
  navigator.dispatch({ type: "OPEN_CREATE_PAGE", projectId });
  // Already on Create: the store published nothing to follow.
  if (pendingNewTab) {
    pendingNewTab = false;
    publish(followShellDestination(state, { kind: "create", projectId }, { newTab: true, layout: liveLayout(), makeId }));
  }
}

/** Is this workspace open in a tab other than the one on screen? */
export function shellTabForFolder(folder: string): ShellTab | null {
  return state.tabs.find((tab) => tab.destination.kind === "workspace" && tab.destination.folder === folder) ?? null;
}

/** ⌘-click or "Open in new tab"; a workspace already open goes to its tab. */
export function openWorkspaceInNewShellTab(folder: string): void {
  const existing = shellTabForFolder(folder);
  if (existing) {
    if (existing.id !== state.activeId) showShellTab(existing.id);
    return;
  }
  if (!navigator || !scope) return;
  const route = resolveSidebarDestination({ kind: "workspace", folder }, scope);
  if (!route) return;
  pendingNewTab = true;
  openSidebarHistoryRoute(route, navigator);
  pendingNewTab = false;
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
 * (it does not reopen them on screen). */
function closeTabsForWorkspace(folder: string): (() => void) | null {
  const result = closeWorkspaceTabs(state, folder);
  if (result.removed.length === 0) return null;
  const wasActive = result.removed.some((entry) => entry.tab.id === state.activeId);
  publish(result.state);
  if (wasActive) {
    const next = activeShellTab(state);
    if (next) {
      applyLayout(next);
      open(next.destination);
    }
  }
  return () => publish(restoreShellTabs(state, result.removed));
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
  stopObserving?.();
  organizationKey = getActiveTeamId() ?? "personal";
  state = load(organizationKey);
  navigator = null;
  scope = null;
  listedWorkspaces = [];
  pendingNewTab = false;
  workbenchCollapsed = false;
  conversationRatio = null;
}
