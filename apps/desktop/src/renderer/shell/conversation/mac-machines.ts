import type { ConnectedMac } from "./connected-macs";

/** One physical Mac: every registration (app channel, dev instance, reinstall)
 * the person signed in to on it. `mac` is the row shown and acted on. */
export interface MacMachine {
  key: string;
  mac: ConnectedMac;
  /** Every registration of this machine connected to the workspace; Disconnect drops them all. */
  connectedIds: readonly string[];
  /** Known only from a control plane with mac-machines-v1; This Mac is always online. */
  online: boolean | undefined;
}

const RANK: Record<ConnectedMac["state"], number> = { active: 2, connected: 1, available: 0 };

/** Registrations group by machine id. One without an id (a desktop or control
 * plane that predates it) joins the one machine of its name, or else groups by
 * name: different Macs can share a default name such as "Apple Virtual Machine 1". */
export function groupMacMachines(macs: readonly ConnectedMac[]): { primary: MacMachine[]; other: MacMachine[] } {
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
  const machines = [...groups].map(([key, members]): MacMachine => {
    // This Mac's own registration speaks for its machine: Connect and sync act on this app.
    const mac = members.find(member => member.thisMac)
      ?? [...members].sort((a, b) => RANK[b.state] - RANK[a.state] || Number(!!b.online) - Number(!!a.online))[0]!;
    const known = members.some(member => member.online !== undefined);
    return { key, mac,
      connectedIds: [mac, ...members.filter(member => member !== mac)].filter(member => member.state !== "available").map(member => member.deviceId),
      online: mac.thisMac || members.some(member => member.online) ? true : known ? false : undefined };
  });
  const primary = machines.filter(machine => machine.mac.thisMac || machine.mac.state !== "available")
    .sort((a, b) => Number(b.mac.thisMac) - Number(a.mac.thisMac) || RANK[b.mac.state] - RANK[a.mac.state] || a.mac.name.localeCompare(b.mac.name));
  const other = machines.filter(machine => !primary.includes(machine))
    .sort((a, b) => Number(!!b.online) - Number(!!a.online) || a.mac.name.localeCompare(b.mac.name));
  return { primary, other };
}
