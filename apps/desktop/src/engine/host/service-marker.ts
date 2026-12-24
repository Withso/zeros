// The "stopped" marker a host service leaves after a permanent stop. The
// next run, at logon or boot, finds it and stays stopped instead of looping
// on a stop only the owner can clear. It names its profile and code, and a
// marker that does not match this profile or is not a permanent code is
// ignored, so a copied profile or a damaged file never keeps a host down.
import { z } from "zod";
import { readPrivateFile, removePrivateFile, writePrivateFile, type PrivateFileDeps } from "./private-file";
import { isPermanentServiceExit, SERVICE_EXIT } from "./service-exit";
import { wordsHere } from "../../cli-place";

export const SERVICE_MARKER_FILE = "service-stopped";
export const SERVICE_CONFIG_FILE = "service.json";

const Marker = z.strictObject({
  version: z.literal(1),
  profileId: z.uuid(),
  code: z.number().int().refine(isPermanentServiceExit),
  at: z.iso.datetime(),
});
export type ServiceMarker = z.infer<typeof Marker>;

/** This profile's valid marker, or `null`. An unreadable or foreign marker counts as none. */
export function readServiceMarker(root: string, profileId: string, deps: PrivateFileDeps = {}): ServiceMarker | null {
  let text: string | null;
  try { text = readPrivateFile(root, SERVICE_MARKER_FILE, 1024, deps); } catch { return null; }
  if (text === null) return null;
  let parsed;
  try { parsed = Marker.safeParse(JSON.parse(text)); } catch { return null; }
  return parsed.success && parsed.data.profileId === profileId ? parsed.data : null;
}

export function writeServiceMarker(root: string, profileId: string, code: number, now = new Date(), deps: PrivateFileDeps = {}): void {
  const marker = Marker.parse({ version: 1, profileId, code, at: now.toISOString() });
  writePrivateFile(root, SERVICE_MARKER_FILE, JSON.stringify(marker), { exclusive: false }, deps);
}

/** Clears the marker; `false` when there was none. */
export function clearServiceMarker(root: string): boolean {
  return removePrivateFile(root, SERVICE_MARKER_FILE);
}

/** What a permanent stop means and the commands that clear it, for `host service status`. */
export function serviceStopReason(code: number, profile: string): { meaning: string; clear: string } {
  const start = `zeros host service start --profile ${quoteArg(profile)}`;
  switch (code) {
    case SERVICE_EXIT.usage:
      return { meaning: "The service's settings are not valid for this host.", clear: `zeros host service enable --profile ${quoteArg(profile)}` };
    case SERVICE_EXIT.relayRoomGone:
      return {
        meaning: "Relay no longer has this host's room.",
        clear: wordsHere(`Free it with zeros host remove-room, start the host once in a terminal with --preview to reserve a new room, then ${start}`),
      };
    case SERVICE_EXIT.needsSignIn:
      return { meaning: "The sign-in session expired.", clear: `zeros login, then ${start}` };
    case SERVICE_EXIT.ended:
      return { meaning: "Access to this host was ended.", clear: `Set the host up again, then ${start}` };
    case SERVICE_EXIT.unlockUnavailable:
      return { meaning: "The stored unlock key cannot be used.", clear: `zeros host unlock-key store --profile ${quoteArg(profile)}, then ${start}` };
    case SERVICE_EXIT.needsAttention:
      return { meaning: "The host is waiting for you to resolve a problem.", clear: `Resolve it, then ${start}` };
    default:
      return { meaning: `The service stopped with exit code ${code}.`, clear: start };
  }
}

/** A path the platform's usual shell, sh or PowerShell, reads back unchanged. */
function quoteArg(value: string, platform = process.platform) {
  if (/^[\w./:\\-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", platform === "win32" ? "''" : "'\\''")}'`;
}
