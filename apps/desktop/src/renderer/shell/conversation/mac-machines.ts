import type { ConnectedMac } from "./connected-macs";

/** One row of the Macs list. A connected registration is always its own row:
 * it is a separate command target with its own connection and sync, so acting
 * on one never touches another. */
export interface MacRowModel {
  key: string;
  mac: ConnectedMac;
  /** Known only from a control plane with mac-machines-v1. */
  online: boolean | undefined;
  /** A further Zeros app on a machine whose identity is verified by machine id. */
  anotherApp: boolean;
}

const RANK: Record<ConnectedMac["state"], number> = { active: 2, connected: 1, available: 0 };

/** Registrations group by machine id. One without an id (a desktop or control
 * plane that predates it) joins the one machine of its name, or else groups by
 * name: different Macs can share a default name such as "Apple Virtual Machine 1".
 * Within a machine, This Mac and each connected registration get a row; the
 * remaining, unconnected registrations fold into one row only when none did. */
export function groupMacMachines(macs: readonly ConnectedMac[]): { primary: MacRowModel[]; other: MacRowModel[] } {
  const groups = new Map<string, ConnectedMac[]>(), byName = new Map<string, Set<string>>();
  const add = (key: string, mac: ConnectedMac) => { const list = groups.get(key); if (list) list.push(mac); else groups.set(key, [mac]); };
  for (const mac of macs) if (mac.machineId) {
    const key = `machine:${mac.machineId}`;
    add(key, mac);
    byName.set(mac.name, (byName.get(mac.name) ?? new Set()).add(key));
  }
  for (const mac of macs) if (!mac.machineId) {
    const named = byName.get(mac.name);
    add(named?.size === 1 ? [...named][0]! : `name:${mac.name}`, mac);
  }
  const machines = [...groups.values()].map(members => {
    const thisMac = members.find(member => member.thisMac);
    const connected = members.filter(member => member !== thisMac && member.state !== "available")
      .sort((a, b) => RANK[b.state] - RANK[a.state] || a.deviceId.localeCompare(b.deviceId));
    const shown = [...(thisMac ? [thisMac] : []), ...connected];
    const rows: MacRowModel[] = shown.map((mac, index) => ({ key: mac.deviceId, mac,
      // A connected row's dot is that registration's own reachability, so it never contradicts "offline".
      online: mac.thisMac ? mac.state === "available" || mac.reachable : mac.reachable,
      anotherApp: index > 0 && !!mac.machineId && mac.machineId === shown[0]!.machineId }));
    if (!rows.length) {
      const mac = [...members].sort((a, b) => Number(!!b.online) - Number(!!a.online))[0]!;
      const known = members.some(member => member.online !== undefined);
      rows.push({ key: mac.deviceId, mac, anotherApp: false, online: members.some(member => member.online) ? true : known ? false : undefined });
    }
    return { rows, thisMac: !!thisMac, rank: Math.max(...rows.map(row => RANK[row.mac.state])), name: rows[0]!.mac.name, online: !!rows[0]!.online };
  });
  const primary = machines.filter(machine => machine.thisMac || machine.rank > 0)
    .sort((a, b) => Number(b.thisMac) - Number(a.thisMac) || b.rank - a.rank || a.name.localeCompare(b.name));
  const other = machines.filter(machine => !primary.includes(machine))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  return { primary: primary.flatMap(machine => machine.rows), other: other.flatMap(machine => machine.rows) };
}
