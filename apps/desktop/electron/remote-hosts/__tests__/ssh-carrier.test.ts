import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_ATTACH_NOT_RUNNING_LINE } from "../../../src/engine/host/attach-contract";
import { remoteHostStateBlocksExecution, remoteHostStateOf, type RemoteHostConnectionState, type RemoteHostEvidence } from "../connection-state";
import {
  classifySshExit, openSshCarrier, readSshHostPin, recordSshHostPin, sshCarrierArgs, SshCarrierError, sshConfigPath,
  sshHostKeyValid, SSH_PIN_KEY_MAX_CHARS,
  type SshCarrierEvidence, type SshCarrierTarget, type SshHostPin,
} from "../ssh-carrier";
import { REPO_ROOT, replayingSsh } from "./fake-ssh";
import { sshString, testHostKey } from "./ssh-keys";

vi.mock("node:child_process", { spy: true });

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zsc-")));
  dirs.push(dir);
  return dir;
}

const PIN: SshHostPin = testHostKey();
const OTHER_PIN: SshHostPin = testHostKey();

function target(dir: string, change: Partial<SshCarrierTarget> = {}): SshCarrierTarget {
  return {
    user: "owner", host: "studio.local", port: 22,
    identityFile: path.join(dir, "controller_ed25519.pub"),
    pinDirectory: path.join(dir, "pins"),
    hostKeyAlias: "zeros-host-1", expectedPin: PIN, ...change,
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
    const known = path.join(dir, "session", "known_hosts");
    const args = sshCarrierArgs(t, PIN, known);
    expect(args.slice(0, 6)).toEqual(["-F", "none", "-T", "-a", "-x", "-k"]);
    expect(args.slice(-6)).toEqual(["-p", "22", "-l", "owner", "--", "studio.local"]);
    const options = Object.fromEntries(args.flatMap((arg, index) => args[index - 1] === "-o" ? [arg.split(/=(.*)/s).slice(0, 2)] : []));
    expect(options).toMatchObject({
      IdentityFile: `"${t.identityFile}"`, IdentitiesOnly: "yes", BatchMode: "yes", StrictHostKeyChecking: "yes",
      UserKnownHostsFile: `"${known}"`, GlobalKnownHostsFile: "/dev/null", HostKeyAlias: ALIAS, HostKeyAlgorithms: "ssh-ed25519",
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
    const known = path.join(dir, "known_hosts");
    for (const change of [
      { host: "-oProxyCommand=sh" }, { host: "studio local" }, { user: "-l" }, { user: "a b" }, { port: 0 }, { port: 70_000 },
      { hostKeyAlias: "-x" }, { hostKeyAlias: "Zeros-Host" }, { identityFile: "relative.pub" }, { pinDirectory: "/tmp/a\nb" },
      { identityFile: '/tmp/a"b.pub' }, { identityFile: "/tmp/a\\b.pub" }, { identityFile: "/tmp/a'b.pub" },
    ]) expect(() => sshCarrierArgs(target(dir, change as Partial<SshCarrierTarget>), PIN, known), JSON.stringify(change)).toThrow(SshCarrierError);
    expect(() => sshCarrierArgs(target(dir), PIN, '/tmp/"known')).toThrow(SshCarrierError);
  });

  it("quotes each path as one OpenSSH value and doubles every %, so macOS profile paths reach ssh whole", () => {
    expect(sshConfigPath("/Users/me/Library/Application Support/Zeros/controller.pub")).toBe('"/Users/me/Library/Application Support/Zeros/controller.pub"');
    expect(sshConfigPath("/Users/me/Zeros %h #1/known_hosts")).toBe('"/Users/me/Zeros %%h #1/known_hosts"');
    const dir = tempDir();
    const args = sshCarrierArgs(target(dir, { identityFile: "/Users/me/Library/Application Support/Zeros/id.pub" }), PIN, "/Users/me/Library/Application Support/Zeros/s/known_hosts");
    expect(args).toContain('IdentityFile="/Users/me/Library/Application Support/Zeros/id.pub"');
    expect(args).toContain('UserKnownHostsFile="/Users/me/Library/Application Support/Zeros/s/known_hosts"');
  });

  it("refuses identity, pin and known_hosts paths that OpenSSH would expand from the environment", () => {
    const dir = tempDir();
    for (const file of ["/Users/${USER}/id.pub", "/Users/me/$HOME/id.pub", "/Users/me/Zeros$/id.pub", "/Users/me/${HOME/id.pub"]) {
      expect(() => sshConfigPath(file), file).toThrow(SshCarrierError);
      expect(() => sshCarrierArgs(target(dir, { identityFile: file }), PIN, path.join(dir, "known_hosts")), file).toThrow(SshCarrierError);
      expect(() => sshCarrierArgs(target(dir, { pinDirectory: file }), PIN, path.join(dir, "known_hosts")), file).toThrow(SshCarrierError);
      expect(() => sshCarrierArgs(target(dir), PIN, file), file).toThrow(SshCarrierError);
      const fake = replayingSsh(tempDir(), "", 0);
      expect(() => openSshCarrier(target(dir, { identityFile: file }), { sshPath: fake.path }), file).toThrow(SshCarrierError);
      expect(fake.argv(), file).toBeNull();
    }
  });
});

