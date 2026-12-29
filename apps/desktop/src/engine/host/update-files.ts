// What a host and the updater of its installation leave for each other, as private files in the installation's folder.
import { HostUpdateOutcomeSchema, HostVersionSchema } from "@zeros/protocol/remote-host-update";
import { join } from "node:path";
import { installedServices, serviceCommand, type ServiceInventoryDeps } from "./service-inventory";
import { HOST_SERVICE_PREFIX } from "./update-record";
import { z } from "zod";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";

// The updater, and whatever starts the service, is the program of the first version installed here, until that is exchanged. Alpha's
// first ones stop at a file they don't know in this folder, and at a field they don't know in these. So neither a name nor a field is
// added while they're out. Production's, from its first package on, pass over a name that starts with `.zeros-` and over any field.
export const READY = ".update-ready";
export const UPDATE_REQUEST = "update-request";
export const UPDATE_RESULT = "update-result";
/** The newest release the signed feed had, and when it was asked. */
export const UPDATE_FEED = "update-feed";
/** When the last run by itself or by a press came to an end. */
export const UPDATE_ENDED = "update-ended";
export const UPDATE_FILES: readonly string[] = [UPDATE_REQUEST, UPDATE_RESULT, UPDATE_FEED, UPDATE_ENDED];

const version = z.int().positive(), at = z.int().nonnegative(), name = HostVersionSchema.optional();
const files = {
  [UPDATE_REQUEST]: z.object({ at }),
  [UPDATE_RESULT]: z.object({ outcome: HostUpdateOutcomeSchema, at, version, name }),
  [UPDATE_FEED]: z.object({ version: version.nullable(), at, name }),
  [UPDATE_ENDED]: z.object({ at }),
};

/**
 * Null when absent, or no longer readable: each only tells what could be asked again. So Windows isn't asked who may read
 * them either: that takes a second in a host, and whoever could change them could at most have a signed release installed.
 */
export function readUpdateFile<N extends keyof typeof files>(installation: string, name: N): z.infer<(typeof files)[N]> | null {
  try { return files[name].parse(JSON.parse(readPrivateFile(installation, name, 1024, { windowsStorage: () => undefined }) ?? "null")) as z.infer<(typeof files)[N]>; } catch { return null; }
}
export function writeUpdateFile<N extends keyof typeof files>(installation: string, name: N, value: z.infer<(typeof files)[N]>): void {
  writePrivateFile(installation, name, JSON.stringify(value), { exclusive: false });
}
/** After a run that came to an end, the next by itself is due this much later. */
export const UPDATE_EVERY_MS = 20 * 60 * 60_000;
const SET_UP_MS = 10 * 60_000;
/** macOS and systemd start the updater as soon as it is registered, while somebody still sets this computer up. A press isn't held. */
export function holdFirstUpdate(installation: string, now = Date.now()): void {
  const last = readUpdateFile(installation, UPDATE_ENDED), at = now - UPDATE_EVERY_MS + SET_UP_MS;
  if (!last || last.at < at || last.at > now) writeUpdateFile(installation, UPDATE_ENDED, { at });
}
/** In a profile: its organization turned updates by themselves off. A press still updates. */
export const UPDATES_OFF = "updates-off";
export function keepUpdatesOff(profileRoot: string, off: boolean): void {
  if (!off) removePrivateFile(profileRoot, UPDATES_OFF);
  else if (readPrivateFile(profileRoot, UPDATES_OFF, 16) === null) writePrivateFile(profileRoot, UPDATES_OFF, "off", { exclusive: false });
}
export const updatesOff = (profileRoot: string) => readPrivateFile(profileRoot, UPDATES_OFF, 16) !== null;

export const removeUpdateFile = (installation: string, name: keyof typeof files) => removePrivateFile(installation, name);

/** All hosts share an installation. Any one organization can disable automatic updates. */
export function automaticUpdatesOff(root: string, inventory?: ServiceInventoryDeps): boolean {
  return installedServices(HOST_SERVICE_PREFIX, inventory).some(service => {
    const host = serviceCommand(service, ["host"], ["--profile"]);
    return host?.launcher === join(root, "zeros.cjs") && updatesOff(host.selector[1]!);
  });
}
