import { useCallback, useSyncExternalStore } from "react";

import { NOT_CONNECTED, renameRefusal } from "../features/remote-hosts/remote-chat-words";
import { useRemoteChange } from "../features/remote-hosts/use-remote-change";
import { hasCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { subscribeOrganizationSnapshots } from "../features/team/team-store";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { activeRemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { RemoteRefusedError } from "../platform/bridge/remote-unavailable";
import { workspaceRename, type Workspace } from "../platform/git";
import { useNativeRuntime } from "../platform/runtime";
import { cloudWorkspaceDocument, subscribeCloudWorkspaces } from "../state/cloud-workspace-catalog";
import { isLocalMainWorkspace } from "../state/local-main-workspace";
import { renameSharedCloudWorkspace } from "../state/team-sharing-actions";
import { commitWorkspaceTitle } from "../state/use-projects";

const NO_SUBSCRIPTION = () => () => {};
const subscribeCloudRename = (listener: () => void) => {
  const catalog = subscribeCloudWorkspaces(listener);
  const organizations = subscribeOrganizationSnapshots(listener);
  return () => {
    catalog();
    organizations();
  };
};

/** Whether this account may rename the cloud workspace at `path`: the same
 * account access and document capability the details card requires. */
export function cloudWorkspaceRenameAllowed(path: string): boolean {
  const target = parseCloudWorkspaceKey(path);
  return !!target && hasCloudWorkspaceAccountAccess(target.organizationId) &&
    cloudWorkspaceDocument(target)?.capabilities.canManage === true;
}

/** How a workspace is renamed, or undefined when this person cannot rename it,
 * by the rules of the workspace header's details card: a Local workspace
 * through the Local engine (never a repository's own folder), a cloud
 * workspace through the control plane for someone who can manage it, another
 * computer's on that computer for someone who may edit there. */
export function useWorkspaceRename(workspace: Workspace): ((name: string) => Promise<void>) | undefined {
  const { ready: onHost } = useNativeRuntime();
  const { id, repoSlug, path } = workspace;
  const cloud = !!parseCloudWorkspaceKey(path);
  const readCloudAllowed = useCallback(() => cloud && cloudWorkspaceRenameAllowed(path), [cloud, path]);
  const cloudAllowed = useSyncExternalStore(cloud ? subscribeCloudRename : NO_SUBSCRIPTION, readCloudAllowed, readCloudAllowed);
  const localRename = useCallback(async (name: string) => {
    commitWorkspaceTitle(id, repoSlug, await workspaceRename(id, name));
  }, [id, repoSlug]);
  const cloudRename = useCallback(async (name: string) => {
    const target = parseCloudWorkspaceKey(path);
    if (target) await renameSharedCloudWorkspace(target, name);
  }, [path]);
  const remoteAllowed = useRemoteChange(path, "workspace.rename");
  const remoteRename = useCallback(async (name: string) => {
    const bridge = activeRemoteHostBridge();
    if (!bridge) throw new Error(NOT_CONNECTED);
    try { await bridge.renameWorkspace(path, name); }
    catch (error) { throw error instanceof RemoteRefusedError ? new Error(renameRefusal(error.reason)) : error; }
    commitWorkspaceTitle(id, repoSlug, name);
  }, [id, path, repoSlug]);
  if (cloud) return cloudAllowed ? cloudRename : undefined;
  if (workspace.placement === "remote") return remoteAllowed === "yes" ? remoteRename : undefined;
  return onHost && !isLocalMainWorkspace(workspace) ? localRename : undefined;
}
