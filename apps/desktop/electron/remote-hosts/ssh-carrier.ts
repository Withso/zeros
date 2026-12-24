import { spawn, type ChildProcessByStdio } from "node:child_process";
import { createPublicKey, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync, writeSync,
} from "node:fs";
import path from "node:path";
import { createPrivateDirectory } from "../../src/engine/env/private-directory";
import { Duplex, type Readable, Writable } from "node:stream";
import { HOST_ATTACH_EXIT, HOST_ATTACH_NOT_RUNNING_LINE } from "../../src/engine/host/attach-contract";

/**
 * The controller's SSH carrier (gate 2, step 2.3; fixture only until the
 * native macOS checkpoint). It runs the system OpenSSH client to a paired
 * host's Remote Login, where the controller's restricted key can run only the
 * host's attach helper, and hands back a byte stream to it. It holds no Zeros
 * credentials, never reads the person's SSH configuration (`-F none`), offers
 * exactly one identity (whose private half stays in their SSH agent), checks
 * the host key strictly against the one pin Zeros recorded for that host
 * (given to OpenSSH as a known_hosts file holding only that key), and shares,
 * forwards and runs nothing else.
 *
 * What went wrong is reported only from specific evidence (see
 * {@link classifySshExit}): exit status 255 on its own is a general SSH
 * failure, never an authentication failure or Remote Login being off.
 */

export const SSH_CARRIER_DEFAULT_PATH = "/usr/bin/ssh";

/**
 * The host key types a pin may name. Each is also the only host key algorithm
 * the carrier accepts for that host, so a host that offers another type is
 * never verified against a different key.
 */
export const SSH_PIN_ALGORITHMS = Object.freeze(["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521"] as const);
export type SshPinAlgorithm = (typeof SSH_PIN_ALGORITHMS)[number];
export interface SshHostPin { algorithm: SshPinAlgorithm; key: string }

export interface SshCarrierTarget {
  user: string;
  host: string;
  port: number;
  /** The public half of the owner's dedicated controller SSH identity. */
  identityFile: string;
  /** Zeros' own pin folder: one file per host, written once at pairing. */
  pinDirectory: string;
  /** The name this host's pin is recorded under (OpenSSH's HostKeyAlias); lower case, so it names one file on every file system. */
  hostKeyAlias: string;
  /**
   * The SSH host key the owner confirmed for this host, independently of the
   * pin store. A run whose selected pin is not exactly this key never starts.
   */
  expectedPin: SshHostPin;
}

export interface SshCarrierOptions {
  /** The OpenSSH client; absolute. Tests point this at a fake. */
  sshPath?: string;
  /** The owner's agent socket; by default this process's SSH_AUTH_SOCK. */
  agentSocket?: string | null;
  /** How long close() waits for ssh to exit before it is killed. */
  closeGraceMs?: number;
  /** Where each run's private known_hosts folder is made; Zeros' own private folder by default. */
  sessionDirectory?: string;
}

/** What one carrier run ended with, from specific evidence only. */
export type SshCarrierEvidence =
  /** Zeros has no pin for this host: nothing was run. */
  | { kind: "ssh-host-key-unpinned" }
  /** Zeros' pin for this host is unreadable, malformed or conflicting: nothing was run, and nothing re-pins it. */
  | { kind: "ssh-host-key-pin-unverifiable" }
  /** Zeros' pin for this host is a valid key, but not the one the owner confirmed: nothing was run. */
  | { kind: "ssh-host-key-pin-mismatch" }
  /** OpenSSH reports no known key of the offered type for the pinned name: a missing pin, not a rotation. */
  | { kind: "ssh-host-key-unknown" }
  /** OpenSSH's explicit report that the host's key differs from the pin. */
  | { kind: "ssh-host-key-changed" }
  /** Host key verification failed with no more specific cause: never taken as a rotation. */
  | { kind: "ssh-host-key-unverified" }
  /** OpenSSH's explicit authentication refusal. */
  | { kind: "ssh-auth-denied" }
  /** The attach helper ran and found no running host. */
  | { kind: "host-not-running" }
  | { kind: "ssh-unreachable"; cause: "refused" | "timeout" | "dns" | "network" | "negotiation" | "closed" | "unknown" }
  /** The session ran and ended: the helper's exit, or a signal. */
  | { kind: "ended"; code: number | null; signal: NodeJS.Signals | null };

