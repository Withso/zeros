// ──────────────────────────────────────────────────────────
// Encrypted secret store backed by Electron safeStorage + JSON file.
// ──────────────────────────────────────────────────────────
//
// Replaces keytar, which crashed the main process on 2026-05-24
// when its native C++ threw across the N-API boundary
// (EXC_CRASH SIGABRT in keytar.node). safeStorage uses Chromium's
// OSCrypt under the hood — battle-tested in Chrome, raises catchable
// JS errors on failure, and never abort()s the process.
//
// Storage:
//   <userData>/secrets.json
//   {
//     "<account>": "<base64-encoded encrypted blob>"
//   }
//
// Every save goes to a temporary file, waits for the disk, and is then
// swapped in, so a crash or a power cut leaves the old file or the new one.
//
// A file whose content is not data (empty, zeros, half a file) can never be
// read again and would block every later save. It is kept beside the new one as
// `secrets.json.damaged-<time>` and the store starts empty. A file that can't be
// opened (rights, a lock, a disk error) is not damaged: it stays, and reads and
// saves fail closed. No part of the file, not even an entry's name, is logged.
// ──────────────────────────────────────────────────────────

import { app, safeStorage } from "electron";
import fs from "node:fs";
import path from "node:path";

/** The directory holding secrets.json. Shared dev login: apps/desktop/electron/main.ts sets
 *  ZEROS_SHARED_SECRETS_DIR to the channel-PRIMARY data dir (com.zeros.dev) so
 *  every dev worktree reads/writes ONE secrets.json, decrypted by the ONE
 *  per-channel keychain key (app.getName() pinned to the channel) → log in once,
 *  every worktree authed. Falls back to THIS instance's own userData for
 *  stable/alpha (single instance) or a ZEROS_ISOLATE=1 dev worktree. */
function secretsDir(): string {
  const shared = process.env.ZEROS_SHARED_SECRETS_DIR?.trim();
  return shared && shared.length > 0 ? shared : app.getPath("userData");
}

function filePath(): string {
  return path.join(secretsDir(), "secrets.json");
}

export class SecretStoreReadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SecretStoreReadError";
  }
}

/** Absolute path to the on-disk secret store (`<userData>/secrets.json`).
 *  Exported so the engine sidecar can pass it to the child engine — which
 *  can't call Electron safeStorage — via the ZEROS_SECRETS_FILE env var,
 *  for exists-only `secret-account` auth probes. The engine only checks
 *  key-presence; it never reads or decrypts the stored values. */
export function secretsFilePath(): string {
  return filePath();
}

export const ACP_CREDENTIAL_ACCOUNT = "acp-provider-connections";
type EncryptedAccounts = Record<string, unknown>;

/** Every version writes a non-empty text. Anything else may be a newer
 * version's: it reads as no value, and every save keeps it word for word until
 * its name gets a new value or is deleted. A damaged provider record stays an
 * error, because its owner repairs it. */
function hasValue(data: EncryptedAccounts, account: string): boolean {
  if (account === ACP_CREDENTIAL_ACCOUNT || account.startsWith(`${ACP_CREDENTIAL_ACCOUNT}:`)) return account in data;
  return typeof data[account] === "string" && data[account] !== "";
}

/** Whether this run found the app's own file damaged. */
let fileDamaged = false;

/** Whether `account` may have been saved but can't be read any more: with the
 * whole file, or because its entry holds no value. Never saved is not lost. */
export function savedSecretLost(account: string): boolean {
  if (fileDamaged) return true;
  const data = readAll();
  return account in data && !hasValue(data, account);
}

/** The loss is over, for example because the person signed in again. */
export function forgetSecretDamage(): void {
  fileDamaged = false;
}

const failureCode = (err: unknown) => (err as NodeJS.ErrnoException).code ?? "unknown";

/** Why the content is not data, in words that hold none of it. JSON's own
 * message quotes the text, so it is never logged or passed on. */
type Damage = "empty" | "not data" | "not a list of entries";

