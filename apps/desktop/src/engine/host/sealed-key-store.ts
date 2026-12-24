// Internal builds only. Keeps one 32-byte key for something that otherwise
// needs a typed phrase (a host profile, a CLI login), so it can be used
// unattended, as a service after a reboot must. The key, never a phrase, is
// kept in a private file beside what it opens, sealed for this user where
// the system can:
// - macOS: an AES key in the login Keychain, under the store's own service;
// - Windows: DPAPI for the current user;
// - Linux: systemd-creds per-user credentials (systemd 256 or later), bound
//   to the TPM2 when there is one and otherwise to the machine's host key;
//   without them, a file only this user can read.
// The entry names what it belongs to, so it is never used for another one.
// The caller still confirms the key before trusting it.
import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { z } from "zod";
import {
  createKeychainKey, deleteKeychainKey, dpapi, DpapiRefusedError, DpapiTimeoutError, keychainKeyDigest, newKeychainKey, PlatformSecretError,
  readOwnKeychainKey, systemSecurity, type KeychainOwner, type SecurityRunner,
} from "./platform-secrets";
import { readPrivateFile, removePrivateFile, writePrivateFile, type PrivateFileDeps } from "./private-file";

export const SYSTEMD_CREDS_PATH = "/usr/bin/systemd-creds";
/** The varlink service through which an unprivileged user encrypts and decrypts its own credentials. */
export const SYSTEMD_CREDENTIALS_SOCKET = "/run/systemd/io.systemd.Credentials";

export type SealedKeyStorage = "keychain" | "dpapi" | "systemd-creds-tpm2" | "systemd-creds-host" | "user-file";

/**
 * A stored key that cannot be used. `permanent`: retrying cannot help, and a
 * service must not restart for it. `transient`: the store was not ready, as
 * right after logon; retrying later may work.
 */
export type SealedKeyRefusal =
  | { kind: "permanent"; reason: "none" | "other-profile" | "damaged" | "missing-item" | "rejected"; message: string }
  | { kind: "transient"; reason: "keychain-locked" | "credentials-service" | "dpapi-timeout" | "dpapi-unavailable"; message: string };
export type SealedKeyLoad = { ok: true; key: Buffer; storage: SealedKeyStorage } | ({ ok: false } & SealedKeyRefusal);

export class SealedKeyStoreError extends Error {
  constructor(readonly code: "unavailable" | "exists" | "unreadable", message: string) {
    super(message);
  }
}

/** Runs a fixed program with arguments and stdin; tests replace it. */
export type CommandRunner = (file: string, args: readonly string[], input: Buffer) => { status: number | null; stdout: Buffer };

const systemRun: CommandRunner = (file, args, input) => {
  const run = spawnSync(file, [...args], { input, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 15_000, maxBuffer: 64 * 1024 });
  return { status: run.status, stdout: Buffer.isBuffer(run.stdout) ? run.stdout : Buffer.alloc(0) };
};

export interface SealedKeyStoreDeps extends PrivateFileDeps {
  /** A caller requiring OS protection must reject the fallback at write time. */
  allowUserFile?: boolean;
  security?: SecurityRunner;
  dpapi?: typeof dpapi;
  run?: CommandRunner;
  /** Whether a path exists; checks systemd-creds and its socket. */
  exists?: (file: string) => boolean;
}

