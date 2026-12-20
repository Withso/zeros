// DEV ONLY: the controller test driver's own profile. A driver profile is a
// fresh private folder made by `init`, never an Electron userData folder and
// never inside or around a desktop profile, state or workspace folder. A
// marker records the folder's own identity, so a copied or moved marker does
// not make another folder a driver profile. One driver process owns a profile
// at a time, and owns it from the moment `init` makes the folder until
// `cleanup` has removed it: the marker that makes a profile usable is written
// last, after its sealing key exists, and a profile is only removed under its
// lock, by an atomic rename checked against the marker's identity.

import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmdirSync, rmSync, unlinkSync, writeSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { acquireExclusiveLock, LockBusyError, ownerAlive } from "../../../../../scripts/exclusive-file-lock.mjs";
import {
  assertHostProfileIsolated, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout, type DesktopRootsInput,
} from "../../../src/engine/host/profile";
import { matchRecordedFolder, persistentIdentityOf, systemIdentityPlatform, type IdentityPlatform, type PersistentFolderIdentity } from "../../../src/engine/host/persistent-identity";
import { syncDirectory } from "../controller-identity";

export const DRIVER_MARKER = "driver-profile";
/** Written before the sealing key is made and removed once the marker is: it names the Keychain item an interrupted `init` may have left. */
export const DRIVER_PROVISIONING = "driver-provisioning";
export const DRIVER_LOCK = "driver.lock";
/** Everything a driver profile may hold at its top level; anything else and `cleanup` refuses to remove it. */
const PROFILE_ENTRIES = new Set([DRIVER_MARKER, DRIVER_PROVISIONING, DRIVER_LOCK, "driver-seal.key", "remote-hosts"]);
const LOCK_LEFTOVERS = /^(driver-[0-9a-f-]{36}\.tmp|recovery-[0-9a-f-]{1,64}\.lock)$/;
const LOCK_KIND = "zeros-remote-driver";
const MARKER_LIMIT = 4096;

export type DriverSealer = "keychain" | "file";

