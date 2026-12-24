import { useSyncExternalStore } from "react";
import { isFeatureEnabled } from "../config/release-channel";
import { useAuth } from "../features/auth/use-auth";
import { CONTROL_PLANE_URL } from "../features/team/control-plane";
import { getActiveCloudOrganizationIdSnapshot, organizationUnchosen, useActiveOrganizationContext } from "../features/team/team-store";
import { isLocalDevelopment } from "../platform/runtime";
import { cloudWorkspacesListed, subscribeCloudWorkspacesListed } from "./cloud-workspace-catalog";

/** Whether the Cloud workspaces of the organization on screen are still being read: its list, or before that the account
 * itself. Until then nothing may say that there is no workspace. A first read that failed ends the wait, also while it is
 * tried again: without a network Home opens as it does without any workspace. At an account's first sign-in here it lasts
 * until the organization to show was chosen (first-organization.ts). */
export function useCloudListPending(): boolean {
  const { status } = useAuth();
  const { organization, accountSnapshotConfirmed, accountSnapshotStatus, accountSnapshotError } = useActiveOrganizationContext();
  const owner = getActiveCloudOrganizationIdSnapshot();
  const isListed = () => owner !== null && cloudWorkspacesListed(owner);
  const listed = useSyncExternalStore(subscribeCloudWorkspacesListed, isListed, isListed);
  if (!isFeatureEnabled("cloud-workspaces") || !CONTROL_PLANE_URL || isLocalDevelopment() || status === "unauthenticated") return false;
  // Before the account: from the second start on, the organization's name comes from this computer.
  if (!accountSnapshotConfirmed) return accountSnapshotError === null && accountSnapshotStatus !== "ready";
  return organizationUnchosen() || owner !== null && !listed && organization?.workspaceCapabilities.cloud !== false;
}
