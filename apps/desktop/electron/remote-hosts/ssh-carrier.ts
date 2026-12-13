import { spawn, type ChildProcessByStdio } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, writeSync } from "node:fs";
import path from "node:path";
import { Duplex, type Readable, type Writable } from "node:stream";
import { HOST_ATTACH_EXIT, HOST_ATTACH_NOT_RUNNING_LINE } from "../../src/engine/host/attach-contract";

/**
 * The controller's SSH carrier (gate 2, step 2.3; fixture only until the
 * native macOS checkpoint). It runs the system OpenSSH client to a paired
 * host's Remote Login, where the controller's restricted key can run only the
 * host's attach helper, and hands back a byte stream to it. It holds no Zeros
 * credentials, never reads the person's SSH configuration (`-F none`), offers
 * exactly one identity (whose private half stays in their SSH agent), checks
 * the host key strictly against the pin Zeros recorded in its own
 * known_hosts, and shares, forwards and runs nothing else.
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
  /** Zeros' own known_hosts file, holding only the pins Zeros recorded. */
  knownHostsFile: string;
  /** The name this host's pin is recorded under (OpenSSH's HostKeyAlias). */
  hostKeyAlias: string;
}

export interface SshCarrierOptions {
  /** The OpenSSH client; absolute. Tests point this at a fake. */
  sshPath?: string;
  /** The owner's agent socket; by default this process's SSH_AUTH_SOCK. */
  agentSocket?: string | null;
  /** How long close() waits for ssh to exit before it is killed. */
  closeGraceMs?: number;
}

/** What one carrier run ended with, from specific evidence only. */
export type SshCarrierEvidence =
  /** Zeros has no pin for this host: nothing was run. */
  | { kind: "ssh-host-key-unpinned" }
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
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const STDERR_LIMIT = 16 * 1024;
const KNOWN_HOSTS_LIMIT = 1024 * 1024;

function assertTarget(target: SshCarrierTarget): void {
  if (!USER.test(target.user)) throw new SshCarrierError("The SSH user name is not valid.");
  if (!HOST.test(target.host)) throw new SshCarrierError("The SSH host name is not valid.");
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) throw new SshCarrierError("The SSH port is not valid.");
  if (!ALIAS.test(target.hostKeyAlias)) throw new SshCarrierError("The host key name is not valid.");
  for (const file of [target.identityFile, target.knownHostsFile])
    if (!path.isAbsolute(file) || /[\0\n\r]/.test(file)) throw new SshCarrierError("SSH files must be absolute paths.");
}

/**
 * The full argument vector, and nothing from the person's SSH configuration:
 * `-F none`; one identity; strict checking against Zeros' own known_hosts
 * with the pinned algorithm only and no key updates; no connection sharing,
 * forwarding, local command, proxy, TTY or escape character; no password or
 * keyboard prompts.
 */
