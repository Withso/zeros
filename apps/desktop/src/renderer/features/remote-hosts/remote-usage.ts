import { createElement, useEffect, useRef } from "react";
import { useOwnMachines } from "../settings/machine-people-store";
import { controlPlane } from "../team/control-plane";
import { getOrganizationStoreGeneration, useActiveOrganizationContext, useTeams } from "../team/team-store";

type View = { hosts: string; online?: string };

export function RemoteUsage({ hosts, online }: View) {
  const { me } = useTeams();
  return hosts && me?.capabilities?.remoteUsage
    ? createElement(PersonalUsage, { key: me.user.id, hosts, online }) : null;
}

// Hiding the window unmounts this component. The previous request can still be in flight.
const pending = new Map<number, Promise<void>>();

function PersonalUsage({ hosts, online }: View) {
  const { organization } = useActiveOrganizationContext();
  const { own } = useOwnMachines(true);
  const selected = organization && !organization.isPersonal ? organization.id : null;
  const status = online?.split(" ");
  const working = new Map(hosts.split(" ").map((id, index) => [id, status?.[index] === "true"]));
  const ids = own.filter(machine => working.has(machine.hostId)).map(machine => machine.machineId).sort().join(" ");
  const connected = own.filter(machine => working.get(machine.hostId)).map(machine => machine.machineId).sort().join(" ");
  return ids ? createElement(Report, { key: JSON.stringify([ids, selected]), ids, selected, connected }) : null;
}

function Report({ ids, selected, connected }: { ids: string; selected: string | null; connected: string }) {
  const previous = useRef<Set<string> | null>(null);
  const confirmed = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const before = previous.current;
    const online = connected ? connected.split(" ") : [];
    previous.current = new Set(online);
    if (before && !online.some(id => !before.has(id))) return;
    const generation = getOrganizationStoreGeneration();
    // Keep later selections last. A reconnection during a request retries only if it failed.
    const next = (pending.get(generation) ?? Promise.resolve()).then(async () => {
      if (!mounted.current || confirmed.current || generation !== getOrganizationStoreGeneration()) return;
      await controlPlane.selectUsage(ids.split(" "), selected);
      confirmed.current = true;
    }).catch(() => {}).finally(() => {
      if (pending.get(generation) === next) pending.delete(generation);
    });
    pending.set(generation, next);
  }, [ids, selected, connected]);
  return null;
}
