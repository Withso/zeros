// ──────────────────────────────────────────────────────────
// Workspace tabs — the title bar's open destinations (pure model)
// ──────────────────────────────────────────────────────────
//
// A tab holds one destination the sidebar can open (a workspace, Home,
// Customize, Create or a repository page) or Settings, plus the layout it was
// left in. The strip follows the app instead of driving it: whatever the app
// shows lands in a tab. A destination already open in another tab focuses
// that tab; anything else replaces the active tab, unless the user asked for
// a new one. Settings always gets its own tab and closes when it is left.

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
}

export interface ShellTabsState {
  readonly tabs: readonly ShellTab[];
  readonly activeId: string | null;
  /** The tab Settings was opened from, which Settings returns to. */
  readonly settingsReturnId: string | null;
}

export const EMPTY_SHELL_TABS: ShellTabsState = { tabs: [], activeId: null, settingsReturnId: null };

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

function insertAfterActive(state: ShellTabsState, tab: ShellTab): ShellTab[] {
  const at = state.tabs.findIndex((candidate) => candidate.id === state.activeId);
  const tabs = [...state.tabs];
  tabs.splice(at < 0 ? tabs.length : at + 1, 0, tab);
  return tabs;
}

export interface FollowOptions {
  /** The user asked for this destination in a new tab. */
  readonly newTab?: boolean;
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
  const active = activeShellTab(state);
  if (shown.kind === "settings") {
    if (active?.destination.kind === "settings") return state;
    const existing = state.tabs.find((tab) => tab.destination.kind === "settings");
    if (existing) return { ...state, activeId: existing.id, settingsReturnId: active?.id ?? null };
    const tab: ShellTab = { id: options.makeId(), destination: shown, layout: options.layout };
    return { tabs: insertAfterActive(state, tab), activeId: tab.id, settingsReturnId: active?.id ?? null };
  }

  let next = state;
  // Leaving Settings closes its tab and goes back to the tab it came from.
  if (active?.destination.kind === "settings" && !options.newTab) {
    const tabs = state.tabs.filter((tab) => tab.id !== active.id);
    const back = tabs.find((tab) => tab.id === state.settingsReturnId) ?? tabs[tabs.length - 1] ?? null;
    next = { tabs, activeId: back?.id ?? null, settingsReturnId: null };
  }
  const current = activeShellTab(next);
  if (options.newTab) {
    // Already open (a second + while a new tab page is up): go to it.
    const open = next.tabs.find((tab) => sameTabDestination(tab.destination, shown));
    if (open) return replaceDestination({ ...next, activeId: open.id }, open.id, shown);
    const tab: ShellTab = { id: options.makeId(), destination: shown, layout: options.layout };
    return { tabs: insertAfterActive(next, tab), activeId: tab.id, settingsReturnId: next.settingsReturnId };
  }
  if (current && sameTabDestination(current.destination, shown)) {
    // Adopt what the app showed (the repository Create was opened for).
    if (current.destination === shown || JSON.stringify(current.destination) === JSON.stringify(shown)) return next;
    return replaceDestination(next, current.id, shown);
  }
  const open = next.tabs.find((tab) => sameTabDestination(tab.destination, shown));
  if (open) return { ...next, activeId: open.id };
  if (!current) {
    const tab: ShellTab = { id: options.makeId(), destination: shown, layout: options.layout };
    return { ...next, tabs: [...next.tabs, tab], activeId: tab.id };
  }
  return replaceDestination(next, current.id, shown);
}

function replaceDestination(state: ShellTabsState, id: string, destination: ShellTabDestination): ShellTabsState {
  const tab = state.tabs.find((candidate) => candidate.id === id);
  if (tab && JSON.stringify(tab.destination) === JSON.stringify(destination)) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.id === id ? { ...tab, destination } : tab)),
  };
}

