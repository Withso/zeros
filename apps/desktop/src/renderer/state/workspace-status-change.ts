import { useSyncExternalStore } from "react";

import { workspaceSetStatus, type Workspace, type WorkspaceStatus } from "../platform/git";
import { toast } from "../shared/ui/primitives/elements";
import { useCloudFolderIsReader } from "./cloud-workspace-creators";
import { isLocalMainWorkspace } from "./local-main-workspace";
import { commitWorkspaceStatus } from "./use-projects";
import { setRemoteWorkspaceStatus, useRemoteChange } from "./use-remote-change";

/** Whether this person may set this workspace's status, for the menu and Home's board alike. Null: they never may. */
export function useMaySetWorkspaceStatus(workspace: Workspace): "yes" | "not-connected" | null {
  const there = useRemoteChange(workspace.path, "workspace.setStatus");
  const reader = useCloudFolderIsReader(workspace.path);
  if (reader || isLocalMainWorkspace(workspace)) return null;
  return workspace.placement === "remote" ? there : "yes";
}

interface StatusChange {
  readonly status: WorkspaceStatus;
  /** When it was said. */
  readonly at: number;
}
export type WorkspaceStatusChanges = ReadonlyMap<string, StatusChange>;

/** What each workspace was last set to, until its save ends. */
let changes: WorkspaceStatusChanges = new Map();
const listeners = new Set<() => void>();
const saves = new Map<string, Promise<void>>();

function publish(id: string, change: StatusChange | null): void {
  const next = new Map(changes);
  if (change) next.set(id, change);
  else next.delete(id);
  changes = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const read = () => changes;

export function useWorkspaceStatusChanges(): WorkspaceStatusChanges {
  return useSyncExternalStore(subscribe, read, read);
}

async function save({ id, path, placement, repoSlug }: Workspace, status: WorkspaceStatus): Promise<void> {
  if (placement === "remote") return setRemoteWorkspaceStatus(path, status);
  await workspaceSetStatus({ workspaceId: id, status });
  commitWorkspaceStatus(id, repoSlug, status);
}

/** Sets the status and says so if it isn't taken. A workspace is saved one change at a time, so the last one said
 * is the one that stays; a change replaced while it waits is never sent. */
export function setWorkspaceStatus(workspace: Workspace, status: WorkspaceStatus): void {
  const { id } = workspace;
  if (status === (changes.get(id)?.status ?? workspace.status)) return;
  const change = { status, at: Date.now() }, current = () => changes.get(id) === change;
  const before = saves.get(id);
  publish(id, change);
  const run = async () => {
    if (before) await before;
    if (!current()) return;
    try {
      await save(workspace, status);
    } catch (error) {
      if (current()) toast.error(error instanceof Error ? error.message : "Couldn't update status");
    }
    if (current()) publish(id, null);
  };
  const saving = run().finally(() => { if (saves.get(id) === saving) saves.delete(id); });
  saves.set(id, saving);
}
