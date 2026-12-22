import type { MacAccess } from "./mac-access";

type Loaded = Pick<MacAccess, "accept" | "stop">;

/** Remote access to this Mac loads with its first use. An app that starts with it off says so, and has nothing to end here. */
export function lazyMacAccess<Ports>(load: (ports: Ports) => Promise<Loaded>) {
  let mac: Promise<Loaded> | undefined;
  return {
    accept(message: unknown, write: (line: string) => void, ports: Ports) {
      const { type, id, config } = message as { type?: unknown; id?: unknown; config?: unknown };
      if (!mac && type === "host.macAccess" && config === null)
        return write(JSON.stringify({ type: "engine.macAccess", id, ok: true, projects: [] }) + "\n");
      mac ??= load(ports);
      void mac.then(access => access.accept(message, write)).catch(() => undefined);
    },
    async stop() { if (mac) await (await mac).stop(); },
  };
}
