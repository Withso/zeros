// ──────────────────────────────────────────────────────────
// Workspace tabs — the title bar's open destinations (pure model)
// ──────────────────────────────────────────────────────────
//
// A tab holds one destination the sidebar can open (a workspace, Home,
// Customize, Create or a repository page) or Settings, plus the layout it was
// left in. The strip follows the app instead of driving it: whatever the app
// shows lands in a tab: it replaces the active tab's destination, unless the
// user asked for a new tab. Settings, Customize, Create and workspaces all
// open in the tab on screen, even when another tab shows the same place
// (17 Dec: duplicate tabs are fine; jumping to another tab was not).

import type { SidebarDestination } from "./sidebar-navigation-history";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";

export type ShellTabDestination = SidebarDestination | { readonly kind: "settings" };

/** Per-tab layout. Sidebar width stays one global preference. */
export interface ShellTabLayout {
  readonly sidebarCollapsed: boolean;
  readonly workbenchCollapsed: boolean;
  /** The chat column's share of the island; null keeps the current one. */
  readonly conversationRatio: number | null;
}

export interface ShellTab {
  readonly id: string;
  readonly destination: ShellTabDestination;
  readonly layout: ShellTabLayout;
  /** On Settings: the page the tab showed before it, which a restart
   * restores (Settings itself is never restored). */
  readonly beforeSettings?: ShellTabDestination;
}

export interface ShellTabsState {
  readonly tabs: readonly ShellTab[];
  readonly activeId: string | null;
}

export const EMPTY_SHELL_TABS: ShellTabsState = { tabs: [], activeId: null };

export const DEFAULT_TAB_LAYOUT: ShellTabLayout = {
  sidebarCollapsed: false,
  workbenchCollapsed: false,
  conversationRatio: null,
};

/** The page a new tab opens on: Create, whose composer makes the workspace. */
export const NEW_TAB_DESTINATION: ShellTabDestination = { kind: "create", projectId: null };

export function sameTabDestination(a: ShellTabDestination, b: ShellTabDestination): boolean {
  switch (a.kind) {
    case "workspace":
      return b.kind === "workspace" && a.folder === b.folder;
    case "create":
      // Every Create page is one destination: the repository is its field.
      return b.kind === "create";
    case "repo":
      return b.kind === "repo" && a.projectId === b.projectId;
    default:
      return a.kind === b.kind;
  }
}

export function activeShellTab(state: ShellTabsState): ShellTab | null {
  return state.tabs.find((tab) => tab.id === state.activeId) ?? null;
}

/** New tabs open at the end of the strip (Shell-Confirms 6), so opening one
 * never renumbers ⌘1–⌘8. */
function insertTab(state: ShellTabsState, tab: ShellTab): ShellTab[] {
  return [...state.tabs, tab];
}

export interface FollowOptions {
  /** The user asked for this destination in a new tab. */
  readonly newTab?: boolean;
  /** Sync the strip to what the app shows after a boot or an organization
   * switch: a tab already showing it comes on screen instead of the active
   * tab changing. Ordinary navigation never jumps tabs. */
  readonly focusOpen?: boolean;
  /** The layout a new tab starts with (the current one). */
  readonly layout: ShellTabLayout;
  readonly makeId: () => string;
}

/** Fold the destination the app now shows into the tabs. */
export function followShellDestination(
  state: ShellTabsState,
  shown: ShellTabDestination,
  options: FollowOptions,
): ShellTabsState {
  const current = activeShellTab(state);
  if (options.newTab || !current) {
    const tab: ShellTab = { id: options.makeId(), destination: shown, layout: options.layout };
    return { tabs: insertTab(state, tab), activeId: tab.id };
  }
  if (options.focusOpen && !sameTabDestination(current.destination, shown)) {
    const open = state.tabs.find((tab) => sameTabDestination(tab.destination, shown));
    if (open) return replaceDestination({ ...state, activeId: open.id }, open.id, shown);
  }
  // Same place (Create adopting the repository it was opened for), or a new
  // place: either way the tab on screen takes it.
  return replaceDestination(state, current.id, shown);
}

