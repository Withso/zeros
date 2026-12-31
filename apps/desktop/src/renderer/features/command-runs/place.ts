import { parseRemoteWorkspaceKey, remoteScopedId } from "@zeros/protocol/remote-host";
import { TERMINAL_COMMANDS_CAPABILITY } from "@zeros/protocol/terminal-command";
import { getActiveBridge, onActiveBridgeChange } from "../../platform/bridge/active-bridge";
import { cloudScopedId, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { onDirectPtyReconnected } from "../../platform/bridge/direct-terminals";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { WorkspaceRuntimeClient } from "../../platform/bridge/workspace-runtime-client";
import { canReadCloudWorkspace, cloudWorkspaceDocument, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { requestCloudWorkspaceOpen } from "../../state/cloud-workspace-open-intent";
import { canOpenCloudWorkspace } from "../../state/cloud-workspace-wake";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { cloudWakeState, subscribeCloudWake } from "../../state/use-cloud-wake";
import { followRemoteRows } from "../../state/use-remote-change";

/** As long as a message waits for a cloud workspace to start. */
const WAKE_MS = 15 * 60_000;

/** Whether the computer that `cwd` is on answers now. */
export function placeOnline(cwd: string): boolean {
  const bridge = getActiveBridge();
  return (bridge instanceof WorkspaceRuntimeClient ? bridge.statusForWorkspace(cwd) : bridge?.status) === "connected";
}

/** Whether terminals there can start with a command, as far as a connected engine says. Not for other computers. */
function startsCommands(cwd: string): boolean {
  const bridge = getActiveBridge();
  if (!bridge?.supportsEngineCapability?.(TERMINAL_COMMANDS_CAPABILITY, cwd)) return false;
  return !!parseCloudWorkspaceKey(cwd) || bridge.executionIdentity?.kind === "local";
}

/** A cloud workspace whose machine is off. */
export function placeGone(cwd: string): boolean {
  const target = parseCloudWorkspaceKey(cwd), status = target ? cloudWorkspaceDocument(target)?.status : undefined;
  return (status === "stopped" || status === "failed" || status === "archived") && !placeOnline(cwd);
}

export function followPlace(cwd: string, listener: (resumed: boolean) => void): () => void {
  const changed = () => listener(false), cloud = !!parseCloudWorkspaceKey(cwd);
  let stop = () => {};
  const attach = () => {
    stop();
    const bridge = getActiveBridge(), ready = bridge?.on("ENGINE_READY", changed);
    const status = bridge instanceof WorkspaceRuntimeClient ? bridge.onWorkspaceStatusChange(cwd, changed) : bridge?.onStatusChange?.(changed);
    stop = () => { ready?.(); status?.(); };
  };
  attach();
  const offs = [onActiveBridgeChange(() => { attach(); listener(true); }), ...(cloud ? [onDirectPtyReconnected(cwd, () => listener(true)), subscribeCloudWorkspaces(changed)] : [])];
  return () => { stop(); for (const off of offs) off(); };
}

export function terminalIn(cwd: string, name: string): string {
  const cloud = parseCloudWorkspaceKey(cwd);
  if (cloud) return cloudScopedId(cloud, name);
  const remote = parseRemoteWorkspaceKey(cwd);
  return remote ? remoteScopedId(remote, name) : name;
}

/** Wakes a cloud workspace as its message box does, and says whether a command can start there. */
export function wakePlace(cwd: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    let woke = false;
    const offs: (() => void)[] = [];
    const done = (ready: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      for (const off of offs.splice(0)) off();
      resolve(ready);
    };
    const aborted = () => done(false);
    const look = () => {
      if (placeOnline(cwd)) return done(startsCommands(cwd));
      const state = cloudWakeState(cwd);
      if (state === "waiting") woke = true;
      else if (state === "failed" || (state !== null && woke)) done(false);
    };
    const timer = setTimeout(aborted, WAKE_MS);
    signal.addEventListener("abort", aborted);
    if (signal.aborted) return done(false);
    requestCloudWorkspaceOpen(cwd, "use");
    offs.push(followPlace(cwd, look), subscribeCloudWake(cwd, look));
    look();
  });
}

/** Whether Run works in a workspace: `wakes` when the click wakes it first, `asleep` when only its own button does, `away` for another
 * computer that isn't connected. Null: this person can't open a terminal there, or it can't start with a command. */
export type PlaceState = "ready" | "wakes" | "asleep" | "away" | null;

export function placeState(folder: string): PlaceState {
  if (isRemoteDestinationValue(folder)) {
    const may = activeRemoteHostBridge()?.mayChange(folder, "PTY_CREATE");
    return may === "yes" ? "ready" : may === "not-connected" ? "away" : null;
  }
  const cloud = parseCloudWorkspaceKey(folder);
  if (!cloud) return startsCommands(folder) ? "ready" : null;
  const doc = cloudWorkspaceDocument(cloud);
  if (!doc?.capabilities.canWrite || !canReadCloudWorkspace(doc) || doc.status === "archived") return null;
  if (placeOnline(folder)) return startsCommands(folder) ? "ready" : null;
  const wake = cloudWakeState(folder);
  return wake === "asleep" || wake === "failed" || !canOpenCloudWorkspace(cloud) ? "asleep" : "wakes";
}

export function followPlaceState(folder: string, listener: () => void): () => void {
  if (isRemoteDestinationValue(folder)) return followRemoteRows(listener);
  const offs = [followPlace(folder, listener), ...(parseCloudWorkspaceKey(folder) ? [subscribeCloudWake(folder, listener)] : [])];
  return () => { for (const off of offs) off(); };
}
