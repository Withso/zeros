import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { LocalDevice } from "../../shared/local-devices";
import type { MachineRequest } from "./device-registration";
import type { MacControl } from "./mac-control";

/** An engine from before an update can still be running. It says nothing to "all". */
const UNKNOWN_MS = 5_000;

/** Undefined when it takes longer. It goes on then. */
export function within<T>(ms: number, asked: Promise<T>): Promise<T | undefined> {
  const late = new AbortController();
  return Promise.race([asked, pause(ms, undefined, { signal: late.signal, ref: false })]).finally(() => late.abort());
}

/** The devices that may open this Mac's app. The window gets no id or key of theirs. */
export function ownMacDevices({ devices: ask }: Pick<MacControl, "devices">, request: MachineRequest) {
  const keyOf = (id: string) => createHash("sha256").update("mac-device\0" + id).digest("hex");
  const list = async (remove?: string): Promise<LocalDevice[]> => {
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
  return Object.assign(list, {
    /** This Mac's number in the account. */
    machineId: async () => (await ask()).machineId,
    /** Once remote access is off. It rejects unless nobody may open this Mac any more. */
    async endAll() {
      const ended = await within(UNKNOWN_MS, ask("all"));
      let left = ended ?? await ask();
      if (!ended) for (const { id } of left.devices) left = await ask(id);
      if (left.devices.length) throw new Error("Somebody may still open this Mac.");
    },
  });
}
