// Installs remote workspace routing only while the internal feature is
// effectively on (staff role AND the flag), and asks Electron main to turn it
// on for this window. Main decides: it admits only the app window's current
// document for an account it entitles, and refuses every remote_hosts_* call
// and closes every session otherwise. Turning it off uninstalls the router first, so a
// remote id falls back to the gate 0 refusal and never to Local or Cloud.
import { useEffect } from "react";
import { isElectron, nativeInvoke, nativeListen } from "../../platform/runtime";
import { setRemoteRouter } from "../../platform/bridge/remote-router";
import {
  RemoteHostBridge,
  type RemoteHostCommands,
  type RemoteHostsMessage,
  type RemoteHostView,
} from "../../platform/bridge/remote-host-bridge";
import { isInternalFeatureActive, useInternalFeatureActive } from "../settings/internal-features";

type CallResult = { ok: boolean; reason?: string; result?: unknown };

/** Each command by its literal name: scripts/check-preload-allowlist.mjs reads these call sites. */
export const nativeRemoteHostCommands: RemoteHostCommands = {
  list: () => nativeInvoke<{ enabled: boolean; hosts: RemoteHostView[] }>("remote_hosts_list"),
  connect: hostId => nativeInvoke<CallResult>("remote_hosts_connect", { hostId }),
  read: (hostId, operation, destination, params) =>
    nativeInvoke<CallResult>("remote_hosts_read", { hostId, operation, ...(destination ? { destination } : {}), params }),
  operate: (hostId, operation, destination, params) =>
    nativeInvoke<CallResult>("remote_hosts_operate", { hostId, operation, destination, params }),
  answer: (hostId, answer, response) => nativeInvoke<CallResult>("remote_hosts_answer", { hostId, answer, response }),
  pending: hostId => nativeInvoke<CallResult>("remote_hosts_pending", { hostId }),
};

export function reportRemoteWorkspacesGate(enabled: boolean): Promise<{ enabled: boolean }> {
  return nativeInvoke<{ enabled: boolean }>("remote_hosts_feature", { enabled });
}

export interface RemoteWorkspacesRuntime {
  commands: RemoteHostCommands;
  report: (enabled: boolean) => Promise<unknown>;
  listen: (handler: (message: RemoteHostsMessage) => void) => Promise<() => void>;
  active: () => boolean;
}

const nativeRuntime: RemoteWorkspacesRuntime = {
  commands: nativeRemoteHostCommands,
  report: reportRemoteWorkspacesGate,
  listen: handler => nativeListen<RemoteHostsMessage>("remote-hosts", handler),
  active: () => isInternalFeatureActive("remoteWorkspaces"),
};

/**
 * Starts routing for one gate-on period and returns its teardown. The router
 * is installed before main is told, and removed before main is told it is
 * off, so no request can reach main through a router main has disowned.
 */
export function startRemoteWorkspaces(runtime: RemoteWorkspacesRuntime = nativeRuntime): () => void {
  let live = true;
  const bridge = new RemoteHostBridge({ commands: runtime.commands, active: () => live && runtime.active() });
  setRemoteRouter(bridge);
  let unlisten: (() => void) | null = null;
  void runtime.listen(message => {
    if (live) bridge.apply(message);
  }).then(stop => {
    if (live) unlisten = stop;
    else stop();
  });
  void runtime.report(true).then(() => (live ? bridge.refresh() : undefined)).catch(() => {});
  return () => {
    live = false;
    bridge.close();
    setRemoteRouter(null);
    unlisten?.();
    void runtime.report(false).catch(() => {});
  };
}

/** Renders nothing; mounted once in the app shell. */
export function RemoteWorkspacesSync(): null {
  const active = useInternalFeatureActive("remoteWorkspaces");
  useEffect(() => {
    if (!isElectron()) return;
    // Off is reported too: main may still hold this document's earlier "on".
    if (!active) {
      void reportRemoteWorkspacesGate(false).catch(() => {});
      return;
    }
    return startRemoteWorkspaces();
  }, [active]);
  return null;
}
