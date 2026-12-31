import { createHash, createPrivateKey, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync,
  unlinkSync, writeSync,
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
 * the OS through safeStorage): one per pairing, the paired-host records,
 * the SSH pins and sealed notices of sends that may have run. Nothing a host
 * sends is kept here.
 */
export interface ControllerProfile {
  root: string;
  /** One sealed Zeros device key per pairing, named by the pairing's alias. */
  keys: string;
  /** The paired-host records and pairings waiting for a verdict. */
  hosts: string;
  /** One SSH pin file per paired host (see recordSshHostPin). */
  pins: string;
  /** Where each ssh run's private known_hosts folder is made. */
  sshRuns: string;
  /** Sealed notices of sends whose result never arrived. */
  uncertain: string;
}

export class ControllerIdentityError extends Error {
  constructor(readonly code: "encryption-unavailable" | "unsafe-profile" | "unverifiable" | "sealed-key-rejected", message: string) {
    super(message);
  }
}

const currentUid = () => process.getuid?.();

/**
 * A private folder of this user, never a link; created 0700 when missing.
 * The folder is synced into its parent every time, not only when this call
 * created it: an earlier call may have created it and then failed to sync,
 * and a file later synced inside it must be reachable after a crash. Each
 * other folder this call creates is synced into its parent too.
 */
export function ensurePrivateDirectory(dir: string): string {
  if (!path.isAbsolute(dir)) throw new ControllerIdentityError("unsafe-profile", "The controller profile must be an absolute path.");
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let made = dir; ; made = path.dirname(made)) {
    syncDirectory(path.dirname(made));
    if (created === undefined || made === created || path.dirname(made) === made) break;
  }
  const stat = lstatSync(dir);
  const uid = currentUid();
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid))
    throw new ControllerIdentityError("unsafe-profile", "A remote host folder in the controller profile is not a private folder of this user.");
  return dir;
}

/** The remote-host folders inside a controller profile's userData, created private. */
export function controllerProfile(userData: string): ControllerProfile {
  return profileAt(ensurePrivateDirectory(path.join(userData, "remote-hosts")));
}

/**
 * One signed-in account's remote-host folders inside the Electron profile:
 * its pairings, keys, pins and notices, apart from every other account's.
 * The folder is named by a digest, so the account id is not written in a path.
 */
export function accountControllerProfile(userData: string, account: string): ControllerProfile {
  const root = accountControllerRoot(userData, account);
  ensurePrivateDirectory(path.join(ensurePrivateDirectory(path.join(userData, "remote-hosts")), "accounts"));
  return profileAt(ensurePrivateDirectory(root));
}

/** Where an account's controller folder is, made or not. */
export function accountControllerRoot(userData: string, account: string): string {
  if (account.length === 0) throw new ControllerIdentityError("unsafe-profile", "A controller profile needs an account.");
  const name = createHash("sha256").update(`zeros-remote-hosts-account:${account}`).digest("hex").slice(0, 32);
  return path.join(userData, "remote-hosts", "accounts", name);
}

