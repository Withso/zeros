/** Main -> renderer: every workspace this Mac mirrors, with its state. */
export const WORKSPACE_SYNC_STATUS_EVENT = "workspace-sync:status";

export interface WorkspaceSyncStorage { storeId: string; sharedGitBytes: number; folderBytes: number }

export interface ArchivedSyncCleanup {
  workspaceId: string;
  folder: string;
  workspaceName?: string;
}

export interface ArchivedSyncCleanupResult { removed: number; kept: number; failed?: number }

/** Off is the absence of a status. Paused: the workspace is asleep. */
export interface WorkspaceSyncStatus {
  workspaceId: string;
  state: "syncing" | "in_sync" | "paused" | "error";
  /** Files still to write in this cycle. */
  files?: number;
  /** A closed code: too_many_files, too_many_bytes, update_required, folder_*, write_failed, repositories_changed. */
  reason?: string;
  /** sync-repositories-v1: in a workspace of several repositories, the subfolder (the repository's folder) the reason
   * came from. */
  repository?: string;
  /** Paths not mirrored (skipped by the cloud or refused here). */
  problems: number;
  /** 12.z: This Mac's own folder, for the popup's path field; main adds it, never the server. */
  folder?: string;
  storage?: WorkspaceSyncStorage;
}

export function availableWorkspaceSyncFolder(status: WorkspaceSyncStatus | null | undefined): string | undefined {
  if (typeof status?.folder !== "string") return undefined;
  const reason = status.reason;
  if (typeof reason === "string" && (reason === "access_revoked" || reason.startsWith("folder_"))) return undefined;
  return status.folder;
}
