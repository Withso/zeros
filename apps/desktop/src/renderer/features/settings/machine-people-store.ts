import { useMemo, useSyncExternalStore } from "react";
import type { RemoteMachine, RemoteMachineDetail } from "@zeros/protocol/remote-machines";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { CONTROL_PLANE_URL, controlPlane, ControlPlaneError, type TeamMember } from "../team/control-plane";
import { getOrganizationStoreGeneration, getTeamStoreState, subscribeOrganizationSnapshots } from "../team/team-store";
import { useComputersActive } from "../remote-hosts/computers-gate";

/** The organization store's generation moves with the account, so one account's answers never paint for another. */
const keyed = (...parts: (string | null)[]) => JSON.stringify([CONTROL_PLANE_URL, getOrganizationStoreGeneration(), ...parts]);
const machines = new KeyedAsyncCache<readonly RemoteMachine[]>({ maxEntries: 4 });
/** Null: this account may not administer it, or not any more. */
const details = new KeyedAsyncCache<RemoteMachineDetail | null>({ maxEntries: 16 });
const members = new KeyedAsyncCache<readonly TeamMember[]>({ maxEntries: 8 });

const refusedAs = <T>(value: T, ...statuses: number[]) => (error: unknown): T => {
  if (error instanceof ControlPlaneError && statuses.includes(error.status)) return value;
  throw error;
};

const listMachines = () => controlPlane.listMachines().catch(refusedAs<RemoteMachine[]>([], 404));

/** Organization computers this account administers, by host. Empty while Zeros offers none or can't say. */
export function useAdministeredMachines(surfaceActive: boolean): ReadonlyMap<string, RemoteMachine> {
  const active = useComputersActive() && !!CONTROL_PLANE_URL;
  const { data } = useRecoveringRead(machines, active ? keyed() : null, listMachines,
    { enabled: surfaceActive, maxAgeMs: 30_000 });
  return useMemo(() => new Map((active && data || []).filter(row => row.administer && row.kind === "organization").map(row => [row.hostId, row])), [active, data]);
}

/** The same for one, as last heard. */
export const administersHost = (hostId: string): boolean => !!machines.peekSnapshot(keyed()).data?.some(row => row.hostId === hostId && row.administer);

/** The person's own computers, wherever they are added. */
export function useOwnMachines(surfaceActive: boolean) {
  const active = useComputersActive() && !!CONTROL_PLANE_URL;
  const { data, error, refresh } = useRecoveringRead(machines, active ? keyed() : null, listMachines,
    { enabled: surfaceActive, maxAgeMs: 30_000 });
  const own = useMemo(() => (active && data || []).filter(row => row.administer && row.kind === "personal"), [active, data]);
  return { own, known: !active || !!data || !!error, failed: active && !data && !!error, refresh };
}

/** This Mac just added a computer, which the list may not have yet. */
export const machineAdded = () => machines.invalidate(keyed());

/** Leaves the list at once, as it has left the account. */
export const dropMachine = (machineId: string) => dropWhere(row => row.machineId === machineId);
export const dropHost = (hostId: string) => dropWhere(row => row.hostId === hostId);
function dropWhere(left: (row: RemoteMachine) => boolean) {
  const key = keyed(), listed = machines.getSnapshot(key).data;
  if (listed) machines.setData(key, listed.filter(row => !left(row)));
}

/** The organization of each enrolled computer this account may use. Null while Zeros hasn't said. */
export function useMachineOrganizations(active: boolean): ReadonlyMap<string, string | null> | null {
  const { data } = useRecoveringRead(machines, active && CONTROL_PLANE_URL ? keyed() : null, listMachines, { enabled: active, maxAgeMs: 30_000 });
  return useMemo(() => data ? new Map(data.map(row => [row.hostId, row.organizationId])) : null, [data]);
}

/** What an organization of this person is called. */
export function useOrganizationName(organizationId: string | null | undefined): string | undefined {
  const read = () => organizationId ? getTeamStoreState().me?.organizations?.find(({ id }) => id === organizationId)?.name : undefined;
  return useSyncExternalStore(subscribeOrganizationSnapshots, read, read);
}

export function useMachineDetail(machineId: string, surfaceActive: boolean) {
  const key = keyed(machineId);
  const read = () => controlPlane.machine(machineId).catch(refusedAs(null, 403, 404));
  return { ...useRecoveringRead(details, key, read, { enabled: surfaceActive, maxAgeMs: 30_000 }), reload: () => details.load(key, read, { force: true }) };
}

/** Emails and roles, which only the organization's own list has: a computer is never told them. */
export function useOrganizationMembers(organizationId: string | null, active: boolean): ReadonlyMap<string, TeamMember> | null {
  const { data } = useRecoveringRead(members, active && organizationId ? keyed(organizationId) : null,
    async () => (await controlPlane.listMembers(organizationId!)).members, { enabled: active, maxAgeMs: 30_000 });
  return useMemo(() => data ? new Map(data.map(member => [member.id, member])) : null, [data]);
}
