import { createElement, useEffect, useRef } from "react";
import { useOwnMachines } from "../settings/machine-people-store";
import { controlPlane } from "../team/control-plane";
import { getOrganizationStoreGeneration, useActiveOrganizationContext, useTeams } from "../team/team-store";

export function RemoteUsage({ hosts }: { hosts: string }) {
  const { me } = useTeams();
  return hosts && me?.capabilities?.remoteUsage
    ? createElement(PersonalUsage, { key: me.user.id, hosts }) : null;
}

function PersonalUsage({ hosts }: { hosts: string }) {
  const { organization } = useActiveOrganizationContext();
  const { own } = useOwnMachines(true);
  const selected = organization && !organization.isPersonal ? organization.id : null;
  const working = new Set(hosts.split(" "));
  const ids = own.filter(machine => working.has(machine.hostId)).map(machine => machine.machineId).sort().join(" ");
  const pending = useRef(Promise.resolve());
  useEffect(() => {
    if (!ids) return;
    const generation = getOrganizationStoreGeneration();
    let current = true;
    // Keep later selections last even when the previous request was slow.
    pending.current = pending.current.then(async () => {
      if (!current || generation !== getOrganizationStoreGeneration()) return;
      await Promise.allSettled(ids.split(" ").map(id => controlPlane.selectUsage(id, selected)));
    });
    return () => { current = false; };
  }, [ids, selected]);
  return null;
}