function replaceDestination(state: ShellTabsState, id: string, destination: ShellTabDestination): ShellTabsState {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab && JSON.stringify(tab.destination) === JSON.stringify(destination)) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) => {
      if (tab.id !== id) return tab;
      if (destination.kind !== "settings") return { id: tab.id, destination, layout: tab.layout };
      const beforeSettings = tab.destination.kind === "settings" ? tab.beforeSettings : tab.destination;
      return { ...tab, destination, ...(beforeSettings ? { beforeSettings } : {}) };
    }),
  };
}

/** Point workspace tabs at their workspace's root folder. A chat can run in a
 * subdirectory; the tab is the workspace. Two tabs may show one workspace. */
export function normalizeWorkspaceTabs(
  state: ShellTabsState,
  rootOf: (folder: string) => string | null,
): ShellTabsState {
  let changed = false;
  const mapped = state.tabs.map((tab) => {
    if (tab.destination.kind !== "workspace") return tab;
    const root = rootOf(tab.destination.folder);
    if (!root || root === tab.destination.folder) return tab;
    changed = true;
    return { ...tab, destination: { kind: "workspace" as const, folder: root } };
  });
  return changed ? { ...state, tabs: mapped } : state;
}

export interface CloseResult {
  readonly state: ShellTabsState;
  /** The tab to show next when the closed one was on screen. */
  readonly show: ShellTab | null;
}

/** Close a tab. The neighbour to its right (else left) takes over; closing
 * the last one leaves a new tab page. */
export function closeShellTab(
  state: ShellTabsState,
  id: string,
  options: { layout: ShellTabLayout; makeId: () => string },
): CloseResult {
  const at = state.tabs.findIndex((tab) => tab.id === id);
  if (at < 0) return { state, show: null };
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  if (state.activeId !== id) return { state: { ...state, tabs }, show: null };
  if (tabs.length === 0) {
    const tab: ShellTab = { id: options.makeId(), destination: NEW_TAB_DESTINATION, layout: options.layout };
    return { state: { tabs: [tab], activeId: tab.id }, show: tab };
  }
  const show = tabs[Math.min(at, tabs.length - 1)];
  return { state: { tabs, activeId: show.id }, show };
}

/** Close every tab showing a workspace folder. Returns the removed tabs with
 * their positions, so an Undo can put them back. */
export function closeWorkspaceTabs(
  state: ShellTabsState,
  folder: string,
): { state: ShellTabsState; removed: { tab: ShellTab; index: number }[] } {
  const removed = state.tabs.flatMap((tab, index) =>
    tab.destination.kind === "workspace" && tab.destination.folder === folder ? [{ tab, index }] : []);
  // A tab on Settings forgets the archived workspace as its way back.
  const returnsHere = (tab: ShellTab) =>
    tab.beforeSettings?.kind === "workspace" && tab.beforeSettings.folder === folder;
  if (removed.length === 0 && !state.tabs.some(returnsHere)) return { state, removed };
  const tabs = state.tabs
    .filter((tab) => !removed.some((entry) => entry.tab.id === tab.id))
    .map((tab) => {
      if (!returnsHere(tab)) return tab;
      const { beforeSettings: _archived, ...rest } = tab;
      return rest;
    });
  const activeRemoved = removed.some((entry) => entry.tab.id === state.activeId);
  const fallback = activeRemoved ? tabs[Math.min(removed[0].index, tabs.length - 1)] ?? null : null;
  return {
    state: { tabs, activeId: activeRemoved ? fallback?.id ?? null : state.activeId },
    removed,
  };
}

/** Put tabs back where they were (Undo). */
export function restoreShellTabs(
  state: ShellTabsState,
  removed: readonly { tab: ShellTab; index: number }[],
): ShellTabsState {
  const tabs = [...state.tabs];
  for (const { tab, index } of removed) {
    if (tabs.some((candidate) => candidate.id === tab.id)) continue;
    tabs.splice(Math.min(index, tabs.length), 0, tab);
  }
  return { ...state, tabs };
}

