// Internal builds only. Lets a host start without its owner typing the
// unlock phrase, as a service after a reboot must. What is stored is the
// profile's derived unlock key, never the phrase, in the private profile
// root, sealed for this user where the system can:
// - macOS: an AES key in the login Keychain, under its own service;
// - Windows: DPAPI for the current user;
// - Linux: systemd-creds per-user credentials (systemd 256 or later), bound
//   to the TPM2 when there is one and otherwise to the machine's host key;
//   without them, a file only this user can read.
// The entry names its profile, so it is never used for another one. The
// caller still confirms the key against the profile before trusting it.
import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  createKeychainKey, deleteKeychainKey, dpapi, DpapiRefusedError, DpapiTimeoutError, keychainKeyDigest, newKeychainKey, PlatformSecretError,
  readOwnKeychainKey, systemSecurity, type KeychainOwner, type SecurityRunner,
} from "./platform-secrets";
import type { HostProfileLayout } from "./profile";
import { assertWindowsStorage } from "./windows-profile";

/** The profile's unlock key: the direct host and the Relay parent both derive it from the owner's phrase. */
export function hostUnlockKey(phrase: string, profileId: string) {
  return scryptSync(phrase, "zeros.host.unlock.v1/" + profileId, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

export const HOST_UNLOCK_FILE = "unlock-key";
export const HOST_UNLOCK_KEYCHAIN: KeychainOwner = { service: "build.zeros.host-unlock", name: "host unlock key" };
export const SYSTEMD_CREDS_PATH = "/usr/bin/systemd-creds";
/** The varlink service through which an unprivileged user encrypts and decrypts its own credentials. */
export const SYSTEMD_CREDENTIALS_SOCKET = "/run/systemd/io.systemd.Credentials";

export type HostUnlockStorage = "keychain" | "dpapi" | "systemd-creds-tpm2" | "systemd-creds-host" | "user-file";

/** What each storage protects against, for `store` and `status`. */
export const HOST_UNLOCK_PROTECTION: Readonly<Record<HostUnlockStorage, string>> = {
  keychain: "The unlock key is sealed by your login Keychain. Any program running as you on this Mac can start this host; a copy of the disk or a backup cannot.",
  dpapi: "The unlock key is sealed by Windows for your account. Any program running as you on this computer can start this host; a copy of the disk or a backup cannot.",
  "systemd-creds-tpm2": "The unlock key is sealed by this machine's TPM for your account. Any program running as you on this machine can start this host; a copy of the disk or a backup cannot.",
  "systemd-creds-host": "The unlock key is sealed by this machine's systemd host key for your account. Any program running as you on this machine can start this host; a copy of your files cannot, but a full copy of the machine's disk can.",
  "user-file": "The unlock key is kept in a file only your account can read, because this machine cannot seal it. Any program running as you, an administrator, or anyone with a copy of the disk or a backup can start this host.",
};

/**
 * A stored key that cannot be used. `permanent`: retrying cannot help, and a
 * service must not restart for it. `transient`: the store was not ready, as
 * right after logon; retrying later may work.
 */
export type HostUnlockRefusal =
  | { kind: "permanent"; reason: "none" | "other-profile" | "damaged" | "missing-item" | "rejected"; message: string }
  | { kind: "transient"; reason: "keychain-locked" | "credentials-service" | "dpapi-timeout" | "dpapi-unavailable"; message: string };
export type HostUnlockLoad = { ok: true; key: Buffer; storage: HostUnlockStorage } | ({ ok: false } & HostUnlockRefusal);

/** For a caller whose profile refused the stored key: it is removed, and reported as this. */
export const REJECTED_UNLOCK: HostUnlockRefusal = {
  kind: "permanent", reason: "rejected",
  message: "The stored unlock key no longer opens this profile, so it was removed. Store it again with the profile's phrase.",
};

export class HostUnlockStoreError extends Error {
  constructor(readonly code: "unavailable" | "exists" | "unreadable", message: string) {
    super(message);
  }
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const sealed = z.base64().max(8192);
const common = { version: z.literal(1), profileId: z.uuid() };
const Entry = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("keychain"), account: z.uuid(), digest: hex64, sealed }),
  z.strictObject({ ...common, kind: z.literal("dpapi"), sealed }),
  z.strictObject({ ...common, kind: z.literal("systemd-creds-tpm2"), sealed }),
  z.strictObject({ ...common, kind: z.literal("systemd-creds-host"), sealed }),
  z.strictObject({ ...common, kind: z.literal("user-file"), key: hex64 }),
]);
type Entry = z.infer<typeof Entry>;

/** Runs a fixed program with arguments and stdin; tests replace it. */
export type CommandRunner = (file: string, args: readonly string[], input: Buffer) => { status: number | null; stdout: Buffer };