export class SshCarrierError extends Error {
  readonly code = "SSH_CARRIER_REFUSED";
}

const USER = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;
const HOST = /^(?!-)[A-Za-z0-9.:-]{1,253}$/;
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Longer than any accepted key's encoding (ecdsa-sha2-nistp521 is 232 characters); checked before decoding. */
export const SSH_PIN_KEY_MAX_CHARS = 256;

/** Each accepted type's curve: its name inside the key record, its JWK name and its coordinate size in bytes. */
const ECDSA_CURVES: Record<string, { name: string; crv: string; size: number }> = {
  "ecdsa-sha2-nistp256": { name: "nistp256", crv: "P-256", size: 32 },
  "ecdsa-sha2-nistp384": { name: "nistp384", crv: "P-384", size: 48 },
  "ecdsa-sha2-nistp521": { name: "nistp521", crv: "P-521", size: 66 },
};

/**
 * Whether `key` is one complete SSH public key record (RFC 4253 section 6.6,
 * RFC 5656 section 3.1, RFC 8709 section 4) of exactly the declared type: the
 * canonical Base64 of the record, the type named inside it equal to the
 * declared one, the key of that type's exact size and a valid public key for
 * it, and nothing after it. A Base64 string alone could hold a truncated key
 * or one of another type.
 */
export function sshHostKeyValid(algorithm: string, key: string): boolean {
  if (!(SSH_PIN_ALGORITHMS as readonly string[]).includes(algorithm)) return false;
  if (typeof key !== "string" || key.length > SSH_PIN_KEY_MAX_CHARS || key.length % 4 !== 0 || !BASE64.test(key)) return false;
  const blob = Buffer.from(key, "base64");
  if (blob.toString("base64") !== key) return false;
  let offset = 0;
  const field = (): Buffer | null => {
    if (blob.length - offset < 4) return null;
    const length = blob.readUInt32BE(offset);
    if (blob.length - offset - 4 < length) return null;
    const value = blob.subarray(offset + 4, offset + 4 + length);
    offset += 4 + length;
    return value;
  };
  if (field()?.toString("latin1") !== algorithm) return false;
  let jwk: Record<string, string>;
  if (algorithm === "ssh-ed25519") {
    const point = field();
    if (!point || point.length !== 32) return false;
    jwk = { kty: "OKP", crv: "Ed25519", x: point.toString("base64url") };
  } else {
    const curve = ECDSA_CURVES[algorithm]!;
    if (field()?.toString("latin1") !== curve.name) return false;
    const point = field();
    // Uncompressed points only, as OpenSSH writes them.
    if (!point || point.length !== 1 + 2 * curve.size || point[0] !== 0x04) return false;
    jwk = {
      kty: "EC", crv: curve.crv,
      x: point.subarray(1, 1 + curve.size).toString("base64url"),
      y: point.subarray(1 + curve.size).toString("base64url"),
    };
  }
  if (offset !== blob.length) return false;
  try {
    createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return false;
  }
  return true;
}
const STDERR_LIMIT = 16 * 1024;

function assertTarget(target: SshCarrierTarget): void {
  if (!USER.test(target.user)) throw new SshCarrierError("The SSH user name is not valid.");
  if (!HOST.test(target.host)) throw new SshCarrierError("The SSH host name is not valid.");
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) throw new SshCarrierError("The SSH port is not valid.");
  if (!ALIAS.test(target.hostKeyAlias)) throw new SshCarrierError("The host key name is not valid.");
  for (const file of [target.identityFile, target.pinDirectory]) assertSshPath(file);
  const expected = target.expectedPin as SshHostPin | undefined;
  if (!expected || !sshHostKeyValid(expected.algorithm, expected.key)) throw new SshCarrierError("The confirmed SSH host key is not valid.");
}

