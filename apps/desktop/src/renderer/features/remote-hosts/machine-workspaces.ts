import { useMemo, useSyncExternalStore } from "react";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import type { RemoteWorkspaceListRow } from "../../platform/bridge/remote-workspace-rows";
import { useMyUserId } from "../../platform/team-sharing-state";
import type { MachineWorkspaceList } from "../../shell/sidebar-machine-workspace";
import { getActiveOrganizationIdSnapshot, subscribeOrganizationSnapshots } from "../team/team-store";
import { machineShownHere } from "./machine-owner";
import { useRemoteMachines } from "./remote-workspaces-sync";

const NONE: readonly RemoteWorkspaceListRow[] = [];
const never = () => () => {};
const none = () => NONE;

/** The sidebar's rows for the organization shown now. Undefined with no computer paired: then nothing is read and nothing there changes. */
export function useMachineWorkspaceList(activeKey: string | undefined, onOpen: (key: string) => void): MachineWorkspaceList | undefined {
  const machines = useRemoteMachines(), paired = machines.length > 0, accountId = useMyUserId();
  const organizationId = useSyncExternalStore(subscribeOrganizationSnapshots, getActiveOrganizationIdSnapshot, getActiveOrganizationIdSnapshot);
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, activeRemoteHostBridge);
  const source = paired && accountId ? bridge?.rows : undefined;
  // Reading starts with the first listener, so there is none while nothing is paired.
  const [subscribe, view] = useMemo(() => source ? [(listener: () => void) => source.subscribe(listener), () => source.view()] as const : [never, none] as const, [source]);
  const listed = useSyncExternalStore(subscribe, view, none);
  const rows = useMemo(() => listed.filter(row => machineShownHere(row.organizationId, organizationId)).map(({ key, pairing, github, title, branch, updatedAt, hostId, repository, access }) => ({
    key, pairing, github, label: title || branch, updatedAt: updatedAt || null, mayShare: !!access?.visibility && access.owner?.accountId === accountId,
    repository: { key: `${hostId}:${repository.repositoryId}`, name: repository.name },
  })), [accountId, listed, organizationId]);
  const unlisted = useSyncExternalStore(subscribe, () => !!source && machines.some(({ hostId, connected }) => {
    const owner = bridge?.host(hostId)?.organizationId;
    return !connected && source.gaveList(hostId) === false && (owner === undefined || machineShownHere(owner));
  }), () => false);
  return useMemo(() => source && accountId ? { accountId, organizationId, rows, unlisted, activeKey, onOpen } : undefined, [source, accountId, organizationId, rows, unlisted, activeKey, onOpen]);
}
