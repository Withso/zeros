import { execFileSync } from "node:child_process";
import { lstatSync, type BigIntStats } from "node:fs";

/**
 * macOS gives a volume a new device number (st_dev) when it is mounted again,
 * which happens at every boot, so a folder recorded by device and inode alone
 * reads as replaced after a reboot. On macOS a recorded folder also carries
 * its volume's UUID, which stays the same across mounts, and the folder's
 * birth time: with the inode (APFS file ids are persistent) and the canonical
 * path, that identifies the same folder after a reboot. Device and inode stay
 * the check for everything within one boot; other platforms use only them.
 */
export interface PersistentFolderIdentity {
  volumeUuid: string;
  /** Nanoseconds; supplementary evidence, compared only when both sides recorded one. */
  birthtimeNs: string;
}

/** Reads the UUID of the volume holding `path`, whose stat reported `dev`; null when it can't be shown to be that volume's. */
export type VolumeUuidReader = (path: string, dev: bigint) => string | null;

export interface IdentityPlatform {
  platform: NodeJS.Platform;
  volumeUuid: VolumeUuidReader;
}

const UUID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const DEVICE_NODE = /^disk[0-9]+(s[0-9]+)*$/;

/**
 * The volume's own UUID, through the system tools (no network): `stat` names
 * the device behind the path and must report the same device number the
 * caller saw, then `diskutil` reads that device's volume UUID. Read again at
 * every check, never cached: a device number freed by an unmount can be
 * handed to another volume.
 */
export const darwinVolumeUuid: VolumeUuidReader = (path, dev) => {
  const key = dev.toString();
  const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C", LC_ALL: "C" };
  const device = () => execFileSync("/usr/bin/stat", ["-f", "%d %Sd", "--", path], { encoding: "utf8", env, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const before = device();
    const [number, node] = before.split(" ");
    if (number !== key || !node || !DEVICE_NODE.test(node)) return null;
    const plist = execFileSync("/usr/sbin/diskutil", ["info", "-plist", node], { encoding: "utf8", env, timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
    const uuid = /<key>VolumeUUID<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]?.toUpperCase();
    // The same device still holds the path: no remount happened while diskutil ran.
    return uuid && UUID.test(uuid) && device() === before ? uuid : null;
  } catch {
    return null;
  }
};

export const systemIdentityPlatform: IdentityPlatform = { platform: process.platform, volumeUuid: darwinVolumeUuid };

/**
 * The volume UUID for the folder at `path` that `stat` observed, or null.
 * The lookup runs other programs and takes time, so the folder is checked
 * again after it: a folder replaced meanwhile, even on the same volume,
 * gets no UUID.
 */
function volumeUuidOf(path: string, stat: BigIntStats, host: IdentityPlatform): string | null {
  const uuid = host.volumeUuid(path, stat.dev);
  if (!uuid) return null;
  try {
    const again = lstatSync(path, { bigint: true });
    return again.dev === stat.dev && again.ino === stat.ino ? uuid : null;
  } catch {
    return null;
  }
}

/** The persistent identity to record for a folder: macOS only (null elsewhere), and refused (throws) on macOS when the volume can't be identified. */
export function persistentIdentityOf(path: string, stat: BigIntStats, host: IdentityPlatform): PersistentFolderIdentity | null {
  if (host.platform !== "darwin") return null;
  const volumeUuid = volumeUuidOf(path, stat, host);
  if (!volumeUuid) throw new Error(`The volume holding ${path} could not be identified, or the folder changed meanwhile.`);
  return { volumeUuid, birthtimeNs: stat.birthtimeNs.toString() };
}

export type FolderMatch = "same" | "different";

/**
 * Whether `stat` (just read at `path`, the recorded canonical path) is the
 * recorded folder. The same device and inode is the same folder within a
 * boot. Across a reboot on macOS, the recorded volume UUID, the inode and
 * (when both have one) the birth time must all match; a record with no
 * volume UUID can't be carried across a reboot and reads as different.
 */
export function matchRecordedFolder(
  recorded: { dev: string; ino: string; persistent: PersistentFolderIdentity | null },
  path: string,
  stat: BigIntStats,
  host: IdentityPlatform,
): FolderMatch {
  if (stat.ino.toString() !== recorded.ino) return "different";
  const birthMatches = (birth: string) => birth === "0" || stat.birthtimeNs === 0n || birth === stat.birthtimeNs.toString();
  if (stat.dev.toString() === recorded.dev) {
    if (!recorded.persistent || host.platform !== "darwin") return "same";
    // Same device number: still the recorded volume (a number can be handed to another volume after a reboot).
    return volumeUuidOf(path, stat, host) === recorded.persistent.volumeUuid && birthMatches(recorded.persistent.birthtimeNs) ? "same" : "different";
  }
  if (host.platform !== "darwin" || !recorded.persistent) return "different";
  return volumeUuidOf(path, stat, host) === recorded.persistent.volumeUuid && birthMatches(recorded.persistent.birthtimeNs) ? "same" : "different";
}
