// Installs remote workspace routing only while the internal feature is
// effectively on (staff role AND the flag), and asks Electron main to turn it
// on for this window. Main decides: it admits only the app window's current
// document for an account it entitles, and refuses every remote_hosts_* call
// and closes every session otherwise. Turning it off uninstalls the router first, so a
// remote id falls back to the gate 0 refusal and never to Local or Cloud.
import { createElement, Fragment, useEffect, useSyncExternalStore } from "react";
import { MachinePermissionPrompt } from "../settings/machine-permission-prompt";
import { isElectron, nativeInvoke, nativeListen } from "../../platform/runtime";
import { onRemoteRouterChange, setRemoteRouter } from "../../platform/bridge/remote-router";
import {
  activeRemoteHostBridge,
  RemoteHostBridge,
  watchRemoteActivity,
  type RemoteHostCommands,
  type RemoteHostsMessage,
  type RemoteHostView,
} from "../../platform/bridge/remote-host-bridge";
import { myUserId } from "../../platform/team-sharing-state";
import { forgetTyped, retainCreates } from "./remote-create-here";
import { useShellTabs } from "../../shell/shell-tabs-store";
import { remoteProjectForFolder } from "../../state/remote-workspace-catalog";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { REMOTE_OPERATION_CATALOG_READ } from "@zeros/protocol/remote-operation-catalog";
import { RemotePairingClient, type RemotePairingCommands } from "../../platform/bridge/remote-host-pairing";
import { confirmRemoteWorkspaces, forgetRemoteWorkspaces, hideExpiredRemoteWorkspaces, nameRemoteChats } from "./open-remote-workspace";
import { isInternalFeatureActive, useInternalFeatureActive } from "../settings/internal-features";

type CallResult = { ok: boolean; reason?: string; result?: unknown };

/** Each command by its literal name: scripts/check-preload-allowlist.mjs reads these call sites. */
export const nativeRemoteHostCommands: RemoteHostCommands = {
  list: () => nativeInvoke<{ enabled: boolean; revalidating?: boolean; hosts: RemoteHostView[] }>("remote_hosts_list"),
  connect: hostId => nativeInvoke<CallResult>("remote_hosts_connect", { hostId }),
  disconnect: hostId => nativeInvoke<CallResult>("remote_hosts_disconnect", { hostId }),
  open: (hostId, workspaceId) => nativeInvoke<CallResult>("remote_hosts_open_workspace", { hostId, workspaceId }),
  operations: hostId => nativeInvoke<CallResult>("remote_hosts_read", { hostId, operation: REMOTE_OPERATION_CATALOG_READ, params: {} }),
  read: (hostId, operation, destination, params) =>
    nativeInvoke<CallResult>("remote_hosts_read", { hostId, operation, ...(destination ? { destination } : {}), params }),
  operate: (hostId, operation, destination, params) =>
    nativeInvoke<CallResult>("remote_hosts_operate", { hostId, operation, destination, params }),
  prompts: (chat, action) => nativeInvoke<CallResult>("remote_hosts_prompts", { ...chat, action }),
  history: action => nativeInvoke<CallResult>("remote_hosts_history", { ...action }),
  answer: (hostId, answer, response) => nativeInvoke<CallResult>("remote_hosts_answer", { hostId, answer, response }),
  pending: hostId => nativeInvoke<CallResult>("remote_hosts_pending", { hostId }),
  resync: hostId => nativeInvoke<CallResult>("remote_hosts_resync", { hostId }),
  uncertain: hostId => nativeInvoke<CallResult>("remote_hosts_uncertain", { hostId }),
  checkStatus: (hostId, operationId) => nativeInvoke<CallResult>("remote_hosts_uncertain_status", { hostId, operationId }),
  retry: (hostId, operationId) => nativeInvoke<CallResult>("remote_hosts_uncertain_retry", { hostId, operationId }),
  dismiss: (hostId, operationId) => nativeInvoke<CallResult>("remote_hosts_uncertain_dismiss", { hostId, operationId }),
};