/** The folder of every account that was used here. Something else can lie beside them, as Finder's own file does. */
export function accountControllerRoots(userData: string): string[] {
  const accounts = path.join(userData, "remote-hosts", "accounts");
  try { return readdirSync(accounts, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[0-9a-f]{32}$/.test(entry.name)).map(({ name }) => path.join(accounts, name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

function profileAt(root: string): ControllerProfile {
  const profile = {
    root,
    keys: path.join(root, "keys"),
    hosts: path.join(root, "hosts.json"),
    pins: path.join(root, "ssh-pins"),
    sshRuns: path.join(root, "ssh-runs"),
    uncertain: path.join(root, "uncertain"),
  };
  for (const dir of [profile.keys, profile.pins, profile.sshRuns, profile.uncertain]) ensurePrivateDirectory(dir);
  return profile;
}

// ── Private files ───────────────────────────────────────

const FILE_LIMIT = 1024 * 1024;

/** The largest controller file read or written. */
export const CONTROLLER_FILE_LIMIT = FILE_LIMIT;

export interface PrivateFileRead {
  text: string;
  /** The file's identity when it was read, to tell whether a later writer replaced it. */
  dev: number;
  ino: number;
}

/**
 * Reads a private regular file of this user with one name, through one
 * descriptor that was opened without following a link. Null when it does not
 * exist; anything else that is not such a file throws.
 */
export function readPrivateFile(file: string, limit = FILE_LIMIT): string | null {
  return readPrivateFileWithIdentity(file, limit)?.text ?? null;
}

export function readPrivateFileWithIdentity(file: string, limit = FILE_LIMIT): PrivateFileRead | null {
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
    return { text: Buffer.concat(chunks).toString("utf8"), dev: stat.dev, ino: stat.ino };
  } finally {
    closeSync(fd);
  }
}

/** Writes the whole content to a new private file that did not exist, and syncs it. */
export function writeNewPrivateFile(file: string, content: string): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    // The umask can take the owner's read bit from the requested mode; a file this profile can't read back is never published.
    fchmodSync(fd, 0o600);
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

/** Windows has no folder handle to flush. */
export function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A change to a folder's entries is visible, but its sync failed: it may not survive a crash. */
export class DirectorySyncError extends Error {
  constructor(error: unknown) {
    super(`A controller folder could not be synced (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
  }
}

/**
 * Makes a change to a folder's entries, then syncs the folder. The folder is
 * opened before the change, so a folder that can't be synced refuses the
 * change instead of leaving it made but unsynced. A sync that still fails
 * after the change throws {@link DirectorySyncError}.
 */
export function changeDirectory<T>(dir: string, change: () => T): T {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const result = change();
    try {
      fsyncSync(fd);
    } catch (error) {
      throw new DirectorySyncError(error);
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

// ── Sealing ─────────────────────────────────────────────

/**
 * How device keys and send notices are sealed at rest. In the app this is
 * Electron's async safeStorage (Keychain-backed on macOS); tests use a
 * fixture. A controller whose OS cannot seal refuses to make or use a device
 * key: there is no plaintext fallback.
 */
export interface DeviceKeySealing {
  available(): Promise<boolean>;
  seal(plainText: string): Promise<Buffer>;
  /** `shouldReEncrypt`: the OS rotated its sealing key, and this record should be sealed again. */
  unseal(sealed: Buffer): Promise<{ plainText: string; shouldReEncrypt: boolean }>;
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
    unseal: async sealed => {
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(sealed);
      return { plainText: result, shouldReEncrypt };
    },
  };
}

const SealedKeySchema = z.object({
  version: z.literal(1),
  publicKey: RemoteDeviceKeySchema,
  sealed: z.string().min(1).max(64 * 1024).regex(/^[A-Za-z0-9+/]+={0,2}$/),
}).strict();

/** A pairing's alias, which names its key file, its SSH pin and the host's record. */
export const PAIRING_ALIAS = /^zeros-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const keyFile = (profile: ControllerProfile, alias: string) => {
  if (!PAIRING_ALIAS.test(alias)) throw new ControllerIdentityError("unverifiable", "A pairing key is named by its pairing alias.");
  return path.join(profile.keys, `${alias}.json`);
};

/** Temporary files a crash left behind are older than this; they hold only sealed data and are swept. */
const STALE_TEMP_MS = 10 * 60_000;

/** The identity of what a path names now, read through a descriptor; null when nothing is there. */
function identityOf(file: string): { dev: number; ino: number; mtimeMs: number; isFile: boolean } | null {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    return { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, isFile: stat.isFile() };
  } finally {
    closeSync(fd);
  }
}

/** Temporary records a crash left behind hold only sealed data; ones old enough that no writer still owns them are removed. */
function sweepTemps(dir: string, now = Date.now()): void {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(".") || !name.endsWith(".tmp")) continue;
    const file = path.join(dir, name);
    const found = identityOf(file);
    if (!found?.isFile || now - found.mtimeMs <= STALE_TEMP_MS) continue;
    try {
      unlinkSync(file);
    } catch {
      // Gone already.
    }
  }
}

async function requireSealing(sealing: DeviceKeySealing): Promise<void> {
  if (!(await sealing.available()))
    throw new ControllerIdentityError("encryption-unavailable", "This Mac can't protect a Zeros device key right now, so remote hosts are unavailable.");
}

async function unsealed(file: string, text: string, sealing: DeviceKeySealing): Promise<{ signer: RemoteDeviceSigner; pem: string; shouldReEncrypt: boolean }> {
  let record: z.infer<typeof SealedKeySchema>;
  try {
    record = SealedKeySchema.parse(JSON.parse(text));
  } catch {
    throw new ControllerIdentityError("unverifiable", `The controller device key at ${path.basename(file)} is not a sealed key record.`);
  }
  let pem: string;
  let shouldReEncrypt: boolean;
  let signer: RemoteDeviceSigner;
  try {
    ({ plainText: pem, shouldReEncrypt } = await sealing.unseal(Buffer.from(record.sealed, "base64")));
    signer = deviceSigner(createPrivateKey({ key: pem, format: "pem" }));
  } catch {
    throw new ControllerIdentityError("sealed-key-rejected", "The controller device key could not be unsealed by this Mac's keychain.");
  }
  // The recorded public half is what the host registered; a sealed key that is not its private half is never used.
  if (signer.publicKey !== record.publicKey)
    throw new ControllerIdentityError("unverifiable", "The controller device key does not match its recorded public key.");
  return { signer, pem, shouldReEncrypt };
}

/**
 * Makes the device key for one pairing: Ed25519, sealed by the OS, under the
 * pairing's own alias. Each pairing has its own key, so a host that revoked
 * one key never blocks pairing again, and forgetting one host never touches
 * another's key. The sealed record is synced under a private temporary name
 * and linked to its final name, which fails if that name exists: an alias's
 * key is made once and never replaced by another key.
 */
export async function createPairingKey(profile: ControllerProfile, sealing: DeviceKeySealing, alias: string): Promise<RemoteDeviceSigner> {
  const file = keyFile(profile, alias);
  await requireSealing(sealing);
  ensurePrivateDirectory(profile.keys);
  const { privateKey } = generateKeyPairSync("ed25519");
  const signer = deviceSigner(privateKey);
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const record = JSON.stringify({ version: 1, publicKey: signer.publicKey, sealed: (await sealing.seal(pem)).toString("base64") });
  // A record that would not load again is never linked, so a host never registers a key this Mac can't use.
  const check = await unsealed(file, record, sealing);
  if (check.signer.publicKey !== signer.publicKey) throw new ControllerIdentityError("unverifiable", "The sealed device key does not match.");
  const temp = path.join(profile.keys, `.key.${randomUUID()}.tmp`);
  writeNewPrivateFile(temp, record);
  try {
    changeDirectory(profile.keys, () => linkSync(temp, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new ControllerIdentityError("unverifiable", "A device key already exists for this pairing.");
    throw error;
  } finally {
    unlinkSync(temp);
  }
  return signer;
}

/**
 * The device key of one pairing. A record that can't be read, unsealed or
 * matched to its public key stops this pairing instead of being replaced,
 * because the host registered that key.
 *
 * When the OS asks for the key to be sealed again (it rotated its own key),
 * the same private key is sealed again and the new record replaces the old
 * one by rename, only if the file is still the one that was read: both
 * records unseal to the same key, so a crash or a concurrent reader at any
 * point sees one valid record, and the signing identity never changes.
 */
export async function loadPairingKey(profile: ControllerProfile, sealing: DeviceKeySealing, alias: string): Promise<RemoteDeviceSigner> {
  const file = keyFile(profile, alias);
  await requireSealing(sealing);
  const read = readPrivateFileWithIdentity(file);
  if (read === null) throw new ControllerIdentityError("unverifiable", "This pairing has no device key.");
  const { signer, pem, shouldReEncrypt } = await unsealed(file, read.text, sealing);
  if (shouldReEncrypt) {
    try {
      await resealPairingKey(profile, sealing, file, read, signer.publicKey, pem);
    } catch {
      // The record read is still a valid sealing of this key: resealing is tried again on the next load.
    }
  }
  return signer;
}

async function resealPairingKey(
  profile: ControllerProfile, sealing: DeviceKeySealing, file: string, read: PrivateFileRead, publicKey: string, pem: string,
): Promise<void> {
  sweepTemps(profile.keys);
  const record = JSON.stringify({ version: 1, publicKey, sealed: (await sealing.seal(pem)).toString("base64") });
  // The new record must unseal to the same key before it may replace the old one.
  const check = await unsealed(file, record, sealing);
  if (check.signer.publicKey !== publicKey) throw new ControllerIdentityError("unverifiable", "The resealed device key does not match.");
  const temp = path.join(profile.keys, `.key.${randomUUID()}.tmp`);
  writeNewPrivateFile(temp, record);
  try {
    const current = identityOf(file);
    // Another writer replaced the record since it was read: its record seals the same key, and it wins.
    if (!current || current.dev !== read.dev || current.ino !== read.ino) return;
    renameSync(temp, file);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Renamed into place.
    }
  }
  syncDirectory(profile.keys);
}

/** Removes a pairing's device key: the owner forgot the host, or the pairing ended without approval. */
export function forgetPairingKey(profile: ControllerProfile, alias: string): void {
  const file = keyFile(profile, alias);
  changeDirectory(profile.keys, () => {
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  });
}

/** The pairings that have a device key. */
export function pairingKeyAliases(profile: ControllerProfile): string[] {
  return readdirSync(profile.keys).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)).filter(alias => PAIRING_ALIAS.test(alias));
}

/** One controller's pairing keys, as the controller client uses them. */
export interface PairingKeys {
  create(alias: string): Promise<RemoteDeviceSigner>;
  load(alias: string): Promise<RemoteDeviceSigner>;
  forget(alias: string): void;
}

export function sealedPairingKeys(profile: ControllerProfile, sealing: DeviceKeySealing): PairingKeys {
  return {
    create: alias => createPairingKey(profile, sealing, alias),
    load: alias => loadPairingKey(profile, sealing, alias),
    forget: alias => forgetPairingKey(profile, alias),
  };
}