const MarkerSchema = z.object({
  kind: z.literal("zeros-remote-driver-profile"),
  /** 2 adds the persistent identity (macOS); a version 1 marker gains it once its device and inode check passes. */
  version: z.union([z.literal(1), z.literal(2)]),
  /** The profile folder's own identity when `init` made it. */
  dev: z.string().regex(/^\d+$/),
  ino: z.string().regex(/^\d+$/),
  /** macOS: the volume's UUID and the folder's birth time, which outlast a reboot (see persistent-identity.ts). */
  volumeUuid: z.string().regex(/^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/).optional(),
  birthtimeNs: z.string().regex(/^\d+$/).optional(),
  sealer: z.enum(["keychain", "file"]),
  /** The Keychain item's account name (keychain profiles only). */
  keychainAccount: z.string().uuid().optional(),
  /**
   * A digest of the key this profile stored in that item (keychain profiles
   * only; see keychainKeyDigest in sealing.ts): an item under the account that
   * doesn't match is not this profile's, and is never used or deleted.
   */
  keychainKeyDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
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
  /** Tests only: called at each ownership step, to change the folder in between. */
  onStep?: (step: "made" | "locked" | "provisioning" | "removing") => void;
  /** Tests only: the rename `cleanup` moves the folder aside with. */
  rename?: (from: string, to: string) => void;
  /** Tests only: the platform and volume reader the folder's persistent identity comes from. */
  identity?: IdentityPlatform;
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

function readMarker(root: string, uid: number | undefined, name = DRIVER_MARKER): DriverMarker {
  let fd: number;
  try {
    fd = openSync(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
    if ((marker.data.volumeUuid === undefined) !== (marker.data.birthtimeNs === undefined) || (marker.data.version === 2) !== (marker.data.volumeUuid !== undefined))
      refuse(`The driver marker in ${root} is damaged.`);
    const keychain = marker.data.sealer === "keychain";
    if (keychain !== (marker.data.keychainAccount !== undefined) || keychain !== (marker.data.keychainKeyDigest !== undefined))
      refuse(`The driver marker in ${root} is damaged.`);
    return marker.data;
  } finally {
    closeSync(fd);
  }
}

/** The folder itself: a private directory of this user, not a link, and the one its marker names. */
type LiveIdentity = { dev: string; ino: string };

/**
 * `live`: the exact device and inode this process saw when it first checked
 * the folder. Once a profile is made or opened, every later check needs
 * them unchanged; the persistent identity only carries a profile across a
 * restart, never across a change while it is in use.
 */
function assertProfileFolder(
  root: string, marker: DriverMarker | null, uid: number | undefined, checks: DriverProfileChecks = {}, live?: LiveIdentity,
): { dev: string; ino: string; stat: BigIntStats } {
  let stat;
  try {
    stat = lstatSync(root, { bigint: true });
  } catch {
    refuse(`The driver profile ${root} does not exist.`);
  }
  if (!stat.isDirectory() || (Number(stat.mode) & 0o077) !== 0 || (uid !== undefined && Number(stat.uid) !== uid))
    refuse(`The driver profile ${root} is not a private folder of this user.`);
  const identity = { dev: stat.dev.toString(), ino: stat.ino.toString(), stat };
  if (live && (live.dev !== identity.dev || live.ino !== identity.ino))
    refuse(`The driver profile ${root} changed while it was in use.`);
  if (marker && !isMarkedFolder(marker, root, stat, checks)) {
    if (identity.ino === marker.ino && identity.dev !== marker.dev && !marker.volumeUuid && (checks.identity ?? systemIdentityPlatform).platform === "darwin")
      refuse(`The driver profile ${root} can't be shown to be the folder its marker was made for: the Mac restarted since, and the marker predates reboot-safe identities. ` +
        (marker.keychainAccount ? `Remove its Keychain item yourself (security delete-generic-password -s build.zeros.remote-driver -a ${marker.keychainAccount}), then the folder.` : "Remove the folder yourself."));
    refuse(`The driver marker in ${root} was made for another folder.`);
  }
  return identity;
}

function isMarkedFolder(marker: DriverMarker, at: string, stat: BigIntStats, checks: DriverProfileChecks): boolean {
  const persistent: PersistentFolderIdentity | null = marker.volumeUuid && marker.birthtimeNs ? { volumeUuid: marker.volumeUuid, birthtimeNs: marker.birthtimeNs } : null;
  return matchRecordedFolder({ dev: marker.dev, ino: marker.ino, persistent }, at, stat, checks.identity ?? systemIdentityPlatform) === "same";
}

function canonicalRoot(given: string): string {
  if (!given || !path.isAbsolute(given)) refuse("The driver profile must be an absolute path.");
  const resolved = path.resolve(given);
  if (canonicalHostPath(resolved) !== resolved) refuse(`The driver profile ${given} must not be reached through a link.`);
  return resolved;
}

function writePrivateFile(file: string, value: unknown): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function sameMarker(a: DriverMarker, b: DriverMarker): boolean {
  return a.version === b.version && a.dev === b.dev && a.ino === b.ino && a.volumeUuid === b.volumeUuid && a.birthtimeNs === b.birthtimeNs &&
    a.sealer === b.sealer && a.keychainAccount === b.keychainAccount && a.keychainKeyDigest === b.keychainKeyDigest;
}

/** The persistent identity a new marker records: macOS only; a volume that can't be identified refuses the profile. */
function persistentFields(root: string, stat: BigIntStats, checks: DriverProfileChecks): Pick<DriverMarker, "version" | "volumeUuid" | "birthtimeNs"> {
  let persistent: PersistentFolderIdentity | null;
  try {
    persistent = persistentIdentityOf(root, stat, checks.identity ?? systemIdentityPlatform);
  } catch (error) {
    refuse(`The driver profile ${root} is refused: ${(error as Error).message}`);
  }
  return persistent ? { version: 2, volumeUuid: persistent.volumeUuid, birthtimeNs: persistent.birthtimeNs } : { version: 1 };
}

/** How `init` makes a profile's sealing key, and takes it back if `init` can't finish. */
export interface DriverProvisioning {
  /** Keychain profiles: the digest of the key `provision` will store, recorded before it does. */
  keychainKeyDigest?: string;
  provision(root: string, marker: DriverMarker): void;
  /** Removes only what `provision` itself made, nothing that was there before it; throws if it can't be sure it did. */
  unprovision(root: string, marker: DriverMarker): void;
}

/**
 * Makes a new driver profile: the folder must not exist yet (its parent
 * must), is created 0700 and locked at once, and is usable only once its
 * marker is written, after the sealing key exists. Nothing is reused: an
 * existing folder, even an empty one, is refused. If the key can't be made,
 * whatever was made is taken back; if that can't be confirmed either, the
 * provisioning record stays so `cleanup` can finish it.
 */
export function initDriverProfile(given: string, sealer: DriverSealer, provisioning: DriverProvisioning, checks: DriverProfileChecks = {}): { root: string; marker: DriverMarker } {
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
  const { stat, ...identity } = assertProfileFolder(root, null, uid, checks);
  let persistent: ReturnType<typeof persistentFields>;
  try {
    persistent = persistentFields(root, stat, checks);
  } catch (error) {
    // Nothing is in the new folder yet: take it back, so no unusable profile is left behind. Only
    // the folder this process made: one put in its place meanwhile is left as it is.
    try {
      const now = lstatSync(root, { bigint: true });
      if (now.dev.toString() !== identity.dev || now.ino.toString() !== identity.ino) throw new Error("replaced");
      rmdirSync(root);
      syncDirectory(path.dirname(root));
    } catch {
      refuse(`${(error as Error).message} The folder at ${root} was left in place (it was replaced, or could not be removed); check it and remove it yourself.`);
    }
    throw error;
  }
  checks.onStep?.("made");
  const release = lockDriverProfile(root);
  try {
    checks.onStep?.("locked");
    const marker: DriverMarker = {
      kind: "zeros-remote-driver-profile", ...persistent, ...identity, sealer,
      ...(sealer === "keychain" ? { keychainAccount: randomUUID(), keychainKeyDigest: provisioning.keychainKeyDigest ?? refuse("A Keychain profile needs its key's digest.") } : {}),
    };
    // The folder this process made is still the one at this path, and holds only its lock.
    assertProfileFolder(root, marker, uid, checks, identity);
    assertOnlyOwnEntries(root, new Set([DRIVER_LOCK]));
    writePrivateFile(path.join(root, DRIVER_PROVISIONING), marker);
    syncDirectory(root);
    checks.onStep?.("provisioning");
    try {
      provisioning.provision(root, marker);
    } catch (error) {
      if (undoProvisioning(root, marker, provisioning, uid, checks, identity)) {
        release();
        // Removed without recursion, so anything that appeared meanwhile keeps it in place. Such a folder is no
        // profile (no marker, no record) that `cleanup` could open: the person is told where it is instead.
        try {
          rmdirSync(root);
        } catch (removal) {
          const code = (removal as NodeJS.ErrnoException).code ?? "unknown";
          const why = code === "ENOTEMPTY" || code === "EEXIST" ? "it holds something init did not write" : `it could not be removed (${code})`;
          refuse(`init failed (${(error as Error).message}) and left ${root} in place: ${why}. Check what is in it, then remove the folder yourself.`);
        }
        try {
          syncDirectory(path.dirname(root));
        } catch {
          // The folder is gone; only making its removal durable failed, and init's own error below is the one to report.
        }
      }
      throw error;
    }
    assertProfileFolder(root, marker, uid, checks, identity);
    writePrivateFile(path.join(root, DRIVER_MARKER), marker);
    unlinkSync(path.join(root, DRIVER_PROVISIONING));
    syncDirectory(root);
    return { root, marker };
  } finally {
    release();
  }
}

/** Takes back a failed `init`: only once the key is surely gone, and only the files `init` itself wrote. False leaves the record for `cleanup`. */
function undoProvisioning(
  root: string, marker: DriverMarker, provisioning: DriverProvisioning, uid: number | undefined, checks: DriverProfileChecks, live: LiveIdentity,
): boolean {
  try {
    // Still the folder this `init` made: nothing is taken back in a folder put in its place.
    assertProfileFolder(root, marker, uid, checks, live);
    provisioning.unprovision(root, marker);
    unlinkSync(path.join(root, DRIVER_PROVISIONING));
    syncDirectory(root);
    return true;
  } catch {
    return false;
  }
}

/** Checks an existing driver profile: isolation, the folder, and its marker (or, for `cleanup` only, an unfinished `init`'s record). */
export function readDriverProfile(
  given: string, checks: DriverProfileChecks = {}, options: { unfinished?: boolean } = {},
): { root: string; marker: DriverMarker; ready: boolean; live: LiveIdentity } {
  const root = canonicalRoot(given);
  assertIsolated(root, checks);
  const uid = checks.uid ?? process.getuid?.();
  const { dev, ino } = assertProfileFolder(root, null, uid, checks);
  const live = { dev, ino };
  let ready = true;
  let marker: DriverMarker;
  try {
    marker = readMarker(root, uid);
  } catch (error) {
    if (!options.unfinished) throw error;
    marker = readMarker(root, uid, DRIVER_PROVISIONING);
    ready = false;
  }
  assertProfileFolder(root, marker, uid, checks, live);
  return { root, marker, ready, live };
}

export interface OwnedDriverProfile {
  root: string;
  marker: DriverMarker;
  ready: boolean;
  /** The folder's exact device and inode when it was opened: required unchanged until it is released or removed. */
  live: LiveIdentity;
  release(): void;
}

/**
 * Checks a profile and takes its lock, then checks it again: a folder
 * replaced or a marker changed between the first check and the lock is
 * refused, so what this process owns is the profile it checked.
 */
export function ownDriverProfile(given: string, checks: DriverProfileChecks = {}, options: { unfinished?: boolean } = {}): OwnedDriverProfile {
  const first = readDriverProfile(given, checks, options);
  const release = lockDriverProfile(first.root);
  try {
    checks.onStep?.("locked");
    const again = readDriverProfile(given, checks, options);
    if (again.ready !== first.ready || !sameMarker(again.marker, first.marker) || again.live.dev !== first.live.dev || again.live.ino !== first.live.ino)
      refuse(`The driver profile ${first.root} changed while it was being opened.`);
    return { ...first, marker: upgradeMarker(first.root, first.marker, first.ready, first.live, checks), release };
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * A version 1 marker on macOS gains the folder's persistent identity, under
 * the lock and only right after its device and inode check passed, so it
 * outlasts the next reboot. Replaced in one rename; if the volume can't be
 * read now, the marker stays as it is and is tried again next time.
 */
function upgradeMarker(root: string, marker: DriverMarker, ready: boolean, live: LiveIdentity, checks: DriverProfileChecks): DriverMarker {
  if (!ready || marker.volumeUuid) return marker;
  const stat = lstatSync(root, { bigint: true });
  // A version 1 marker opened only because its device and inode matched; anything else now is a change while opening.
  if (stat.dev.toString() !== live.dev || stat.ino.toString() !== live.ino || live.dev !== marker.dev || live.ino !== marker.ino)
    refuse(`The driver profile ${root} changed while it was being opened.`);
  const unchanged = () => {
    const now = lstatSync(root, { bigint: true });
    return now.dev.toString() === live.dev && now.ino.toString() === live.ino;
  };
  const changed = () => refuse(`The driver profile ${root} changed while it was being opened.`);
  let persistent: PersistentFolderIdentity | null;
  try {
    persistent = persistentIdentityOf(root, stat, checks.identity ?? systemIdentityPlatform);
  } catch {
    // The volume lookup failed or the folder changed during it: only the first leaves the profile usable.
    if (!unchanged()) changed();
    return marker;
  }
  if (!persistent) return marker;
  const upgraded: DriverMarker = { ...marker, version: 2, volumeUuid: persistent.volumeUuid, birthtimeNs: persistent.birthtimeNs };
  if (!unchanged()) changed();
  const temporary = path.join(root, `driver-${randomUUID()}.tmp`);
  writePrivateFile(temporary, upgraded);
  if (!unchanged()) {
    // Replaced after the check above: take back only the file this process just wrote.
    try {
      unlinkSync(temporary);
    } catch {
      // Nothing more can be done safely in a folder that isn't the profile.
    }
    changed();
  }
  renameSync(temporary, path.join(root, DRIVER_MARKER));
  syncDirectory(root);
  return upgraded;
}

function assertOnlyOwnEntries(root: string, allowed: ReadonlySet<string> = PROFILE_ENTRIES): void {
  for (const entry of readdirSync(root)) {
    if (!allowed.has(entry) && !LOCK_LEFTOVERS.test(entry))
      refuse(`${root} holds ${JSON.stringify(entry)}, which no driver writes; it is left as it is.`);
  }
}

/** One driver process per profile. A lock left by a run that ended is recovered; an uncertain one refuses, never admitting a second owner. */
export function lockDriverProfile(root: string): () => void {
  try {
    return acquireExclusiveLock({
      file: path.join(root, DRIVER_LOCK),
      record: { kind: LOCK_KIND, profileRoot: root },
      classify: ({ owner }: { owner: Record<string, unknown> | null }) => {
        if (!owner || owner.kind !== LOCK_KIND || owner.profileRoot !== root || !Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0)
          throw new DriverProfileError("profile-busy", `The driver lock in ${root} is not one this driver wrote; stop its owner before removing it.`);
        return ownerAlive(owner) ? "live" : "stale";
      },
      busyMessage: `Another driver process is using the profile ${root}.`,
    });
  } catch (error) {
    if (error instanceof LockBusyError) throw new DriverProfileError("profile-busy", error.message);
    throw error;
  }
}

/**
 * `cleanup` only, with the profile owned: moves the folder aside in one
 * rename, checks that what moved is the folder the marker names and holds
 * only what a driver writes, and only then retires the sealing key
 * (`retireKey`) and removes the folder. Anything refused before that leaves
 * the key as it was; once the folder is known to be the profile, a refusal
 * or a key that can't be retired puts it back, so the profile stays usable
 * and `cleanup` can be run again.
 */
export function removeDriverProfile(owned: OwnedDriverProfile, checks: DriverProfileChecks = {}, retireKey: () => void = () => undefined): void {
  const { root, marker, live } = owned;
  assertOnlyOwnEntries(root);
  checks.onStep?.("removing");
  const parent = path.dirname(root);
  const aside = path.join(parent, `.${path.basename(root)}.removing-${randomUUID()}`);
  (checks.rename ?? renameSync)(root, aside);
  const moved = lstatSync(aside, { bigint: true });
  if (!moved.isDirectory() || moved.dev.toString() !== live.dev || moved.ino.toString() !== live.ino || !isMarkedFolder(marker, aside, moved, checks))
    refuse(`The folder at ${root} was not the driver profile it was checked as; it was moved to ${aside} and not removed.`);
  try {
    assertOnlyOwnEntries(aside);
    retireKey();
  } catch (error) {
    try {
      renameSync(aside, root);
    } catch {
      throw new Error(`The driver profile could not be removed, nor put back: it is at ${aside}.`);
    }
    throw error;
  }
  rmSync(aside, { recursive: true, force: true });
  syncDirectory(parent);
}
