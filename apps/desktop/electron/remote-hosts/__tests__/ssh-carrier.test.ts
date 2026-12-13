import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HOST_ATTACH_NOT_RUNNING_LINE } from "../../../src/engine/host/attach-contract";
import { remoteHostStateBlocksExecution, remoteHostStateOf, type RemoteHostConnectionState, type RemoteHostEvidence } from "../connection-state";
import {
  classifySshExit, openSshCarrier, readSshHostPin, recordSshHostPin, sshCarrierArgs, SshCarrierError,
  type SshCarrierEvidence, type SshCarrierTarget, type SshHostPin,
} from "../ssh-carrier";
import { replayingSsh } from "./fake-ssh";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zsc-")));
  dirs.push(dir);
  return dir;
}

const PIN: SshHostPin = { algorithm: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAIGq9QfJcI0yRk0Tqv1xYz3lmyQbH8C9p7bZ0QfY0aB1c" };
const OTHER_PIN: SshHostPin = { algorithm: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAIBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };

function target(dir: string, change: Partial<SshCarrierTarget> = {}): SshCarrierTarget {
  return {
    user: "owner", host: "studio.local", port: 22,
    identityFile: path.join(dir, "controller_ed25519.pub"),
    knownHostsFile: path.join(dir, "known_hosts"),
    hostKeyAlias: "zeros-host-1", ...change,
  };
}

const ALIAS = "zeros-host-1";
const CHANGED = [
  "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
  "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
  "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
  "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!",
  "Someone could be eavesdropping on you right now (man-in-the-middle attack)!",
  "It is also possible that a host key has just been changed.",
  "The fingerprint for the ED25519 key sent by the remote host is",
  "SHA256:3pVbQ0rZ0oXWqJ2Y3v1q9mQb7x2w8cQ8sX0w7e3l8kI.",
  "Please contact your system administrator.",
  "Add correct host key in /tmp/known_hosts to get rid of this message.",
  "Offending ED25519 key in /tmp/known_hosts:1",
  `Host key for ${ALIAS} has changed and you have requested strict checking.`,
  "Host key verification failed.",
].join("\n");

/** OpenSSH's own words, with the status it exits with, and what each proves. */
const OPENSSH: Array<[string, string, number, SshCarrierEvidence]> = [
  ["a changed host key", CHANGED, 255, { kind: "ssh-host-key-changed" }],
  ["no pin for the offered key type", `No ED25519 host key is known for ${ALIAS} and you have requested strict checking.\nHost key verification failed.`, 255, { kind: "ssh-host-key-unknown" }],
  ["a bare verification failure", "Host key verification failed.", 255, { kind: "ssh-host-key-unverified" }],
  ["an authentication refusal", "owner@studio.local: Permission denied (publickey).", 255, { kind: "ssh-auth-denied" }],
  ["too many authentication failures", "Received disconnect from 10.0.0.2 port 22:2: Too many authentication failures\nDisconnected from 10.0.0.2 port 22", 255, { kind: "ssh-auth-denied" }],
  ["a refused connection (Remote Login off)", "ssh: connect to host studio.local port 22: Connection refused", 255, { kind: "ssh-unreachable", cause: "refused" }],
  ["a timeout", "ssh: connect to host 10.0.0.2 port 22: Operation timed out", 255, { kind: "ssh-unreachable", cause: "timeout" }],
  ["an unknown name", "ssh: Could not resolve hostname studio.local: nodename nor servname provided, or not known", 255, { kind: "ssh-unreachable", cause: "dns" }],
  ["no route", "ssh: connect to host 10.0.0.2 port 22: No route to host", 255, { kind: "ssh-unreachable", cause: "network" }],
  ["no common host key type", "Unable to negotiate with 10.0.0.2 port 22: no matching host key type found. Their offer: rsa-sha2-512", 255, { kind: "ssh-unreachable", cause: "negotiation" }],
  ["a dropped connection", "kex_exchange_identification: read: Connection reset by peer\nConnection reset by 10.0.0.2 port 22", 255, { kind: "ssh-unreachable", cause: "closed" }],
  ["exit 255 alone", "", 255, { kind: "ssh-unreachable", cause: "unknown" }],
  ["the helper finding no host", `${HOST_ATTACH_NOT_RUNNING_LINE}\n`, 3, { kind: "host-not-running" }],
  ["exit 3 without the helper's word", "", 3, { kind: "ended", code: 3, signal: null }],
  ["SSH-like words from the session itself", "owner@studio.local: Permission denied (publickey).\nHost key verification failed.", 1, { kind: "ended", code: 1, signal: null }],
  ["a clean end", "", 0, { kind: "ended", code: 0, signal: null }],
];

describe("SSH carrier argument vector", () => {
  it("uses no personal configuration, one identity, strict pinned checking, and no sharing, forwarding or local command", () => {
    const dir = tempDir();
    const t = target(dir);
    const args = sshCarrierArgs(t, PIN);
    expect(args.slice(0, 6)).toEqual(["-F", "none", "-T", "-a", "-x", "-k"]);
    expect(args.slice(-6)).toEqual(["-p", "22", "-l", "owner", "--", "studio.local"]);
    const options = Object.fromEntries(args.flatMap((arg, index) => args[index - 1] === "-o" ? [arg.split(/=(.*)/s).slice(0, 2)] : []));
    expect(options).toMatchObject({
      IdentityFile: t.identityFile, IdentitiesOnly: "yes", BatchMode: "yes", StrictHostKeyChecking: "yes",
      UserKnownHostsFile: t.knownHostsFile, GlobalKnownHostsFile: "/dev/null", HostKeyAlias: ALIAS, HostKeyAlgorithms: "ssh-ed25519",
      UpdateHostKeys: "no", CheckHostIP: "no", ControlMaster: "no", ControlPath: "none", ClearAllForwardings: "yes",
      ForwardAgent: "no", ForwardX11: "no", PermitLocalCommand: "no", ProxyCommand: "none", ProxyJump: "none",
      RequestTTY: "no", EscapeChar: "none", PasswordAuthentication: "no", KbdInteractiveAuthentication: "no",
    });
    // Nothing that forwards, shares, runs locally or reads another configuration.
    for (const flag of ["-A", "-X", "-Y", "-L", "-R", "-D", "-W", "-M", "-S", "-i", "-J", "-t", "-f", "-N", "-G"]) expect(args).not.toContain(flag);
    expect(args.join(" ")).not.toMatch(/(?<!Permit)LocalCommand=|SendEnv|SetEnv|ControlMaster=(yes|auto)|ForwardAgent=yes/);
    // No remote command: the forced command decides what runs.
    expect(args.at(-1)).toBe("studio.local");
  });

  it("refuses a destination that could be read as an option or a second command", () => {
    const dir = tempDir();
    for (const change of [
      { host: "-oProxyCommand=sh" }, { host: "studio local" }, { user: "-l" }, { user: "a b" }, { port: 0 }, { port: 70_000 },
      { hostKeyAlias: "-x" }, { identityFile: "relative.pub" }, { knownHostsFile: "/tmp/a\nb" },
    ]) expect(() => sshCarrierArgs(target(dir, change as Partial<SshCarrierTarget>), PIN)).toThrow(SshCarrierError);
  });
});

describe("SSH host pins in Zeros' known_hosts", () => {
  it("records a confirmed pin once and never replaces it with another", () => {
    const dir = tempDir();
    const file = path.join(dir, "known_hosts");
    expect(readSshHostPin(file, ALIAS)).toBeNull();
    expect(recordSshHostPin(file, ALIAS, PIN)).toBe(true);
    expect(recordSshHostPin(file, ALIAS, PIN)).toBe(true);
    expect(recordSshHostPin(file, ALIAS, OTHER_PIN)).toBe(false);
    expect(recordSshHostPin(file, "zeros-host-2", OTHER_PIN)).toBe(true);
    expect(readSshHostPin(file, ALIAS)).toEqual(PIN);
    expect(readSshHostPin(file, "zeros-host-2")).toEqual(OTHER_PIN);
    expect(fs.readFileSync(file, "utf8")).toBe(`${ALIAS} ssh-ed25519 ${PIN.key}\nzeros-host-2 ssh-ed25519 ${OTHER_PIN.key}\n`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("refuses a known_hosts that is a link, a FIFO, writable by others or has a second name, without blocking", () => {
    const cases: Array<(file: string, dir: string) => void> = [
      (file, dir) => {
        fs.writeFileSync(path.join(dir, "real"), `${ALIAS} ssh-ed25519 ${PIN.key}\n`, { mode: 0o600, flag: "wx" });
        fs.symlinkSync(path.join(dir, "real"), file);
      },
      file => execFileSync("mkfifo", ["-m", "600", file]),
      file => {
        fs.writeFileSync(file, `${ALIAS} ssh-ed25519 ${PIN.key}\n`, { mode: 0o600, flag: "wx" });
        fs.chmodSync(file, 0o666);
      },
      (file, dir) => {
        fs.writeFileSync(file, `${ALIAS} ssh-ed25519 ${PIN.key}\n`, { mode: 0o600, flag: "wx" });
        fs.linkSync(file, path.join(dir, "second"));
      },
    ];
    for (const plant of cases) {
      const dir = tempDir();
      const file = path.join(dir, "known_hosts");
      plant(file, dir);
      expect(() => readSshHostPin(file, ALIAS)).toThrow(SshCarrierError);
      expect(() => recordSshHostPin(file, ALIAS, PIN)).toThrow(SshCarrierError);
    }
  });
});

describe("SSH carrier evidence", () => {
  it("names a cause only from OpenSSH's explicit words: exit 255 alone is never an auth failure or Remote Login off", () => {
    for (const [name, stderr, code, evidence] of OPENSSH) expect(classifySshExit(code, null, stderr), name).toEqual(evidence);
    expect(classifySshExit(null, "SIGKILL", "")).toEqual({ kind: "ended", code: null, signal: "SIGKILL" });
  });

  it("replays OpenSSH through a fake ssh, and gives ssh only PATH, the agent socket and a fixed locale", async () => {
    process.env.ZEROS_CARRIER_CANARY = "must-not-reach-ssh";
    try {
      for (const [name, stderr, code, evidence] of OPENSSH) {
        const dir = tempDir();
        const fake = replayingSsh(dir, stderr, code);
        const t = target(dir);
        recordSshHostPin(t.knownHostsFile, ALIAS, PIN);
        const opened = openSshCarrier(t, { sshPath: fake.path, agentSocket: "/tmp/agent.sock" });
        if (!opened.ok) throw new Error(name);
        expect(await opened.connection.ended, name).toEqual(evidence);
        expect(fake.argv(), name).toEqual(sshCarrierArgs(t, PIN));
        const env = Object.fromEntries(fake.env()!.map(line => line.split(/=(.*)/s).slice(0, 2)));
        expect(env, name).toMatchObject({ PATH: "/usr/bin:/bin", LC_ALL: "C", SSH_AUTH_SOCK: "/tmp/agent.sock" });
        expect(Object.keys(env).filter(key => !["PATH", "LC_ALL", "SSH_AUTH_SOCK", "PWD", "SHLVL", "_", "OLDPWD"].includes(key)), name).toEqual([]);
      }
    } finally {
      delete process.env.ZEROS_CARRIER_CANARY;
    }
  });

  it("runs nothing for a host with no recorded pin, which is distinct from a changed pin", async () => {
    const dir = tempDir();
    const fake = replayingSsh(dir, CHANGED, 255);
    const t = target(dir);
    expect(openSshCarrier(t, { sshPath: fake.path })).toEqual({ ok: false, evidence: { kind: "ssh-host-key-unpinned" } });
    recordSshHostPin(t.knownHostsFile, "zeros-host-2", PIN);
    expect(openSshCarrier(t, { sshPath: fake.path })).toEqual({ ok: false, evidence: { kind: "ssh-host-key-unpinned" } });
    expect(fake.argv()).toBeNull();
    recordSshHostPin(t.knownHostsFile, ALIAS, PIN);
    const opened = openSshCarrier(t, { sshPath: fake.path });
    if (!opened.ok) throw new Error("not opened");
    expect(await opened.connection.ended).toEqual({ kind: "ssh-host-key-changed" });
    expect(() => openSshCarrier(t, { sshPath: "ssh" })).toThrow(SshCarrierError);
  });
});

describe("remote host connection state", () => {
  it("maps each state from its own evidence and never infers rotation, denial or revocation", () => {
    const expected: Array<[RemoteHostEvidence, RemoteHostConnectionState]> = [
      [{ kind: "ssh-host-key-changed" }, "ssh-key-changed"],
      [{ kind: "device-key-changed" }, "device-key-changed"],
      [{ kind: "host-not-running" }, "host-not-running"],
      [{ kind: "access-ended", verified: true, reason: "revoked" }, "access-revoked"],
      [{ kind: "ssh-auth-denied" }, "ssh-access-denied"],
      [{ kind: "ssh-host-key-unpinned" }, "unreachable"],
      [{ kind: "ssh-host-key-unknown" }, "unreachable"],
      [{ kind: "ssh-host-key-unverified" }, "unreachable"],
      [{ kind: "ssh-unreachable", cause: "unknown" }, "unreachable"],
      [{ kind: "ssh-unreachable", cause: "refused" }, "unreachable"],
      [{ kind: "ended", code: 0, signal: null }, "unreachable"],
    ];
    for (const [evidence, state] of expected) expect(remoteHostStateOf(evidence).state, JSON.stringify(evidence)).toBe(state);
    // A missing pin and a changed pin read differently.
    expect(remoteHostStateOf({ kind: "ssh-host-key-unpinned" })).toEqual({ state: "unreachable", cause: "ssh-host-key-not-pinned" });
    expect(remoteHostStateOf({ kind: "ssh-host-key-unverified" })).toEqual({ state: "unreachable", cause: "ssh-host-key-unverified" });
    // Every bare exit 255 is Unreachable.
    expect(remoteHostStateOf(classifySshExit(255, null, "")).state).toBe("unreachable");
    expect(["ssh-key-changed", "device-key-changed", "access-revoked"].every(state => remoteHostStateBlocksExecution(state as RemoteHostConnectionState))).toBe(true);
    expect(["unreachable", "host-not-running", "ssh-access-denied"].some(state => remoteHostStateBlocksExecution(state as RemoteHostConnectionState))).toBe(false);
  });
});
