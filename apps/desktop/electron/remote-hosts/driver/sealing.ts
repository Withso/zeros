// DEV ONLY: how the controller test driver seals its pairing keys and send
// notices without Electron's safeStorage. Not part of any shipped build (see
// driver/entry.ts).
//
// One random 32-byte key per driver profile, made once by `init` and never
// replaced: a key that is missing or can't be read blocks the profile instead
// of starting over with a new one, so sealed records are never orphaned
// silently. Records are sealed in process with AES-256-GCM.
//
// - macOS (the live two-Mac proof): the key is a generic password in the
//   user's default Keychain (normally the login Keychain), written through `security -i` so the secret goes over stdin and
//   never into an argument, the environment or a log.
// - Linux CI only: the key is a private file in the profile. Refused on macOS.

import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import type { DeviceKeySealing } from "../controller-identity";

export const DRIVER_KEYCHAIN_SERVICE = "build.zeros.remote-driver";
export const DRIVER_SEAL_KEY_FILE = "driver-seal.key";
export const SECURITY_PATH = "/usr/bin/security";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 1;

export class DriverSealingError extends Error {
  constructor(
    readonly code: "sealer-unavailable" | "seal-key-missing" | "seal-key-unreadable" | "seal-key-exists" | "seal-key-mismatch" | "seal-key-uncertain" | "sealed-record-rejected",
    message: string,
  ) {
    super(message);
  }
}

