import { useSyncExternalStore } from "react";
import { WORKSPACE_SYNC_STATUS_EVENT, type ArchivedSyncCleanup, type ArchivedSyncCleanupResult, type WorkspaceSyncStatus } from "../../../shared/workspace-sync";
import { isElectron, nativeInvoke, nativeListen } from "./runtime";

/** Main chooses and validates sync folders; the renderer does not supply a path. */
let statuses: readonly WorkspaceSyncStatus[] = [];
const listeners = new Set<() => void>();
let started: Promise<() => void> | null = null;
let generation = 0;
let consumers = 0;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function syncStatus(value: unknown): WorkspaceSyncStatus | null {
  if (!value || typeof value !== "object") return null;
  const status = value as WorkspaceSyncStatus;
  if (typeof status.workspaceId !== "string" || !["syncing", "in_sync", "paused", "error"].includes(status.state) || !count(status.problems)) return null;
  const storage = status.storage;
  if (storage === undefined || storage && typeof storage.storeId === "string" && /^[a-f0-9]{64}$/.test(storage.storeId) && count(storage.folderBytes) && count(storage.sharedGitBytes)) return status;
  const { storage: _, ...rest } = status;
  return rest;
}
const accept = (next: unknown) => {
  statuses = Array.isArray(next) ? next.map(syncStatus).filter((status): status is WorkspaceSyncStatus => status !== null) : [];
  for (const listener of listeners) listener();
};
export const workspaceSyncStatusFor = (workspaceId: string | null): WorkspaceSyncStatus | null =>
  (workspaceId ? statuses.find(status => status.workspaceId === workspaceId) : undefined) ?? null;

export function startWorkspaceSyncStatus(): () => void {
  if (!isElectron()) return () => {};
  if (!started) {
    const current = ++generation;
    let events = 0;
    started = nativeListen<unknown>(WORKSPACE_SYNC_STATUS_EVENT, next => { if (current === generation) { events++; accept(next); } }).then(stop => {
      if (current !== generation) { stop(); return () => {}; }
      // Do not overwrite a live event with the status snapshot that raced it.
      const seen = events;
      void nativeInvoke<unknown>("workspace_sync_statuses").then(next => { if (current === generation && events === seen) accept(next); }, () => {});
      return stop;
    });
  }
  consumers++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--consumers > 0) return;
    const listening = started!;
    generation++; started = null;
    void listening.then(stop => stop());
    accept([]);
  };
}

export function useWorkspaceSyncStatus(workspaceId: string | null): WorkspaceSyncStatus | null {
  const read = () => workspaceSyncStatusFor(workspaceId);
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, read, read);
}

export function watchArchivedSyncCleanups(listener: (cleanups: readonly ArchivedSyncCleanup[]) => void): () => void {
  if (!isElectron()) return () => {};
  let active = true, events = 0;
  const accept = (next: unknown) => {
    if (active && Array.isArray(next)) listener(next.filter((item): item is ArchivedSyncCleanup =>
      item && typeof item.workspaceId === "string" && typeof item.folder === "string" &&
      (item.workspaceName === undefined || typeof item.workspaceName === "string")));
  };
  const subscription = nativeListen<unknown>("workspace-sync:archived-cleanups", next => {
    events++; accept(next);
  });
  void subscription.then(() => {
    const seen = events;
    return nativeInvoke<unknown>("workspace_sync_archived_cleanups").then(next => { if (events === seen) accept(next); });
  }).catch(() => {});
  return () => { active = false; void subscription.then(stop => stop(), () => {}); };
}
export const removeArchivedSyncFiles = (workspaceId: string) =>
  nativeInvoke<ArchivedSyncCleanupResult | null>("workspace_sync_remove_archived_files", { workspaceId });
export const keepArchivedSyncFiles = (workspaceId: string) =>
  nativeInvoke<boolean>("workspace_sync_keep_archived_files", { workspaceId });

