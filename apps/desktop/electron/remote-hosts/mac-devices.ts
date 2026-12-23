import { createHash } from "node:crypto";
import type { LocalDevice } from "../../shared/local-devices";
import type { MachineRequest } from "./device-registration";
import type { MacControl } from "./mac-control";

/** The devices that may open this Mac's app. The window gets no id or key of theirs. */
export function ownMacDevices({ devices: ask }: Pick<MacControl, "devices">, request: MachineRequest) {
  const keyOf = (id: string) => createHash("sha256").update("mac-device\0" + id).digest("hex");
  return async (remove?: string): Promise<LocalDevice[]> => {
    let listed = await ask();
    const gone = remove === undefined ? undefined : listed.devices.find(({ id }) => keyOf(id) === remove);
    if (gone) {
      listed = await ask(gone.id);
      if (listed.devices.some(({ id }) => id === gone.id)) throw new Error("It may still open this Mac.");
      // The engine refuses it from now on, whatever Zeros still lists.
      if (listed.machineId) void request("POST", `/v1/remote-hosts/machines/${listed.machineId}/devices/remove`, { deviceKey: gone.key }).catch(() => undefined);
    }
    return listed.devices.map(({ id, name, addedAt, connected }) => ({ key: keyOf(id), name, addedAt, connected }));
  };
}