const systemRun: CommandRunner = (file, args, input) => {
  const run = spawnSync(file, [...args], { input, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 15_000, maxBuffer: 64 * 1024 });
  return { status: run.status, stdout: Buffer.isBuffer(run.stdout) ? run.stdout : Buffer.alloc(0) };
};

export interface HostUnlockStoreDeps {
  platform?: NodeJS.Platform;
  security?: SecurityRunner;
  dpapi?: typeof dpapi;
  run?: CommandRunner;
  /** Whether a path exists; checks systemd-creds and its socket. */
  exists?: (file: string) => boolean;
  windowsStorage?: typeof assertWindowsStorage;
  uid?: number;
  /** Waits before reading an entry again that was still being published. */
  pause?: () => void;
}

/** The open profile's layout: storing and removing happen only while its lock is held. */
type HeldProfile = { readonly layout: Pick<HostProfileLayout, "root"> };

const credentialName = (profileId: string) => "zeros-host-unlock-" + profileId;
const entryFile = (root: string) => path.join(root, HOST_UNLOCK_FILE);
const prefixed = (profileId: string, key: Buffer) => Buffer.from(`zeros.host.unlock.v1:${profileId}:${key.toString("hex")}`);

function keyOf(profileId: string, plain: Buffer): Buffer | null {
  const text = plain.toString("utf8");
  plain.fill(0);
  const start = `zeros.host.unlock.v1:${profileId}:`;
  const hex = text.startsWith(start) ? text.slice(start.length) : "";
  return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
}

function aes(key: Buffer, profileId: string) {
  const aad = Buffer.from("zeros.host.unlock.v1\0" + profileId);
  return {
    seal(plain: Buffer) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(aad);
      const body = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    open(bytes: Buffer) {
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12)).setAAD(aad);
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    },
  };
}

/**
 * Which systemd-creds key works for this user here, found by sealing and
 * opening a throwaway value: the TPM2, else the machine's host key, else
 * none (no systemd-creds, older than 256, or its varlink service not running).
 */
export function systemdCredsStorage(deps: HostUnlockStoreDeps = {}): "systemd-creds-tpm2" | "systemd-creds-host" | null {
  const run = deps.run ?? systemRun;
  if (!(deps.exists ?? existsSync)(SYSTEMD_CREDS_PATH)) return null;
  const probe = Buffer.from(randomBytes(16).toString("hex"));
  for (const [key, storage] of [["tpm2", "systemd-creds-tpm2"], ["host", "systemd-creds-host"]] as const) {
    const name = "--name=zeros-host-unlock-probe";
    const sealedProbe = run(SYSTEMD_CREDS_PATH, ["--user", "--with-key=" + key, name, "encrypt", "-", "-"], probe);
    if (sealedProbe.status !== 0 || !sealedProbe.stdout.length) continue;
    const opened = run(SYSTEMD_CREDS_PATH, ["--user", name, "decrypt", "-", "-"], sealedProbe.stdout);
    if (opened.status === 0 && opened.stdout.equals(probe)) return storage;
  }
  return null;
}

/** What `store` would use on this machine. */
export function hostUnlockStorage(deps: HostUnlockStoreDeps = {}): HostUnlockStorage {
  const platform = deps.platform ?? process.platform;
  if (platform === "darwin") return "keychain";
  if (platform === "win32") return "dpapi";
  if (platform !== "linux") throw new HostUnlockStoreError("unavailable", "Storing the unlock key needs macOS, Windows or Linux.");
  return systemdCredsStorage(deps) ?? "user-file";
}

/** The entry has a second name only while `writeEntry` publishes it: link, then unlink the temporary name. */
class Publishing extends Error {}

function readEntry(root: string, deps: HostUnlockStoreDeps): Entry | null {
  try { return readEntryOnce(root, deps); } catch (error) {
    if (!(error instanceof Publishing)) throw error;
  }
  (deps.pause ?? (() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)))();
  try { return readEntryOnce(root, deps); } catch (error) {
    if (error instanceof Publishing) throw new HostUnlockStoreError("unreadable", "The stored unlock key is damaged or not a private file. Remove it and store it again.");
    throw error;
  }
}

