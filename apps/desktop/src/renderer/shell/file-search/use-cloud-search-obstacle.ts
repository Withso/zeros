import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { useCloudWorkspaceAccountAccess } from "../../features/team/cloud-workspace-account-access";
import { parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import {
  cloudWorkspaceDocument,
  cloudWorkspaceLifecycleTask,
  manageCloudWorkspace,
  subscribeCloudWorkspaceLifecycleRequests,
  subscribeCloudWorkspaces,
} from "../../state/cloud-workspace-catalog";
import { cloudWorkspaceCanRestart, toastCloudLifecycleFailure, type CloudLifecycleChange } from "../cloud-workspace-stop";
import { cloudStartOperation } from "../conversation/cloud-workspace-details";
import { describeWorkspaceAvailability } from "../workbench/tab-status-model";
import type { TextSearchObstacle } from "./text-search-obstacle";

const STARTS = ["wake", "recover", "restart"] as const;

/** What a cloud workspace needs before its files can be searched: a search never starts a machine by itself.
 * `outdated` is for a machine that answers that it doesn't know the search. */
export function useCloudSearchObstacle(folder: string): { away: TextSearchObstacle | null; outdated?: TextSearchObstacle } {
  const target = useMemo(() => parseCloudWorkspaceKey(folder), [folder]);
  const readDocument = useCallback(() => (target ? cloudWorkspaceDocument(target) : undefined), [target]);
  const readStarting = useCallback(() => !!target && STARTS.some((start) => cloudWorkspaceLifecycleTask(target, start)), [target]);
  const workspace = useSyncExternalStore(subscribeCloudWorkspaces, readDocument);
  const starting = useSyncExternalStore(subscribeCloudWorkspaceLifecycleRequests, readStarting);
  const allowed = useCloudWorkspaceAccountAccess(target?.organizationId);
  // A restart stops the machine first.
  const [restarting, setRestarting] = useState(false);
  const stopping = workspace?.status === "stopping";
  useEffect(() => {
    if (!starting && !stopping) setRestarting(false);
  }, [starting, stopping]);
  if (!target || !workspace) return { away: null };

  const { status, error, capabilities } = workspace;
  const change = (label: string, variant: "primary" | "secondary", operation: CloudLifecycleChange) => ({
    label, variant,
    run: () => {
      setRestarting(operation === "restart");
      void manageCloudWorkspace(target, operation).catch((failure) => toastCloudLifecycleFailure(operation, failure));
    },
  });
  const sleepRules = workspace.wakesOnUseUntil !== undefined;
  const start = allowed && capabilities.canStart ? change(sleepRules && status !== "failed" ? "Wake workspace" : "Start workspace", "primary", cloudStartOperation(workspace)) : undefined;
  const whenReady = "Your search runs when it is ready.";

  if (workspace.sharing?.readOnly) return { away: { title: "This workspace’s files aren’t shared with you.", detail: "Only its chats are.", denied: true } };
  if (sleepRules && !restarting && (starting || status === "waking")) return { away: { title: "Waiting for workspace", detail: whenReady, pending: true } };
  if (starting || (restarting && stopping)) return { away: { title: "Starting the cloud workspace…", detail: whenReady, pending: true } };
  if (status === "ready" || status === "busy") {
    return {
      away: null,
      outdated: {
        title: "This workspace needs a restart to search in files.",
        detail: "It still runs an older version. A restart stops its agents, servers and terminals.",
        action: allowed && cloudWorkspaceCanRestart(workspace) ? change("Restart workspace", "secondary", "restart") : undefined,
      },
    };
  }
  if (status === "stopped" || status === "sleeping") {
    return {
      away: {
        title: sleepRules ? "The workspace is asleep" : "This cloud workspace is sleeping.",
        detail: error?.message ?? (start ? `${sleepRules ? "Wake" : "Start"} it to search its files. ${whenReady}` : "You can’t start it with this account."),
        action: start,
      },
    };
  }
  if (status === "failed") {
    return { away: { title: "Can’t reach the cloud workspace.", detail: error?.message ?? capabilities.startUnavailableReason ?? undefined, action: start } };
  }
  const availability = describeWorkspaceAvailability(
    { cloud: true, state: status, preparingComputer: workspace.preparing === "computer", connection: "connected", since: 0 }, 0);
  const pending = availability?.tone === "pending" ? true : undefined;
  return {
    away: {
      title: availability?.message ?? "This cloud workspace isn’t available.",
      detail: pending && !stopping ? whenReady : undefined,
      pending,
    },
  };
}
