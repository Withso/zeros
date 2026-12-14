// DEV ONLY: the controller test driver's own profile. A driver profile is a
// fresh private folder made by `init`, never an Electron userData folder and
// never inside or around a desktop profile, state or workspace folder. A
// marker records the folder's own identity, so a copied or moved marker does
// not make another folder a driver profile. One driver process owns a profile
// at a time.

import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { acquireExclusiveLock, LockBusyError, pidAlive } from "../../../../../scripts/exclusive-file-lock.mjs";
import {
  assertHostProfileIsolated, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout, type DesktopRootsInput,
} from "../../../src/engine/host/profile";
import { syncDirectory } from "../controller-identity";

export const DRIVER_MARKER = "driver-profile";
export const DRIVER_LOCK = "driver.lock";
const LOCK_KIND = "zeros-remote-driver";
const MARKER_LIMIT = 4096;

export type DriverSealer = "keychain" | "file";

const MarkerSchema = z.object({
  kind: z.literal("zeros-remote-driver-profile"),
  version: z.literal(1),
  /** The profile folder's own identity when `init` made it. */
  dev: z.string().regex(/^\d+$/),
  ino: z.string().regex(/^\d+$/),
  sealer: z.enum(["keychain", "file"]),
  /** The Keychain item's account name (keychain profiles only). */
  keychainAccount: z.string().uuid().optional(),
}).strict();
export type DriverMarker = z.infer<typeof MarkerSchema>;

export class DriverProfileError extends Error {
  constructor(readonly code: "profile-refused" | "profile-busy", message: string) {
    super(message);
  }
}

export interface DriverProfileChecks {
  env?: Record<string, string | undefined>;
  uid?: number;
  /** Tests only: the desktop roots and containers to compare with. */
  desktop?: DesktopRootsInput;
  home?: string;
  platform?: NodeJS.Platform;
}

function refuse(message: string): never {
  throw new DriverProfileError("profile-refused", message);
}

/**
 * The same isolation a host profile has: no overlap with any desktop root
 * (effective, overridden or sibling), compared as written and as resolved,
 * and nothing inside a Zeros-named app-data, cache or log folder.
 */
function assertIsolated(root: string, checks: DriverProfileChecks): void {
  const layout = hostProfileLayout(root);
  try {
    assertHostProfileIsolated(layout, {
      ...(checks.home === undefined ? {} : { home: checks.home }),
      ...(checks.platform === undefined ? {} : { platform: checks.platform }),
      ...(checks.env === undefined ? {} : { env: checks.env }),
    });
    assertNoDesktopOverlap(layout, captureDesktopRoots(checks.env ?? process.env, checks.desktop ?? {}));
  } catch (error) {
    refuse(`The driver profile ${root} is refused: ${(error as Error).message}`);
  }
}

function readMarker(root: string, uid: number | undefined): DriverMarker {
  let fd: number;
  try {
    fd = openSync(path.join(root, DRIVER_MARKER), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    refuse(`${root} is not a driver profile: run init first.`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid) || stat.size > MARKER_LIMIT)
      refuse(`The driver marker in ${root} is not a private file of this user.`);
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      refuse(`The driver marker in ${root} is damaged.`);
    }
    const marker = MarkerSchema.safeParse(parsed);
    if (!marker.success) refuse(`The driver marker in ${root} is damaged.`);
    if ((marker.data.sealer === "keychain") !== (marker.data.keychainAccount !== undefined)) refuse(`The driver marker in ${root} is damaged.`);
    return marker.data;
  } finally {
    closeSync(fd);
  }
}

/** The folder itself: a private directory of this user, not a link, and the one its marker names. */
function assertProfileFolder(root: string, marker: DriverMarker | null, uid: number | undefined): { dev: string; ino: string } {
  let stat;
  try {
    stat = lstatSync(root, { bigint: true });
  } catch {
    refuse(`The driver profile ${root} does not exist.`);
  }
  if (!stat.isDirectory() || (Number(stat.mode) & 0o077) !== 0 || (uid !== undefined && Number(stat.uid) !== uid))
    refuse(`The driver profile ${root} is not a private folder of this user.`);
  const identity = { dev: stat.dev.toString(), ino: stat.ino.toString() };
  if (marker && (marker.dev !== identity.dev || marker.ino !== identity.ino))
    refuse(`The driver marker in ${root} was made for another folder.`);
  return identity;
}

function canonicalRoot(given: string): string {
  if (!given || !path.isAbsolute(given)) refuse("The driver profile must be an absolute path.");
  const resolved = path.resolve(given);
  if (canonicalHostPath(resolved) !== resolved) refuse(`The driver profile ${given} must not be reached through a link.`);
  return resolved;
}

/**
 * Makes a new driver profile: the folder must not exist yet (its parent
 * must), is created 0700, and gets a marker naming its identity. Nothing is
 * reused: an existing folder, even an empty one, is refused.
 */
export function initDriverProfile(given: string, sealer: DriverSealer, checks: DriverProfileChecks = {}): { root: string; marker: DriverMarker } {
  const root = canonicalRoot(given);
  assertIsolated(root, checks);
  const uid = checks.uid ?? process.getuid?.();
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    refuse(code === "EEXIST" ? `${root} already exists: a driver profile is only made in a new folder.` : `${root} could not be made (${code ?? "error"}).`);
  }
  syncDirectory(path.dirname(root));
  const identity = assertProfileFolder(root, null, uid);
  const marker: DriverMarker = {
    kind: "zeros-remote-driver-profile", version: 1, ...identity, sealer,
    ...(sealer === "keychain" ? { keychainAccount: randomUUID() } : {}),
  };
  const fd = openSync(path.join(root, DRIVER_MARKER), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const bytes = Buffer.from(`${JSON.stringify(marker)}\n`);
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(root);
  return { root, marker };
}

/** Checks an existing driver profile: isolation, the folder, and its marker. */
export function readDriverProfile(given: string, checks: DriverProfileChecks = {}): { root: string; marker: DriverMarker } {
  const root = canonicalRoot(given);
  assertIsolated(root, checks);
  const uid = checks.uid ?? process.getuid?.();
  assertProfileFolder(root, null, uid);
  const marker = readMarker(root, uid);
  assertProfileFolder(root, marker, uid);
  return { root, marker };
}

/** One driver process per profile. A recycled PID reads as live: a stale lock can refuse, never admit a second owner. */
export function lockDriverProfile(root: string): () => void {
  try {
    return acquireExclusiveLock({
      file: path.join(root, DRIVER_LOCK),
      record: { kind: LOCK_KIND, profileRoot: root },
      classify: ({ owner }: { owner: Record<string, unknown> | null }) => {
        if (!owner || owner.kind !== LOCK_KIND || owner.profileRoot !== root || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0)
          throw new DriverProfileError("profile-busy", `The driver lock in ${root} is not one this driver wrote; stop its owner before removing it.`);
        return pidAlive(owner.pid as number) ? "live" : "stale";
      },
      busyMessage: `Another driver process is using the profile ${root}.`,
    });
  } catch (error) {
    if (error instanceof LockBusyError) throw new DriverProfileError("profile-busy", error.message);
    throw error;
  }
}

/** `cleanup` only: removes a checked driver profile folder. */
export function removeDriverProfile(root: string): void {
  rmSync(root, { recursive: true, force: true });
  syncDirectory(path.dirname(root));
}