function assertSshPath(file: string): void {
  // OpenSSH expands `${NAME}` from the environment in these options: `$` is refused, never escaped.
  if (typeof file !== "string" || !path.isAbsolute(file) || /[\0\n\r"'\\$]/.test(file))
    throw new SshCarrierError("SSH files must be absolute paths without quotes, backslashes or $.");
}

/**
 * A path as one OpenSSH configuration value. `-o` values are split like a
 * configuration line (whitespace separates values, `#` starts a comment), and
 * these options expand `%` tokens and `${NAME}` variables, so the path is
 * double-quoted and each `%` doubled. Quotes, backslashes and `$` are refused
 * rather than escaped.
 */
export function sshConfigPath(file: string): string {
  assertSshPath(file);
  return `"${file.replace(/%/g, "%%")}"`;
}

/**
 * The full argument vector, and nothing from the person's SSH configuration:
 * `-F none`; one identity; strict checking against Zeros' own known_hosts
 * with the pinned algorithm only and no key updates; no connection sharing,
 * forwarding, local command, proxy, TTY or escape character; no password or
 * keyboard prompts.
 */
export function sshCarrierArgs(target: SshCarrierTarget, pin: SshHostPin, knownHostsFile: string): string[] {
  assertTarget(target);
  if (!sshHostKeyValid(pin.algorithm, pin.key)) throw new SshCarrierError("The host key is not valid.");
  if (pin.algorithm !== target.expectedPin.algorithm || pin.key !== target.expectedPin.key)
    throw new SshCarrierError("The host key is not the one confirmed for this host.");
  const options: Array<[string, string]> = [
    ["IdentityFile", sshConfigPath(target.identityFile)],
    ["IdentitiesOnly", "yes"],
    ["PubkeyAuthentication", "yes"],
    ["PasswordAuthentication", "no"],
    ["KbdInteractiveAuthentication", "no"],
    ["HostbasedAuthentication", "no"],
    ["GSSAPIAuthentication", "no"],
    ["BatchMode", "yes"],
    ["StrictHostKeyChecking", "yes"],
    ["UserKnownHostsFile", sshConfigPath(knownHostsFile)],
    ["GlobalKnownHostsFile", "/dev/null"],
    ["HostKeyAlias", target.hostKeyAlias],
    ["HostKeyAlgorithms", pin.algorithm],
    ["CheckHostIP", "no"],
    ["UpdateHostKeys", "no"],
    ["VerifyHostKeyDNS", "no"],
    ["ControlMaster", "no"],
    ["ControlPath", "none"],
    ["ClearAllForwardings", "yes"],
    ["ForwardAgent", "no"],
    ["ForwardX11", "no"],
    ["PermitLocalCommand", "no"],
    ["ProxyCommand", "none"],
    ["ProxyJump", "none"],
    ["RequestTTY", "no"],
    ["EscapeChar", "none"],
    ["ConnectTimeout", "15"],
    ["ServerAliveInterval", "15"],
    ["ServerAliveCountMax", "3"],
    ["LogLevel", "ERROR"],
  ];
  return [
    "-F", "none", "-T", "-a", "-x", "-k",
    ...options.flatMap(([name, value]) => ["-o", `${name}=${value}`]),
    "-p", String(target.port), "-l", target.user, "--", target.host,
  ];
}

const PIN_FILE_LIMIT = 16 * 1024;

/** Opens a file without following a link or blocking; a private regular file of this user with one name, or nothing. */
function openPrivate(file: string, flags: number, uid: number | undefined): number | null {
  let fd: number;
  try {
    fd = openSync(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SshCarrierError(`A Zeros SSH pin could not be opened safely (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid) || stat.size > PIN_FILE_LIMIT) {
    closeSync(fd);
    throw new SshCarrierError("A Zeros SSH pin must be a private file of this user with one name.");
  }
  return fd;
}

function readAll(fd: number): string {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(PIN_FILE_LIMIT + 1);
    const read = readSync(fd, chunk, 0, chunk.length, total);
    if (read === 0) break;
    total += read;
    if (total > PIN_FILE_LIMIT) throw new SshCarrierError("A Zeros SSH pin is too large.");
    chunks.push(chunk.subarray(0, read));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The pin folder, as a private directory of this user (never a link), or null when it does not exist. */
function pinFolder(dir: string, uid: number | undefined, create: boolean): string | null {
  assertSshPath(dir);
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SshCarrierError("Zeros' SSH pin folder could not be checked.");
  }
  if (!stat.isDirectory() || (stat.mode & 0o022) !== 0 || (uid !== undefined && stat.uid !== uid))
    throw new SshCarrierError("Zeros' SSH pin folder must be a private folder of this user.");
  return dir;
}

const pinLine = (alias: string, pin: SshHostPin) => `${alias} ${pin.algorithm} ${pin.key}\n`;

/** One pin file's text: exactly one line naming this alias, one allowed key type and one key. Anything else is not a pin. */
function pinIn(text: string, alias: string): SshHostPin | null {
  const match = /^([^\s]+) ([^\s]+) ([^\s]+)\n$/.exec(text);
  if (!match || match[1] !== alias) return null;
  if (!sshHostKeyValid(match[2]!, match[3]!)) return null;
  return { algorithm: match[2] as SshPinAlgorithm, key: match[3]! };
}

export type SshPinReading =
  | { kind: "pinned"; pin: SshHostPin }
  /** No pin was ever recorded for this alias. */
  | { kind: "none" }
  /** Something is there that is not exactly one confirmed pin for this alias. Never repaired automatically. */
  | { kind: "unverifiable" };

/**
 * The pin Zeros recorded for this host. Each alias has one file, written once
 * (see {@link recordSshHostPin}), so a host has at most one recorded key and
 * there is no list of entries for OpenSSH to pick from.
 */
export function readSshHostPin(pinDirectory: string, alias: string, uid: number | undefined = process.getuid?.()): SshPinReading {
  if (!ALIAS.test(alias)) throw new SshCarrierError("The host key name is not valid.");
  let dir: string | null;
  let fd: number | null;
  try {
    dir = pinFolder(pinDirectory, uid, false);
    if (!dir) return { kind: "none" };
    fd = openPrivate(path.join(dir, `${alias}.pin`), constants.O_RDONLY, uid);
  } catch {
    return { kind: "unverifiable" };
  }
  if (fd === null) return { kind: "none" };
  try {
    const pin = pinIn(readAll(fd), alias);
    return pin ? { kind: "pinned", pin } : { kind: "unverifiable" };
  } catch {
    return { kind: "unverifiable" };
  } finally {
    closeSync(fd);
  }
}

/**
 * Records the pin the owner confirmed for a host, once. The whole pin is
 * written and synced under a private temporary name and then linked to the
 * alias's name, which fails if that name exists: of any number of concurrent
 * registrations exactly one is recorded, and a reader never sees a partial
 * pin. A host that already has a pin (or anything else under its name) keeps
 * it: replacing a pin is a re-pairing, never a side effect of connecting.
 */
export function recordSshHostPin(
  pinDirectory: string, alias: string, pin: SshHostPin, uid: number | undefined = process.getuid?.(),
): "recorded" | "already-recorded" | "conflict" {
  if (!ALIAS.test(alias)) throw new SshCarrierError("The host key name is not valid.");
  if (!sshHostKeyValid(pin.algorithm, pin.key)) throw new SshCarrierError("The host key is not valid.");
  const dir = pinFolder(pinDirectory, uid, true)!;
  const final = path.join(dir, `${alias}.pin`);
  const temp = path.join(dir, `.${alias}.${randomUUID()}.tmp`);
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const line = Buffer.from(pinLine(alias, pin));
    for (let offset = 0; offset < line.length;) offset += writeSync(fd, line, offset, line.length - offset, offset);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    unlinkSync(temp);
    throw error;
  }
  closeSync(fd);
  // Opened before the link: a folder that can't be synced refuses the pin instead of leaving it unsynced.
  let folder: number;
  try {
    folder = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  try {
    try {
      linkSync(temp, final);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readSshHostPin(dir, alias, uid);
      return existing.kind === "pinned" && existing.pin.algorithm === pin.algorithm && existing.pin.key === pin.key ? "already-recorded" : "conflict";
    } finally {
      unlinkSync(temp);
    }
    try {
      fsyncSync(folder);
    } catch (error) {
      // Only the name this call linked is removed; a pin that was already there never is.
      unlinkSync(final);
      throw error;
    }
    return "recorded";
  } finally {
    closeSync(folder);
  }
}

/**
 * Removes a pairing's pin: the owner forgot the host, or the pairing was
 * cancelled or abandoned without approval. Connecting never removes or
 * replaces a pin.
 */
export function forgetSshHostPin(pinDirectory: string, alias: string, uid: number | undefined = process.getuid?.()): void {
  if (!ALIAS.test(alias)) throw new SshCarrierError("The host key name is not valid.");
  const dir = pinFolder(pinDirectory, uid, false);
  if (!dir) return;
  try {
    unlinkSync(path.join(dir, `${alias}.pin`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * The known_hosts OpenSSH gets for one run: a new private folder holding a
 * file with exactly the selected pin. Its key material is copied from the
 * pin that was checked, so a pin store changed after selection does not
 * change what this run trusts.
 */
function sessionKnownHosts(base: string | undefined, alias: string, pin: SshHostPin): { file: string; dispose: () => void } {
  if (base !== undefined) assertSshPath(base);
  if (!sshHostKeyValid(pin.algorithm, pin.key)) throw new SshCarrierError("The host key is not valid.");
  const dir = base === undefined ? createPrivateDirectory("zeros-ssh-") : mkdtempSync(path.join(base, "zeros-ssh-"));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  try {
    const file = path.join(dir, "known_hosts");
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const line = Buffer.from(pinLine(alias, pin));
      for (let offset = 0; offset < line.length;) offset += writeSync(fd, line, offset, line.length - offset, offset);
    } finally {
      closeSync(fd);
    }
    return { file, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

/**
 * What a finished ssh run proves. Only exit status 255 is ssh's own failure,
 * and even then only an explicit OpenSSH message names a cause; the helper's
 * own exit codes (0 to 3) are read only with its own evidence.
 */
export function classifySshExit(code: number | null, signal: NodeJS.Signals | null, stderr: string): SshCarrierEvidence {
  const lines = stderr.split(/\r?\n/);
  if (code === HOST_ATTACH_EXIT.notRunning && lines.includes(HOST_ATTACH_NOT_RUNNING_LINE)) return { kind: "host-not-running" };
  if (code !== 255) return { kind: "ended", code, signal };
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr) || /^Host key for \S+ has changed and you have requested strict checking\.$/m.test(stderr))
    return { kind: "ssh-host-key-changed" };
  if (/^No [A-Z0-9-]+ host key is known for \S+ and you have requested strict checking\.$/m.test(stderr)) return { kind: "ssh-host-key-unknown" };
  if (/^Host key verification failed\.$/m.test(stderr)) return { kind: "ssh-host-key-unverified" };
  if (/: Permission denied \([a-z0-9,-]+\)\.$/m.test(stderr) || /^Received disconnect from .*: Too many authentication failures/m.test(stderr))
    return { kind: "ssh-auth-denied" };
  const cause = (): Extract<SshCarrierEvidence, { kind: "ssh-unreachable" }>["cause"] => {
    if (/: Connection refused$/m.test(stderr)) return "refused";
    if (/: (Operation|Connection) timed out$/m.test(stderr)) return "timeout";
    if (/^ssh: Could not resolve hostname /m.test(stderr)) return "dns";
    if (/: (No route to host|Network is unreachable)$/m.test(stderr)) return "network";
    if (/^Unable to negotiate with /m.test(stderr)) return "negotiation";
    if (/^(Connection closed by |Connection reset by |kex_exchange_identification: )/m.test(stderr)) return "closed";
    return "unknown";
  };
  return { kind: "ssh-unreachable", cause: cause() };
}

export interface SshCarrierConnection {
  /** Bytes to and from the attach helper, unparsed. */
  readonly stream: Duplex;
  /** Settles once ssh has exited, with what that proves. */
  readonly ended: Promise<SshCarrierEvidence>;
  /** Ends the session: closes the helper's input, then kills ssh after a grace period. */
  close(): void;
  /** The one host key this run trusts. */
  readonly pin: SshHostPin;
}

/**
 * Opens the carrier to a paired host. A host with no recorded pin, or with
 * anything but exactly one, is refused before anything runs. ssh gets only
 * PATH, the agent socket and a fixed locale; it never runs through a shell.
 */
export function openSshCarrier(
  target: SshCarrierTarget, options: SshCarrierOptions = {},
): { ok: true; connection: SshCarrierConnection } | { ok: false; evidence: SshCarrierEvidence } {
  assertTarget(target);
  const sshPath = options.sshPath ?? SSH_CARRIER_DEFAULT_PATH;
  if (!path.isAbsolute(sshPath)) throw new SshCarrierError("The ssh client must be an absolute path.");
  const reading = readSshHostPin(target.pinDirectory, target.hostKeyAlias);
  if (reading.kind === "none") return { ok: false, evidence: { kind: "ssh-host-key-unpinned" } };
  if (reading.kind === "unverifiable") return { ok: false, evidence: { kind: "ssh-host-key-pin-unverifiable" } };
  const pin = reading.pin;
  // Compared after selection, against the key this run will write to its known_hosts.
  if (pin.algorithm !== target.expectedPin.algorithm || pin.key !== target.expectedPin.key)
    return { ok: false, evidence: { kind: "ssh-host-key-pin-mismatch" } };
  const agentSocket = options.agentSocket === undefined ? process.env.SSH_AUTH_SOCK : options.agentSocket;
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
  if (agentSocket) env.SSH_AUTH_SOCK = agentSocket;
  const known = sessionKnownHosts(options.sessionDirectory, target.hostKeyAlias, pin);
  let child: ChildProcessByStdio<Writable, Readable, Readable>;
  try {
    child = spawn(sshPath, sshCarrierArgs(target, pin, known.file), {
      stdio: ["pipe", "pipe", "pipe"], env, shell: false, windowsHide: true,
    });
  } catch (error) {
    known.dispose();
    throw error;
  }
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < STDERR_LIMIT) stderr += chunk.slice(0, STDERR_LIMIT - stderr.length);
  });
  child.stdin.on("error", () => undefined);
  const ended = new Promise<SshCarrierEvidence>(resolve => {
    child.once("error", () => {
      known.dispose();
      resolve({ kind: "ssh-unreachable", cause: "unknown" });
    });
    child.once("close", (code, signal) => {
      known.dispose();
      resolve(classifySshExit(code, signal, stderr));
    });
  });
  // Node destroys stdin on child exit. Passing it directly to Duplex.from would
  // destroy stdout too, before a final pairing verdict has drained.
  const input = new Writable({
    write(chunk, encoding, done) { child.stdin.write(chunk, encoding, done); },
    final(done) {
      if (child.stdin.writable) child.stdin.end(done);
      else done();
    },
    destroy(error, done) {
      child.stdin.destroy();
      done(error);
    },
  });
  const stream = Duplex.from({ readable: child.stdout, writable: input });
  child.stdin.once("close", () => stream.end());
  stream.on("error", () => undefined);
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    child.stdin.end();
    const grace = options.closeGraceMs ?? 2_000;
    const term = setTimeout(() => child.kill("SIGTERM"), grace);
    const kill = setTimeout(() => child.kill("SIGKILL"), grace * 2);
    term.unref();
    kill.unref();
    void ended.then(() => {
      clearTimeout(term);
      clearTimeout(kill);
    });
  };
  return { ok: true, connection: { stream, ended, close, pin } };
}
