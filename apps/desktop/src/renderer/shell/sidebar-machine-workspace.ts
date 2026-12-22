import { parseRemoteWorkspaceKey, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteMachine } from "../features/remote-hosts/remote-workspaces-sync";

type MachineRow = { key: string; pairing: string; projectId: string; label: string; updatedAt: number };
export type MachineWorkspace = MachineRow & { machine: RemoteMachine };

export interface MachineWorkspaceList {
  accountId: string;
  organizationId: string | null;
  rows: readonly MachineRow[];
  activeKey?: string;
  onOpen(key: string): void;
}

// Only the directory can associate a host checkout with a project. Labels and local paths are not identities.
export function machineRows(source: MachineWorkspaceList | undefined, machines: readonly RemoteMachine[],
  accountId: string | null | undefined, organizationId: string | null): MachineWorkspace[] {
  if (!source || !accountId || source.accountId !== accountId || source.organizationId !== organizationId) return [];
  const byHost = new Map(machines.map(machine => [machine.hostId, machine]));
  const known = new Map<string, MachineWorkspace | null>();
  for (const row of source.rows) {
    let target;
    try { target = parseRemoteWorkspaceKey(row.key); } catch { continue; }
    if (!target || remoteWorkspaceKey(target) !== row.key) continue;
    const machine = byHost.get(target.hostId);
    if (!machine || machine.pairing !== row.pairing) continue;
    known.set(row.key, known.has(row.key) ? null : { ...row, machine });
  }
  return [...known.values()].filter(row => row !== null);
}