/** Seals with one AES-256-GCM key: version byte, IV, tag, then the ciphertext. */
export function aesSealing(key: Buffer): DeviceKeySealing {
  if (key.length !== KEY_BYTES) throw new DriverSealingError("seal-key-unreadable", "The driver's sealing key has the wrong length.");
  return {
    available: async () => true,
    seal: async plainText => {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
      return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
    },
    unseal: async sealed => {
      if (sealed.length < 1 + IV_BYTES + TAG_BYTES || sealed[0] !== VERSION)
        throw new DriverSealingError("sealed-record-rejected", "A sealed record is not one this driver wrote.");
      const iv = sealed.subarray(1, 1 + IV_BYTES);
      const tag = sealed.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      try {
        const plainText = Buffer.concat([decipher.update(sealed.subarray(1 + IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
        return { plainText, shouldReEncrypt: false };
      } catch {
        throw new DriverSealingError("sealed-record-rejected", "A sealed record failed authentication.");
      }
    },
  };
}

// ── macOS Keychain ──────────────────────────────────────

/** Runs `security` with the given arguments and stdin; tests replace it. */
export type SecurityRunner = (args: readonly string[], input: string) => { status: number | null; stdout: string };

export const systemSecurity: SecurityRunner = (args, input) => {
  const run = spawnSync(SECURITY_PATH, [...args], { input, encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 30_000 });
  return { status: run.status, stdout: typeof run.stdout === "string" ? run.stdout : "" };
};

const ACCOUNT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_KEY = /^[0-9a-f]{64}$/;

function assertAccount(account: string): void {
  if (!ACCOUNT.test(account)) throw new DriverSealingError("seal-key-unreadable", "The driver profile names no valid Keychain item.");
}

/** Reads the profile's key from the Keychain; the secret comes back on stdout only. */
function readKeychainKey(account: string, security: SecurityRunner): Buffer | null {
  assertAccount(account);
  const found = security(["find-generic-password", "-a", account, "-s", DRIVER_KEYCHAIN_SERVICE, "-w"], "");
  if (found.status === 44) return null;
  const hex = found.stdout.trim();
  if (found.status !== 0 || !HEX_KEY.test(hex))
    throw new DriverSealingError("seal-key-unreadable", "The driver's Keychain item could not be read; this profile stays locked until it can.");
  return Buffer.from(hex, "hex");
}

/** A new key for `createKeychainKey`, as hex. */
export function newKeychainKey(): string {
  return randomBytes(KEY_BYTES).toString("hex");
}

/** What a profile's marker records about its Keychain key: enough to recognise it, nothing to recover it. */
export function keychainKeyDigest(keyHex: string): string {
  return createHash("sha256").update(`zeros-remote-driver-key:${keyHex}`).digest("hex");
}

/** Whether this `init` owns the Keychain item it tried to make. */
export type KeychainOwnership = "owned" | "not-owned" | "uncertain";

/**
 * `init` only: stores `keyHex` under `account`, refusing if an item exists.
 * The command (and the secret in it) goes to `security -i` on stdin. Whether
 * the item is this call's own is decided from what is there afterwards, never
 * from having tried: the stored key read back is ours (`owned`); no item, or
 * another key, is not (`not-owned`: a competing item is never ours to delete);
 * an item that can't be read is ours only if the add itself reported success,
 * and otherwise `uncertain`. `onOutcome` hears it before anything is thrown.
 */
export function createKeychainKey(account: string, keyHex: string, security: SecurityRunner, onOutcome: (ownership: KeychainOwnership) => void): void {
  assertAccount(account);
  if (!HEX_KEY.test(keyHex)) throw new DriverSealingError("sealer-unavailable", "The driver's new key has the wrong form.");
  if (readKeychainKey(account, security) !== null) {
    onOutcome("not-owned");
    throw new DriverSealingError("seal-key-exists", "A Keychain item for this driver profile already exists.");
  }
  let added: number | null = null;
  try {
    added = security(["-i"], `add-generic-password -a ${account} -s ${DRIVER_KEYCHAIN_SERVICE} -l ${DRIVER_KEYCHAIN_SERVICE} -w ${keyHex}\n`).status;
  } catch {
    // Whether it ran is unknown: decided by the read below.
  }
  let stored: Buffer | null;
  try {
    stored = readKeychainKey(account, security);
  } catch (error) {
    onOutcome(added === 0 ? "owned" : "uncertain");
    throw error;
  }
  if (stored !== null && stored.toString("hex") === keyHex) {
    onOutcome("owned");
    return;
  }
  onOutcome("not-owned");
  if (stored !== null) throw new DriverSealingError("seal-key-mismatch", "Another Keychain item appeared under this driver profile's name; it is left as it is.");
  throw new DriverSealingError("sealer-unavailable", "The driver's key could not be stored in the Keychain.");
}

/** Reads the profile's key and checks it is the one the marker names. */
function readOwnKeychainKey(account: string, digest: string, security: SecurityRunner): Buffer | null {
  const key = readKeychainKey(account, security);
  if (key !== null && keychainKeyDigest(key.toString("hex")) !== digest)
    throw new DriverSealingError("seal-key-mismatch", "The Keychain item under this driver profile's name holds another key; it is left as it is.");
  return key;
}

/** The profile's sealing: blocked, never replaced, when its Keychain item is missing or holds another key. */
export function keychainSealing(account: string, digest: string, security: SecurityRunner = systemSecurity): DeviceKeySealing {
  const key = readOwnKeychainKey(account, digest, security);
  if (key === null)
    throw new DriverSealingError("seal-key-missing", "The driver's Keychain item is missing. Its pairings can't be used; run cleanup and init a new profile.");
  return aesSealing(key);
}

/**
 * Removes the profile's Keychain item, only if it holds the key the marker
 * names. Missing already is fine; another key, or one that can't be read, is
 * left in place (refused). `madeNow`: the `init` that just stored it may
 * remove it unread, as its own successful add made it.
 */
export function deleteKeychainKey(account: string, digest: string, security: SecurityRunner = systemSecurity, options: { madeNow?: boolean } = {}): void {
  assertAccount(account);
  let key: Buffer | null;
  try {
    key = readOwnKeychainKey(account, digest, security);
  } catch (error) {
    if (!(options.madeNow && error instanceof DriverSealingError && error.code === "seal-key-unreadable")) throw error;
    key = Buffer.alloc(0);
  }
  if (key === null) return;
  const removed = security(["delete-generic-password", "-a", account, "-s", DRIVER_KEYCHAIN_SERVICE], "");
  if (removed.status !== 0 && removed.status !== 44)
    throw new DriverSealingError("seal-key-unreadable", "The driver's Keychain item could not be removed.");
}

// ── Linux CI file key ───────────────────────────────────

function assertFileSealerPlatform(platform: NodeJS.Platform): void {
  if (platform !== "linux")
    throw new DriverSealingError("sealer-unavailable", "The file sealer is only for the Linux CI lane; on macOS the driver uses the Keychain.");
}

/** `init` only: writes the key file, exclusively, 0600. `onCreated` runs once the file is this call's own. */
export function createFileKey(profileRoot: string, platform: NodeJS.Platform = process.platform, onCreated?: () => void): void {
  assertFileSealerPlatform(platform);
  const fd = openSync(path.join(profileRoot, DRIVER_SEAL_KEY_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  onCreated?.();
  try {
    const key = Buffer.from(randomBytes(KEY_BYTES).toString("hex"));
    for (let offset = 0; offset < key.length;) offset += writeSync(fd, key, offset, key.length - offset);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Takes back `createFileKey` for an `init` that could not finish. Missing already is fine. */
export function removeFileKey(profileRoot: string): void {
  try {
    unlinkSync(path.join(profileRoot, DRIVER_SEAL_KEY_FILE));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** The CI profile's sealing: its key file must be a private regular file of this user. */
export function fileSealing(profileRoot: string, platform: NodeJS.Platform = process.platform, uid: number | undefined = process.getuid?.()): DeviceKeySealing {
  assertFileSealerPlatform(platform);
  let fd: number;
  try {
    fd = openSync(path.join(profileRoot, DRIVER_SEAL_KEY_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new DriverSealingError("seal-key-missing", "The driver's key file is missing. Its pairings can't be used; run cleanup and init a new profile.");
    throw new DriverSealingError("seal-key-unreadable", "The driver's key file could not be opened.");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid) || stat.size !== 64)
      throw new DriverSealingError("seal-key-unreadable", "The driver's key file is not a private file of this user.");
    const bytes = Buffer.alloc(64);
    for (let offset = 0; offset < 64;) {
      const read = readSync(fd, bytes, offset, 64 - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    const hex = bytes.toString("utf8");
    if (!HEX_KEY.test(hex)) throw new DriverSealingError("seal-key-unreadable", "The driver's key file is damaged.");
    return aesSealing(Buffer.from(hex, "hex"));
  } finally {
    closeSync(fd);
  }
}
