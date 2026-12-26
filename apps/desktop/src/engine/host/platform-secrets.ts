// The operating system's per-user secret stores, for the internal host's
// stored unlock key (unlock-store.ts) and the controller test driver
// (electron/remote-hosts/driver), which imports them from here.
//
// - macOS: a generic password in the user's default Keychain (normally the
//   login Keychain), written through `security -i` so the secret goes over
//   stdin and never into an argument, the environment or a log.
// - Windows: DPAPI for the current user, through PowerShell with the bytes
//   on stdin only.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

export const SECURITY_PATH = "/usr/bin/security";
const KEY_BYTES = 32;

export class PlatformSecretError extends Error {
  constructor(
    readonly code: "sealer-unavailable" | "seal-key-missing" | "seal-key-unreadable" | "seal-key-exists" | "seal-key-mismatch" | "seal-key-uncertain" | "sealed-record-rejected",
    message: string,
  ) {
    super(message);
  }
}

// ── macOS Keychain ──────────────────────────────────────

/** Runs `security` with the given arguments and stdin; tests replace it. */
export type SecurityRunner = (args: readonly string[], input: string) => { status: number | null; stdout: string };

export const systemSecurity: SecurityRunner = (args, input) => {
  const run = spawnSync(SECURITY_PATH, [...args], { input, encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 30_000 });
  return { status: run.status, stdout: typeof run.stdout === "string" ? run.stdout : "" };
};

/** One owner's items: the Keychain service and the name its messages use, such as "driver". */
export interface KeychainOwner {
  service: string;
  name: string;
}

const ACCOUNT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_KEY = /^[0-9a-f]{64}$/;
const SERVICE = /^[a-z0-9.-]{1,64}$/;

function assertItem(account: string, owner: KeychainOwner): void {
  if (!SERVICE.test(owner.service)) throw new PlatformSecretError("sealer-unavailable", "The Keychain service name has the wrong form.");
  if (!ACCOUNT.test(account)) throw new PlatformSecretError("seal-key-unreadable", `The ${owner.name} profile names no valid Keychain item.`);
}

/** Reads the item's key; the secret comes back on stdout only. `null` when there is no such item. */
export function readKeychainKey(account: string, security: SecurityRunner, owner: KeychainOwner): Buffer | null {
  assertItem(account, owner);
  const found = security(["find-generic-password", "-a", account, "-s", owner.service, "-w"], "");
  if (found.status === 44) return null;
  const hex = found.stdout.trim();
  if (found.status !== 0 || !HEX_KEY.test(hex))
    throw new PlatformSecretError("seal-key-unreadable", `The ${owner.name}'s Keychain item could not be read; this profile stays locked until it can.`);
  return Buffer.from(hex, "hex");
}

/** A new key for `createKeychainKey`, as hex. */
export function newKeychainKey(): string {
  return randomBytes(KEY_BYTES).toString("hex");
}

/** What a profile records about its Keychain key: enough to recognise it, nothing to recover it. */
export function keychainKeyDigest(keyHex: string): string {
  return createHash("sha256").update(`zeros-remote-driver-key:${keyHex}`).digest("hex");
}

/** Whether this call owns the Keychain item it tried to make. */
export type KeychainOwnership = "owned" | "not-owned" | "uncertain";

/**
 * Stores `keyHex` under `account`, refusing if an item exists. The command
 * (and the secret in it) goes to `security -i` on stdin. Whether the item is
 * this call's own is decided from what is there afterwards, never from
 * having tried: the stored key read back is ours (`owned`); no item, or
 * another key, is not (`not-owned`: a competing item is never ours to
 * delete); an item that can't be read is ours only if the add itself
 * reported success, and otherwise `uncertain`. `onOutcome` hears it before
 * anything is thrown.
 */
export function createKeychainKey(
  account: string, keyHex: string, security: SecurityRunner, onOutcome: (ownership: KeychainOwnership) => void, owner: KeychainOwner,
): void {
  assertItem(account, owner);
  if (!HEX_KEY.test(keyHex)) throw new PlatformSecretError("sealer-unavailable", `The ${owner.name}'s new key has the wrong form.`);
  if (readKeychainKey(account, security, owner) !== null) {
    onOutcome("not-owned");
    throw new PlatformSecretError("seal-key-exists", `A Keychain item for this ${owner.name} profile already exists.`);
  }
  let added: number | null = null;
  try {
    added = security(["-i"], `add-generic-password -a ${account} -s ${owner.service} -l ${owner.service} -w ${keyHex}\n`).status;
  } catch {
    // Whether it ran is unknown: decided by the read below.
  }
  let stored: Buffer | null;
  try {
    stored = readKeychainKey(account, security, owner);
  } catch (error) {
    onOutcome(added === 0 ? "owned" : "uncertain");
    throw error;
  }
  if (stored !== null && stored.toString("hex") === keyHex) {
    onOutcome("owned");
    return;
  }
  onOutcome("not-owned");
  if (stored !== null) throw new PlatformSecretError("seal-key-mismatch", `Another Keychain item appeared under this ${owner.name} profile's name; it is left as it is.`);
  throw new PlatformSecretError("sealer-unavailable", `The ${owner.name}'s key could not be stored in the Keychain.`);
}

