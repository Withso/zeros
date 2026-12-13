// An isolated OpenSSH server on 127.0.0.1 for carrier tests (Linux CI only;
// fixture evidence, never a substitute for the native macOS checkpoint). It
// runs as the test's own user with disposable keys, a temporary HOME, no PAM,
// and one authorized key restricted to the attach helper as its forced
// command. Nothing is installed: when OpenSSH isn't on the machine the tests
// that need it are skipped, with the reason.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { ATTACH_ENTRY, REPO_ROOT } from "./fake-ssh";

const BINARIES = { sshd: "/usr/sbin/sshd", ssh: "/usr/bin/ssh", sshKeygen: "/usr/bin/ssh-keygen", sshAgent: "/usr/bin/ssh-agent", sshAdd: "/usr/bin/ssh-add" } as const;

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
  stop(): Promise<void>;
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

/** Starts sshd on 127.0.0.1 with the attach helper for `profile` as the controller key's forced command. */
export async function startLoopbackSshd(dir: string, profile: string): Promise<LoopbackSshd> {
  const home = path.join(dir, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  const keygen = (file: string) => execFileSync(BINARIES.sshKeygen, ["-q", "-t", "ed25519", "-N", "", "-C", "zeros-fixture", "-f", file]);
  const hostKeyFile = path.join(dir, "host_ed25519");
  const clientKey = path.join(dir, "controller_ed25519");
  const strangerKey = path.join(dir, "stranger_ed25519");
  for (const file of [hostKeyFile, clientKey, strangerKey]) keygen(file);
  const forced = `cd ${quote(REPO_ROOT)} && exec ${quote(process.execPath)} --import tsx ${quote(ATTACH_ENTRY)} --profile ${quote(profile)}`;
  const authorizedKeys = path.join(dir, "authorized_keys");
  fs.writeFileSync(authorizedKeys, `restrict,command=${JSON.stringify(forced)} ${fs.readFileSync(`${clientKey}.pub`, "utf8").trim()}\n`, { mode: 0o600, flag: "wx" });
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
  const agent: ChildProcess = spawn(BINARIES.sshAgent, ["-D", "-a", agentSocket], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: home } });
  for (let i = 0; i < 200; i += 1) {
    try {
      if (fs.lstatSync(agentSocket).isSocket()) break;
    } catch { /* not yet */ }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  for (const key of [clientKey, strangerKey])
    execFileSync(BINARIES.sshAdd, ["-q", key], { env: { PATH: "/usr/bin:/bin", HOME: home, SSH_AUTH_SOCK: agentSocket } });
  const sshd = spawn(BINARIES.sshd, ["-D", "-e", "-f", config], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: home } });
  let stderr = "";
  sshd.stderr!.on("data", chunk => (stderr += chunk));
  for (let i = 0; ; i += 1) {
    const listening = await new Promise<boolean>(resolve => {
      const probe = net.createConnection({ host: "127.0.0.1", port }, () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => resolve(false));
    });
    if (listening) break;
    if (i > 200 || sshd.exitCode !== null) throw new Error(`sshd did not start: ${stderr}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const [, key] = fs.readFileSync(`${hostKeyFile}.pub`, "utf8").trim().split(/\s+/);
  const stop = async () => {
    for (const child of [sshd, agent]) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  return {
    port, user: os.userInfo().username, hostKey: { algorithm: "ssh-ed25519", key: key! },
    identityFile: `${clientKey}.pub`, strangerIdentityFile: `${strangerKey}.pub`, agentSocket, ssh: BINARIES.ssh, stop,
  };
}