/** Point workspace tabs at their workspace's root folder. A chat can run in a
 * subdirectory; the tab is the workspace. Tabs that land on the same
 * workspace merge into the first, or into the one on screen. */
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
  if (!changed) return state;
  const tabs: ShellTab[] = [];
  for (const tab of mapped) {
    const at = tabs.findIndex((kept) => sameTabDestination(kept.destination, tab.destination));
    if (at < 0) {
      tabs.push(tab);
    } else if (tab.id === state.activeId) {
      tabs[at] = tab;
    }
  }
  const activeId = tabs.some((tab) => tab.id === state.activeId) ? state.activeId : tabs[0]?.id ?? null;
  const settingsReturnId = tabs.some((tab) => tab.id === state.settingsReturnId) ? state.settingsReturnId : null;
  return { tabs, activeId, settingsReturnId };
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
  const settingsReturnId = state.settingsReturnId === id ? null : state.settingsReturnId;
  if (state.activeId !== id) return { state: { ...state, tabs, settingsReturnId }, show: null };
  if (tabs.length === 0) {
    const tab: ShellTab = { id: options.makeId(), destination: NEW_TAB_DESTINATION, layout: options.layout };
    return { state: { tabs: [tab], activeId: tab.id, settingsReturnId: null }, show: tab };
  }
  const closedSettings = state.tabs[at].destination.kind === "settings";
  const show = (closedSettings && tabs.find((tab) => tab.id === state.settingsReturnId)) ||
    tabs[Math.min(at, tabs.length - 1)];
  return { state: { tabs, activeId: show.id, settingsReturnId }, show };
}

/** Close every tab showing a workspace folder. Returns the removed tabs with
 * their positions, so an Undo can put them back. */
export function closeWorkspaceTabs(
  state: ShellTabsState,
  folder: string,
): { state: ShellTabsState; removed: { tab: ShellTab; index: number }[] } {
  const removed = state.tabs.flatMap((tab, index) =>
    tab.destination.kind === "workspace" && tab.destination.folder === folder ? [{ tab, index }] : []);
  if (removed.length === 0) return { state, removed };
  const tabs = state.tabs.filter((tab) => !removed.some((entry) => entry.tab.id === tab.id));
  const activeRemoved = removed.some((entry) => entry.tab.id === state.activeId);
  const fallback = activeRemoved ? tabs[Math.min(removed[0].index, tabs.length - 1)] ?? null : null;
  return {
    state: {
      tabs,
      activeId: activeRemoved ? fallback?.id ?? null : state.activeId,
      settingsReturnId: tabs.some((tab) => tab.id === state.settingsReturnId) ? state.settingsReturnId : null,
    },
    removed,
  };
}

/** Put tabs back where they were (Undo). Tabs whose destination is open again
 * by now are not duplicated. */
export function restoreShellTabs(
  state: ShellTabsState,
  removed: readonly { tab: ShellTab; index: number }[],
): ShellTabsState {
  const tabs = [...state.tabs];
  for (const { tab, index } of removed) {
    if (tabs.some((candidate) => candidate.id === tab.id || sameTabDestination(candidate.destination, tab.destination))) continue;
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

/** Saved tabs, validated. Settings is never restored: it opens on demand. */
export function parseShellTabs(raw: string | null): ShellTabsState {
  if (!raw) return EMPTY_SHELL_TABS;
  try {
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeId?: unknown };
    const tabs: ShellTab[] = [];
    for (const entry of Array.isArray(parsed.tabs) ? parsed.tabs : []) {
      const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
      const destination = validDestination(record.destination);
      if (!destination || destination.kind === "settings" || typeof record.id !== "string") continue;
      if (tabs.some((tab) => tab.id === record.id || sameTabDestination(tab.destination, destination))) continue;
      tabs.push({ id: record.id, destination, layout: validLayout(record.layout) });
    }
    const activeId = tabs.some((tab) => tab.id === parsed.activeId) ? parsed.activeId as string : tabs[0]?.id ?? null;
    return { tabs, activeId, settingsReturnId: null };
  } catch {
    return EMPTY_SHELL_TABS;
  }
}

export function serializeShellTabs(state: ShellTabsState): string {
  return JSON.stringify({
    tabs: state.tabs.filter((tab) => tab.destination.kind !== "settings" &&
      !(tab.destination.kind === "workspace" && isRemoteDestinationValue(tab.destination.folder))),
    activeId: state.activeId,
  });
}
