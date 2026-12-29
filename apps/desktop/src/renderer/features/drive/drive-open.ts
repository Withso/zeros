import { useSyncExternalStore } from "react";

/** Enough to open a file before its row or its history has loaded. */
export interface DriveFileRef {
  fileId: string;
  versionId: string;
  path: string;
}

const opened = new Map<string, DriveFileRef>();
const listeners = new Set<() => void>();

/** The file open over a project's Drive, or null for the list. */
export function openDriveFile(projectId: string, file: DriveFileRef | null): void {
  if (file) opened.set(projectId, file);
  else if (!opened.delete(projectId)) return;
  for (const listener of listeners) listener();
}

export function useOpenDriveFile(projectId: string): DriveFileRef | null {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => opened.get(projectId) ?? null);
}
