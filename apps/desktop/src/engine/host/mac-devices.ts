import type Database from "better-sqlite3";
import { HostControllers } from "./controllers";
import { HostDirectoryStore } from "./directory-store";
import type { HostIdentity } from "./host-db";

/** The devices that may open this Mac. `key`: what Zeros lists for one. */
export interface MacDevices {
  machineId: string | null;
  devices: Array<{ id: string; name: string; key: string; addedAt: number; connected: boolean }>;
}
type Serving = { controllers: Pick<HostControllers, "revoke">; transport: { connected(controllerId: string): number } };

/**
 * Also while nothing serves: then a removal only has to be there at the next start. `"all"` ends every device and what
 * each person chose here, and only then: a device that is connected would keep its connection.
 */
export function macDevices(db: Database.Database, identity: HostIdentity, serving?: () => Serving | undefined) {
  return (remove?: string): MacDevices => {
    const live = serving?.();
    if (remove === "all") {
      if (serving) throw new Error("This Mac can still be reached.");
      new HostDirectoryStore(db).release(Date.now());
    } else if (remove !== undefined) (live?.controllers ?? new HostControllers(db, identity, { macProjects: () => [] })).revoke(remove);
    const rows = db.prepare(`SELECT controller_id AS id, display_name AS name, device_key AS key, issued_at AS addedAt FROM host_controllers
      WHERE host_id = ? AND profile_id = ? AND credential_kind = 'device' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY issued_at, controller_id`).all(identity.hostId, identity.profileId, Date.now()) as Array<Omit<MacDevices["devices"][number], "connected">>;
    const { machineId = null, directory } = new HostDirectoryStore(db).read() ?? {};
    // One that was signed out elsewhere, or forgot this Mac itself, is no longer on Zeros' list. The list may be older than a new pairing.
    const gone = ({ key, addedAt }: { key: string; addedAt: number }) => !!directory && addedAt < directory.issuedAt &&
      !directory.members.some(member => member.devices.includes(key));
    return { machineId, devices: rows.filter(row => !gone(row)).map(row => ({ ...row, connected: !!live?.transport.connected(row.id) })) };
  };
}
