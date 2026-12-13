import { createPrivateKey, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RemoteDeviceKeySchema, type RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { deviceSigner } from "../../src/engine/host/device-keys";

/**
 * The controller's own state for remote hosts (gate 2, step 2.4; fixture
 * only until the native macOS checkpoint). It lives in this Electron
 * profile's userData and nowhere else: never in zeros.db, never in the shared
 * dev secrets folder. It holds the controller's Zeros device key (sealed by
 * the OS through safeStorage), the paired-host records and the SSH pins.
 * Nothing a host sends is kept here.
 */
export interface ControllerProfile {
  root: string;
  /** The sealed Zeros device key. Written once; never replaced in place. */
  deviceKey: string;
  /** The paired-host records. */
  hosts: string;
  /** One SSH pin file per paired host (see recordSshHostPin). */
  pins: string;
  /** Where each ssh run's private known_hosts folder is made. */
  sshRuns: string;
}

export class ControllerIdentityError extends Error {
  constructor(readonly code: "encryption-unavailable" | "unsafe-profile" | "unverifiable" | "sealed-key-rejected", message: string) {
    super(message);
  }
}

const currentUid = () => process.getuid?.();

/** A private folder of this user, never a link; created 0700 when missing. */
export function ensurePrivateDirectory(dir: string): string {
  if (!path.isAbsolute(dir)) throw new ControllerIdentityError("unsafe-profile", "The controller profile must be an absolute path.");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  const uid = currentUid();
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid))
    throw new ControllerIdentityError("unsafe-profile", "A remote host folder in the controller profile is not a private folder of this user.");
  return dir;
}

/** The remote-host folders inside a controller profile's userData, created private. */
export function controllerProfile(userData: string): ControllerProfile {
  const root = ensurePrivateDirectory(path.join(userData, "remote-hosts"));
  const profile = {
    root,
    deviceKey: path.join(root, "device-key.json"),
    hosts: path.join(root, "hosts.json"),
    pins: path.join(root, "ssh-pins"),
    sshRuns: path.join(root, "ssh-runs"),
  };
  ensurePrivateDirectory(profile.pins);
  ensurePrivateDirectory(profile.sshRuns);
  return profile;
}

// ── Private files ───────────────────────────────────────

const FILE_LIMIT = 1024 * 1024;

/**
 * Reads a private regular file of this user with one name, through one
 * descriptor that was opened without following a link. Null when it does not
 * exist; anything else that is not such a file throws.
 */
export function readPrivateFile(file: string, limit = FILE_LIMIT): string | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ControllerIdentityError("unverifiable", `A controller file could not be opened safely (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  try {
    const stat = fstatSync(fd);
    const uid = currentUid();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid) || stat.size > limit)
      throw new ControllerIdentityError("unverifiable", "A controller file must be a private file of this user with one name.");
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const read = readSync(fd, chunk, 0, chunk.length, total);
      if (read === 0) break;
      total += read;
      if (total > limit) throw new ControllerIdentityError("unverifiable", "A controller file is too large.");
      chunks.push(chunk.subarray(0, read));
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Writes the whole content to a new private file that did not exist, and syncs it. */
export function writeNewPrivateFile(file: string, content: string): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const bytes = Buffer.from(content, "utf8");
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset, offset);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(file);
    throw error;
  }
  closeSync(fd);
}

export function syncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// ── Sealing ─────────────────────────────────────────────

/**
 * How the device key is sealed at rest. In the app this is Electron's async
 * safeStorage (Keychain-backed on macOS); tests use a fixture. A controller
 * whose OS cannot seal refuses to make or use a device key: there is no
 * plaintext fallback.
 */
export interface DeviceKeySealing {
  available(): Promise<boolean>;
  seal(plainText: string): Promise<Buffer>;
  unseal(sealed: Buffer): Promise<string>;
}

/** The part of Electron's safeStorage the controller uses. */
export interface AsyncSafeStorage {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  getSelectedStorageBackend?(): string;
}

/**
 * safeStorage as the device key's sealing. On Linux, the `basic_text`
 * backend is a hard-coded password, not OS protection, so it counts as
 * unavailable.
 */
export function safeStorageSealing(safeStorage: AsyncSafeStorage, platform: NodeJS.Platform = process.platform): DeviceKeySealing {
  return {
    async available() {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
      return !(platform === "linux" && safeStorage.getSelectedStorageBackend?.() === "basic_text");
    },
    seal: plainText => safeStorage.encryptStringAsync(plainText),
    unseal: async sealed => (await safeStorage.decryptStringAsync(sealed)).result,
  };
}

const SealedKeySchema = z.object({
  version: z.literal(1),
  publicKey: RemoteDeviceKeySchema,
  sealed: z.string().min(1).max(64 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();

async function unsealed(file: string, text: string, sealing: DeviceKeySealing): Promise<RemoteDeviceSigner> {
  let record: z.infer<typeof SealedKeySchema>;
  try {
    record = SealedKeySchema.parse(JSON.parse(text));
  } catch {
    throw new ControllerIdentityError("unverifiable", `The controller device key at ${path.basename(file)} is not a sealed key record.`);
  }
  let signer: RemoteDeviceSigner;
  try {
    signer = deviceSigner(createPrivateKey({ key: await sealing.unseal(Buffer.from(record.sealed, "base64")), format: "pem" }));
  } catch {
    throw new ControllerIdentityError("sealed-key-rejected", "The controller device key could not be unsealed by this Mac's keychain.");
  }
  // The recorded public half is what hosts pinned; a sealed key that is not its private half is never used.
  if (signer.publicKey !== record.publicKey)
    throw new ControllerIdentityError("unverifiable", "The controller device key does not match its recorded public key.");
  return signer;
}

/**
 * The controller's Zeros device key: Ed25519, sealed by the OS, made once.
 * A new key is sealed and synced under a private temporary name and then
 * linked to its final name, which fails if that name exists, so of any
 * number of concurrent first starts exactly one key is ever recorded, and a
 * reader never sees part of one. An existing record is never replaced: one
 * that can't be read, unsealed or matched to its public key stops the
 * controller instead of being regenerated, because hosts pinned that key.
 */
export async function loadControllerDeviceKey(profile: ControllerProfile, sealing: DeviceKeySealing): Promise<RemoteDeviceSigner> {
  if (!(await sealing.available()))
    throw new ControllerIdentityError("encryption-unavailable", "This Mac can't protect a Zeros device key right now, so remote hosts are unavailable.");
  ensurePrivateDirectory(profile.root);
  const existing = readPrivateFile(profile.deviceKey);
  if (existing !== null) return unsealed(profile.deviceKey, existing, sealing);

  const { privateKey } = generateKeyPairSync("ed25519");
  const signer = deviceSigner(privateKey);
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const record = JSON.stringify({ version: 1, publicKey: signer.publicKey, sealed: (await sealing.seal(pem)).toString("base64") });
  const temp = path.join(profile.root, `.device-key.${randomUUID()}.tmp`);
  writeNewPrivateFile(temp, record);
  try {
    linkSync(temp, profile.deviceKey);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const winner = readPrivateFile(profile.deviceKey);
    if (winner === null) throw new ControllerIdentityError("unverifiable", "The controller device key disappeared while it was being made.");
    return unsealed(profile.deviceKey, winner, sealing);
  } finally {
    unlinkSync(temp);
  }
  syncDirectory(profile.root);
  return signer;
}