export interface SealedKeySpec {
  /** The entry's file name in the folder the caller passes. */
  file: string;
  keychain: KeychainOwner;
  /** Prefix of the systemd credential name; the binding follows it. */
  credential: string;
  /** Domain separation for the sealed text and the Keychain layer, e.g. `zeros.host.unlock.v1`. */
  context: string;
  /** The entry's field naming what the key belongs to, and its format. */
  field: string;
  binding: z.ZodType<string>;
  words: {
    /** "unlock key" */
    thing: string;
    /** "an unlock key" */
    aThing: string;
    /** "profile" */
    owner: string;
    /** "start this host" */
    act: string;
    /** "zeros host unlock-key store" */
    storeCommand: string;
  };
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const sealed = z.base64().max(8192);

/** What each storage protects against, for `store` and `status`. */
export function protectionTexts(words: SealedKeySpec["words"]): Readonly<Record<SealedKeyStorage, string>> {
  const the = "The " + words.thing, act = words.act;
  return {
    keychain: `${the} is sealed by your login Keychain. Any program running as you on this Mac can ${act}; a copy of the disk or a backup cannot.`,
    dpapi: `${the} is sealed by Windows for your account. Any program running as you on this computer can ${act}; a copy of the disk or a backup cannot.`,
    "systemd-creds-tpm2": `${the} is sealed by this machine's TPM for your account. Any program running as you on this machine can ${act}; a copy of the disk or a backup cannot.`,
    "systemd-creds-host": `${the} is sealed by this machine's systemd host key for your account. Any program running as you on this machine can ${act}; a copy of your files cannot, but a full copy of the machine's disk can.`,
    "user-file": `${the} is kept in a file only your account can read, because this computer has no safer place for it. Any program running as you, an administrator, or anyone with a copy of the disk or a backup can ${act}.`,
  };
}

/**
 * Which systemd-creds key works for this user here, found by sealing and
 * opening a throwaway value: the TPM2, else the machine's host key, else
 * none (no systemd-creds, older than 256, or its varlink service not running).
 */
export function systemdCredsStorage(deps: SealedKeyStoreDeps = {}): "systemd-creds-tpm2" | "systemd-creds-host" | null {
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

export function sealedKeyStore(spec: SealedKeySpec) {
  const { thing, aThing, owner, storeCommand } = spec.words;
  const common = { version: z.literal(1), [spec.field]: spec.binding };
  const Entry = z.discriminatedUnion("kind", [
    z.strictObject({ ...common, kind: z.literal("keychain"), account: z.uuid(), digest: hex64, sealed }),
    z.strictObject({ ...common, kind: z.literal("dpapi"), sealed }),
    z.strictObject({ ...common, kind: z.literal("systemd-creds-tpm2"), sealed }),
    z.strictObject({ ...common, kind: z.literal("systemd-creds-host"), sealed }),
    z.strictObject({ ...common, kind: z.literal("user-file"), key: hex64 }),
  ]);
  type Entry = z.infer<typeof Entry>;
  const bindingOf = (entry: Entry) => (entry as Record<string, unknown>)[spec.field] as string;

  const credentialName = (binding: string) => spec.credential + binding;
  const prefixed = (binding: string, key: Buffer) => Buffer.from(`${spec.context}:${binding}:${key.toString("hex")}`);
  function keyOf(binding: string, plain: Buffer): Buffer | null {
    const text = plain.toString("utf8");
    plain.fill(0);
    const start = `${spec.context}:${binding}:`;
    const hex = text.startsWith(start) ? text.slice(start.length) : "";
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : null;
  }
  function aes(key: Buffer, binding: string) {
    const aad = Buffer.from(spec.context + "\0" + binding);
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

  function storage(deps: SealedKeyStoreDeps = {}): SealedKeyStorage {
    const platform = deps.platform ?? process.platform;
    if (platform === "darwin") return "keychain";
    if (platform === "win32") return "dpapi";
    if (platform !== "linux") throw new SealedKeyStoreError("unavailable", `Storing the ${thing} needs macOS, Windows or Linux.`);
    return systemdCredsStorage(deps) ?? "user-file";
  }

  function readEntry(root: string, deps: SealedKeyStoreDeps): Entry | null {
    const damaged = () => new SealedKeyStoreError("unreadable", `The stored ${thing} is damaged or not a private file. Remove it and store it again.`);
    let text: string | null;
    try { text = readPrivateFile(root, spec.file, 16_384, deps); } catch { throw damaged(); }
    if (text === null) return null;
    let parsed;
    try { parsed = Entry.safeParse(JSON.parse(text)); } catch { throw damaged(); }
    if (!parsed.success) throw damaged();
    return parsed.data;
  }

  function writeEntry(root: string, value: Entry, deps: SealedKeyStoreDeps) {
    let written;
    try { written = writePrivateFile(root, spec.file, JSON.stringify(Entry.parse(value)), { exclusive: true }, deps); } catch {
      throw new SealedKeyStoreError("unavailable", `The ${thing} could not be saved in the ${owner}.`);
    }
    if (written === "exists") throw new SealedKeyStoreError("exists", `${capital(aThing)} is already stored for this ${owner}. Remove it first.`);
  }

  /** Seals `key` for `binding` in `root` and says how. Refuses when a key is already stored. The caller holds `root`'s lock. */
  async function store(root: string, binding: string, key: Buffer, deps: SealedKeyStoreDeps = {}): Promise<SealedKeyStorage> {
    if (key.length !== 32 || !spec.binding.safeParse(binding).success) throw new SealedKeyStoreError("unavailable", `Invalid ${thing}.`);
    if (readEntry(root, deps)) throw new SealedKeyStoreError("exists", `${capital(aThing)} is already stored for this ${owner}. Remove it first.`);
    const kind = storage(deps);
    const base = { version: 1 as const, [spec.field]: binding };
    if (kind === "user-file") {
      if (deps.allowUserFile === false)
        throw new SealedKeyStoreError("unavailable", "Private file storage requires explicit consent.");
      writeEntry(root, { ...base, kind, key: key.toString("hex") } as Entry, deps);
      return kind;
    }
    const plain = prefixed(binding, key);
    try {
      if (kind === "dpapi") {
        let wrapped: Buffer;
        try { wrapped = (deps.dpapi ?? dpapi)("Protect", plain); } catch {
          throw new SealedKeyStoreError("unavailable", `Windows could not protect the ${thing} for this account.`);
        }
        writeEntry(root, { ...base, kind, sealed: wrapped.toString("base64") } as Entry, deps);
        return kind;
      }
      if (kind === "systemd-creds-tpm2" || kind === "systemd-creds-host") {
        const withKey = kind === "systemd-creds-tpm2" ? "tpm2" : "host";
        const result = (deps.run ?? systemRun)(SYSTEMD_CREDS_PATH,
          ["--user", "--with-key=" + withKey, "--name=" + credentialName(binding), "encrypt", "-", "-"], plain);
        if (result.status !== 0 || !result.stdout.length) throw new SealedKeyStoreError("unavailable", `systemd-creds could not seal the ${thing}.`);
        writeEntry(root, { ...base, kind, sealed: result.stdout.toString("base64") } as Entry, deps);
        return kind;
      }
      const security = deps.security ?? systemSecurity;
      const account = randomUUID();
      const hex = newKeychainKey();
      const digest = keychainKeyDigest(hex);
      const wrapping = Buffer.from(hex, "hex");
      let ours = false;
      try {
        createKeychainKey(account, hex, security, ownership => { ours = ownership === "owned"; }, spec.keychain);
        writeEntry(root, { ...base, kind, account, digest, sealed: aes(wrapping, binding).seal(plain).toString("base64") } as Entry, deps);
        return kind;
      } catch (error) {
        if (ours) {
          try { deleteKeychainKey(account, digest, security, { madeNow: true }, spec.keychain); } catch { /* remove finds it later */ }
        }
        if (error instanceof SealedKeyStoreError) throw error;
        throw new SealedKeyStoreError("unavailable", `The login Keychain could not store the ${thing}.`);
      } finally {
        wrapping.fill(0);
      }
    } finally {
      plain.fill(0);
    }
  }

  const permanent = (reason: "none" | "other-profile" | "damaged" | "missing-item", message: string): SealedKeyLoad =>
    ({ ok: false, kind: "permanent", reason, message });
  const transient = (reason: "keychain-locked" | "credentials-service" | "dpapi-timeout" | "dpapi-unavailable", message: string): SealedKeyLoad =>
    ({ ok: false, kind: "transient", reason, message });

  /** The key stored for `binding`, or why there is none to use. Never prompts. */
  async function load(root: string, binding: string, deps: SealedKeyStoreDeps = {}): Promise<SealedKeyLoad> {
    let found: Entry | null;
    try { found = readEntry(root, deps); } catch (error) { return permanent("damaged", (error as Error).message); }
    if (!found) return permanent("none", `No ${thing} is stored for this ${owner}. Run ${storeCommand} first.`);
    const entry = found;
    if (bindingOf(entry) !== binding) return permanent("other-profile", `The stored ${thing} belongs to another ${owner}. Remove it and store it again.`);
    const platform = deps.platform ?? process.platform;
    const damaged = permanent("damaged", `The stored ${thing} cannot be opened on this machine. Remove it and store it again.`);
    const done = (plain: Buffer): SealedKeyLoad => {
      const key = keyOf(binding, plain);
      return key ? { ok: true, key, storage: entry.kind } : damaged;
    };
    if (entry.kind === "user-file") return platform === "linux" ? { ok: true, key: Buffer.from(entry.key, "hex"), storage: entry.kind } : damaged;
    const bytes = Buffer.from(entry.sealed, "base64");
    if (entry.kind === "dpapi") {
      if (platform !== "win32") return damaged;
      try { return done((deps.dpapi ?? dpapi)("Unprotect", bytes)); } catch (error) {
        if (error instanceof DpapiRefusedError) return damaged;
        return error instanceof DpapiTimeoutError
          ? transient("dpapi-timeout", `Windows did not answer in time while opening the stored ${thing}. Retry shortly.`)
          : transient("dpapi-unavailable", `Windows could not open the stored ${thing} right now. Retry shortly.`);
      }
    }
    if (entry.kind === "systemd-creds-tpm2" || entry.kind === "systemd-creds-host") {
      if (platform !== "linux") return damaged;
      const exists = deps.exists ?? existsSync;
      if (!exists(SYSTEMD_CREDS_PATH) || !exists(SYSTEMD_CREDENTIALS_SOCKET))
        return transient("credentials-service", "systemd's credentials service is not running yet. Retry shortly.");
      const result = (deps.run ?? systemRun)(SYSTEMD_CREDS_PATH, ["--user", "--name=" + credentialName(binding), "decrypt", "-", "-"], bytes);
      return result.status === 0 ? done(result.stdout) : damaged;
    }
    if (platform !== "darwin") return damaged;
    let wrapping: Buffer | null;
    try {
      wrapping = readOwnKeychainKey(entry.account, entry.digest, deps.security ?? systemSecurity, spec.keychain);
    } catch (error) {
      return error instanceof PlatformSecretError && error.code === "seal-key-unreadable"
        ? transient("keychain-locked", "The login Keychain is locked or did not answer. Sign in to this Mac, then retry.")
        : damaged;
    }
    if (!wrapping) return permanent("missing-item", `The stored ${thing}'s Keychain item is missing. Remove it and store it again.`);
    try { return done(aes(wrapping, binding).open(bytes)); } catch { return damaged; } finally { wrapping.fill(0); }
  }

  /** Which storage holds the key, or `null` when none is stored. */
  function stored(root: string, deps: SealedKeyStoreDeps = {}): SealedKeyStorage | null {
    return readEntry(root, deps)?.kind ?? null;
  }

  /**
   * Removes the stored key and, on macOS, its Keychain item. `false` when
   * none was stored. A damaged entry is still removed. The caller holds `root`'s lock.
   */
  function remove(root: string, deps: SealedKeyStoreDeps = {}): boolean {
    let entry: Entry | null = null;
    try { entry = readEntry(root, deps); } catch { /* damaged: its file is removed below */ }
    if (entry?.kind === "keychain") {
      try {
        deleteKeychainKey(entry.account, entry.digest, deps.security ?? systemSecurity, {}, spec.keychain);
      } catch {
        throw new SealedKeyStoreError("unavailable", `The Keychain item for the ${thing} could not be removed, so the stored key is kept. Unlock the login Keychain and retry.`);
      }
    }
    try {
      return removePrivateFile(root, spec.file);
    } catch {
      throw new SealedKeyStoreError("unavailable", `The stored ${thing} could not be removed from the ${owner}.`);
    }
  }

  return { protection: protectionTexts(spec.words), storage, store, load, stored, remove };
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
