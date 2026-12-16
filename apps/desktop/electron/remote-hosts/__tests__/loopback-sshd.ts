// An isolated OpenSSH server on 127.0.0.1 for carrier tests (Linux CI only;
// fixture evidence, never a substitute for the native macOS checkpoint). It
// runs as the test's own user with disposable keys, a temporary HOME, no PAM,
// and one authorized key restricted to the attach helper as its forced
// command. Nothing is installed here: when OpenSSH isn't on the machine the
// tests that need it are skipped with the reason, unless the run requires
// them (ZEROS_REQUIRE_LOOPBACK_SSHD=1, the designated CI lane), when it fails.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { acquireExclusiveLock, LockBusyError, pidAlive } from "../../../../../scripts/exclusive-file-lock.mjs";
import { ATTACH_ENTRY, REPO_ROOT } from "./fake-ssh";

const BINARIES = {
  sshd: "/usr/sbin/sshd", ssh: "/usr/bin/ssh", sshKeygen: "/usr/bin/ssh-keygen", sshKeyscan: "/usr/bin/ssh-keyscan",
  sshAgent: "/usr/bin/ssh-agent", sshAdd: "/usr/bin/ssh-add",
} as const;

export type LoopbackAvailability = { available: true } | { available: false; reason: string };

/** Whether this machine can run the loopback fixture: each OpenSSH binary opens as an executable file. Nothing is ever installed. */
export function loopbackSshdAvailability(): LoopbackAvailability {
  if (process.platform !== "linux") return { available: false, reason: "the loopback sshd fixture runs on Linux only" };
  const missing: string[] = [];
  for (const binary of Object.values(BINARIES)) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(binary, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o111) === 0) missing.push(binary);
    } catch {
      missing.push(binary);
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
  return missing.length ? { available: false, reason: `OpenSSH is not installed here (missing ${missing.join(", ")})` } : { available: true };
}

export interface LoopbackSshd {
  port: number;
  user: string;
  /** The server's Ed25519 host key, as a pin. */
  hostKey: { algorithm: "ssh-ed25519"; key: string };
  /** The controller's public key file (its private half is only in the agent). */
  identityFile: string;
  /** A key the server does not authorize, in the agent too. */
  strangerIdentityFile: string;
  agentSocket: string;
  ssh: string;
  /** The processes of this server's sessions that are still running (the forced command and anything it started). */
  sessionProcesses(): number[];
  /**
   * Gives the server a new host key, as a reinstalled Mac would, and resolves
   * once it serves it. The returned function puts the original key back.
   */
  changeHostKey(): Promise<() => Promise<void>>;
  /** Ends sshd, every session process it started and the agent, awaited and bounded. */
  stop(): Promise<void>;
}

/**
 * Holds this machine's loopback sshd suites one at a time, across Vitest's
 * workers: the carrier suite's listener inventory counts every listener that
 * appears while it runs, so no other suite may start an sshd meanwhile. Taken
 * in a suite's beforeAll, released in its afterAll.
 */
export async function holdLoopbackSshd(waitMs = 15 * 60_000): Promise<() => void> {
  // In this checkout, not the shared temp folder, where anyone could put a folder or file at a known name first.
  const file = path.join(REPO_ROOT, "node_modules", ".cache", "zeros-loopback-sshd", "sshd.lock");
  for (const deadline = Date.now() + waitMs; ;) {
    try {
      return acquireExclusiveLock({
        file,
        record: { kind: "zeros-loopback-sshd" },
        classify: ({ owner }: { owner: Record<string, unknown> | null }) =>
          owner && Number.isSafeInteger(owner.pid) && pidAlive(owner.pid as number) ? "live" : "stale",
      });
    } catch (error) {
      if (!(error instanceof LockBusyError) || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

/**
 * Every listening TCP socket on this machine, as `127.0.0.1:2222` for IPv4
 * and `[hex]:2222` for IPv6, from /proc/net (Linux). Used to prove the fixture
 * adds exactly its own loopback listener and leaves none behind.
 */
export function tcpListeners(): string[] {
  const found = new Set<string>();
  for (const [file, v6] of [["/proc/net/tcp", false], ["/proc/net/tcp6", true]] as const) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      // State 0A is LISTEN.
      if (fields.length < 4 || fields[3] !== "0A") continue;
      const [address, portHex] = fields[1]!.split(":");
      const port = parseInt(portHex!, 16);
      found.add(v6 ? `[${address}]:${port}` : `${Buffer.from(address!, "hex").reverse().join(".")}:${port}`);
    }
  }
  return [...found].sort();
}

/** Processes whose environment carries `marker`, from /proc (Linux); other users' processes can't be read and are not ours. */
function processesMarked(marker: string): number[] {
  const pids: number[] = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (fs.readFileSync(`/proc/${name}/environ`, "latin1").split("\0").includes(marker)) pids.push(Number(name));
    } catch {
      // Exited meanwhile, or not ours.
    }
  }
  return pids;
}