/** Add a Mac, each command by its literal name. */
export const nativeRemotePairingCommands: RemotePairingCommands = {
  sshIdentity: identityFile => nativeInvoke<CallResult>("remote_hosts_ssh_identity", { identityFile }),
  scanSshHost: (host, port) => nativeInvoke<CallResult>("remote_hosts_ssh_scan", { host, port }),
  pair: request => nativeInvoke<CallResult & { pairingId?: string }>("remote_hosts_pair", { ...request }),
  answer: (pairingId, go) => nativeInvoke<CallResult>("remote_hosts_pair_answer", { pairingId, go }),
  cancel: pairingId => nativeInvoke<CallResult>("remote_hosts_pair_cancel", { pairingId }),
  pairings: () => nativeInvoke<CallResult>("remote_hosts_pairings"),
  recover: (alias, controllerId) => nativeInvoke<CallResult>("remote_hosts_pair_recover", { alias, controllerId }),
  abandon: alias => nativeInvoke<CallResult>("remote_hosts_pair_abandon", { alias }),
  forget: (hostId, pairing) => nativeInvoke<CallResult>("remote_hosts_forget", { hostId, ...(pairing && { pairing }) }),
};

export function reportRemoteWorkspacesGate(enabled: boolean): Promise<{ enabled: boolean }> {
  return nativeInvoke<{ enabled: boolean }>("remote_hosts_feature", { enabled });
}

export interface RemoteWorkspacesRuntime {
  commands: RemoteHostCommands;
  pairing: RemotePairingCommands;
  report: (enabled: boolean) => Promise<unknown>;
  listen: (handler: (message: RemoteHostsMessage) => void) => Promise<() => void>;
  active: () => boolean;
  /** Waits before asking main again when it could not read the account's role (a failed read, not a no). */
  retryDelaysMs?: readonly number[];
}

const ENABLE_RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000, 30_000];

const nativeRuntime: RemoteWorkspacesRuntime = {
  commands: nativeRemoteHostCommands,
  pairing: nativeRemotePairingCommands,
  report: reportRemoteWorkspacesGate,
  listen: handler => nativeListen<RemoteHostsMessage>("remote-hosts", handler),
  active: () => isInternalFeatureActive("remoteWorkspaces"),
};

export type RemoteMachine = Pick<RemoteHostView, "hostId" | "pairing" | "name" | "connected" | "reconnects" | "historyProhibited">;
const empty: readonly RemoteMachine[] = [];
let machines = empty;
const machineListeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  machineListeners.add(listener);
  return () => { machineListeners.delete(listener); };
};

export const remoteMachines = () => machines;
export function useRemoteMachines() {
  const active = useInternalFeatureActive("remoteWorkspaces");
  const rows = useSyncExternalStore(subscribe, remoteMachines, () => empty);
  return active ? rows : empty;
}

export async function connectMachine(machine: RemoteMachine) {
  if (machine.connected || !machines.includes(machine)) return;
  return activeRemoteHostBridge()?.connect(machine.hostId);
}

/** For one that is connected, or that the app would connect by itself. */
export async function disconnectMachine(machine: RemoteMachine): Promise<{ ok: boolean; reason?: string } | undefined> {
  if (!(machine.connected || machine.reconnects) || !machines.includes(machine)) return;
  return activeRemoteHostBridge()?.disconnect(machine.hostId);
}

/**
 * Starts routing for one gate-on period and returns its teardown. The router
 * is installed before main is told, and removed before main is told it is
 * off, so no request can reach main through a router main has disowned.
 */