describe("SSH host pins: one file per host, recorded once", () => {
  const pinFile = (dir: string, alias = ALIAS) => path.join(dir, "pins", `${alias}.pin`);

  it("records a confirmed pin once and never replaces it with another", () => {
    const dir = tempDir();
    const pins = path.join(dir, "pins");
    expect(readSshHostPin(pins, ALIAS)).toEqual({ kind: "none" });
    expect(recordSshHostPin(pins, ALIAS, PIN)).toBe("recorded");
    expect(recordSshHostPin(pins, ALIAS, PIN)).toBe("already-recorded");
    expect(recordSshHostPin(pins, ALIAS, OTHER_PIN)).toBe("conflict");
    expect(recordSshHostPin(pins, "zeros-host-2", OTHER_PIN)).toBe("recorded");
    expect(readSshHostPin(pins, ALIAS)).toEqual({ kind: "pinned", pin: PIN });
    expect(readSshHostPin(pins, "zeros-host-2")).toEqual({ kind: "pinned", pin: OTHER_PIN });
    expect(fs.readFileSync(pinFile(dir), "utf8")).toBe(`${ALIAS} ssh-ed25519 ${PIN.key}\n`);
    expect(fs.statSync(pinFile(dir)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(pins).mode & 0o777).toBe(0o700);
    // No temporary file is left behind.
    expect(fs.readdirSync(pins).sort()).toEqual([`${ALIAS}.pin`, "zeros-host-2.pin"]);
  });

  it("refuses conflicting, ambiguous or malformed pin records, runs nothing for them, and never re-pins over them", async () => {
    const records: Array<[string, string]> = [
      ["two keys for the host", `${ALIAS} ssh-ed25519 ${PIN.key}\n${ALIAS} ssh-ed25519 ${OTHER_PIN.key}\n`],
      ["the same key twice", `${ALIAS} ssh-ed25519 ${PIN.key}\n${ALIAS} ssh-ed25519 ${PIN.key}\n`],
      ["another host's name", `zeros-host-2 ssh-ed25519 ${PIN.key}\n`],
      ["a wildcard name", `* ssh-ed25519 ${PIN.key}\n`],
      ["a marker line", `@cert-authority ${ALIAS} ssh-ed25519 ${PIN.key}\n`],
      ["a key type the carrier never accepts", `${ALIAS} ssh-rsa ${PIN.key}\n`],
      ["a comment after the key", `${ALIAS} ssh-ed25519 ${PIN.key} note\n`],
      ["a partial write", `${ALIAS} ssh-ed25519 ${PIN.key.slice(0, 20)}`],
      ["an empty file", ""],
    ];
    for (const [name, text] of records) {
      const dir = tempDir();
      fs.mkdirSync(path.join(dir, "pins"), { mode: 0o700 });
      fs.writeFileSync(pinFile(dir), text, { mode: 0o600, flag: "wx" });
      expect(readSshHostPin(path.join(dir, "pins"), ALIAS), name).toEqual({ kind: "unverifiable" });
      expect(recordSshHostPin(path.join(dir, "pins"), ALIAS, PIN), name).toBe("conflict");
      expect(fs.readFileSync(pinFile(dir), "utf8"), name).toBe(text);
      const fake = replayingSsh(dir, "", 0);
      expect(openSshCarrier(target(dir), { sshPath: fake.path }), name).toEqual({ ok: false, evidence: { kind: "ssh-host-key-pin-unverifiable" } });
      expect(fake.argv(), name).toBeNull();
    }
  });

  it("accepts only a complete SSH public key record of exactly the declared type, and runs ssh for none of the others", () => {
    for (const algorithm of ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521"] as const) {
      const pin = testHostKey(algorithm);
      expect(sshHostKeyValid(algorithm, pin.key), algorithm).toBe(true);
      expect(pin.key.length).toBeLessThanOrEqual(SSH_PIN_KEY_MAX_CHARS);
    }
    const blob = Buffer.from(PIN.key, "base64");
    // The character before the padding carries bits no decoder reads: setting one decodes to the same bytes.
    const unusedBitsSet = (key: string) => {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const at = key.indexOf("=") - 1;
      return `${key.slice(0, at)}${alphabet[alphabet.indexOf(key[at]!) ^ 1]}${key.slice(at + 1)}`;
    };
    const ed = (point: Buffer) => Buffer.concat([sshString("ssh-ed25519"), sshString(point)]).toString("base64");
    const p256 = Buffer.from(testHostKey("ecdsa-sha2-nistp256").key, "base64");
    const offCurve = Buffer.from(p256);
    offCurve[offCurve.length - 1] ^= 0x01;
    const cases: Array<[string, SshHostPin]> = [
      ["a record cut short", { algorithm: "ssh-ed25519", key: blob.subarray(0, blob.length - 3).toString("base64") }],
      ["a record with bytes after the key", { algorithm: "ssh-ed25519", key: Buffer.concat([blob, Buffer.from([0, 0, 0, 0])]).toString("base64") }],
      ["a key of the wrong size", { algorithm: "ssh-ed25519", key: ed(Buffer.alloc(31, 7)) }],
      ["a length past the end", { algorithm: "ssh-ed25519", key: Buffer.concat([sshString("ssh-ed25519"), Buffer.from([0, 0, 0, 64]), Buffer.alloc(32, 7)]).toString("base64") }],
      ["a record naming another type", { algorithm: "ssh-ed25519", key: Buffer.concat([sshString("ssh-ed448"), blob.subarray(15)]).toString("base64") }],
      ["an ECDSA key declared as Ed25519", { algorithm: "ssh-ed25519", key: p256.toString("base64") }],
      ["an Ed25519 key declared as ECDSA", { algorithm: "ecdsa-sha2-nistp256", key: PIN.key }],
      ["a P-256 key declared as P-384", { algorithm: "ecdsa-sha2-nistp384", key: p256.toString("base64") }],
      ["a point that is not on the curve", { algorithm: "ecdsa-sha2-nistp256", key: offCurve.toString("base64") }],
      ["an RSA record", { algorithm: "ssh-ed25519", key: Buffer.concat([sshString("ssh-rsa"), sshString(Buffer.from([1, 0, 1])), sshString(Buffer.alloc(256, 9))]).toString("base64") }],
      ["Base64 with unused bits set", { algorithm: "ecdsa-sha2-nistp256", key: unusedBitsSet(p256.toString("base64")) }],
      ["Base64 without its padding", { algorithm: "ecdsa-sha2-nistp256", key: p256.toString("base64").replace(/=+$/, "") }],
      ["an oversized record", { algorithm: "ssh-ed25519", key: "A".repeat(SSH_PIN_KEY_MAX_CHARS + 4) }],
    ];
    for (const [name, pin] of cases) {
      expect(sshHostKeyValid(pin.algorithm, pin.key), name).toBe(false);
      const dir = tempDir();
      const pins = path.join(dir, "pins");
      expect(() => recordSshHostPin(pins, ALIAS, pin), name).toThrow(SshCarrierError);
      expect(fs.existsSync(pins) ? fs.readdirSync(pins) : [], name).toEqual([]);
      expect(() => sshCarrierArgs(target(dir), pin, path.join(dir, "known_hosts")), name).toThrow(SshCarrierError);
      // Written by hand as a pin record, it is unverifiable and ssh never runs.
      fs.mkdirSync(pins, { mode: 0o700 });
      fs.writeFileSync(path.join(pins, `${ALIAS}.pin`), `${ALIAS} ${pin.algorithm} ${pin.key}\n`, { mode: 0o600 });
      expect(readSshHostPin(pins, ALIAS), name).toEqual({ kind: "unverifiable" });
      const fake = replayingSsh(dir, "", 0);
      expect(openSshCarrier(target(dir), { sshPath: fake.path }), name).toEqual({ ok: false, evidence: { kind: "ssh-host-key-pin-unverifiable" } });
      expect(fake.argv(), name).toBeNull();
    }
  });

  it("records exactly one of many concurrent registrations for a host, from separate processes", async () => {
    const dir = tempDir();
    const pins = path.join(dir, "pins");
    const keys = Array.from({ length: 6 }, () => testHostKey().key);
    const child = path.join(__dirname, "fixtures", "record-pin-child.ts");
    const start = Date.now() + 1_500;
    const results = await Promise.all(keys.map(key => new Promise<string>((resolve, reject) => {
      const run = spawn(process.execPath, ["--import", "tsx", child, pins, ALIAS, key, String(start)], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      run.stdout.on("data", chunk => (out += chunk));
      run.stderr.on("data", chunk => (err += chunk));
      run.once("error", reject);
      run.once("close", code => (code === 0 ? resolve(out.trim()) : reject(new Error(err))));
    })));
    expect(results.filter(result => result === "recorded")).toHaveLength(1);
    expect(results.filter(result => result === "conflict")).toHaveLength(keys.length - 1);
    const winner = keys[results.indexOf("recorded")]!;
    expect(readSshHostPin(pins, ALIAS)).toEqual({ kind: "pinned", pin: { algorithm: "ssh-ed25519", key: winner } });
    expect(fs.readdirSync(pins)).toEqual([`${ALIAS}.pin`]);
  }, 60_000);

  it("refuses a pin that is a link, a FIFO, open to others or has a second name, and a pin folder that is a link, without blocking", () => {
    const cases: Array<(file: string, dir: string) => void> = [
      (file, dir) => {
        fs.writeFileSync(path.join(dir, "real"), `${ALIAS} ssh-ed25519 ${PIN.key}\n`, { mode: 0o600, flag: "wx" });
        fs.symlinkSync(path.join(dir, "real"), file);
      },
      file => execFileSync("mkfifo", ["-m", "600", file]),
      file => {
        fs.writeFileSync(file, `${ALIAS} ssh-ed25519 ${PIN.key}\n`, { mode: 0o600, flag: "wx" });
        fs.chmodSync(file, 0o644);
      },
      (file, dir) => {
        fs.writeFileSync(file, `${ALIAS} ssh-ed25519 ${PIN.key}\n`, { mode: 0o600, flag: "wx" });
        fs.linkSync(file, path.join(dir, "second"));
      },
    ];
    for (const plant of cases) {
      const dir = tempDir();
      fs.mkdirSync(path.join(dir, "pins"), { mode: 0o700 });
      plant(pinFile(dir), dir);
      expect(readSshHostPin(path.join(dir, "pins"), ALIAS)).toEqual({ kind: "unverifiable" });
      expect(recordSshHostPin(path.join(dir, "pins"), ALIAS, PIN)).toBe("conflict");
    }
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "elsewhere"), { mode: 0o700 });
    fs.symlinkSync(path.join(dir, "elsewhere"), path.join(dir, "pins"));
    expect(readSshHostPin(path.join(dir, "pins"), ALIAS)).toEqual({ kind: "unverifiable" });
    expect(() => recordSshHostPin(path.join(dir, "pins"), ALIAS, PIN)).toThrow(SshCarrierError);
  });

  it("gives ssh a known_hosts holding only the selected pin, unaffected by a pin store replaced after selection", async () => {
    const dir = tempDir();
    const t = target(dir);
    recordSshHostPin(t.pinDirectory, ALIAS, PIN);
    // A fake ssh that saves the known_hosts file it was given.
    const copy = path.join(dir, "seen_known_hosts");
    const fake = path.join(dir, "ssh");
    const script = [
      "#!/bin/sh",
      "for arg in \"$@\"; do",
      "  case \"$arg\" in UserKnownHostsFile=*) f=$(printf '%s' \"$arg\" | sed -e 's/^UserKnownHostsFile=\"//' -e 's/\"$//');; esac",
      "done",
      `cat "$f" > '${copy}'`,
      `ls -ld "$(dirname "$f")" | cut -c1-10 > '${copy}.mode'`,
      "exit 0",
    ];
    fs.writeFileSync(fake, `${script.join("\n")}\n`, { mode: 0o700, flag: "wx" });
    const opened = openSshCarrier(t, { sshPath: fake, sessionDirectory: dir });
    if (!opened.ok) throw new Error(opened.evidence.kind);
    // Replaced between selection and the client reading its file.
    fs.rmSync(path.join(t.pinDirectory, `${ALIAS}.pin`));
    fs.writeFileSync(path.join(t.pinDirectory, `${ALIAS}.pin`), `${ALIAS} ssh-ed25519 ${OTHER_PIN.key}\n`, { mode: 0o600, flag: "wx" });
    expect(await opened.connection.ended).toEqual({ kind: "ended", code: 0, signal: null });
    expect(opened.connection.pin).toEqual(PIN);
    expect(fs.readFileSync(copy, "utf8")).toBe(`${ALIAS} ssh-ed25519 ${PIN.key}\n`);
    expect(fs.readFileSync(`${copy}.mode`, "utf8").trim()).toBe("drwx------");
    // The run's private folder is removed once ssh exits.
    expect(fs.readdirSync(dir).filter(name => name.startsWith("zeros-ssh-"))).toEqual([]);
  });
});

