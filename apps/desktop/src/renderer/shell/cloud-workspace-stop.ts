import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import type { CloudWorkspaceDocument } from "../platform/cloud-workspaces";
import { cloudWorkspaceDocument, manageCloudWorkspace, subscribeCloudWorkspaces } from "../state/cloud-workspace-catalog";
import { toast } from "../shared/ui/primitives/elements";

export type CloudLifecycleChange = "wake" | "stop" | "restart" | "recover";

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
