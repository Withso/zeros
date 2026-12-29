import { useCallback, useSyncExternalStore } from "react";
import { cloudSendInFlight } from "../features/agent/agent-activity";
import { useSessionsStore } from "../features/agent/sessions-store";
import { getActiveBridge, onActiveBridgeChange } from "../platform/bridge/active-bridge";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { WorkspaceRuntimeClient } from "../platform/bridge/workspace-runtime-client";
import type { CloudWorkspaceDocument } from "../platform/cloud-workspace-contract";
import {
  canReadCloudWorkspace, cloudWorkspaceDocument, cloudWorkspaceLifecycleTask, subscribeCloudWorkspaceLifecycleRequests, subscribeCloudWorkspaces,
} from "./cloud-workspace-catalog";
import { cloudWakesOnUse } from "./cloud-wake-rules";
import { canOpenCloudWorkspace } from "./cloud-workspace-wake";

/** `asleep`: only its button or a message wakes it. `dozing`: its message box and tabs still do. `waiting`: it wakes.
 * `failed`: its last start didn't work. */
export type CloudWakeState = "asleep" | "dozing" | "waiting" | "failed";

/** Timers stand still while a Mac sleeps, so a long wait looks at the clock again on the way. */
const LONGEST_WAIT_MS = 30_000;

/** Why its last start failed. An ordinary stop keeps an older reason on the server, so connection trouble from while it
 * ran is no failed start. */
const startError = (doc: CloudWorkspaceDocument) =>
  doc.status === "stopped" && doc.error?.code === "live_connection_unavailable" ? null : doc.error;

/** What a cloud workspace that slept shows; null for one that runs, for Local folders and other computers, for a reader,
 * and from a server without the sleep rules. */
export function cloudWakeState(folder: string | null, now = Date.now()): CloudWakeState | null {
  const target = folder ? parseCloudWorkspaceKey(folder) : null, doc = target ? cloudWorkspaceDocument(target) : undefined;
  if (!folder || !target || doc?.wakesOnUseUntil === undefined) return null;
  if (doc.status === "failed" ? !canReadCloudWorkspace(doc) || !doc.capabilities.canWrite : !canOpenCloudWorkspace(target)) return null;
  if (doc.status === "waking") return "waiting";
  if (doc.status !== "stopped" && doc.status !== "failed") return null;
  const bridge = getActiveBridge();
  if (cloudWorkspaceLifecycleTask(target, "wake") || cloudWorkspaceLifecycleTask(target, "recover") || bridge instanceof WorkspaceRuntimeClient && bridge.isWakingWorkspace(folder)) return "waiting";
  // A refused start can leave it stopped, with the reason.
  if (doc.status === "failed" || startError(doc)) return "failed";
  return cloudWakesOnUse(doc, now) ? "dozing" : "asleep";
}

export function subscribeCloudWake(folder: string, listener: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined, offStatus = () => {};
  const changed = () => {
    clearTimeout(timer);
    listener();
    const target = parseCloudWorkspaceKey(folder), until = target ? cloudWorkspaceDocument(target)?.wakesOnUseUntil : null;
    if (until && cloudWakeState(folder) === "dozing") timer = setTimeout(changed, Math.min(Date.parse(until) - Date.now(), LONGEST_WAIT_MS));
  };
  const attach = () => {
    offStatus();
    const bridge = getActiveBridge();
    offStatus = bridge instanceof WorkspaceRuntimeClient ? bridge.onWorkspaceStatusChange(folder, changed) : () => {};
    changed();
  };
  const offBridge = onActiveBridgeChange(attach), offCatalog = subscribeCloudWorkspaces(changed),
    offRequests = subscribeCloudWorkspaceLifecycleRequests(changed);
  attach();
  return () => { clearTimeout(timer); offStatus(); offBridge(); offCatalog(); offRequests(); };
}

export function useCloudWake(folder: string | null | undefined): CloudWakeState | null {
  const cloud = folder && parseCloudWorkspaceKey(folder) ? folder : null;
  const read = useCallback(() => cloudWakeState(cloud), [cloud]);
  const subscribe = useCallback((listener: () => void) => (cloud ? subscribeCloudWake(cloud, listener) : () => {}), [cloud]);
  const state = useSyncExternalStore(subscribe, read, read), sleeps = state !== null && state !== "waiting";
  // A message wakes it on the server, before the workspace list says so.
  const sent = useSessionsStore(sessions => {
    const target = sleeps ? parseCloudWorkspaceKey(cloud) : null, root = target && cloudWorkspaceKey(target);
    return !!root && Object.entries(sessions.sessions).some(([id, slot]) =>
      (slot.cwd === root || slot.cwd?.startsWith(`${root}/`)) && cloudSendInFlight(slot, sessions.pendingLocalTurns[id]));
  });
  return sent ? "waiting" : state;
}

/** Why its last start failed, and whether this person may try again: the button stands for "Wake it to try again." */
export function useCloudStartFailure(folder: string | null | undefined): { reason?: string; canStart: boolean } | undefined {
  const read = useCallback(() => {
    const target = folder ? parseCloudWorkspaceKey(folder) : null;
    return target ? cloudWorkspaceDocument(target) : undefined;
  }, [folder]);
  const doc = useSyncExternalStore(subscribeCloudWorkspaces, read, read);
  return doc && { reason: startError(doc)?.message.replace(/ Wake it to try again\.$/, ""), canStart: doc.capabilities.canStart };
}

/** Its server runs the sleep rules, so a message waits for the workspace in the words of the wake. */
export function useCloudSleepRules(folder: string | null | undefined): boolean {
  const read = useCallback(() => {
    const target = folder ? parseCloudWorkspaceKey(folder) : null;
    return !!target && cloudWorkspaceDocument(target)?.wakesOnUseUntil !== undefined;
  }, [folder]);
  return useSyncExternalStore(subscribeCloudWorkspaces, read, read);
}
