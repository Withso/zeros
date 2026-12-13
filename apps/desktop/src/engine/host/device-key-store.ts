import type Database from "better-sqlite3";
import { constants, closeSync, fstatSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { deviceSigner } from "./device-keys";
import { withImmediate } from "./host-db";

/**
 * Where a host profile's device private key lives. On a real Mac that is the
 * Keychain, which lands with the native checkpoint. Until then the only store
 * is {@link FixtureFileKeyStore}, for disposable fixture profiles.
 */
export interface HostKeyStore {
  readonly kind: "fixture-file";
  /** The stored private key, or null when none was ever created. A store that exists but cannot be read throws. */
  load(): KeyObject | null;
  /** Creates and stores a new key. Throws if one already exists: a key is never overwritten. */
  create(): KeyObject;
}

export class HostDeviceKeyError extends Error {
  constructor(readonly code: "HOST_DEVICE_KEY_MISSING" | "HOST_DEVICE_KEY_MISMATCH" | "HOST_DEVICE_KEY_UNSAFE", message: string) {
    super(message);
  }
}

/**
 * FIXTURE ONLY. The host's device private key as a PKCS#8 PEM file, mode 0600,
 * in the profile's state directory. It is created exclusively (never
 * overwritten), never followed through a symlink, and refused if another user
 * owns it, others can read it or it has extra links. A real host keeps its key
 * in the Keychain; this store exists so tests and the dev harness can run the
 * device-key handshake on disposable profiles.
 */
export class FixtureFileKeyStore implements HostKeyStore {
  readonly kind = "fixture-file" as const;
  readonly file: string;

  constructor(stateRoot: string, private readonly uid: number | undefined = process.getuid?.()) {
    this.file = path.join(stateRoot, "fixture-device-key.pem");
  }

  load(): KeyObject | null {
    let fd: number;
    try {
      fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", `The fixture device key at ${this.file} could not be opened safely (${(error as Error).message}).`);
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (this.uid !== undefined && stat.uid !== this.uid))
        throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", `The fixture device key at ${this.file} must be a private 0600 file owned by this user.`);
      const key = createPrivateKey({ key: readFileSync(fd), format: "pem" });
      if (key.asymmetricKeyType !== "ed25519") throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", "The fixture device key is not an Ed25519 key.");
      return key;
    } finally {
      closeSync(fd);
    }
  }

  create(): KeyObject {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" }) as string;
    const fd = openSync(this.file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, pem);
    } finally {
      closeSync(fd);
    }
    return privateKey;
  }
}

/** Read-only: the host public key a migrated host.db recorded, or null. */
export function readHostDeviceKey(db: Database.Database): string | null {
  const row = db.prepare("SELECT host_key FROM host_device_key WHERE singleton = 1").get() as { host_key: string } | undefined;
  return row?.host_key ?? null;
}

/**
 * The profile's device signer. Once host.db records a public key, the store
 * must hold the matching private key: a missing or different one blocks
 * admission and is never regenerated, because controllers pinned that key.
 * With nothing recorded, a key the store already holds is adopted (an
 * interrupted earlier provisioning), otherwise one is created; then its public
 * key is recorded. Call under the profile lock.
 */
export function hostDeviceSigner(db: Database.Database, store: HostKeyStore, now: () => number = Date.now): RemoteDeviceSigner {
  const recorded = readHostDeviceKey(db);
  const stored = store.load();
  if (recorded !== null) {
    if (!stored)
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_MISSING", "This host profile's device key is missing from its key store. Paired controllers pinned it, so it is not replaced; restore the key or re-create the profile.");
    const signer = deviceSigner(stored);
    if (signer.publicKey !== recorded)
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_MISMATCH", "This host profile's key store holds a different device key than the one controllers pinned. Restore the original key; it is not replaced.");
    return signer;
  }
  const signer = deviceSigner(stored ?? store.create());
  withImmediate(db, () => {
    if (readHostDeviceKey(db) === null)
      db.prepare("INSERT INTO host_device_key (singleton, host_key, created_at) VALUES (1, ?, ?)").run(signer.publicKey, now());
  });
  if (readHostDeviceKey(db) !== signer.publicKey)
    throw new HostDeviceKeyError("HOST_DEVICE_KEY_MISMATCH", "Another process recorded a different device key for this host profile.");
  return signer;
}
