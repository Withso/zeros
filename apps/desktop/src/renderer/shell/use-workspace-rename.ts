import { useCallback, useSyncExternalStore } from "react";

import { hasCloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { subscribeOrganizationSnapshots } from "../features/team/team-store";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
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
 * workspace through the control plane for someone who can manage it. Another
 * computer's can't be renamed from here yet. */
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
  if (cloud) return cloudAllowed ? cloudRename : undefined;
  return onHost && workspace.placement !== "remote" && !isLocalMainWorkspace(workspace) ? localRename : undefined;
}
