import { parseRemoteWorkspaceKey, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { githubRepository, repositoryOriginKey } from "../state/project-identity";
import { LIFECYCLE_STATUSES } from "../shared/lib/workspace-status";
import type { Workspace } from "../platform/git";
import { remoteWorkspaceRow } from "../platform/bridge/remote-panel-requests";
import type { Project } from "../state/projects-store";
import type { RemoteMachine } from "../features/remote-hosts/remote-workspaces-sync";

type MachineRow = {
  key: string; pairing: string; label: string; branch: string; status?: string; updatedAt: number | null; mayShare: boolean;
  /** Whose it is, on a computer with a list of people. Null: nobody says. */
  ownerId?: string | null;
  /** "owner/name", as the computer's owner named it. The only thing that places a row under a project. */
  github: string | null;
  /** Its own name on that computer, for a row no project here stands for. */
  repository: { key: string; name: string };
};
/** `workspace`: the same row as the shared sidebar row reads it. */
export type MachineWorkspace = MachineRow & { machine: RemoteMachine; projectId: string | null; workspace: Workspace };

export interface MachineWorkspaceList {
  accountId: string;
  organizationId: string | null;
  rows: readonly MachineRow[];
  activeKey?: string;
  onOpen(key: string): void;
}

export interface MachineGroup { key: string; label: string; rows: MachineWorkspace[] }
/** Rows under no project shown here, by the computer and repository they are in: two of one name stay apart. */
export function machineGroups(rows: readonly MachineWorkspace[]): MachineGroup[] {
  const groups = new Map<string, MachineGroup>();
  for (const row of rows) {
    const key = `machine-repository:${row.repository.key}`, group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { key, label: row.repository.name, rows: [row] });
  }
  return [...groups.values()];
}

// Labels, folder names and local paths are not identities.
export function machineRows(source: MachineWorkspaceList | undefined, machines: readonly RemoteMachine[],
  accountId: string | null | undefined, organizationId: string | null, projects: readonly Pick<Project, "id" | "originUrl">[]): MachineWorkspace[] {
  if (!source || !accountId || source.accountId !== accountId || source.organizationId !== organizationId) return [];
  const projectOf = new Map<string, string>();
  for (const { id, originUrl } of projects) {
    const origin = githubRepository(originUrl) && repositoryOriginKey(originUrl);
    if (origin && !projectOf.has(origin)) projectOf.set(origin, id);
  }
  const byHost = new Map(machines.map(machine => [machine.hostId, machine]));
  const known = new Map<string, MachineWorkspace | null>();
  for (const row of source.rows) {
    let target;
    try { target = parseRemoteWorkspaceKey(row.key); } catch { continue; }
    if (!target || remoteWorkspaceKey(target) !== row.key) continue;
    const machine = byHost.get(target.hostId);
    if (!machine || machine.pairing !== row.pairing) continue;
    known.set(row.key, known.has(row.key) ? null : { ...row, machine, projectId: projectOf.get(repositoryOriginKey(row.github) ?? "") ?? null,
      workspace: { ...remoteWorkspaceRow(target, { title: row.label, branch: row.branch }), status: LIFECYCLE_STATUSES.find(({ value }) => value === row.status)?.value ?? "in-progress", lastActiveAt: row.updatedAt } });
  }
  return [...known.values()].filter(row => row !== null);
}
