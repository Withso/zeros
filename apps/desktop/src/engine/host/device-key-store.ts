import type Database from "better-sqlite3";
import { constants, closeSync, fstatSync, fsyncSync, linkSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { deviceSigner } from "./device-keys";
import { withImmediate } from "./host-db";

/**
 * Hosts can keep an encrypted record bound to their own profile. Plaintext
 * fixture keys remain exclusive to marked, disposable test profiles.
 */
export interface HostKeyStore {
  readonly kind: "fixture-file" | "protected";
  /** The stored private key, or null when none was ever created. A store that exists but cannot be read throws. */
  load(): KeyObject | null;
  /**
   * Stores a new key: `privateKey` when given (the key whose public half the
   * host already recorded as its provisioning intent), otherwise a fresh one.
   * Throws if one already exists: a key is never overwritten.
   */
  create(privateKey?: KeyObject): KeyObject;
}

export class HostDeviceKeyError extends Error {
  constructor(
    readonly code:
      | "HOST_DEVICE_KEY_MISSING" | "HOST_DEVICE_KEY_MISMATCH" | "HOST_DEVICE_KEY_UNSAFE"
      | "HOST_DEVICE_KEY_UNREADABLE" | "HOST_DEVICE_KEY_FIXTURE_ONLY",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Baked false into every packaged engine (tsup and the compiled sidecar), so a
 * shipped binary can never use the plaintext fixture key store whatever its
 * environment says. Undefined only when the source runs directly (tests, tsx).
 */
declare const __ZEROS_HOST_FIXTURE_KEYS_BAKED__: boolean | undefined;

export function hostFixtureKeysAllowedInBuild(): boolean {
  return typeof __ZEROS_HOST_FIXTURE_KEYS_BAKED__ === "boolean" ? __ZEROS_HOST_FIXTURE_KEYS_BAKED__ : true;
}

const FIXTURE_KEY_NAME = "fixture-device-key.pem";
const TEMP_PREFIX = `${FIXTURE_KEY_NAME}.partial-`;

/** The file that marks a profile as a disposable fixture profile. Only test harnesses write it. */
export const HOST_FIXTURE_PROFILE_MARKER = "fixture-profile";

const ownedPrivateFile = (stat: { isFile(): boolean; nlink: number; mode: number; uid: number }, uid: number | undefined) =>
  stat.isFile() && stat.nlink === 1 && (process.platform === "win32" || (stat.mode & 0o077) === 0) && (uid === undefined || stat.uid === uid);

/** Test harness only: marks a profile's state directory as a disposable fixture profile. */
export function markHostFixtureProfile(stateRoot: string): void {
  let fd: number;
  try {
    fd = openSync(path.join(stateRoot, HOST_FIXTURE_PROFILE_MARKER), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  try {
    writeAll(fd, Buffer.from("This profile is a disposable test fixture. Its keys are not protected.\n"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Whether a profile is a marked fixture profile: a private regular file of this user, never followed through a link. */
export function isHostFixtureProfile(stateRoot: string, uid: number | undefined = process.getuid?.()): boolean {
  let fd: number;
  try {
    fd = openSync(path.join(stateRoot, HOST_FIXTURE_PROFILE_MARKER), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    return ownedPrivateFile(fstatSync(fd), uid);
  } finally {
    closeSync(fd);
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset);
}

/**
 * FIXTURE ONLY. The host's device private key as a PKCS#8 PEM file, mode 0600,
 * in the profile's state directory. It exists so tests and the dev harness can
 * run the device-key handshake on disposable profiles, and refuses to exist
 * anywhere else: only in a source (unpackaged) build, and only in a profile a
 * test harness marked as a fixture. A real host keeps its key in the Keychain.
 *
 * The key is written whole and synced under a fresh temporary name created
 * exclusively (never an existing file, link or FIFO), then published by a hard
 * link that fails rather than overwrite, so the file at `file` is either absent
 * or complete. The published file is read back and must be the same file with
 * the same bytes before the key is returned. It is never followed through a
 * link, never opened in a way that blocks, and refused if another user owns it,
 * others can read it or it has another name. A temporary file an interrupted
 * provisioning left before publishing is never read or reused.
 */
export class FixtureFileKeyStore implements HostKeyStore {
  readonly kind = "fixture-file" as const;
  readonly file: string;

  constructor(
    private readonly stateRoot: string,
    private readonly options: {
      uid?: number;
      /** Test only: interrupts provisioning after a step, as a crash would. */
      fault?: (step: "partial-written" | "published") => void;
      /** Test only: the temporary name's random part. */
      tempName?: () => string;
    } = {},
  ) {
    if (!hostFixtureKeysAllowedInBuild())
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_FIXTURE_ONLY", "This build has no device key store: the fixture key file is for source builds only.");
    if (!isHostFixtureProfile(stateRoot, this.uid))
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_FIXTURE_ONLY", "The fixture device key store is only for profiles a test harness marked as fixtures.");
    this.file = path.join(stateRoot, FIXTURE_KEY_NAME);
  }

  private get uid(): number | undefined {
    return "uid" in this.options ? this.options.uid : process.getuid?.();
  }

  load(): KeyObject | null {
    let fd: number;
    try {
      fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", `The fixture device key at ${this.file} could not be opened safely (${(error as Error).message}).`);
    }
    try {
      let stat = fstatSync(fd);
      // Published but its temporary name not yet removed: finish that step.
      if (stat.isFile() && stat.nlink === 2 && this.removePartialOf(stat)) stat = fstatSync(fd);
      if (!ownedPrivateFile(stat, this.uid))
        throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", `The fixture device key at ${this.file} must be a private 0600 file owned by this user.`);
      let key: KeyObject;
      try {
        key = createPrivateKey({ key: readFileSync(fd), format: "pem" });
      } catch {
        throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNREADABLE", `The fixture device key at ${this.file} is incomplete or unreadable. It is not replaced.`);
      }
      if (key.asymmetricKeyType !== "ed25519") throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNREADABLE", "The fixture device key is not an Ed25519 key.");
      return key;
    } finally {
      closeSync(fd);
    }
  }

  create(privateKey: KeyObject = generateKeyPairSync("ed25519").privateKey): KeyObject {
    if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519")
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNREADABLE", "Only an Ed25519 private key can be stored as the device key.");
    const pem = Buffer.from(privateKey.export({ format: "pem", type: "pkcs8" }) as string);
    const temp = path.join(this.stateRoot, `${TEMP_PREFIX}${this.options.tempName?.() ?? randomBytes(16).toString("hex")}`);
    let fd: number;
    try {
      // Exclusive: an existing file, link or FIFO at this name fails here and is left untouched.
      fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    } catch (error) {
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", `A fresh temporary key file could not be created at ${temp} (${(error as Error).message}).`);
    }
    let written: { dev: number; ino: number };
    try {
      const stat = fstatSync(fd);
      if (!ownedPrivateFile(stat, this.uid) || stat.size !== 0)
        throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", `The temporary key file at ${temp} is not a new private file of this user.`);
      writeAll(fd, pem);
      fsyncSync(fd);
      written = { dev: stat.dev, ino: stat.ino };
    } finally {
      closeSync(fd);
    }
    this.options.fault?.("partial-written");
    linkSync(temp, this.file);
    this.options.fault?.("published");
    unlinkSync(temp);
    syncDirectory(this.stateRoot);
    this.verifyPublished(written, pem);
    return privateKey;
  }

  /** The published key must be the very file this store wrote, with the bytes it wrote. */
  private verifyPublished(written: { dev: number; ino: number }, pem: Buffer): void {
    let fd: number;
    try {
      fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", `The published fixture device key could not be reopened (${(error as Error).message}).`);
    }
    try {
      const stat = fstatSync(fd);
      if (stat.dev !== written.dev || stat.ino !== written.ino || !ownedPrivateFile(stat, this.uid) || !readFileSync(fd).equals(pem))
        throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", "The published fixture device key is not the file this host wrote.");
    } finally {
      closeSync(fd);
    }
  }

  /** Removes the temporary name of the key file this descriptor holds, and nothing else. */
  private removePartialOf(stat: { dev: number; ino: number }): boolean {
    for (const name of readdirSync(this.stateRoot)) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const candidate = path.join(this.stateRoot, name);
      let fd: number;
      try {
        fd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch {
        continue;
      }
      let same: boolean;
      try {
        const partial = fstatSync(fd);
        same = partial.dev === stat.dev && partial.ino === stat.ino;
      } finally {
        closeSync(fd);
      }
      if (!same) continue;
      unlinkSync(candidate);
      syncDirectory(this.stateRoot);
      return true;
    }
    return false;
  }
}

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read-only: the host public key a migrated host.db recorded, or null. */
export function readHostDeviceKey(db: Database.Database): string | null {
  const row = db.prepare("SELECT host_key FROM host_device_key WHERE singleton = 1").get() as { host_key: string } | undefined;
  return row?.host_key ?? null;
}

/** Read-only: the public key an unfinished provisioning meant to publish, or null. */
export function readHostDeviceKeyIntent(db: Database.Database): string | null {
  const row = db.prepare("SELECT host_key FROM host_device_key_intent WHERE singleton = 1").get() as { host_key: string } | undefined;
  return row?.host_key ?? null;
}

/**
 * The profile's device signer. Once host.db records a public key, the store
 * must hold the matching private key: a missing or different one blocks
 * admission and is never regenerated, because controllers pinned that key.
 *
 * With nothing recorded, the public half of the key about to be provisioned is
 * recorded first as the provisioning intent, and only then is the private key
 * stored. A key the store already holds is adopted only when it is that
 * intended key (an interrupted earlier provisioning); a key no provisioning
 * intended, such as one that replaced the published file and failed its
 * read-back, is refused on this and every later start and never recorded.
 * With no key stored, a new one is intended and created. Call under the
 * profile lock.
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
  let signer: RemoteDeviceSigner;
  if (stored) {
    signer = deviceSigner(stored);
    if (readHostDeviceKeyIntent(db) !== signer.publicKey)
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_UNSAFE", "This host profile's key store holds a device key that no provisioning of this host intended. It is not adopted; remove it or re-create the profile.");
  } else {
    const intended = generateKeyPairSync("ed25519").privateKey;
    signer = deviceSigner(intended);
    // The intent is durable before the key exists anywhere: a later start can
    // tell this key from any other that turns up at the published name.
    withImmediate(db, () => {
      if (readHostDeviceKey(db) !== null) return;
      db.prepare(`INSERT INTO host_device_key_intent (singleton, host_key, created_at) VALUES (1, ?, ?)
        ON CONFLICT (singleton) DO UPDATE SET host_key = excluded.host_key, created_at = excluded.created_at`).run(signer.publicKey, now());
    });
    if (readHostDeviceKey(db) !== null)
      throw new HostDeviceKeyError("HOST_DEVICE_KEY_MISMATCH", "Another process recorded a device key for this host profile.");
    store.create(intended);
  }
  withImmediate(db, () => {
    if (readHostDeviceKey(db) === null)
      db.prepare("INSERT INTO host_device_key (singleton, host_key, created_at) VALUES (1, ?, ?)").run(signer.publicKey, now());
  });
  if (readHostDeviceKey(db) !== signer.publicKey)
    throw new HostDeviceKeyError("HOST_DEVICE_KEY_MISMATCH", "Another process recorded a different device key for this host profile.");
  return signer;
}
