import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { ownerAlive, readRegularFile } from "../../../scripts/exclusive-file-lock.mjs";
import { acquireHostProfileLock, HostProfileBusyError } from "./engine/host/profile-lock";
import { canonicalHostPath, hostProfileLayout } from "./engine/host/profile";
import { assertWindowsStorage, createPrivateWindowsProfile } from "./engine/host/windows-profile";
import {
  protectionTexts, sealedKeyStore, SealedKeyStoreError, type SealedKeyRefusal, type SealedKeyStorage, type SealedKeyStoreDeps,
} from "./engine/host/sealed-key-store";
import {
  encodeLogin, encodeRecord, isVaultV2, loginDataKey, loginHeader, openVaultV2, parseVaultV2, phraseKey, StoredVaultKey,
  withoutStoredSlot, type LoginHeader, type VaultUnlock,
} from "./cli-vault-slots";
import { z } from "zod";

const invalid = () => new Error("CLI vault unavailable");
const windows = process.platform === "win32";

/** Another zeros command holds this login's vault for longer than a caller waits. */
export class CliLoginBusyError extends Error {
  constructor() { super("Another zeros command is using this CLI login. Wait for it to finish, then try again."); }
}

export async function hiddenLine(label: string) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw invalid();
  const hidden = new Writable({ write: (_chunk, _encoding, done) => done() });
  const input = createInterface({ input: process.stdin, output: hidden, terminal: true, historySize: 0 });
  const abort = new AbortController();
  input.once("SIGINT", () => abort.abort());
  input.once("close", () => abort.abort());
  try {
    process.stderr.write(label);
    return await input.question("", { signal: abort.signal });
  } finally {
    input.close();
    process.stderr.write("\n");
  }
}

// The CLI runs on headless systems without a keyring. Its unlock phrase
// never goes into a file, child environment, command argument or the agent.
// Once the person stores a CLI login key (storeVaultKey), its login and
// mirror records move to the second format in cli-vault-slots.ts, which the
// stored key also opens.
export function accountVault(home: string, lease: string, mirror?: string) {
  return publicVault(vaultFiles(home, lease, mirror));
}

/** The process running a mirror: the holder of its sealed record's lock, which a run keeps from before it enrolls until
 * it exits. Null when no live process holds it; `pid` null when a lock is there but its owner cannot be read. Reads
 * only: never creates the vault, and never retires a lock. */
export function mirrorRunLock(home: string, lease: string, mirror: string): { pid: number | null } | null {
  if (!LEASE_NAME.test(lease) || !/^[a-f0-9]{64}$/.test(mirror)) throw invalid();
  let raw: string | null;
  try { raw = readRegularFile(join(canonicalHostPath(home), ".zeros-cli-dev", lease + ".mirror-" + mirror + ".lock")); } catch {
    return { pid: null };
  }
  if (raw === null) return null;
  let owner: unknown = null;
  try { owner = JSON.parse(raw); } catch { /* unreadable: held by an unknown owner */ }
  const pid = (owner as { pid?: unknown } | null)?.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return { pid: null };
  return ownerAlive(owner as { pid: number }) ? { pid } : null;
}

function publicVault(vault: ReturnType<typeof vaultFiles>) {
  return { release: vault.release, exists: vault.exists, open: vault.open, save: vault.save, remove: vault.remove,
    begin: vault.begin, runOut: vault.runOut, forgetKept: vault.forgetKept };
}

const LEASE_NAME = /^zd-(?:[1-9][0-9]?|[a-z0-9]{8})-[0-9a-f]{12}$/;
/** What stays of a login whose sign-in ran out: its key slots and account, so that the same person's next login still
 * opens its mirror records. No sign-in token. */
const keptFile = (root: string, lease: string) => join(root, lease + ".kept");
const KEPT_MS = 90 * 24 * 60 * 60_000;
/** Whether this vault has the login, or what stays of one that ran out. Reads no key and takes no lock. */
export const holdsLogin = (root: string, lease: string) =>
  [join(root, lease + ".sealed"), keptFile(root, lease)].some(file => !!lstatSync(file, { throwIfNoEntry: false }));
