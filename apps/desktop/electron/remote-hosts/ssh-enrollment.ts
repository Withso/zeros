import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { SSH_PIN_ALGORITHMS, sshHostKeyValid, type SshHostPin, type SshPinAlgorithm } from "./ssh-carrier";

/**
 * The SSH side of Add a Mac, before any Zeros pairing: the owner's dedicated
 * controller SSH identity (its public half only) and the host's SSH key,
 * fetched with `ssh-keyscan` for the owner to compare with what the host
 * shows. A scanned key is never trusted on its own: keyscan cannot
 * authenticate the server, so the owner confirms it explicitly, and only that
 * confirmed key becomes the pairing's pin.
 */

/** An SSH public key with OpenSSH's own fingerprint of it, as `ssh-keygen -lf` and the host's sshd print it. */
export interface SshKeyView extends SshHostPin {
  fingerprint: string;
}

/** OpenSSH's SHA256 fingerprint: the unpadded standard Base64 of the key record's digest. */
export function sshKeyFingerprint(key: string): string {
  const digest = createHash("sha256").update(Buffer.from(key, "base64")).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

const keyView = (algorithm: SshPinAlgorithm, key: string): SshKeyView => ({ algorithm, key, fingerprint: sshKeyFingerprint(key) });

/** A host name or address as the owner types it: never an option, never a path or a list. */
export const SSH_HOST_PATTERN = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[?[0-9A-Fa-f:.]{2,45}\]?)$/;

/** The largest public key file read. */
const IDENTITY_FILE_LIMIT = 16 * 1024;

export type SshIdentityResult = { ok: true; identity: SshKeyView } | { ok: false; reason: "not-public-key" | "unreadable" | "unsupported-key" };

/**
 * Reads the public half of the owner's dedicated controller SSH identity:
 * one `.pub` regular file, opened once without following a link. The private
 * key stays in the owner's SSH agent and is never read.
 */
export function readSshIdentity(file: string): SshIdentityResult {
  if (!path.isAbsolute(file) || !file.endsWith(".pub") || file.includes("\0")) return { ok: false, reason: "not-public-key" };
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  let text: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > IDENTITY_FILE_LIMIT) return { ok: false, reason: "unreadable" };
    const buffer = Buffer.alloc(IDENTITY_FILE_LIMIT + 1);
    let read = 0;
    for (let n = 1; n > 0 && read <= IDENTITY_FILE_LIMIT; read += n) n = readSync(fd, buffer, read, buffer.length - read, null);
    if (read > IDENTITY_FILE_LIMIT) return { ok: false, reason: "unreadable" };
    text = buffer.subarray(0, read).toString("utf8");
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    closeSync(fd);
  }
  const lines = text.split("\n").map(line => line.trim()).filter(line => line !== "" && !line.startsWith("#"));
  if (lines.length !== 1) return { ok: false, reason: "not-public-key" };
  const [algorithm, key] = lines[0]!.split(/\s+/);
  if (!algorithm || !key || !sshHostKeyValid(algorithm, key)) return { ok: false, reason: "unsupported-key" };
  return { ok: true, identity: keyView(algorithm as SshPinAlgorithm, key) };
}

/**
 * The keys in `ssh-keyscan` output for this one host and port: each accepted
 * type at most once, valid records only. Comment lines and keys for any
 * other name are ignored.
 */
export function parseSshKeyscan(output: string, host: string, port: number): SshKeyView[] {
  const name = port === 22 ? host : `[${host.replace(/^\[|\]$/g, "")}]:${port}`;
  const keys = new Map<string, SshKeyView>();
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [listed, algorithm, key, ...rest] = line.split(/\s+/);
    if (listed !== name || !algorithm || !key || rest.length > 0) continue;
    if (!sshHostKeyValid(algorithm, key) || keys.has(algorithm)) continue;
    keys.set(algorithm, keyView(algorithm as SshPinAlgorithm, key));
  }
  return SSH_PIN_ALGORITHMS.flatMap(algorithm => (keys.has(algorithm) ? [keys.get(algorithm)!] : []));
}

export const SSH_KEYSCAN_DEFAULT_PATH = "/usr/bin/ssh-keyscan";

export type SshScanResult = { ok: true; keys: SshKeyView[] } | { ok: false; reason: "invalid-host" | "no-keys" | "scan-failed" };

export type SshHostScanner = (target: { host: string; port: number }) => Promise<SshScanResult>;

/**
 * Fetches the host's SSH keys of the accepted types with the system
 * `ssh-keyscan`: one run, no shell, no configuration, bounded in time and
 * output. The only connection it makes is to the SSH endpoint the owner named.
 */
export function systemSshHostScanner(options: { keyscanPath?: string; timeoutSeconds?: number } = {}): SshHostScanner {
  const keyscanPath = options.keyscanPath ?? SSH_KEYSCAN_DEFAULT_PATH;
  const timeout = options.timeoutSeconds ?? 5;
  return ({ host, port }) => {
    if (!SSH_HOST_PATTERN.test(host) || !Number.isInteger(port) || port < 1 || port > 65_535) {
      return Promise.resolve({ ok: false, reason: "invalid-host" });
    }
    const args = ["-T", String(timeout), "-p", String(port), "-t", "ed25519,ecdsa", "--", host];
    return new Promise(resolve => {
      execFile(keyscanPath, args, { env: {}, timeout: (timeout + 2) * 1000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
        const keys = parseSshKeyscan(String(stdout ?? ""), host, port);
        if (keys.length > 0) resolve({ ok: true, keys });
        else resolve({ ok: false, reason: error ? "scan-failed" : "no-keys" });
      });
    });
  };
}