export function startRemoteWorkspaces(runtime: RemoteWorkspacesRuntime = nativeRuntime): () => void {
  let live = true;
  const bridge = new RemoteHostBridge({
    commands: runtime.commands,
    active: () => live && runtime.active(),
    hostsChanged(listed) {
      const hosts = [...listed];
      if (activeRemoteHostBridge() !== bridge) return;
      retainCreates(new Set(hosts.map(host => host.hostId)));
      machines = hosts.filter(host => host.carrier !== "local")
        .map(({ hostId, pairing, name, connected, reconnects, historyProhibited }) =>
          ({ hostId, pairing, name, connected, ...(reconnects && { reconnects }), ...(historyProhibited && { historyProhibited }) }));
      for (const listener of machineListeners) listener();
    },
  });
  const pairing = new RemotePairingClient({ commands: runtime.pairing, active: () => live && runtime.active() });
  setRemoteRouter(bridge);
  setActivePairing(pairing);
  const unname = onRemoteRouterChange(frame => {
    const { type, kinds = [], workspaceIds = [] } = (frame ?? {}) as { type?: string; kinds?: string[]; workspaceIds?: string[] };
    if (type === "DB_CHANGED" && kinds.includes("workspaces")) for (const key of workspaceIds) void nameRemoteChats(bridge, key);
  });
  let unlisten: (() => void) | null = null;
  void runtime.listen(message => {
    if (!live) return;
    bridge.apply(message);
    // Forgetting a computer, or losing one workspace on it, takes what it sent out of the window.
    if (message.kind === "hosts") {
      forgetTyped(myUserId(), message.enabled ? message.hosts : null);
      forgetRemoteWorkspaces(({ hostId }) => bridge.host(hostId) !== undefined);
      hideExpiredRemoteWorkspaces(bridge);
      void confirmRemoteWorkspaces(bridge);
    }
    if (message.kind === "access") forgetRemoteWorkspaces(({ hostId, workspaceId }) => hostId !== message.hostId || !message.removed.includes(workspaceId));
    pairing.apply(message);
  }).then(stop => {
    if (live) unlisten = stop;
    else stop();
  });
  // Main stays the judge: a refused or failed turn-on is asked again only a bounded number of times, and only
  // when main could not read the role. A "no" is final for this gate-on period.
  const delays = runtime.retryDelaysMs ?? ENABLE_RETRY_DELAYS_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let partial = false;
  const enable = (attempt: number): void => {
    void runtime.report(true).then(
      result => {
        if (!live) return;
        const { enabled, reason } = (result ?? {}) as { enabled?: unknown; reason?: unknown };
        const unread = reason === "entitlement-unknown";
        // On, but only for a host on this computer: asked again until main can read the role.
        partial = enabled === true && unread;
        if (enabled === true) pairing.enable();
        if (enabled !== false || !unread) void bridge.refresh().catch(() => {});
        if (unread) retry(attempt);
      },
      () => {
        if (live) retry(attempt);
      },
    );
  };
  const retry = (attempt: number): void => {
    const delay = delays[partial ? Math.min(attempt, delays.length - 1) : attempt];
    if (delay === undefined) return;
    timer = setTimeout(() => {
      timer = null;
      if (live) enable(attempt + 1);
    }, delay);
  };
  enable(0);
  return () => {
    if (timer !== null) clearTimeout(timer);
    live = false;
    unname();
    bridge.close();
    pairing.close();
    setRemoteRouter(null);
    forgetRemoteWorkspaces();
    setActivePairing(null);
    unlisten?.();
    void runtime.report(false).catch(() => {});
  };
}

let activePairing: RemotePairingClient | null = null;
const pairingListeners = new Set<() => void>();

function setActivePairing(next: RemotePairingClient | null): void {
  activePairing = next;
  for (const listener of [...pairingListeners]) listener();
}

/** The Add a Mac client while remote workspaces are on for this window; null otherwise. */
export function activeRemotePairing(): RemotePairingClient | null {
  return activePairing;
}

/** Calls `listener` whenever the active Add a Mac client is installed or removed. */
export function subscribeActiveRemotePairing(listener: () => void): () => void {
  pairingListeners.add(listener);
  return () => pairingListeners.delete(listener);
}

const subscribeVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};
const documentVisible = () => document.visibilityState !== "hidden";
const watchHosts = (hostIds: string[]) => nativeInvoke("remote_hosts_watch", { hostIds });

/** Tells main whose silence matters now: a visible window's, with a workspace open there or an agent at work. */
export function RemoteAttention({ watch = watchHosts }: { watch?: (hostIds: string[]) => Promise<unknown> }) {
  const machines = useRemoteMachines(), { tabs } = useShellTabs();
  const visible = useSyncExternalStore(subscribeVisibility, documentVisible);
  const busy = useSyncExternalStore(watchRemoteActivity, () => activeRemoteHostBridge()?.busyHosts().join(" ") ?? "");
  const open = new Set(busy.split(" "));
  for (const { destination } of tabs) if (destination.kind === "workspace") {
    const project = remoteProjectForFolder(destination.folder);
    if (project) open.add(parseRemoteWorkspaceKey(project.id)!.hostId);
  }
  const watched = visible ? machines.filter(({ hostId, connected }) => connected && open.has(hostId)).map(({ hostId }) => hostId).join(" ") : "";
  useEffect(() => {
    void watch(watched ? watched.split(" ") : []).catch(() => {});
  }, [watch, watched]);
  return null;
}

export function RemoteWorkspacesSync() {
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
  return active && isElectron() ? createElement(Fragment, null, createElement(MachinePermissionPrompt), createElement(RemoteAttention)) : null;
}
