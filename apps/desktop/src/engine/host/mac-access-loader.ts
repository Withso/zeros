import { existsSync } from "node:fs";
import { join } from "node:path";
import type { MacAccess } from "./mac-access";

type Loaded = Pick<MacAccess, "accept" | "stop">;

/** Remote access to this Mac loads with its first use. Where it was on once, "off" may have a room left to give back. */
export function lazyMacAccess<Ports>(data: string, load: (ports: Ports) => Promise<Loaded>) {
  let mac: Promise<Loaded> | undefined;
  return {
    accept(message: unknown, write: (line: string) => void, ports: Ports) {
      const { type, id, config } = message as { type?: unknown; id?: unknown; config?: unknown };
      if (!mac && type === "host.macAccess" && config === null && !existsSync(join(data, "remote")))
        return write(JSON.stringify({ type: "engine.macAccess", id, ok: true, projects: [], hostId: null }) + "\n");
      if (!mac && type === "host.macDevices" && !existsSync(join(data, "remote")))
        return write(JSON.stringify({ type: "engine.macDevices", id, devices: { machineId: null, devices: [] } }) + "\n");
      mac ??= load(ports);
      void mac.then(access => access.accept(message, write)).catch(() => undefined);
    },
    async stop() { if (mac) await (await mac).stop(); },
  };
}