const loginBinding = (lease: string) => "zeros.cli.login.v1/" + lease;

export function vaultRoot(home: string) {
  const root = join(canonicalHostPath(home), ".zeros-cli-dev");
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    if (windows) createPrivateWindowsProfile(root);
    else mkdirSync(root, { mode: 0o700 });
  }
  const dir = lstatSync(root, { bigint: true });
  const check = () => {
    const live = lstatSync(root, { bigint: true });
    if (!live.isDirectory() || live.ino !== dir.ino || live.dev !== dir.dev || canonicalHostPath(root) !== root) throw invalid();
    if (windows) assertWindowsStorage(root, []);
    else if (live.uid !== BigInt(process.getuid!()) || live.mode & 0o077n) throw invalid();
  };
  check();
  return { root, check };
}

function vaultFiles(home: string, lease: string, mirror?: string) {
  if (mirror !== undefined && !/^[a-f0-9]{64}$/.test(mirror)) throw invalid();
  if (!LEASE_NAME.test(lease)) throw invalid();
  const { root, check } = vaultRoot(home);
  const name = mirror ? lease + ".mirror-" + mirror : lease;
  const file = join(root, name + ".sealed");
  const loginFile = join(root, lease + ".sealed"), kept = keptFile(root, lease);
  const lock = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, name + ".lock") });
  const binding = (mirror ? "zeros.cli.mirror.v1/" : "zeros.cli.login.v1/") + name;
  const context = Buffer.from(binding);
  const read = (path: string): Buffer | null => {
    check();
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw invalid();
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 45 || stat.size > 256 * 1024 ||
        (!windows && (stat.uid !== process.getuid!() || stat.mode & 0o077))) throw invalid();
      if (windows) assertWindowsStorage(root, [path]);
      return readFileSync(fd);
    } finally { closeSync(fd); }
  };
  const write = (bytes: Buffer, to = file) => {
    check();
    const temp = join(root, randomUUID() + ".tmp");
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      check();
      renameSync(temp, to);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* A failed write stays encrypted. */ }
      throw error;
    }
  };
  /** The login's data key, when the login is in the second format. */
  const loginKey = (unlock: VaultUnlock): Buffer | null => {
    const bytes = mirror ? read(loginFile) ?? read(kept) : read(file);
    if (!bytes || !isVaultV2(bytes)) return null;
    const { header } = parseVaultV2(bytes);
    if (header.kind !== "login") throw invalid();
    return loginDataKey(header, unlock, loginBinding(lease));
  };
  const openV1 = (bytes: Buffer, phrase: string) => {
    const key = phraseKey(phrase, bytes.subarray(0, 16));
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(16, 28));
      decipher.setAAD(context);
      decipher.setAuthTag(bytes.subarray(28, 44));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(44)), decipher.final()]).toString());
    } finally { key.fill(0); }
  };
  const sealV1 = (phrase: string, record: unknown) => {
    const salt = randomBytes(16), nonce = randomBytes(12);
    const key = phraseKey(phrase, salt);
    try {
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(context);
      const body = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
      return Buffer.concat([salt, nonce, cipher.getAuthTag(), body]);
    } finally { key.fill(0); }
  };
  /** Whether there was one. The stored key goes with it, unless a login of an older `zeros` holds one by now. */
  const forgetKept = (store: SealedKeyStoreDeps = {}) => {
    check();
    if (!lstatSync(kept, { throwIfNoEntry: false })) return false;
    unlinkSync(kept);
    if (!lstatSync(loginFile, { throwIfNoEntry: false })) try { vaultKeyStore(lease).remove(root, store); } catch { /* it opens nothing any more */ }
    return true;
  };
  return {
    root, name, binding, check, read, write, forgetKept,
    /** Drops this login, whose sign-in ran out by itself, and keeps what opens its mirror records, for 90 days. In the
     * first format the phrase alone opens them. */
    runOut(unlock: VaultUnlock, account: string) {
      const bytes = read(file), key = loginKey(unlock);
      if (!bytes || !key) return this.remove();
      try { write(encodeLogin(parseVaultV2(bytes).header as LoginHeader, key, { account }), kept); } finally { key.fill(0); }
      unlinkSync(file);
    },
    /** Saves a new login. It takes on the kept keys of the same account; anyone else's are removed. */
    async begin(phrase: string, record: unknown, account: string, store: SealedKeyStoreDeps = {}) {
      const keys = vaultKeyStore(lease);
      let bytes: Buffer | null = null;
      try { bytes = read(kept); } catch { /* removed below */ }
      const stored = bytes && keys.stored(root, store) ? await keys.load(root, lease, store) : null;
      const slots = bytes && [phrase, ...stored?.ok ? [new StoredVaultKey(stored.key)] : []].flatMap(unlock => {
        try {
          const header = parseVaultV2(bytes).header as LoginHeader, key = loginDataKey(header, unlock, binding);
          return (openVaultV2(bytes, binding, key) as { account?: unknown }).account === account ? [{ header, key, unlock }] : [];
        } catch { return []; }
      })[0];
      try {
        if (slots) {
          const { header, key, unlock } = slots;
          write(encodeLogin(unlock !== phrase ? loginHeader(binding, key, phrase, (unlock as StoredVaultKey).key) : stored ? header : withoutStoredSlot(header), key, record));
          unlinkSync(kept);
          return;
        }
      } finally { slots?.key.fill(0); if (stored?.ok) stored.key.fill(0); }
      forgetKept(store);
      this.save(phrase, record);
    },
    release: lock.release,
    exists: () => !!lstatSync(file, { throwIfNoEntry: false }),
    open(unlock: VaultUnlock): unknown {
      const bytes = read(file);
      if (!bytes) throw invalid();
      if (!isVaultV2(bytes)) {
        if (typeof unlock !== "string") throw invalid();
        return openV1(bytes, unlock);
      }
      const key = loginKey(unlock);
      if (!key) throw invalid();
      try { return openVaultV2(bytes, binding, key); } finally { key.fill(0); }
    },
    /** Keeps the file's format: the second one keeps its slots and data key, with a fresh nonce. */
    save(unlock: VaultUnlock, record: unknown) {
      const key = loginKey(unlock);
      if (!key) {
        if (typeof unlock !== "string") throw invalid();
        write(sealV1(unlock, record));
        return;
      }
      try {
        if (mirror) write(encodeRecord(binding, loginBinding(lease), key, record));
        else {
          const { header } = parseVaultV2(read(file)!);
          write(encodeLogin(header as LoginHeader, key, record));
        }
      } finally { key.fill(0); }
    },
    /** Removes this record; a login's removal also forgets its stored key. */
    remove() {
      check();
      unlinkSync(file);
      if (!mirror) {
        forgetKept();
        try { vaultKeyStore(lease).remove(root); } catch { /* without its login file the key opens nothing */ }
      }
    },
    sealV1,
  };
}