describe("SSH carrier evidence", () => {
  it.skipIf(process.platform === "win32")("drains final output even when Node closes the SSH input first", async () => {
    const dir = tempDir();
    const t = target(dir);
    recordSshHostPin(t.pinDirectory, ALIAS, PIN);
    const sshPath = path.join(dir, "ssh");
    fs.writeFileSync(sshPath, "#!/bin/sh\ncat >/dev/null\nprintf 'verdict'\n", { mode: 0o700, flag: "wx" });
    const opened = openSshCarrier(t, { sshPath, sessionDirectory: dir });
    if (!opened.ok) throw new Error(opened.evidence.kind);
    const { stream, ended, close } = opened.connection;
    try {
      const output: Buffer[] = [];
      stream.on("data", chunk => output.push(chunk));
      // Node destroys stdin on process exit, even if stdout has not drained.
      vi.mocked(spawn).mock.results.at(-1)!.value.stdin.destroy();
      expect(await ended).toEqual({ kind: "ended", code: 0, signal: null });
      expect(Buffer.concat(output).toString()).toBe("verdict");
    } finally {
      close();
    }
  });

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
        recordSshHostPin(t.pinDirectory, ALIAS, PIN);
        const opened = openSshCarrier(t, { sshPath: fake.path, agentSocket: "/tmp/agent.sock", sessionDirectory: dir });
        if (!opened.ok) throw new Error(name);
        expect(await opened.connection.ended, name).toEqual(evidence);
        const argv = fake.argv()!;
        const known = argv.find(arg => arg.startsWith("UserKnownHostsFile="))!.replace(/^UserKnownHostsFile="(.*)"$/, "$1");
        expect(path.dirname(path.dirname(known)), name).toBe(dir);
        expect(argv, name).toEqual(sshCarrierArgs(t, PIN, known));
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
    recordSshHostPin(t.pinDirectory, "zeros-host-2", PIN);
    expect(openSshCarrier(t, { sshPath: fake.path })).toEqual({ ok: false, evidence: { kind: "ssh-host-key-unpinned" } });
    expect(fake.argv()).toBeNull();
    recordSshHostPin(t.pinDirectory, ALIAS, PIN);
    const opened = openSshCarrier(t, { sshPath: fake.path });
    if (!opened.ok) throw new Error("not opened");
    expect(await opened.connection.ended).toEqual({ kind: "ssh-host-key-changed" });
    expect(() => openSshCarrier(t, { sshPath: "ssh" })).toThrow(SshCarrierError);
  });

  it("runs nothing when the selected pin is a valid key other than the one the owner confirmed", () => {
    const dir = tempDir();
    const fake = replayingSsh(dir, "", 0);
    const t = target(dir);
    // A complete, valid Ed25519 host key, just not the confirmed one.
    expect(recordSshHostPin(t.pinDirectory, ALIAS, OTHER_PIN)).toBe("recorded");
    expect(openSshCarrier(t, { sshPath: fake.path, sessionDirectory: dir })).toEqual({ ok: false, evidence: { kind: "ssh-host-key-pin-mismatch" } });
    expect(fake.argv()).toBeNull();
    expect(fs.readdirSync(dir).filter(name => name.startsWith("zeros-ssh-"))).toEqual([]);
    expect(() => sshCarrierArgs(t, OTHER_PIN, path.join(dir, "known_hosts"))).toThrow(SshCarrierError);
    // A target without a valid confirmed key is refused outright.
    expect(() => openSshCarrier(target(dir, { expectedPin: { algorithm: "ssh-ed25519", key: "AAAA" } }), { sshPath: fake.path })).toThrow(SshCarrierError);
  });
});

