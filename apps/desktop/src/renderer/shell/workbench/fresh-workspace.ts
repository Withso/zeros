import type { WorkbenchTab } from "./tab-model";

export const FRESH_WORKSPACE_WINDOW_MS = 30_000;

/** A workspace is eligible for one-time UI defaults only when it was created
 * after this renderer session started. The age bound alone is insufficient: an
 * app restart shortly after creation would otherwise erase restored tab state. */
export function shouldInitializeFreshWorkspace(args: {
  createdAt: unknown;
  sessionStartedAt: number;
  now?: number;
}): boolean {
  if (typeof args.createdAt !== "number" || !Number.isFinite(args.createdAt))
    return false;
  const now = args.now ?? Date.now();
  return (
    args.createdAt > args.sessionStartedAt &&
    args.createdAt <= now &&
    now - args.createdAt <= FRESH_WORKSPACE_WINDOW_MS
  );
}

/** Fresh workspaces whose side panel may still switch to Changes once. Armed
 * by the one-time fresh reset; disarmed for good by any touch of the side
 * panel, any other active tab, or the switch itself. Keyed by Workbench scope. */
const pendingChangesSwitch = new Map<string, string | null>();

export function armFreshWorkspaceChangesSwitch(scope: string): void {
  pendingChangesSwitch.set(scope, null);
}

export function disarmFreshWorkspaceChangesSwitch(scope: string): void {
  pendingChangesSwitch.delete(scope);
}

export function resetFreshWorkspaceChangesSwitchForTests(): void {
  pendingChangesSwitch.clear();
}

/** The Changes tab to activate when an armed, untouched fresh workspace sees
 * its first change; null otherwise. Untouched means the active tab has only
 * ever been the blank fixed Open file home. */
export function freshWorkspaceChangesSwitchTarget(args: {
  scope: string;
  tabs: readonly WorkbenchTab[];
  activeId: string | null;
  changeCount: number;
}): string | null {
  if (!pendingChangesSwitch.has(args.scope)) return null;
  const home = args.tabs.find((tab) => tab.id === args.activeId);
  const homeId = pendingChangesSwitch.get(args.scope) ?? home?.id;
  const untouched =
    !!home &&
    home.id === homeId &&
    home.type === "files" &&
    home.fixed === true &&
    !home.filePath &&
    !home.skillSource &&
    !home.fileGroup;
  if (!untouched || !homeId) {
    pendingChangesSwitch.delete(args.scope);
    return null;
  }
  pendingChangesSwitch.set(args.scope, homeId);
  if (args.changeCount <= 0) return null;
  const changes = args.tabs.find((tab) => tab.type === "changes");
  if (!changes) return null;
  pendingChangesSwitch.delete(args.scope);
  return changes.id;
}
