import { useSyncExternalStore } from "react";
import { isFeatureEnabled } from "../config/release-channel";
import { useAuth } from "../features/auth/use-auth";
import { CONTROL_PLANE_URL } from "../features/team/control-plane";
import { getActiveCloudOrganizationIdSnapshot, useActiveOrganizationContext } from "../features/team/team-store";
import { isLocalDevelopment } from "../platform/runtime";
import { cloudWorkspacesListed, subscribeCloudWorkspacesListed } from "./cloud-workspace-catalog";

/** Whether the Cloud workspaces of the organization on screen are still unknown: its list, or before that the account
 * itself, was not read yet. Until then nothing may say that there is no workspace. */
export function useCloudListPending(): boolean {
  const { status } = useAuth();
  const { organization, accountSnapshotConfirmed, accountSnapshotStatus, accountSnapshotError } = useActiveOrganizationContext();
  const owner = getActiveCloudOrganizationIdSnapshot();
  const isListed = () => owner !== null && cloudWorkspacesListed(owner);
  const listed = useSyncExternalStore(subscribeCloudWorkspacesListed, isListed, isListed);
  if (!isFeatureEnabled("cloud-workspaces") || !CONTROL_PLANE_URL || isLocalDevelopment() || status === "unauthenticated") return false;
  // The device entry stands in until the account names its organizations. A first read that failed ends the wait, also
  // while it is tried again.
  if (owner === null) return !accountSnapshotConfirmed && accountSnapshotError === null && accountSnapshotStatus !== "ready";
  return !listed && organization?.workspaceCapabilities.cloud !== false;
}
