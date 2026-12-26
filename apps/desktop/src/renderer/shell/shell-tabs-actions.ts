// The workspace-tab actions other modules call (archive, ⌘1–9, Escape on
// Create). The tabs
// store registers them when the sidebar connects it; importing this module
// pulls in no store subscriptions, and before the store connects the actions
// do nothing.

import type { WorkspaceNavigationTarget } from "./prefetch-workspace-surface";

/** Puts closed tabs back where they were. Given the workspace, its own tab is
 * on screen again; without it, the view stays. */
export type ReopenTabs = (show?: WorkspaceNavigationTarget) => void;

export interface ShellTabsActions {
  /** Close a workspace's tabs; returns an undo that puts them back. */
  closeTabsForWorkspace(folder: string): ReopenTabs | null;
  /** Show tab n (⌘9 = the last); false when there is no such tab. */
  showTabNumber(digit: number): boolean;
  /** Go back as the sidebar's Go back control does; false when nothing
   * behind can be opened. */
  goBack(): boolean;
  /** Open a workspace as the sidebar does; false before the sidebar connects. */
  openWorkspace(workspace: WorkspaceNavigationTarget): boolean;
  /** The Settings switcher changed organization without navigating. */
  keepSettings(): void;
  /** Leave Settings for the page this tab came from; false when the
   * workspace store's own return origin is this tab's. */
  leaveSettings(): boolean;
}

let actions: ShellTabsActions | null = null;

export function registerShellTabsActions(next: ShellTabsActions | null): void {
  actions = next;
}

export function closeShellTabsForWorkspace(folder: string): ReopenTabs | null {
  return actions?.closeTabsForWorkspace(folder) ?? null;
}

export function showShellTabNumber(digit: number): boolean {
  return actions?.showTabNumber(digit) ?? false;
}

export function goBackInShellHistory(): boolean {
  return actions?.goBack() ?? false;
}

export function openShellWorkspace(workspace: WorkspaceNavigationTarget): boolean {
  return actions?.openWorkspace(workspace) ?? false;
}

export function keepSettingsInShellTab(): void {
  actions?.keepSettings();
}

/** Back out of Settings in the tab on screen. Several tabs can show Settings
 * and the workspace store keeps one return origin, so a tab whose origin is
 * not the store's goes back to its own page. */
export function leaveSettingsInShellTab(): boolean {
  return actions?.leaveSettings() ?? false;
}
