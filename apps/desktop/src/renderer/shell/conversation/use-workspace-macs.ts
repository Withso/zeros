import { useCallback, useEffect, useState } from "react";
import type { LocalCommandMac } from "@zeros/protocol/local-commands";
import { ControlPlaneError } from "../../features/team/control-plane";
import { connectThisMac, disconnectMac, listWorkspaceMacs, localCommandDevice } from "../../platform/local-commands";
import { isElectron } from "../../platform/runtime";
import { SYNC_CHOOSE_ERRORS, chooseWorkspaceSyncFolder, enableWorkspaceSync, openWorkspaceSyncTerminal, revealWorkspaceSyncFolder, setWorkspaceSyncWanted,
  startWorkspaceSyncStatus, stopWorkspaceSync, useWorkspaceSyncStatus } from "../../platform/workspace-sync";
import { toast } from "../../shared/ui/primitives/elements";
import { connectWorkspaceMachine, disconnectWorkspaceMachine, listWorkspaceMachines, type WorkspaceMachine } from "../../platform/paired-machines";
import type { ConnectedMac, ThisMacSync } from "./connected-macs";

export function toConnectedMac(mac: LocalCommandMac, thisDeviceId: string | null): ConnectedMac {
  return { deviceId: mac.deviceId, name: mac.name, thisMac: mac.deviceId === thisDeviceId, reachable: mac.reachable,
    state: mac.active && mac.connected ? "active" : mac.connected ? "connected" : "available", ...(mac.expiresAt ? { expiresAt: Date.parse(mac.expiresAt) } : {}),
    ...(mac.syncing ? { syncing: true } : {}), ...(mac.syncWanted !== undefined ? { syncWanted: mac.syncWanted } : {}),
    ...(mac.machineId ? { machineId: mac.machineId } : {}), ...(mac.online !== undefined ? { online: mac.online } : {}) };
}

const RETRY_MS = [2_000, 5_000, 10_000, 30_000] as const;
/** Reads until the server answers, or says that there is nothing here for this person. */
function readUntilAnswered<T>(read: () => Promise<T>, accept: (value: T) => void): () => void {
  let stopped = false, failures = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => void read().then(value => { if (!stopped) accept(value); }, (error: unknown) => {
    if (stopped || (error instanceof ControlPlaneError && [403, 404].includes(error.status))) return;
    timer = setTimeout(next, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
  });
  next();
  return () => { stopped = true; clearTimeout(timer); };
}

/** Read only while the popup is open (no polling once answered, no VM wake), keyed by
 * workspace so another workspace's late reply never shows. Mac app only. */
export function useWorkspaceMacs(workspaceId: string | null, active: boolean, labels?: { repository: string; workspace: string }) {
  const [state, setState] = useState<{ key: string; macs: ConnectedMac[] } | null>(null);
  const [busy, setBusy] = useState<string | undefined>();
  const [syncBusy, setSyncBusy] = useState(false);
  const [paired, setPaired] = useState<{ key: string; machines: readonly WorkspaceMachine[] | null } | null>(null);
  const syncStatus = useWorkspaceSyncStatus(workspaceId);
  // This Mac's sync status is live only while the popup is open.
  useEffect(() => active && isElectron() ? startWorkspaceSyncStatus() : undefined, [active]);
  const load = useCallback(async (key: string) => {
    const [macs, device] = await Promise.all([listWorkspaceMacs(key), localCommandDevice()]);
    return macs.map(mac => toConnectedMac(mac, device?.deviceId ?? null));
  }, []);
  useEffect(() => {
    if (!active || !workspaceId || !isElectron()) return;
    const stops = [
      readUntilAnswered(() => load(workspaceId), macs => setState({ key: workspaceId, macs })),
      readUntilAnswered(() => listWorkspaceMachines(workspaceId), machines => setPaired({ key: workspaceId, machines })),
    ];
    return () => { for (const stop of stops) stop(); };
  }, [active, workspaceId, load]);
  const act = (deviceId: string, action: () => Promise<unknown>) => {
    if (!workspaceId) return;
    const key = workspaceId;
    setBusy(deviceId);
    void action().then(() => load(key)).then(macs => setState(current => current?.key === key || !current ? { key, macs } : current), () => {})
      .finally(() => setBusy(undefined));
  };
  /** The list is read again either way: a refusal usually means that it changed. */
  const machineAct = (machineId: string, action: (workspaceId: string, machineId: string) => Promise<unknown>, failed: string) => {
    if (!workspaceId) return;
    const key = workspaceId;
    setBusy(machineId);
    void action(key, machineId).catch(() => { toast.error(failed); }).then(() => listWorkspaceMachines(key))
      .then(machines => setPaired(current => current?.key === key || !current ? { key, machines } : current), () => {}).finally(() => setBusy(undefined));
  };
  const syncAct = (action: () => Promise<unknown>) => {
    if (!workspaceId) return;
    const key = workspaceId;
    setSyncBusy(true);
    void action().then(() => load(key)).then(macs => setState(current => current?.key === key || !current ? { key, macs } : current), () => {})
      .finally(() => setSyncBusy(false));
  };
  const sync: ThisMacSync = {
    status: syncStatus, busy: syncBusy,
    onEnable: () => syncAct(async () => {
      const result = await enableWorkspaceSync(workspaceId!, labels ?? { repository: "repository", workspace: workspaceId!.slice(0, 8) });
      if (!result.ok) toast.error(SYNC_CHOOSE_ERRORS[result.reason] ?? SYNC_CHOOSE_ERRORS.failed!, result.reason === "not_empty" ? { description: "Use Choose another folder… in the folder's menu." } : undefined);
    }),
    onChoose: () => syncAct(async () => {
      const result = await chooseWorkspaceSyncFolder(workspaceId!);
      if (!result.ok && result.reason !== "cancelled") toast.error(SYNC_CHOOSE_ERRORS[result.reason] ?? SYNC_CHOOSE_ERRORS.failed!);
    }),
    onStop: () => syncAct(() => stopWorkspaceSync(workspaceId!)),
    onOpenTerminal: () => { if (workspaceId) void openWorkspaceSyncTerminal(workspaceId).catch(() => toast.error("Couldn't open a terminal in the sync folder.")); },
    onReveal: () => { if (workspaceId) void revealWorkspaceSyncFolder(workspaceId).catch(() => toast.error("Couldn't open the sync folder in Finder.")); },
    onCopyPath: () => { const folder = syncStatus?.folder; if (folder) void navigator.clipboard.writeText(folder).then(() => toast.success("Path copied"), () => toast.error("Couldn't copy the path.")); },
  };
  return {
    sync,
    macs: state && state.key === workspaceId ? state.macs : null, busyDeviceId: busy,
    connect: (deviceId: string) => act(deviceId, () => connectThisMac(workspaceId!)),
    machines: paired && paired.key === workspaceId ? paired.machines : null,
    connectMachine: (machineId: string) => machineAct(machineId, connectWorkspaceMachine, "Couldn’t connect this machine."),
    disconnectMachine: (machineId: string) => machineAct(machineId, disconnectWorkspaceMachine, "Couldn’t disconnect this machine."),
    disconnect: (deviceId: string) => act(deviceId, () => disconnectMac(workspaceId!, deviceId)),
    setWanted: (deviceId: string, wanted: boolean) => act(deviceId, async () => {
      const result = await setWorkspaceSyncWanted(workspaceId!, deviceId, wanted);
      if (!result.ok) toast.error("Couldn't change that Mac's sync. Connect this Mac first.");
    }),
  };
}