/** Reads the item's key and checks it is the one `digest` names. */
export function readOwnKeychainKey(account: string, digest: string, security: SecurityRunner, owner: KeychainOwner): Buffer | null {
  const key = readKeychainKey(account, security, owner);
  if (key !== null && keychainKeyDigest(key.toString("hex")) !== digest)
    throw new PlatformSecretError("seal-key-mismatch", `The Keychain item under this ${owner.name} profile's name holds another key; it is left as it is.`);
  return key;
}

/**
 * Removes the item, only if it holds the key `digest` names. Missing
 * already is fine; another key, or one that can't be read, is left in place
 * (refused). `madeNow`: the call that just stored it may remove it unread,
 * as its own successful add made it.
 */
export function deleteKeychainKey(
  account: string, digest: string, security: SecurityRunner, options: { madeNow?: boolean }, owner: KeychainOwner,
): void {
  assertItem(account, owner);
  let key: Buffer | null;
  try {
    key = readOwnKeychainKey(account, digest, security, owner);
  } catch (error) {
    if (!(options.madeNow && error instanceof PlatformSecretError && error.code === "seal-key-unreadable")) throw error;
    key = Buffer.alloc(0);
  }
  if (key === null) return;
  key.fill(0);
  const removed = security(["delete-generic-password", "-a", account, "-s", owner.service], "");
  if (removed.status !== 0 && removed.status !== 44)
    throw new PlatformSecretError("seal-key-unreadable", `The ${owner.name}'s Keychain item could not be removed.`);
}

// ── Windows DPAPI ───────────────────────────────────────

/** DPAPI did not answer in time, as PowerShell can be slow right after logon. Retrying may work. */
export class DpapiTimeoutError extends Error {}

/** DPAPI refused the data itself: it was not sealed for this user, or is damaged. Retrying cannot help. */
export class DpapiRefusedError extends Error {}

/**
 * Protects or unprotects bytes for the current Windows user. The only
 * variable input to PowerShell is a bounded byte string on stdin. Throws
 * `DpapiRefusedError` only for DPAPI's own CryptographicException;
 * `DpapiTimeoutError` when PowerShell did not finish; and otherwise, as
 * when PowerShell could not run, a plain error. None includes diagnostics.
 */
export function dpapi(method: "Protect" | "Unprotect", data: Buffer): Buffer {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !root || !/^[a-z]:\\Windows$/i.test(root)) throw new Error("dpapi-unavailable");
  const bin = path.join(root, "System32");
  // Loaded without a command of PowerShell's own: see windows-profile.ts.
  const script = "$ErrorActionPreference='Stop'; [void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a');" +
    "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());" +
    "try { $result=[Security.Cryptography.ProtectedData]::" + method + "($bytes,$null,'CurrentUser') }" +
    // PowerShell wraps a method's exception, so look through the chain.
    " catch { $e=$_.Exception; while ($e) { if ($e -is [Security.Cryptography.CryptographicException]) { exit 3 }; $e=$e.InnerException }; throw };" +
    "[Console]::Write([Convert]::ToBase64String($result))";
  const run = spawnSync(path.join(bin, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", script], {
      cwd: bin, windowsHide: true, timeout: 15_000, maxBuffer: 8192, encoding: "utf8",
      input: data.toString("base64"), env: { SystemRoot: root, WINDIR: root, PATH: bin },
      stdio: ["pipe", "pipe", "pipe"],
    });
  if (run.error && (run.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new DpapiTimeoutError("dpapi-timeout");
  if (!run.error && run.status === 3) throw new DpapiRefusedError("dpapi-refused");
  const out = typeof run.stdout === "string" ? run.stdout : "";
  if (run.status !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(out) || out.length > 5462) throw new Error("dpapi-failed");
  return Buffer.from(out, "base64");
}