function readEntryOnce(root: string, deps: HostUnlockStoreDeps): Entry | null {
  const file = entryFile(root);
  const damaged = () => new HostUnlockStoreError("unreadable", "The stored unlock key is damaged or not a private file. Remove it and store it again.");
  // Everything is checked through the one descriptor: a link is refused by O_NOFOLLOW, anything else by fstat.
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw damaged();
  }
  try {
    const platform = deps.platform ?? process.platform;
    const stat = fstatSync(fd);
    const uid = deps.uid ?? process.getuid?.();
    if (stat.isFile() && stat.nlink === 2) throw new Publishing();
    if (!stat.isFile() || stat.size > 16_384 || stat.nlink !== 1 ||
        (platform !== "win32" && ((stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)))) throw damaged();
    if (platform === "win32") (deps.windowsStorage ?? assertWindowsStorage)(root, [file]);
    const parsed = Entry.safeParse(JSON.parse(readFileSync(fd, "utf8")));
    if (!parsed.success) throw damaged();
    return parsed.data;
  } catch (error) {
    if (error instanceof HostUnlockStoreError || error instanceof Publishing) throw error;
    throw damaged();
  } finally {
    closeSync(fd);
  }
}

function writeEntry(root: string, value: Entry, deps: HostUnlockStoreDeps) {
  const file = entryFile(root);
  const temp = path.join(root, "." + HOST_UNLOCK_FILE + "." + randomUUID() + ".tmp");
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, JSON.stringify(Entry.parse(value)));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if ((deps.platform ?? process.platform) === "win32") (deps.windowsStorage ?? assertWindowsStorage)(root, [temp]);
    // link(2) publishes the complete file and refuses one already there, in one step.
    linkSync(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new HostUnlockStoreError("exists", "An unlock key is already stored for this profile. Remove it first.");
    throw new HostUnlockStoreError("unavailable", "The unlock key could not be saved in the profile.");
  } finally {
    try { unlinkSync(temp); } catch { /* already gone */ }
  }
  // The new name is durable once the folder is; Windows has no folder handle to flush.
  if ((deps.platform ?? process.platform) !== "win32") {
    try {
      const dir = openSync(root, constants.O_RDONLY);
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch { /* stored; only durability across a power loss is weaker */ }
  }
}

/** Which storage holds this profile's unlock key, or `null` when none is stored. */
export function storedHostUnlock(root: string, deps: HostUnlockStoreDeps = {}): HostUnlockStorage | null {
  return readEntry(root, deps)?.kind ?? null;
}

/**
 * Seals `unlock` for the open profile `profileId` and says how. Refuses when
 * a key is already stored. A future command that changes the profile's
 * phrase must store the new key or remove this entry.
 */
export async function storeHostUnlock(
  profile: HeldProfile, profileId: string, unlock: Buffer, deps: HostUnlockStoreDeps = {},
): Promise<HostUnlockStorage> {
  const { root } = profile.layout;
  if (unlock.length !== 32 || !z.uuid().safeParse(profileId).success) throw new HostUnlockStoreError("unavailable", "Invalid unlock key.");
  if (readEntry(root, deps)) throw new HostUnlockStoreError("exists", "An unlock key is already stored for this profile. Remove it first.");
  const kind = hostUnlockStorage(deps);
  const base = { version: 1 as const, profileId };
  if (kind === "user-file") {
    writeEntry(root, { ...base, kind, key: unlock.toString("hex") }, deps);
    return kind;
  }
  const plain = prefixed(profileId, unlock);
  try {
    if (kind === "dpapi") {
      let wrapped: Buffer;
      try { wrapped = (deps.dpapi ?? dpapi)("Protect", plain); } catch {
        throw new HostUnlockStoreError("unavailable", "Windows could not protect the unlock key for this account.");
      }
      writeEntry(root, { ...base, kind, sealed: wrapped.toString("base64") }, deps);
      return kind;
    }
    if (kind === "systemd-creds-tpm2" || kind === "systemd-creds-host") {
      const key = kind === "systemd-creds-tpm2" ? "tpm2" : "host";
      const result = (deps.run ?? systemRun)(SYSTEMD_CREDS_PATH,
        ["--user", "--with-key=" + key, "--name=" + credentialName(profileId), "encrypt", "-", "-"], plain);
      if (result.status !== 0 || !result.stdout.length) throw new HostUnlockStoreError("unavailable", "systemd-creds could not seal the unlock key.");
      writeEntry(root, { ...base, kind, sealed: result.stdout.toString("base64") }, deps);
      return kind;
    }
    const security = deps.security ?? systemSecurity;
    const account = randomUUID();
    const hex = newKeychainKey();
    const digest = keychainKeyDigest(hex);
    const key = Buffer.from(hex, "hex");
    let ours = false;
    try {
      createKeychainKey(account, hex, security, ownership => { ours = ownership === "owned"; }, HOST_UNLOCK_KEYCHAIN);
      writeEntry(root, { ...base, kind, account, digest, sealed: aes(key, profileId).seal(plain).toString("base64") }, deps);
      return kind;
    } catch (error) {
      if (ours) {
        try { deleteKeychainKey(account, digest, security, { madeNow: true }, HOST_UNLOCK_KEYCHAIN); } catch { /* remove finds it later */ }
      }
      if (error instanceof HostUnlockStoreError) throw error;
      throw new HostUnlockStoreError("unavailable", "The login Keychain could not store the unlock key.");
    } finally {
      key.fill(0);
    }
  } finally {
    plain.fill(0);
  }
}