/**
 * Ends every process carrying `marker`: SIGTERM to each and its process
 * group, then SIGKILL after the grace period. Throws if any outlives it.
 */
async function terminateMarked(marker: string, graceMs = 5_000): Promise<void> {
  const signalAll = (name: NodeJS.Signals) => {
    for (const pid of processesMarked(marker)) {
      for (const target of [-pid, pid]) {
        try {
          process.kill(target, name);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  };
  const gone = async (ms: number) => {
    for (const deadline = Date.now() + ms; processesMarked(marker).length; ) {
      if (Date.now() > deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return true;
  };
  if (!processesMarked(marker).length) return;
  signalAll("SIGTERM");
  if (await gone(graceMs)) return;
  signalAll("SIGKILL");
  if (!(await gone(graceMs))) throw new Error(`fixture session processes ${processesMarked(marker).join(", ")} did not exit`);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const quote = (value: string) => `"${value.replace(/(["\\])/g, "\\$1")}"`;

/** Resolves once the child has exited; true if it did within `ms`. */
function exited(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      child.off("exit", done);
      resolve(false);
    }, ms);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", done);
  });
}

/**
 * Ends a fixture process and everything in its process group (sshd's
 * per-connection processes, but not the sessions: OpenSSH starts each
 * non-PTY session in a new session and process group, see
 * {@link terminateMarked}): SIGTERM, then
 * SIGKILL if it outlives the grace period. Resolves only once it has exited;
 * throws if it never does.
 */
async function terminate(child: ChildProcess, graceMs = 5_000): Promise<void> {
  const group = child.pid;
  if (group === undefined) return;
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-group, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  // The leader exiting is not enough: its group's other processes (sshd's per-connection ones) must be gone too.
  const groupGone = async (ms: number) => {
    for (const deadline = Date.now() + ms; groupMembers(group).length;) {
      if (Date.now() > deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return true;
  };
  if (child.exitCode === null && child.signalCode === null) {
    signal("SIGTERM");
    if (await exited(child, graceMs) && await groupGone(graceMs)) return;
  }
  signal("SIGKILL");
  if (!(await exited(child, graceMs)) || !(await groupGone(graceMs)))
    throw new Error(`fixture process group ${group} did not exit (${groupMembers(group).join(", ")})`);
}

/** Running members of a process group, from /proc (Linux); exited ones waiting to be reaped are not counted. */
function groupMembers(group: number): number[] {
  const members: number[] = [];
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // Fields after the command name: state, ppid, pgrp.
      const stat = fs.readFileSync(`/proc/${name}/stat`, "latin1");
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(pgrp) === group && state !== "Z") members.push(Number(name));
    } catch {
      // Exited meanwhile.
    }
  }
  return members;
}

/** Whether something accepts connections on 127.0.0.1:port right now. */
function accepting(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = net.createConnection({ host: "127.0.0.1", port }, () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

/**
 * Starts sshd on 127.0.0.1 with the attach helper for `profile` as the
 * controller key's forced command. A failure at any point ends whatever was
 * already started before it throws.
 */
export interface LoopbackSshdOptions {
  /**
   * The authorized_keys line for the controller's key, in place of the
   * fixture's own. Its forced command must run under `/usr/bin/env <marker>`
   * so the fixture can find and end every session process it starts.
   */
  keyLine?: (input: { marker: string; publicKey: { algorithm: string; key: string } }) => string;
}

export async function startLoopbackSshd(dir: string, profile: string, options: LoopbackSshdOptions = {}): Promise<LoopbackSshd> {
  const started: ChildProcess[] = [];
  // Every session's forced command runs with this in its environment, and so does anything it starts.
  const marker = `ZEROS_LOOPBACK_SESSION=${randomUUID()}`;
  const stopAll = async () => {
    // The daemon has exited before its sessions are ended, so no new one can start meanwhile.
    const results = await Promise.allSettled(started.splice(0).reverse().map(child => terminate(child)));
    results.push(...await Promise.allSettled([terminateMarked(marker)]));
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  };
  try {
    return await startUnder(dir, profile, marker, started, stopAll, options);
  } catch (error) {
    await stopAll().catch(() => undefined);
    throw error;
  }
}

async function startUnder(
  dir: string, profile: string, marker: string, started: ChildProcess[], stopAll: () => Promise<void>, options: LoopbackSshdOptions,
): Promise<LoopbackSshd> {
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  const keygen = (file: string) => execFileSync(BINARIES.sshKeygen, ["-q", "-t", "ed25519", "-N", "", "-C", "zeros-fixture", "-f", file]);
  const hostKeyFile = path.join(dir, "host_ed25519");
  const clientKey = path.join(dir, "controller_ed25519");
  const strangerKey = path.join(dir, "stranger_ed25519");
  for (const file of [hostKeyFile, clientKey, strangerKey]) keygen(file);
  const forced = `cd ${quote(REPO_ROOT)} && exec /usr/bin/env ${marker} ${quote(process.execPath)} --import tsx ${quote(ATTACH_ENTRY)} --profile ${quote(profile)}`;
  const authorizedKeys = path.join(dir, "authorized_keys");
  const clientPub = fs.readFileSync(`${clientKey}.pub`, "utf8").trim();
  const [clientAlgorithm, clientKeyText] = clientPub.split(/\s+/) as [string, string];
  const line = options.keyLine ? options.keyLine({ marker, publicKey: { algorithm: clientAlgorithm, key: clientKeyText } }) : `restrict,command=${JSON.stringify(forced)} ${clientPub}`;
  fs.writeFileSync(authorizedKeys, `${line}\n`, { mode: 0o600, flag: "wx" });
  const port = await freePort();
  const config = path.join(dir, "sshd_config");
  fs.writeFileSync(config, [
    `ListenAddress 127.0.0.1:${port}`,
    `HostKey ${hostKeyFile}`,
    `AuthorizedKeysFile ${authorizedKeys}`,
    `PidFile ${path.join(dir, "sshd.pid")}`,
    "UsePAM no",
    "StrictModes no",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "PubkeyAuthentication yes",
    "AllowTcpForwarding no",
    "AllowAgentForwarding no",
    "X11Forwarding no",
    "PermitTTY no",
    "PermitUserEnvironment no",
    "LogLevel ERROR",
    "",
  ].join("\n"), { mode: 0o600, flag: "wx" });
  const agentSocket = path.join(dir, "agent.sock");
  const agent = spawn(BINARIES.sshAgent, ["-D", "-a", agentSocket], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: home }, detached: true });
  started.push(agent);
  for (let i = 0; ; i += 1) {
    try {
      if (fs.lstatSync(agentSocket).isSocket()) break;
    } catch { /* not yet */ }
    if (i > 200 || agent.exitCode !== null) throw new Error("ssh-agent did not start");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  for (const key of [clientKey, strangerKey])
    execFileSync(BINARIES.sshAdd, ["-q", key], { env: { PATH: "/usr/bin:/bin", HOME: home, SSH_AUTH_SOCK: agentSocket } });
  const sshd = spawn(BINARIES.sshd, ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: home }, detached: true });
  started.push(sshd);
  let stderr = "";
  sshd.stderr!.on("data", chunk => (stderr += chunk));
  for (let i = 0; !(await accepting(port)); i += 1) {
    if (i > 200 || sshd.exitCode !== null) throw new Error(`sshd did not start: ${stderr}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const publicKey = () => fs.readFileSync(`${hostKeyFile}.pub`, "utf8").trim().split(/\s+/)[1]!;
  const key = publicKey();
  // sshd reads its host keys when it starts; SIGHUP makes it start again (same process with -D) with the files as they are now.
  const serve = async (expected: string) => {
    sshd.kill("SIGHUP");
    for (let i = 0; ; i += 1) {
      let served = "";
      try {
        served = execFileSync(BINARIES.sshKeyscan, ["-t", "ed25519", "-p", String(port), "127.0.0.1"], { stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).toString();
      } catch { /* restarting */ }
      if (served.split("\n").some(line => line.trim().split(/\s+/)[2] === expected)) return;
      if (i > 200 || sshd.exitCode !== null) throw new Error(`sshd did not serve the new host key: ${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  return {
    port, user: os.userInfo().username, hostKey: { algorithm: "ssh-ed25519", key: key! },
    identityFile: `${clientKey}.pub`, strangerIdentityFile: `${strangerKey}.pub`, agentSocket, ssh: BINARIES.ssh,
    sessionProcesses: () => processesMarked(marker),
    changeHostKey: async () => {
      const original = path.join(dir, "host_ed25519.original");
      fs.renameSync(hostKeyFile, original);
      fs.renameSync(`${hostKeyFile}.pub`, `${original}.pub`);
      keygen(hostKeyFile);
      await serve(publicKey());
      return async () => {
        fs.renameSync(original, hostKeyFile);
        fs.renameSync(`${original}.pub`, `${hostKeyFile}.pub`);
        await serve(key);
      };
    },
    // Resolves once sshd and the agent have exited and the port accepts nothing.
    stop: async () => {
      await stopAll();
      if (await accepting(port)) throw new Error(`127.0.0.1:${port} still accepts connections after sshd stopped`);
    },
  };
}
