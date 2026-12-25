import { useMemo, useSyncExternalStore } from "react";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import type { RemoteArchivedRow, RemoteWorkspaceListRow } from "../../platform/bridge/remote-workspace-rows";
import { useMyUserId } from "../../platform/team-sharing-state";
import type { MachineWorkspaceList } from "../../shell/sidebar-machine-workspace";
import { getActiveOrganizationIdSnapshot, subscribeOrganizationSnapshots } from "../team/team-store";
import { machineShownHere } from "./machine-owner";
import { useRemoteMachines } from "./remote-workspaces-sync";

const NONE: readonly never[] = [];
const never = () => () => {};
const none = () => NONE;

const machineRow = ({ key, pairing, github, title, branch, updatedAt, hostId, repository, access }: Omit<RemoteArchivedRow, "archivedAt">, accountId: string | null) => ({
  key, pairing, github, label: title || branch, branch, ownerId: access?.owner?.accountId ?? null, updatedAt: updatedAt || null, mayShare: !!access?.visibility && access.owner?.accountId === accountId,
  repository: { key: `${hostId}:${repository.repositoryId}`, name: repository.name },
});

/** The sidebar's rows for the organization shown now. Undefined with no computer paired: then nothing is read and nothing there changes. */
export function useMachineWorkspaceList(activeKey: string | undefined, onOpen: (key: string) => void): MachineWorkspaceList | undefined {
  const paired = useRemoteMachines().length > 0, accountId = useMyUserId();
  const organizationId = useSyncExternalStore(subscribeOrganizationSnapshots, getActiveOrganizationIdSnapshot, getActiveOrganizationIdSnapshot);
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, activeRemoteHostBridge);
  const source = paired && accountId ? bridge?.rows : undefined;
  // Reading starts with the first listener, so there is none while nothing is paired.
  const [subscribe, view, archivedView] = useMemo(() => source ? [(listener: () => void) => source.subscribe(listener), () => source.view(), () => source.archived()] as const : [never, none, none] as const, [source]);
  const listed: readonly RemoteWorkspaceListRow[] = useSyncExternalStore(subscribe, view, none), away: readonly RemoteArchivedRow[] = useSyncExternalStore(subscribe, archivedView, none);
  const rows = useMemo(() => listed.filter(row => machineShownHere(row.organizationId, organizationId)).map(row => ({ ...machineRow(row, accountId), status: row.status })), [accountId, listed, organizationId]);
  const archived = useMemo(() => away.filter(row => machineShownHere(row.organizationId, organizationId)).map(row => ({ ...machineRow(row, accountId), archivedAt: row.archivedAt })), [accountId, away, organizationId]);
  return useMemo(() => source && accountId ? { accountId, organizationId, rows, archived, activeKey, onOpen } : undefined, [source, accountId, organizationId, rows, archived, activeKey, onOpen]);
}