const permanent = (reason: "none" | "other-profile" | "damaged" | "missing-item", message: string): HostUnlockLoad =>
  ({ ok: false, kind: "permanent", reason, message });
const transient = (reason: "keychain-locked" | "credentials-service" | "dpapi-timeout" | "dpapi-unavailable", message: string): HostUnlockLoad =>
  ({ ok: false, kind: "transient", reason, message });

/** This profile's stored unlock key, or why there is none to use. Never prompts. */
export async function loadHostUnlock(root: string, profileId: string, deps: HostUnlockStoreDeps = {}): Promise<HostUnlockLoad> {
  let found: Entry | null;
  try { found = readEntry(root, deps); } catch (error) { return permanent("damaged", (error as Error).message); }
  if (!found) return permanent("none", "No unlock key is stored for this profile. Run zeros host unlock-key store first.");
  const entry = found;
  if (entry.profileId !== profileId) return permanent("other-profile", "The stored unlock key belongs to another profile. Remove it and store it again.");
  const platform = deps.platform ?? process.platform;
  const damaged = permanent("damaged", "The stored unlock key cannot be opened on this machine. Remove it and store it again.");
  const done = (plain: Buffer): HostUnlockLoad => {
    const key = keyOf(profileId, plain);
    return key ? { ok: true, key, storage: entry.kind } : damaged;
  };
  if (entry.kind === "user-file") return platform === "linux" ? { ok: true, key: Buffer.from(entry.key, "hex"), storage: entry.kind } : damaged;
  const bytes = Buffer.from(entry.sealed, "base64");
  if (entry.kind === "dpapi") {
    if (platform !== "win32") return damaged;
    try { return done((deps.dpapi ?? dpapi)("Unprotect", bytes)); } catch (error) {
      if (error instanceof DpapiRefusedError) return damaged;
      return error instanceof DpapiTimeoutError
        ? transient("dpapi-timeout", "Windows did not answer in time while opening the stored unlock key. Retry shortly.")
        : transient("dpapi-unavailable", "Windows could not open the stored unlock key right now. Retry shortly.");
    }
  }
  if (entry.kind === "systemd-creds-tpm2" || entry.kind === "systemd-creds-host") {
    if (platform !== "linux") return damaged;
    const exists = deps.exists ?? existsSync;
    if (!exists(SYSTEMD_CREDS_PATH) || !exists(SYSTEMD_CREDENTIALS_SOCKET))
      return transient("credentials-service", "systemd's credentials service is not running yet. Retry shortly.");
    const result = (deps.run ?? systemRun)(SYSTEMD_CREDS_PATH, ["--user", "--name=" + credentialName(profileId), "decrypt", "-", "-"], bytes);
    return result.status === 0 ? done(result.stdout) : damaged;
  }
  if (platform !== "darwin") return damaged;
  let key: Buffer | null;
  try {
    key = readOwnKeychainKey(entry.account, entry.digest, deps.security ?? systemSecurity, HOST_UNLOCK_KEYCHAIN);
  } catch (error) {
    return error instanceof PlatformSecretError && error.code === "seal-key-unreadable"
      ? transient("keychain-locked", "The login Keychain is locked or did not answer. Sign in to this Mac, then retry.")
      : damaged;
  }
  if (!key) return permanent("missing-item", "The stored unlock key's Keychain item is missing. Remove it and store it again.");
  try { return done(aes(key, profileId).open(bytes)); } catch { return damaged; } finally { key.fill(0); }
}

/**
 * Removes the open profile's stored key and, on macOS, its Keychain item.
 * `false` when none was stored. A damaged entry is still removed.
 */
export function removeHostUnlock(profile: HeldProfile, deps: HostUnlockStoreDeps = {}): boolean {
  const { root } = profile.layout;
  let entry: Entry | null = null;
  try { entry = readEntry(root, deps); } catch { /* damaged: its file is removed below */ }
  if (entry?.kind === "keychain") {
    try {
      deleteKeychainKey(entry.account, entry.digest, deps.security ?? systemSecurity, {}, HOST_UNLOCK_KEYCHAIN);
    } catch {
      throw new HostUnlockStoreError("unavailable", "The Keychain item for the unlock key could not be removed, so the stored key is kept. Unlock the login Keychain and retry.");
    }
  }
  try {
    unlinkSync(entryFile(root));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new HostUnlockStoreError("unavailable", "The stored unlock key could not be removed from the profile.");
  }
}