export function moveShellTab(state: ShellTabsState, id: string, toIndex: number): ShellTabsState {
  const from = state.tabs.findIndex((tab) => tab.id === id);
  if (from < 0) return state;
  const target = Math.max(0, Math.min(state.tabs.length - 1, toIndex));
  if (target === from) return state;
  const tabs = [...state.tabs];
  const [tab] = tabs.splice(from, 1);
  tabs.splice(target, 0, tab);
  return { ...state, tabs };
}

export function recordShellTabLayout(state: ShellTabsState, patch: Partial<ShellTabLayout>): ShellTabsState {
  const active = activeShellTab(state);
  if (!active) return state;
  const layout = { ...active.layout, ...patch };
  if (
    layout.sidebarCollapsed === active.layout.sidebarCollapsed &&
    layout.workbenchCollapsed === active.layout.workbenchCollapsed &&
    layout.conversationRatio === active.layout.conversationRatio
  ) {
    return state;
  }
  return { ...state, tabs: state.tabs.map((tab) => (tab.id === active.id ? { ...tab, layout } : tab)) };
}

/** ⌘1–⌘8 go to that tab; ⌘9 always goes to the last one. */
export function shellTabForNumber(tabs: readonly ShellTab[], digit: number): ShellTab | null {
  if (digit === 9) return tabs[tabs.length - 1] ?? null;
  return tabs[digit - 1] ?? null;
}

export function adjacentShellTab(state: ShellTabsState, direction: -1 | 1): ShellTab | null {
  if (state.tabs.length < 2) return null;
  const at = state.tabs.findIndex((tab) => tab.id === state.activeId);
  const next = ((at < 0 ? 0 : at) + direction + state.tabs.length) % state.tabs.length;
  return state.tabs[next];
}

// --- PERSISTENCE ---

function validDestination(value: unknown): ShellTabDestination | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  switch (record.kind) {
    case "dashboard":
    case "customize":
    case "bots":
    case "settings":
      return { kind: record.kind };
    case "create":
      return { kind: "create", projectId: typeof record.projectId === "string" ? record.projectId : null };
    case "repo":
      return typeof record.projectId === "string" ? { kind: "repo", projectId: record.projectId } : null;
    case "workspace":
      // A remote host's workspace is never reopened from saved tabs as Local.
      return typeof record.folder === "string" && record.folder && !isRemoteDestinationValue(record.folder)
        ? { kind: "workspace", folder: record.folder } : null;
    default:
      return null;
  }
}

function validLayout(value: unknown): ShellTabLayout {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const ratio = record.conversationRatio;
  return {
    sidebarCollapsed: record.sidebarCollapsed === true,
    workbenchCollapsed: record.workbenchCollapsed === true,
    conversationRatio: typeof ratio === "number" && ratio > 0 && ratio < 1 ? ratio : null,
  };
}

/** Saved tabs, validated. Settings is never restored: a tab left on it comes
 * back on the page it showed before. */
export function parseShellTabs(raw: string | null): ShellTabsState {
  if (!raw) return EMPTY_SHELL_TABS;
  try {
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeId?: unknown };
    const tabs: ShellTab[] = [];
    for (const entry of Array.isArray(parsed.tabs) ? parsed.tabs : []) {
      const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
      const destination = validDestination(record.destination);
      if (!destination || destination.kind === "settings" || typeof record.id !== "string") continue;
      if (tabs.some((tab) => tab.id === record.id)) continue;
      tabs.push({ id: record.id, destination, layout: validLayout(record.layout) });
    }
    const activeId = tabs.some((tab) => tab.id === parsed.activeId) ? parsed.activeId as string : tabs[0]?.id ?? null;
    return { tabs, activeId };
  } catch {
    return EMPTY_SHELL_TABS;
  }
}

export function serializeShellTabs(state: ShellTabsState): string {
  const tabs = state.tabs.flatMap((tab) => {
    const destination = tab.destination.kind === "settings" ? tab.beforeSettings : tab.destination;
    if (!destination || (destination.kind === "workspace" && isRemoteDestinationValue(destination.folder))) return [];
    return [{ id: tab.id, destination, layout: tab.layout }];
  });
  const activeId = tabs.some((tab) => tab.id === state.activeId) ? state.activeId : tabs[tabs.length - 1]?.id ?? null;
  return JSON.stringify({ tabs, activeId });
}