/** The login vault once its lock is free, waiting about five seconds. Another zeros command holds the lock only
 * while it reads, renews or saves the login, never while it prompts. */
export async function openAccountVault(home: string, lease: string, wait: (ms: number) => Promise<unknown> = sleep, attempts = 20) {
  return publicVault(await waitForVault(home, lease, wait, attempts));
}

async function waitForVault(home: string, lease: string, wait: (ms: number) => Promise<unknown> = sleep, attempts = 20) {
  for (let attempt = 1; ; attempt++) {
    try {
      const vault = vaultFiles(home, lease), age = lstatSync(keptFile(vault.root, lease), { throwIfNoEntry: false })?.mtimeMs;
      if (age !== undefined && Date.now() - age > KEPT_MS) vault.forgetKept();
      return vault;
    } catch (error) {
      if (!(error instanceof HostProfileBusyError)) throw error;
      if (attempt >= attempts) throw new CliLoginBusyError();
    }
    await wait(250);
  }
}

// ── Stored CLI login key ────────────────────────────────

const VAULT_KEY_WORDS = {
  thing: "CLI login key", aThing: "a CLI login key", owner: "CLI login", act: "use this CLI login",
  storeCommand: "zeros login unlock-key store",
};

/** The platform storage of one login's key K, in the vault folder beside it. */
function vaultKeyStore(lease: string) {
  return sealedKeyStore({
    file: lease + ".key",
    keychain: { service: "build.zeros.cli-login", name: "CLI login key" },
    credential: "zeros-cli-login-",
    context: "zeros.cli.login-key.v1",
    field: "login",
    binding: z.string().regex(LEASE_NAME),
    words: VAULT_KEY_WORDS,
  });
}