function readFile(file: string): EncryptedAccounts | Damage {
  const damaged = (why: Damage) => {
    // Whichever app copy sets the file aside, every one that saw it lost its content.
    if (file === filePath()) fileDamaged = true;
    return why;
  };
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (failureCode(err) === "ENOENT") return {};
    console.warn(`[secret-store] read failed (${failureCode(err)})`);
    throw new SecretStoreReadError("Encrypted secret store is unreadable", {
      cause: err,
    });
  }
  if (raw.length === 0) return damaged("empty");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return damaged("not data");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return damaged("not a list of entries");
  }
  return Object.assign(Object.create(null), parsed) as EncryptedAccounts;
}

/** Which file is at this path now: another one has another inode, size or time. */
function identity(file: string): string {
  try {
    const { ino, size, mtimeNs } = fs.statSync(file, { bigint: true });
    return `${ino}:${size}:${mtimeNs}`;
  } catch {
    return "none";
  }
}

/** The store as it is now. A damaged file is set aside under the lock first. */
function readAll(file = filePath()): EncryptedAccounts {
  const data = readFile(file);
  if (typeof data !== "string") return data;
  try {
    // Several launch services read in sequence. Leave repair to the writer
    // holding the lock instead of blocking main for each reader.
    return withSecretsLock(() => readLocked(file), file, false);
  } catch (err) {
    if (err instanceof SecretStoreReadError) throw err;
    console.warn(`[secret-store] could not lock the damaged file (${failureCode(err)})`);
    throw new SecretStoreReadError("Encrypted secret store is damaged", { cause: err });
  }
}

/** The same for a caller that holds the lock. Reading again under it lets only
 * one of several app copies rename the file, and never a repaired one. A copy
 * that slept may have lost the lock, so it looks again right before the rename. */
