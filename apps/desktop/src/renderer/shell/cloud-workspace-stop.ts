import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { CloudWorkspaceDocument } from "../platform/cloud-workspaces";
import {
  CLOUD_LIFECYCLE_STILL_RUNNING,
  cloudWorkspaceDocument,
  cloudWorkspaceLifecycleTask,
  manageCloudWorkspace,
  subscribeCloudWorkspaceLifecycleRequests,
  subscribeCloudWorkspaces,
} from "../state/cloud-workspace-catalog";
import { toast } from "../shared/ui/primitives/elements";

export type CloudLifecycleChange = "wake" | "stop" | "restart" | "recover";

/** A recoverable failure's machine may still be running: Start recovers it (stops it, starts it again) instead of waking. */
export const cloudStartOperation = (workspace: CloudWorkspaceDocument): "wake" | "recover" =>
  workspace.status === "failed" && workspace.capabilities.recoverable === true ? "recover" : "wake";

const FAILURES: Record<CloudLifecycleChange, string> = {
  wake: "Couldn't start cloud workspace",
  stop: "Couldn't stop cloud workspace",
  restart: "Couldn't restart cloud workspace",
  recover: "Couldn't start cloud workspace",
};

export function toastCloudLifecycleFailure(operation: CloudLifecycleChange, error: unknown): void {
  toast.error(FAILURES[operation], { description: error instanceof Error ? error.message : "Try again." });
}

/** The viewer runs this workspace's lifecycle as themself: its Creator, or a member of an activated (team writing) workspace that executes for them. */
export const cloudWorkspaceRunsAsViewer = (workspace: CloudWorkspaceDocument) => !workspace.sharing?.readOnly &&
  (workspace.capabilities.canManage || workspace.sharing?.teamWriting === true);

/** Stop is offered while the machine runs, to a manager (an admin may stop a teammate's workspace) or whoever it runs as. */
export const cloudWorkspaceCanStop = (workspace: CloudWorkspaceDocument) =>
  (workspace.capabilities.canManage || cloudWorkspaceRunsAsViewer(workspace)) && ["ready", "busy"].includes(workspace.status);

/** A sidebar row's Stop for its cloud workspace, or undefined (Local rows, a stopped machine, a reader, no
 * account access): the header's rule. */
export function useCloudWorkspaceStop(folder: string | null): (() => void) | undefined {
  const read = useCallback(() => {
    const target = folder ? parseCloudWorkspaceKey(folder) : null;
    const doc = target && !target.relativePath ? cloudWorkspaceDocument(target) : undefined;
    return doc && cloudWorkspaceCanStop(doc) ? doc.organizationId : null;
  }, [folder]);
  const stoppableIn = useSyncExternalStore(subscribeCloudWorkspaces, read, read);
  const allowed = useCloudWorkspaceAccountAccess(stoppableIn ?? undefined);
  const canStop = stoppableIn !== null && allowed;
  return useMemo(() => {
    const target = canStop && folder ? parseCloudWorkspaceKey(folder) : null;
    if (!target) return undefined;
    return () => {
      void manageCloudWorkspace(target, "stop").catch(error => toastCloudLifecycleFailure("stop", error));
    };
  }, [canStop, folder]);
}

/** Restart is the details card's: whoever the workspace runs as, while it runs. An admin may stop a teammate's
 * workspace, never restart it. */
export const cloudWorkspaceCanRestart = (workspace: CloudWorkspaceDocument) =>
  cloudWorkspaceRunsAsViewer(workspace) && ["ready", "busy"].includes(workspace.status);

function subscribeCloudWorkspaceRestart(listener: () => void): () => void {
  const offCatalog = subscribeCloudWorkspaces(listener), offRequests = subscribeCloudWorkspaceLifecycleRequests(listener);
  return () => { offCatalog(); offRequests(); };
}

export type CloudWorkspaceRestart = { onRestart: () => void; disabledReason: string | undefined };

/** A sidebar row's Restart for its cloud workspace, or undefined (Local rows, a stopped machine, a reader, a teammate it
 * does not run as, no account access). While this Mac's stop or restart of it is in flight, Restart waits with why. */
export function useCloudWorkspaceRestart(folder: string | null): CloudWorkspaceRestart | undefined {
  const read = useCallback(() => {
    const target = folder ? parseCloudWorkspaceKey(folder) : null;
    const doc = target && !target.relativePath ? cloudWorkspaceDocument(target) : undefined;
    if (!target || !doc || !cloudWorkspaceCanRestart(doc)) return null;
    const busy = !!cloudWorkspaceLifecycleTask(target, "restart") || !!cloudWorkspaceLifecycleTask(target, "stop");
    return `${busy ? "busy" : "idle"}:${doc.organizationId}`;
  }, [folder]);
  const state = useSyncExternalStore(subscribeCloudWorkspaceRestart, read, read);
  const organizationId = state ? state.slice(state.indexOf(":") + 1) : undefined;
  const allowed = useCloudWorkspaceAccountAccess(organizationId);
  const busy = state?.startsWith("busy:") ?? false;
  const canRestart = state !== null && allowed;
  return useMemo(() => {
    const target = canRestart && folder ? parseCloudWorkspaceKey(folder) : null;
    if (!target) return undefined;
    return {
      onRestart: () => {
        void manageCloudWorkspace(target, "restart").catch(error => toastCloudLifecycleFailure("restart", error));
      },
      disabledReason: busy ? CLOUD_LIFECYCLE_STILL_RUNNING : undefined,
    };
  }, [busy, canRestart, folder]);
}