describe("remote host connection state", () => {
  it("maps each state from its own evidence and never infers rotation, denial, revocation or a pin", () => {
    const paired = { paired: true };
    const expected: Array<[RemoteHostEvidence, RemoteHostConnectionState]> = [
      [{ kind: "ssh-host-key-changed" }, "ssh-key-changed"],
      [{ kind: "device-key-changed" }, "device-key-changed"],
      [{ kind: "host-not-running" }, "host-not-running"],
      [{ kind: "ssh-auth-denied" }, "ssh-access-denied"],
      [{ kind: "access-ended", verified: true, reason: "revoked" }, "access-revoked"],
      [{ kind: "access-ended", verified: true, reason: "expired" }, "access-expired"],
      [{ kind: "access-ended", verified: true, reason: "grant-changed" }, "permissions-changed"],
      [{ kind: "ssh-host-key-unpinned" }, "verify-ssh-key"],
      [{ kind: "ssh-host-key-unknown" }, "verify-ssh-key"],
      [{ kind: "ssh-host-key-pin-unverifiable" }, "verify-ssh-key"],
      [{ kind: "ssh-host-key-pin-mismatch" }, "verify-ssh-key"],
      [{ kind: "ssh-host-key-unverified" }, "unreachable"],
      [{ kind: "ssh-unreachable", cause: "unknown" }, "unreachable"],
      [{ kind: "ssh-unreachable", cause: "refused" }, "unreachable"],
      [{ kind: "ended", code: 0, signal: null }, "unreachable"],
    ];
    for (const [evidence, state] of expected) expect(remoteHostStateOf(evidence, paired).state, JSON.stringify(evidence)).toBe(state);
    // A host never paired has nothing to verify: it is not set up, whatever SSH reported about a missing key.
    for (const kind of ["ssh-host-key-unpinned", "ssh-host-key-unknown", "ssh-host-key-pin-unverifiable", "ssh-host-key-pin-mismatch"] as const)
      expect(remoteHostStateOf({ kind }, { paired: false }).state, kind).toBe("not-set-up");
    // Connection failures read the same before and after pairing.
    expect(remoteHostStateOf({ kind: "ssh-host-key-changed" }, { paired: false }).state).toBe("ssh-key-changed");
    expect(remoteHostStateOf({ kind: "ssh-host-key-unverified" }, paired)).toEqual({ state: "unreachable", cause: "ssh-host-key-unverified" });
    // Every bare exit 255 is Unreachable.
    expect(remoteHostStateOf(classifySshExit(255, null, ""), paired).state).toBe("unreachable");
    const owner: RemoteHostConnectionState[] = ["not-set-up", "verify-ssh-key", "ssh-key-changed", "device-key-changed", "access-revoked", "access-expired", "permissions-changed"];
    expect(owner.every(state => remoteHostStateBlocksExecution(state))).toBe(true);
    expect((["unreachable", "host-not-running", "ssh-access-denied", "relay-allowance-used"] as const).some(state => remoteHostStateBlocksExecution(state))).toBe(false);
    // The room's daily allowance has its own state; a rate miss stays Unreachable.
    expect(remoteHostStateOf({ kind: "relay-notice", code: "full" }, paired)).toEqual({ state: "relay-full", cause: "relay-full" });
    expect(remoteHostStateOf({ kind: "relay-notice", code: "quota-daily" }, paired)).toEqual({ state: "relay-allowance-used", cause: "relay-quota-daily" });
    expect(remoteHostStateOf({ kind: "relay-notice", code: "quota-daily", resetIn: 60_000 }, paired))
      .toEqual({ state: "relay-allowance-used", cause: "relay-quota-daily", resetIn: 60_000 });
    expect(remoteHostStateOf({ kind: "relay-notice", code: "quota" }, paired)).toEqual({ state: "unreachable", cause: "relay-quota" });
  });

  it("never records a pin while reading a missing one as Verify SSH key again", async () => {
    const dir = tempDir();
    const t = target(dir);
    const fake = replayingSsh(dir, "", 0);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const opened = openSshCarrier(t, { sshPath: fake.path });
      expect(opened).toEqual({ ok: false, evidence: { kind: "ssh-host-key-unpinned" } });
      if (!opened.ok) expect(remoteHostStateOf(opened.evidence, { paired: true }).state).toBe("verify-ssh-key");
    }
    expect(readSshHostPin(t.pinDirectory, ALIAS)).toEqual({ kind: "none" });
    expect(fs.existsSync(t.pinDirectory)).toBe(false);
    expect(fake.argv()).toBeNull();
  });
});
