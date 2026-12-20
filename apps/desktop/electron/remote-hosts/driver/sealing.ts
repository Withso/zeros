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

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import type { DeviceKeySealing } from "../controller-identity";
import {
  createKeychainKey as createSharedKeychainKey, deleteKeychainKey as deleteSharedKeychainKey, PlatformSecretError,
  readOwnKeychainKey, systemSecurity, type KeychainOwner, type KeychainOwnership, type SecurityRunner,
} from "../../../src/engine/host/platform-secrets";

export {
  keychainKeyDigest, newKeychainKey, SECURITY_PATH, systemSecurity, type KeychainOwnership, type SecurityRunner,
} from "../../../src/engine/host/platform-secrets";
/** The driver's sealing errors are the shared platform-secret errors. */
export const DriverSealingError = PlatformSecretError;
export type DriverSealingError = PlatformSecretError;

export const DRIVER_KEYCHAIN_SERVICE = "build.zeros.remote-driver";
export const DRIVER_SEAL_KEY_FILE = "driver-seal.key";

const KEY_BYTES = 32;
const HEX_KEY = /^[0-9a-f]{64}$/;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 1;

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
// The Keychain helpers live with the host's (engine/host/platform-secrets.ts);
// the driver's items keep their own service.

const DRIVER: KeychainOwner = { service: DRIVER_KEYCHAIN_SERVICE, name: "driver" };

/** `init` only: stores `keyHex` under `account`, refusing if an item exists. See platform-secrets.ts. */
export function createKeychainKey(account: string, keyHex: string, security: SecurityRunner, onOutcome: (ownership: KeychainOwnership) => void): void {
  createSharedKeychainKey(account, keyHex, security, onOutcome, DRIVER);
}

/** The profile's sealing: blocked, never replaced, when its Keychain item is missing or holds another key. */
export function keychainSealing(account: string, digest: string, security: SecurityRunner = systemSecurity): DeviceKeySealing {
  const key = readOwnKeychainKey(account, digest, security, DRIVER);
  if (key === null)
    throw new DriverSealingError("seal-key-missing", "The driver's Keychain item is missing. Its pairings can't be used; run cleanup and init a new profile.");
  return aesSealing(key);
}

/** Removes the profile's Keychain item, only if it holds the key the marker names. See platform-secrets.ts. */
export function deleteKeychainKey(account: string, digest: string, security: SecurityRunner = systemSecurity, options: { madeNow?: boolean } = {}): void {
  deleteSharedKeychainKey(account, digest, security, options, DRIVER);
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