export function archivedSyncCleanupMessage({ removed, kept, failed }: ArchivedSyncCleanupResult): string {
  const summary = `Removed ${removed} synced ${removed === 1 ? "file" : "files"}.`;
  const retained = `Kept ${kept} changed or older ${kept === 1 ? "file" : "files"}.`;
  if (failed) return `${summary} Couldn't remove ${failed}.${kept ? ` ${retained}` : ""}`;
  return `${summary} ${retained}`;
}

export type ChooseSyncResult = { ok: true } | { ok: false; reason: string };
export const chooseWorkspaceSyncFolder = (workspaceId: string) => nativeInvoke<ChooseSyncResult>("workspace_sync_choose", { workspaceId });
export const stopWorkspaceSync = (workspaceId: string) => nativeInvoke<boolean>("workspace_sync_stop", { workspaceId });
/** Main builds and validates this workspace's folder under the channel's cloud-sync directory. */
export const enableWorkspaceSync = (workspaceId: string, labels: { repository: string; workspace: string }) =>
  nativeInvoke<ChooseSyncResult>("workspace_sync_enable", { workspaceId, ...labels });
export const revealWorkspaceSyncFolder = (workspaceId: string) => nativeInvoke<boolean>("workspace_sync_reveal", { workspaceId });
/** Change desired sync on another Mac; that device chooses its own folder. */
export const setWorkspaceSyncWanted = (workspaceId: string, deviceId: string, wanted: boolean) =>
  nativeInvoke<{ ok: boolean; reason?: string }>("workspace_sync_set_wanted", { workspaceId, deviceId, wanted });
export const openWorkspaceSyncTerminal = (workspaceId: string) => nativeInvoke<boolean>("workspace_sync_open_terminal", { workspaceId });

export function workspaceSyncLabel(status: WorkspaceSyncStatus): string {
  if (status.state === "syncing") return status.files ? `Syncing (${status.files} ${status.files === 1 ? "file" : "files"})` : "Syncing";
  if (status.state === "in_sync") {
    // Mirrored files can be current while Git history is still pending.
    const git = status.reason === "git_missing" ? " · Git not installed" : status.reason === "git_failed" ? " · Git history pending" : "";
    return `${status.problems ? `In sync · ${status.problems} not mirrored` : "In sync"}${git}`;
  }
  // Unreachable is retryable and does not imply the VM is asleep.
  if (status.state === "paused") return status.reason === "unreachable" ? "Can't reach the workspace, retrying" : "Paused (workspace asleep)";
  // Access revocation ends retries but leaves existing local files intact.
  if (status.state === "error" && status.reason === "access_revoked") return "Stopped: you no longer have access";
  // A workspace of several repositories names the repository's subfolder the error came from.
  const reason = SYNC_REASONS[status.reason ?? ""] ?? "sync failed";
  return `Error (${typeof status.repository === "string" ? `${status.repository}: ${reason}` : reason})`;
}
const SYNC_REASONS: Record<string, string> = {
  too_many_files: "more than 200,000 files", too_many_bytes: "more than 5 GB", update_required: "restart the workspace to update it",
  folder_not_directory: "folder missing", folder_not_empty: "folder not empty", folder_other_workspace: "folder belongs to another workspace",
  folder_unsafe_root: "folder not usable", write_failed: "could not write files", not_connected: "connect this Mac",
  unreachable: "can't reach the workspace", repositories_changed: "the workspace's repositories changed; choose another folder",
};
export const SYNC_CHOOSE_ERRORS: Record<string, string> = {
  not_empty: "Choose an empty folder, or this workspace's earlier sync folder.", other_workspace: "That folder syncs another workspace.",
  not_directory: "That folder is not available.", unsafe_root: "That folder can't be used for sync.", unavailable: "Sync isn't available in this version.",
  failed: "Couldn't start sync. Try again.",
};
export function resetWorkspaceSyncForTests(next: readonly WorkspaceSyncStatus[] = []): void { accept(next); }
