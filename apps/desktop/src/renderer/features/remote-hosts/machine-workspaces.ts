import { useMemo, useSyncExternalStore } from "react";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { useMyUserId } from "../../platform/team-sharing-state";
import type { MachineWorkspaceList } from "../../shell/sidebar-machine-workspace";
import { getActiveOrganizationIdSnapshot, subscribeOrganizationSnapshots } from "../team/team-store";
import { useRemoteMachines } from "./remote-workspaces-sync";

/** What the bridge lists of every paired computer: connected, kept from before it went off, or saved on this device. */
export interface RemoteWorkspaceRows {
  subscribe(listener: () => void): () => void;
  view(): readonly {
    key: string; pairing: string; hostId: string; title: string | null; branch: string; github: string | null; updatedAt: number; mayShare: boolean;
    repository: { repositoryId: string; name: string };
    /** Null: a personal computer. Undefined: not known yet. */
    organizationId?: string | null;
  }[];
}
const NONE: ReturnType<RemoteWorkspaceRows["view"]> = [];

/** The sidebar's rows for the organization shown now. Undefined with no computer paired: then nothing is read and nothing there changes. */
export function useMachineWorkspaceList(activeKey: string | undefined, onOpen: (key: string) => void): MachineWorkspaceList | undefined {
  const machines = useRemoteMachines(), accountId = useMyUserId();
  const organizationId = useSyncExternalStore(subscribeOrganizationSnapshots, getActiveOrganizationIdSnapshot, getActiveOrganizationIdSnapshot);
  // Machines are only ever listed by the bridge that is active now, so a new one brings a new list.
  const source = useMemo(() => machines.length && accountId ? (activeRemoteHostBridge() as { rows?: RemoteWorkspaceRows } | null)?.rows : undefined, [machines, accountId]);
  const listed = useSyncExternalStore(source?.subscribe ?? never, source?.view ?? none, none);
  const rows = useMemo(() => listed.filter(row => row.organizationId === organizationId).map(row => ({
    key: row.key, pairing: row.pairing, github: row.github, label: row.title || row.branch, updatedAt: row.updatedAt || null, mayShare: row.mayShare,
    repository: { key: `${row.hostId}:${row.repository.repositoryId}`, name: row.repository.name },
  })), [listed, organizationId]);
  return useMemo(() => source && accountId ? { accountId, organizationId, rows, activeKey, onOpen } : undefined, [source, accountId, organizationId, rows, activeKey, onOpen]);
}
const never = () => () => {};
const none = () => NONE;