/** What each storage protects against, for `store` and `status`. */
export const VAULT_KEY_PROTECTION = protectionTexts(VAULT_KEY_WORDS);

export { StoredVaultKey, type VaultUnlock } from "./cli-vault-slots";

/** Cloud mirrors are using this login's records; storing or removing its key waits for them. */
export class CliVaultBusyError extends Error {
  constructor(readonly running: number) {
    super(`${running === 1 ? "A Cloud mirror is" : `${running} Cloud mirrors are`} running with this CLI login. ` +
      "Stop the running Cloud mirrors for this login, then run the command again.");
  }
}

/** The login's vault and every mirror record of it, each locked, or the reason they cannot all be. */
async function lockAll(home: string, lease: string) {
  const held = [await waitForVault(home, lease)];
  try {
    const pattern = new RegExp(`^${lease.replaceAll(".", "\\.")}\\.mirror-([a-f0-9]{64})\\.sealed$`);
    const { root } = vaultRoot(home);
    let busy = 0;
    for (const entry of readdirSync(root)) {
      const match = pattern.exec(entry);
      if (!match) continue;
      try { held.push(vaultFiles(home, lease, match[1])); } catch (error) {
        if (!(error instanceof HostProfileBusyError)) throw error;
        busy++;
      }
    }
    if (busy) throw new CliVaultBusyError(busy);
    return { login: held[0]!, mirrors: held.slice(1),
      release: () => { for (const vault of held) vault.release(); } };
  } catch (error) {
    for (const vault of held) vault.release();
    throw error;
  }
}

/** The records this login's phrase opens. One of an earlier login opens with neither and stays as it is. */
function opened(mirrors: ReturnType<typeof vaultFiles>[], phrase: string) {
  return mirrors.flatMap(vault => { try { return [{ vault, record: vault.open(phrase) }]; } catch { return []; } });
}

/** Which storage holds this login's key, or `null`. */
export function storedVaultKey(home: string, lease: string, deps: SealedKeyStoreDeps = {}): SealedKeyStorage | null {
  if (!LEASE_NAME.test(lease)) throw invalid();
  return vaultKeyStore(lease).stored(vaultRoot(home).root, deps);
}

/**
 * Stores a new key K for this login with the platform's storage, and moves
 * the login and its mirror records to the second format so K opens them.
 * `phrase` must open the login. Refuses while a mirror holds a record.
 */
export async function storeVaultKey(home: string, lease: string, phrase: string, deps: SealedKeyStoreDeps = {}): Promise<SealedKeyStorage> {
  const all = await lockAll(home, lease);
  const store = vaultKeyStore(lease);
  const root = all.login.root;
  let dataKey: Buffer | undefined;
  const key = randomBytes(32);
  try {
    if (store.stored(root, deps)) throw new SealedKeyStoreError("exists", "A CLI login key is already stored for this CLI login. Remove it first.");
    const bytes = all.login.read(join(root, lease + ".sealed"));
    if (!bytes) throw invalid();
    const record = all.login.open(phrase);
    const records = opened(all.mirrors, phrase);
    dataKey = isVaultV2(bytes) ? loginDataKey(parseVaultV2(bytes).header as LoginHeader, phrase, loginBinding(lease)) : randomBytes(32);
    const storage = await store.store(root, lease, key, deps);
    try {
      all.login.write(encodeLogin(loginHeader(loginBinding(lease), dataKey, phrase, key), dataKey, record));
    } catch (error) {
      try { store.remove(root, deps); } catch { /* the login still opens with the phrase alone */ }
      throw error;
    }
    for (const { vault, record: data } of records) vault.write(encodeRecord(vault.binding, loginBinding(lease), dataKey, data));
    return storage;
  } finally {
    key.fill(0);
    dataKey?.fill(0);
    all.release();
  }
}