function readLocked(file = filePath()): EncryptedAccounts {
  for (let look = 0; look < 5; look++) {
    const read = identity(file);
    const data = readFile(file);
    if (typeof data !== "string") return data;
    const kept = `${file}.damaged-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    if (identity(file) !== read) continue;
    try {
      fs.renameSync(file, kept);
    } catch (err) {
      console.warn(`[secret-store] could not set the damaged file aside (${failureCode(err)})`);
      throw new SecretStoreReadError("Encrypted secret store is damaged", { cause: err });
    }
    try { fs.chmodSync(kept, 0o600); } catch { /* kept all the same, with the rights it had */ }
    console.warn(`[secret-store] the saved sign-ins could not be read (${data}); the old file was kept as ${path.basename(kept)}`);
    return {};
  }
  throw new SecretStoreReadError("Encrypted secret store keeps changing");
}

function writeAll(data: EncryptedAccounts, file = filePath()): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  // Per-pid tmp so two worktrees flushing at once don't collide on the tmp name;
  // the rename is atomic so a reader always sees a complete file.
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      // A file left over from an earlier run keeps its old rights when opened.
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the next save overwrites it */ }
    throw err;
  }
  // The swap is durable once the folder is; Windows has no folder handle to flush.
  if (process.platform === "win32") return;
  try {
    const fd = fs.openSync(directory, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* saved; a power cut now can only bring the old file back */ }
}

/** Cross-process advisory lock around the secrets file. Multiple dev worktrees
 *  now share ONE secrets.json (ZEROS_SHARED_SECRETS_DIR), so a naive
 *  read-modify-write would last-writer-wins CLOBBER a sibling's just-written key
 *  (both do readAll → mutate → atomic rename of the WHOLE file). Serialize
 *  mutations with an O_EXCL lockfile; steal a stale lock after a bound so a
 *  crashed writer can't wedge every instance. Synchronous — mutations are rare
 *  (login only) and brief. */
function withSecretsLock<T>(fn: () => T, file = filePath(), wait = true): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  const start = Date.now();
  const STALE_MS = 5000;
  const isStale = (each: string) => Date.now() - fs.lstatSync(each).mtimeMs > STALE_MS;
  let heldSince: number | undefined;
  while (heldSince === undefined) {
    const now = Date.now();
    try {
      fs.closeSync(fs.openSync(lock, "wx")); // O_CREAT|O_EXCL — fails if held
      heldSince = now;
    } catch (err) {
      if (failureCode(err) !== "EEXIST") throw err;
      try {
        if (isStale(lock)) {
          // Several waiters can find the same stale lock. One at a time looks
          // again and deletes it, so none deletes the new lock of a quicker one.
          const turn = `${lock}.stale`;
          try {
            fs.closeSync(fs.openSync(turn, "wx"));
          } catch (busy) {
            if (failureCode(busy) === "EEXIST" && isStale(turn)) fs.rmSync(turn); // left by a crash
            throw busy;
          }
          try { if (isStale(lock)) fs.rmSync(lock); } finally { fs.rmSync(turn); }
          continue;
        }
      } catch (problem) {
        // Unlocked since the open: another copy may take it at any moment, so
        // delete nothing and try again.
        if (failureCode(problem) === "ENOENT") continue;
        // Another copy is deleting it, or it can't be looked at or deleted:
        // wait like for a held one.
      }
      if (!wait) throw err;
      if (Date.now() - start > STALE_MS) {
        // Never perform a whole-file read/modify/write without the lock. With
        // shared dev worktrees, "best effort" here means silently deleting a
        // sibling process's newly-written credential.
        throw new Error(
          "timed out waiting for the encrypted secret-store lock",
        );
      }
      Atomics.wait(waiter, 0, 0, 25); // sleep ~25ms with no CPU spin
    }
  }
  try {
    return fn();
  } finally {
    // A copy that slept past the bound may have lost the lock to another one.
    // It leaves the file alone: if it is still its own, the next save takes it over.
    if (Date.now() - heldSince <= STALE_MS) {
      try {
        fs.rmSync(lock, { force: true });
      } catch {
        /* best-effort unlock */
      }
    }
  }
}

function ensureEncryptionAvailable(): void {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(
      "OS keystore unavailable — cannot encrypt secrets. " +
        "On macOS this usually means Keychain access was denied.",
    );
  }
}

export function setSecret(account: string, value: string): void {
  ensureEncryptionAvailable();
  const encrypted = safeStorage.encryptString(value).toString("base64");
  // Re-read UNDER the lock so a sibling worktree's concurrently-written keys
  // survive this write (merge, not clobber).
  withSecretsLock(() => {
    const data = readLocked();
    data[account] = encrypted;
    writeAll(data);
  });
}

/** A stale Settings recovery action must not overwrite a newer sign-in.
 * The predicate reads the owning account synchronously under the writer lock. */
export function repairSecretIf(account: string, value: string, needsRepair: () => boolean): boolean {
  return withSecretsLock(() => {
    const data = readLocked();
    if (!needsRepair()) return false;
    ensureEncryptionAvailable();
    data[account] = safeStorage.encryptString(value).toString("base64");
    writeAll(data);
    return true;
  });
}

/** Create one encrypted value only when the account is still absent. The
 * absence check and whole-file update share the cross-process mutation lock,
 * so sibling Electron main processes cannot both publish different device
 * identities after observing the same earlier snapshot. */
export function createSecretIfAbsent(account: string, value: string, file = filePath()): boolean {
  ensureEncryptionAvailable();
  const encrypted = safeStorage.encryptString(value).toString("base64");
  return withSecretsLock(() => {
    const data = readLocked(file);
    if (hasValue(data, account)) return false;
    data[account] = encrypted;
    writeAll(data, file);
    return true;
  }, file);
}

function selectedSecretValues(data: EncryptedAccounts, accounts: readonly string[]): Record<string, string | null> {
  return Object.fromEntries(accounts.map(account => {
    if (!hasValue(data, account)) return [account, null];
    try {
      const encrypted = data[account];
      if (typeof encrypted !== "string" || !encrypted) throw new Error("Malformed encrypted value");
      return [account, safeStorage.decryptString(Buffer.from(encrypted, "base64"))];
    } catch {
      throw new SecretStoreReadError("Saved credentials could not be unlocked.");
    }
  }));
}

/** Main-only account names for independently encrypted provider records. */
export function readSecretAccountNames(prefix: string): string[] {
  return Object.keys(readAll()).filter(account => account.startsWith(prefix));
}

/** One exact snapshot for related private entries; unreadable is never absent. */
export function readSecretValues(accounts: readonly string[]): Record<string, string | null> {
  return selectedSecretValues(readAll(), accounts);
}

/** Commit related private entries under one existing cross-process lock. A
 * callback must be synchronous; no provider I/O belongs inside this mutation. */
export function updateSecretValues(
  accounts: readonly string[],
  update: (values: Record<string, string | null>) => Record<string, string | null>,
): void {
  ensureEncryptionAvailable();
  withSecretsLock(() => {
    const data = readLocked();
    const before = selectedSecretValues(data, accounts);
    const next = update(before);
    let changed = false;
    for (const account of accounts) {
      if (before[account] === (next[account] ?? null)) continue;
      if (next[account] == null) delete data[account];
      else data[account] = safeStorage.encryptString(next[account]).toString("base64");
      changed = true;
    }
    if (changed) writeAll(data);
  });
}

/** Adopt selected entries from an older store encrypted by the same channel.
 * The original remains recoverable. One locked marker prevents a later launch
 * from resurrecting keys the user removed after migration. Shared entries win. */
export function migrateSecretsIfAbsent(
  sourceFile: string,
  accounts: readonly string[],
  migrationKey: string,
): void {
  const destination = filePath();
  if (path.resolve(sourceFile) === path.resolve(destination)) return;
  if (hasSecret(migrationKey, destination)) return;
  // Only copied from: a damaged source is the older app's file and stays put.
  const source = readFile(sourceFile);
  if (typeof source === "string") throw new SecretStoreReadError("Older encrypted secret store is damaged");
  if (!accounts.some((account) => hasValue(source, account))) return;
  ensureEncryptionAvailable();
  withSecretsLock(() => {
    const current = readLocked(destination);
    if (migrationKey in current) return;
    for (const account of accounts) {
      if (!hasValue(source, account) || account in current) continue;
      // Verify the source is unlockable before publishing any part of a move.
      // Never replace an unreadable existing destination with an older value.
      const encrypted = source[account];
      if (typeof encrypted !== "string" || !encrypted) throw new SecretStoreReadError("Encrypted secret is malformed");
      const value = safeStorage.decryptString(Buffer.from(encrypted, "base64"));
      current[account] = safeStorage.encryptString(value).toString("base64");
    }
    current[migrationKey] = safeStorage.encryptString("1").toString("base64");
    writeAll(current, destination);
  }, destination);
}

export function getSecret(account: string, file = filePath()): string | null {
  const data = readAll(file);
  const b64 = data[account];
  if (typeof b64 !== "string" || b64.length === 0) return null;
  try {
    return safeStorage.decryptString(Buffer.from(b64, "base64"));
  } catch (err) {
    console.warn(
      `[secret-store] decrypt failed: ${(err as Error).message}`,
    );
    return null;
  }
}

/** Whether an entry EXISTS for `account` — key presence only, never decrypts.
 *  Lets a caller distinguish "never stored" (getSecret null, hasSecret false)
 *  from "stored but unreadable" (getSecret null after a decrypt failure,
 *  hasSecret true) — the case a read-modify-write editor must treat as an
 *  error, not an empty value. */
export function hasSecret(account: string, file = filePath()): boolean {
  const b64 = readAll(file)[account];
  return typeof b64 === "string" && b64.length > 0;
}

export function deleteSecret(account: string): void {
  withSecretsLock(() => {
    const data = readLocked();
    if (!(account in data)) return;
    delete data[account];
    writeAll(data);
  });
}

/** Atomically replace one decrypted value when it still equals the caller's
 *  snapshot. GitHub refresh-token rotation uses this as a cross-process CAS:
 *  a sibling dev worktree that already installed a rotated pair must never be
 *  overwritten (or deleted after another caller receives a stale-token 401). */
export function replaceSecretIfUnchanged(
  account: string,
  expectedValue: string,
  nextValue: string | null,
  file = filePath(),
): boolean {
  ensureEncryptionAvailable();
  return withSecretsLock(() => {
    const data = readLocked(file);
    const currentEncrypted = data[account];
    if (typeof currentEncrypted !== "string" || currentEncrypted.length === 0) {
      return false;
    }
    let current: string;
    try {
      current = safeStorage.decryptString(
        Buffer.from(currentEncrypted, "base64"),
      );
    } catch {
      return false;
    }
    if (current !== expectedValue) return false;
    if (nextValue === null) {
      delete data[account];
    } else {
      data[account] = safeStorage.encryptString(nextValue).toString("base64");
    }
    writeAll(data, file);
    return true;
  }, file);
}

/** Number of stored entries. Useful for diagnostics and tests. */
export function entryCount(): number {
  return Object.keys(readAll()).length;
}

/** Watch the (possibly shared) secrets.json and invoke `onChange` — debounced —
 *  whenever it's rewritten. Dev worktrees share ONE secrets.json
 *  (ZEROS_SHARED_SECRETS_DIR), so a sign-in / sign-out / token refresh in ANOTHER
 *  worktree replaces this file; apps/desktop/electron/main.ts forwards the signal to the
 *  renderer ("auth-store-changed") so it can re-sync the session live instead of
 *  waiting for a reload.
 *
 *  Watches the DIRECTORY, not the file: writeAll() replaces the file via atomic
 *  tmp + rename, which swaps the inode and would silently kill a file-level watch
 *  after the first write. We filter dir events down to "secrets.json" so the
 *  `.tmp-<pid>` and `.lock` siblings (touched on every mutation) don't fire it.
 *  Returns a disposer; never throws (a failed watch just disables live sync). */
export function watchSecrets(
  onChange: (changedAccounts: readonly string[]) => void,
  file = filePath(),
): () => void {
  const dir = path.dirname(file);
  const base = path.basename(file); // "secrets.json"
  let previous: EncryptedAccounts;
  try {
    previous = readAll(file);
  } catch (err) {
    // Keep watching so a repaired shared file can still notify this process,
    // but never pretend its unreadable contents were an empty store.
    previous = {};
    console.warn(
      `[secret-store] initial watch read failed: ${(err as Error).message}`,
    );
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let watcher: fs.FSWatcher | null = null;
  const fire = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      let next: EncryptedAccounts;
      try {
        next = readAll(file);
      } catch (err) {
        console.warn(
          `[secret-store] watch read failed: ${(err as Error).message}`,
        );
        return;
      }
      try {
        const changedAccounts = new Set([
          ...Object.keys(previous),
          ...Object.keys(next),
        ]);
        for (const account of changedAccounts) {
          // By content: an entry without a value can be a list or an object.
          if (JSON.stringify(previous[account]) === JSON.stringify(next[account])) {
            changedAccounts.delete(account);
          }
        }
        previous = next;
        if (changedAccounts.size > 0) {
          onChange([...changedAccounts]);
        }
      } catch (err) {
        console.warn(
          `[secret-store] watch onChange threw: ${(err as Error).message}`,
        );
      }
    }, 200);
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    watcher = fs.watch(dir, (_event, filename) => {
      // Some platforms hand back a null filename — fire conservatively then.
      if (!filename || filename === base) fire();
    });
  } catch (err) {
    console.warn(
      `[secret-store] cannot watch ${dir} for live login sync: ${(err as Error).message}`,
    );
  }
  return () => {
    if (timer) clearTimeout(timer);
    try {
      watcher?.close();
    } catch {
      /* already closed */
    }
  };
}
