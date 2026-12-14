import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Cloud, CloudOff } from "lucide-react";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import {
  cloudWorkspaceDocument,
  cloudWorkspaceLifecycleTask,
  subscribeCloudWorkspaces,
  subscribeCloudWorkspaceLifecycleRequests,
} from "../state/cloud-workspace-catalog";
import { ZerosSpinner } from "../shared/ui/loading/zeros-spinner";

export type CloudMarkState = "running" | "stopped" | "starting" | "unknown";

const RUNNING = new Set(["ready", "busy"]);
const CLOUD_ERROR_STATUSES = new Set(["error", "failed", "setup_failed", "unhealthy"]);
const STARTING = new Set(["provisioning", "waking", "setting_up", "creating", "starting"]);

/** Before the catalog confirms a status the mark only says "cloud"; it never
 * claims the workspace is running. */
export function cloudMarkState(status: string | null | undefined): CloudMarkState {
  if (!status) return "unknown";
  if (RUNNING.has(status)) return "running";
  if (STARTING.has(status)) return "starting";
  return "stopped";
}

/** The machine is stopping or stopped (not an error), so no turn runs there: a chat or live state still saying
 * working (a silent-worker stop, say) is stale, and a row follows the lifecycle. */
export function cloudStatusAsleep(status: string | null | undefined): boolean {
  return !!status && cloudMarkState(status) === "stopped" && !CLOUD_ERROR_STATUSES.has(status);
}

/** A row has one trailing mark slot, so its name truncates where a Local row's
 * does. An actionable mark (awaiting, unread, draft) outranks the cloud mark,
 * which returns once that mark clears. */
export function showsCloudMark(cloudRow: boolean, actionableMark: string | null): boolean {
  return cloudRow && actionableMark === null;
}

const LABELS: Record<CloudMarkState, string> = {
  running: "Cloud workspace, running",
  stopped: "Cloud workspace, stopped",
  starting: "Cloud workspace, starting",
  unknown: "Cloud workspace",
};

/** A cloud row's catalog status, or null for Local rows and before it loads. */
export function useCloudWorkspaceStatus(folder: string | null): string | null {
  const read = useCallback(() => {
    const target = folder ? parseCloudWorkspaceKey(folder) : null;
    return (target ? cloudWorkspaceDocument(target)?.status : null) ?? null;
  }, [folder]);
  return useSyncExternalStore(subscribeCloudWorkspaces, read, read);
}

const NO_IDS: ReadonlySet<string> = new Set();

/** Whether a cloud workspace's machine reports an error (Local rows never do). */
export function cloudWorkspaceIsError(path: string): boolean {
  const target = parseCloudWorkspaceKey(path);
  const status = target ? cloudWorkspaceDocument(target)?.status : null;
  return !!status && CLOUD_ERROR_STATUSES.has(status);
}

/** Ids of the listed cloud workspaces whose machine reports an error, read as
 *  one string so the list re-renders only when that set changes. */
export function useCloudErrorWorkspaceIds(workspaces: readonly { id: string; path: string }[]): ReadonlySet<string> {
  const read = useCallback(() => {
    let out = "";
    for (const workspace of workspaces) if (cloudWorkspaceIsError(workspace.path)) out += `${workspace.id}\u0001`;
    return out;
  }, [workspaces]);
  const key = useSyncExternalStore(subscribeCloudWorkspaces, read, read);
  return useMemo(() => (key ? new Set(key.split("\u0001").filter(Boolean)) : NO_IDS), [key]);
}

/** A cloud workspace a row shows asleep: its machine is stopping or stopped (cloudStatusAsleep) and this Mac is not
 * waking it. A wake in flight reads as work starting until the catalog reports the machine waking. */
export function cloudWorkspaceAsleep(folder: string | null): boolean {
  const target = folder ? parseCloudWorkspaceKey(folder) : null;
  return !!target && cloudStatusAsleep(cloudWorkspaceDocument(target)?.status) && !cloudWorkspaceLifecycleTask(target, "wake");
}

function subscribeCloudWorkspaceSleep(listener: () => void): () => void {
  const offCatalog = subscribeCloudWorkspaces(listener), offWakes = subscribeCloudWorkspaceLifecycleRequests(listener);
  return () => { offCatalog(); offWakes(); };
}

/** cloudWorkspaceAsleep for one row; false for Local rows. */
export function useCloudWorkspaceAsleep(folder: string | null): boolean {
  const read = useCallback(() => cloudWorkspaceAsleep(folder), [folder]);
  return useSyncExternalStore(subscribeCloudWorkspaceSleep, read, read);
}

/** Ids of the listed cloud workspaces a row shows asleep (cloudWorkspaceAsleep), read as one string. */
export function useCloudAsleepWorkspaceIds(workspaces: readonly { id: string; path: string }[]): ReadonlySet<string> {
  const read = useCallback(() => {
    let out = "";
    for (const workspace of workspaces) if (cloudWorkspaceAsleep(workspace.path)) out += `${workspace.id}\u0001`;
    return out;
  }, [workspaces]);
  const key = useSyncExternalStore(subscribeCloudWorkspaceSleep, read, read);
  return useMemo(() => (key ? new Set(key.split("\u0001").filter(Boolean)) : NO_IDS), [key]);
}

/** One 16px trailing mark for a cloud workspace row; Local rows carry none. */
export function SidebarCloudMark({ folder, className }: { folder: string; className: string }) {
  const read = useCallback(() => {
    const target = parseCloudWorkspaceKey(folder);
    return cloudMarkState(target ? cloudWorkspaceDocument(target)?.status : null);
  }, [folder]);
  const state = useSyncExternalStore(subscribeCloudWorkspaces, read, read);
  return (
    <span className={className} role="img" aria-label={LABELS[state]} data-cloud-mark={state}>
      {state === "starting" ? (
        <ZerosSpinner size={16} label={LABELS[state]} />
      ) : state === "stopped" ? (
        <CloudOff className="size-3.5" strokeWidth={1.25} aria-hidden />
      ) : (
        <Cloud className="size-3.5" strokeWidth={1.25} aria-hidden />
      )}
    </span>
  );
}