/**
 * Forgets this login's stored key. With the phrase, the login and its mirror
 * records return to the first format under the phrase alone, so a copy of
 * the key taken earlier opens nothing written afterwards. Without it, as
 * when a service is turned off, only the stored slot and the platform's item
 * go; `rotated` says which happened.
 */
export async function removeVaultKey(home: string, lease: string, phrase: string | null, deps: SealedKeyStoreDeps = {}):
  Promise<{ removed: boolean; rotated: boolean }> {
  const store = vaultKeyStore(lease);
  if (phrase !== null) {
    const all = await lockAll(home, lease);
    try {
      const record = all.login.open(phrase);
      const records = opened(all.mirrors, phrase);
      // Records first: they open with the phrase alone at once, while the login still opens either way.
      for (const { vault, record: data } of records) vault.write(vault.sealV1(phrase, data));
      all.login.write(all.login.sealV1(phrase, record));
      return { removed: store.remove(all.login.root, deps), rotated: true };
    } finally { all.release(); }
  }
  const login = await waitForVault(home, lease);
  try {
    const file = join(login.root, lease + ".sealed");
    const bytes = login.read(file);
    if (bytes && isVaultV2(bytes)) {
      const loaded = await store.load(login.root, lease, deps);
      if (loaded.ok) {
        const header = parseVaultV2(bytes).header as LoginHeader;
        const stored = new StoredVaultKey(loaded.key);
        try {
          const dataKey = loginDataKey(header, stored, loginBinding(lease));
          try { login.write(encodeLogin(withoutStoredSlot(header), dataKey, login.open(stored))); } finally { dataKey.fill(0); }
        } catch { /* the key no longer opens the login; forgetting it below is enough */ } finally { loaded.key.fill(0); }
      }
    }
    return { removed: store.remove(login.root, deps), rotated: false };
  } finally { login.release(); }
}

/**
 * This login's stored key, confirmed against its vault, or why it cannot be
 * used. Never prompts. It briefly takes the login's lock to check the key
 * and forget one the login refuses, so call it before taking that lock.
 */
export async function loadStoredVaultKey(home: string, lease: string, deps: SealedKeyStoreDeps = {}): Promise<
  { ok: true; key: StoredVaultKey; storage: SealedKeyStorage } | ({ ok: false } & SealedKeyRefusal)
> {
  if (!LEASE_NAME.test(lease)) throw invalid();
  const store = vaultKeyStore(lease);
  const { root } = vaultRoot(home);
  const loaded = await store.load(root, lease, deps);
  if (!loaded.ok) return loaded;
  const key = new StoredVaultKey(loaded.key);
  const opens = (vault: ReturnType<typeof vaultFiles>) => {
    try {
      const bytes = vault.read(join(root, lease + ".sealed"));
      if (!bytes || !isVaultV2(bytes)) return false;
      loginDataKey(parseVaultV2(bytes).header as LoginHeader, key, loginBinding(lease)).fill(0);
      return true;
    } catch { return false; }
  };
  const login = await waitForVault(home, lease);
  try {
    if (opens(login)) return { ok: true, key, storage: loaded.storage };
    loaded.key.fill(0);
    try { store.remove(root, deps); } catch {
      return { ok: false, kind: "permanent", reason: "rejected",
        message: "The stored CLI login key no longer opens this CLI login. Remove it with zeros login unlock-key remove, then store it again." };
    }
    return { ok: false, kind: "permanent", reason: "rejected",
      message: "The stored CLI login key no longer opens this CLI login, so it was removed. Store it again with the CLI unlock phrase." };
  } finally { login.release(); }
}