export function sshCarrierArgs(target: SshCarrierTarget, pin: SshHostPin): string[] {
  assertTarget(target);
  const options: Array<[string, string]> = [
    ["IdentityFile", target.identityFile],
    ["IdentitiesOnly", "yes"],
    ["PubkeyAuthentication", "yes"],
    ["PasswordAuthentication", "no"],
    ["KbdInteractiveAuthentication", "no"],
    ["HostbasedAuthentication", "no"],
    ["GSSAPIAuthentication", "no"],
    ["BatchMode", "yes"],
    ["StrictHostKeyChecking", "yes"],
    ["UserKnownHostsFile", target.knownHostsFile],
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

/** Opens Zeros' known_hosts without following a link or blocking; a private regular file of this user, or nothing. */
function openKnownHosts(file: string, flags: number, uid: number | undefined): number | null {
  let fd: number;
  try {
    fd = openSync(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SshCarrierError(`Zeros' known_hosts could not be opened safely (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
  }
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 || (uid !== undefined && stat.uid !== uid) || stat.size > KNOWN_HOSTS_LIMIT) {
    closeSync(fd);
    throw new SshCarrierError("Zeros' known_hosts must be a private file of this user with one name.");
  }
  return fd;
}

function readAll(fd: number): string {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(64 * 1024);
    const read = readSync(fd, chunk, 0, chunk.length, total);
    if (read === 0) break;
    total += read;
    if (total > KNOWN_HOSTS_LIMIT) throw new SshCarrierError("Zeros' known_hosts is too large.");
    chunks.push(chunk.subarray(0, read));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function pinIn(text: string, alias: string): SshHostPin | null {
  for (const line of text.split("\n")) {
    const [name, algorithm, key, ...rest] = line.trim().split(/\s+/);
    if (name !== alias || rest.length) continue;
    if (!(SSH_PIN_ALGORITHMS as readonly string[]).includes(algorithm ?? "") || !BASE64.test(key ?? "")) continue;
    return { algorithm: algorithm as SshPinAlgorithm, key: key! };
  }
  return null;
}

/** The pin Zeros recorded for this host, or null when there is none. */
export function readSshHostPin(knownHostsFile: string, alias: string, uid: number | undefined = process.getuid?.()): SshHostPin | null {
  const fd = openKnownHosts(knownHostsFile, constants.O_RDONLY, uid);
  if (fd === null) return null;
  try {
    return pinIn(readAll(fd), alias);
  } finally {
    closeSync(fd);
  }
}

/**
 * Records the pin the owner confirmed for a host, once. A host that already
 * has a different pin is refused: replacing a pin is a re-pairing, never a
 * side effect of connecting. Returns whether the pin is now recorded.
 */
export function recordSshHostPin(knownHostsFile: string, alias: string, pin: SshHostPin, uid: number | undefined = process.getuid?.()): boolean {
  if (!ALIAS.test(alias)) throw new SshCarrierError("The host key name is not valid.");
  if (!(SSH_PIN_ALGORITHMS as readonly string[]).includes(pin.algorithm) || !BASE64.test(pin.key)) throw new SshCarrierError("The host key is not valid.");
  const fd = openKnownHosts(knownHostsFile, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT, uid);
  if (fd === null) throw new SshCarrierError("Zeros' known_hosts could not be created.");
  try {
    const text = readAll(fd);
    const existing = pinIn(text, alias);
    if (existing) return existing.algorithm === pin.algorithm && existing.key === pin.key;
    const line = Buffer.from(`${text.length && !text.endsWith("\n") ? "\n" : ""}${alias} ${pin.algorithm} ${pin.key}\n`);
    for (let offset = 0; offset < line.length;) offset += writeSync(fd, line, offset, line.length - offset);
    return true;
  } finally {
    closeSync(fd);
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
}

/**
 * Opens the carrier to a paired host. A host with no recorded pin is refused
 * before anything runs. ssh gets only PATH, the agent socket and a fixed
 * locale; it never runs through a shell.
 */
export function openSshCarrier(
  target: SshCarrierTarget, options: SshCarrierOptions = {},
): { ok: true; connection: SshCarrierConnection } | { ok: false; evidence: SshCarrierEvidence } {
  assertTarget(target);
  const sshPath = options.sshPath ?? SSH_CARRIER_DEFAULT_PATH;
  if (!path.isAbsolute(sshPath)) throw new SshCarrierError("The ssh client must be an absolute path.");
  const pin = readSshHostPin(target.knownHostsFile, target.hostKeyAlias);
  if (!pin) return { ok: false, evidence: { kind: "ssh-host-key-unpinned" } };
  const agentSocket = options.agentSocket === undefined ? process.env.SSH_AUTH_SOCK : options.agentSocket;
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", LC_ALL: "C" };
  if (agentSocket) env.SSH_AUTH_SOCK = agentSocket;
  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(sshPath, sshCarrierArgs(target, pin), {
    stdio: ["pipe", "pipe", "pipe"], env, shell: false, windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < STDERR_LIMIT) stderr += chunk.slice(0, STDERR_LIMIT - stderr.length);
  });
  child.stdin.on("error", () => undefined);
  const ended = new Promise<SshCarrierEvidence>(resolve => {
    child.once("error", () => resolve({ kind: "ssh-unreachable", cause: "unknown" }));
    child.once("close", (code, signal) => resolve(classifySshExit(code, signal, stderr)));
  });
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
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
  return { ok: true, connection: { stream, ended, close } };
}
