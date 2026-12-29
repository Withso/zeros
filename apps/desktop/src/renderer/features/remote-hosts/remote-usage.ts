import { createElement, useEffect } from "react";
import { useOwnMachines } from "../settings/machine-people-store";
import { controlPlane } from "../team/control-plane";
import { getOrganizationStoreGeneration, useActiveOrganizationContext, useTeams } from "../team/team-store";

export function RemoteUsage({ hosts }: { hosts: string }) {
  const { me } = useTeams();
  return hosts && me?.capabilities?.remoteUsage
    ? createElement(PersonalUsage, { key: me.user.id, hosts }) : null;
}

// Hiding the window unmounts this component. The previous request can still be in flight.
const pending = new Map<number, Promise<void>>();

function PersonalUsage({ hosts }: { hosts: string }) {
  const { organization } = useActiveOrganizationContext();
  const { own } = useOwnMachines(true);
  const selected = organization && !organization.isPersonal ? organization.id : null;
  const working = new Set(hosts.split(" "));
  const ids = own.filter(machine => working.has(machine.hostId)).map(machine => machine.machineId).sort().join(" ");
  useEffect(() => {
    if (!ids) return;
    const generation = getOrganizationStoreGeneration();
    let current = true;
    // Keep later selections last even when the previous request was slow.
    const next = (pending.get(generation) ?? Promise.resolve()).then(async () => {
      if (!current || generation !== getOrganizationStoreGeneration()) return;
      await controlPlane.selectUsage(ids.split(" "), selected);
    }).catch(() => {}).finally(() => {
      if (pending.get(generation) === next) pending.delete(generation);
    });
    pending.set(generation, next);
    return () => { current = false; };
  }, [ids, selected]);
  return null;
}
