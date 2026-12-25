import { execFile, execFileSync, fork } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect } from "vitest";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { bundle, config } from "../../apps/relay/test/staging-worker";
import { localRuntime } from "../../apps/relay/test/workerd";
import { provision, rehearsal } from "../../apps/relay/test/staging-run";
import { RelayChildLink } from "../../apps/desktop/src/engine/transport/relay-child";
import { RelayConnector, registerDevRoom } from "../../apps/desktop/electron/remote-hosts/relay-connector";
import { generateDeviceKey } from "../../apps/desktop/src/engine/host/device-keys";
import { linuxTerminalReadiness } from "../../apps/desktop/src/engine/host/linux-workspace-shell";
import { managedOpenCode } from "../../apps/desktop/src/engine/host/__tests__/managed-opencode";
import { createPrivateWindowsProfile, localWindowsPath } from "../../apps/desktop/src/engine/host/windows-profile";
import { installOpenCode } from "../../apps/desktop/electron/remote-hosts/__tests__/installed-opencode";
import { offlineOpenCode, scriptedOpenCodeModel } from "../../apps/desktop/electron/remote-hosts/__tests__/scripted-opencode-model";
import { providerInTree } from "./shared-checks.mjs";

const windows = process.platform === "win32";
const system = process.env.SystemRoot ?? "C:\\Windows";
const powershell = join(system, "System32/WindowsPowerShell/v1.0/powershell.exe");
const execute = (file, args, options = {}) => execFileSync(file, args, {
  windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", ...options,
});

// Never inspect command lines or environments. A provider can be a grandchild of the host's supervisor.
export function processRows() {
  const output = windows
    ? execute(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,$_.Name }"])
    : execute("/bin/ps", ["-axo", "pid=,ppid=,comm="]);
  const rows = output.split(/\r?\n/).flatMap(line => {
    const hit = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return hit ? [{ pid: Number(hit[1]), parent: Number(hit[2]), name: hit[3] }] : [];
  });
  return rows;
}

function providerRunning(pid) {
  const rows = processRows();
  if (!rows.some(row => row.pid === pid)) throw Error("Missing host process");
  return providerInTree(rows, pid);
}

export async function install(root, mark, commands) {
  const folder = join(root, "home"), repo = join(folder, "repo"), release = join(root, "release");
  const profile = join(folder, "p");
  if (windows) {
    if (!localWindowsPath(folder)) throw Error("Invalid Windows home");
    createPrivateWindowsProfile(folder);
  } else mkdirSync(folder, { mode: 0o700 });
  const env = { ...process.env, ...offlineOpenCode, HOME: folder, ...(windows && {
    USERPROFILE: folder, APPDATA: join(folder, "AppData/Roaming"), LOCALAPPDATA: join(folder, "AppData/Local"),
  }) };
  delete env.NODE_OPTIONS;
  delete env.ZEROS_SHARED_RUN;
  const key = Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
  try {
    execute(process.execPath, ["scripts/build-internal-release.mjs", "1", release, "--standalone"],
      { input: key, timeout: 180_000, stdio: ["pipe", "ignore", "pipe"] });
  } finally { key.fill(0); }
  const bootstrap = resolve("scripts/internal-release", windows ? "bootstrap.ps1" : "bootstrap.sh");
  execute(windows ? powershell : "/bin/sh", [...(windows ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"] : []),
    bootstrap, release, join(release, "issuer.pub")], { cwd: folder, env, timeout: 120_000 });
  const install = join(folder, ".local-zeros-dev", "install");
  const node = join(install, windows ? "node.exe" : "node"), script = join(install, "zeros.cjs");
  const cli = (...args) => execute(node, ["--no-global-search-paths", script, ...args], { cwd: folder, env, timeout: 150_000 });
  expect(cli("build-version")).toContain("Internal host version 1");
  mark("installed");
  mkdirSync(repo);
  const git = (...args) => execute("git", args, { cwd: repo, env }).trim();
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "README.md"), "original");
  git("add", "README.md");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "seed");
  git("remote", "add", "origin", "https://github.com/example/web.git");
  const archive = process.env.ZEROS_TEST_OPENCODE_ARCHIVE;
  let model;
  if (archive) model = await installOpenCode({ folder, profile, repo }, { archive }, commands);
  else {
    cli("agents", "install", "opencode");
    model = await scriptedOpenCodeModel({ folder, profile, executable: managedOpenCode(folder).executable }, commands);
  }
  // The fixture also pumps the Relay, including the host's control replies, on this event loop.
  const command = (...args) => promisify(execFile)(node, ["--no-global-search-paths", script, ...args],
    { cwd: folder, env, windowsHide: true, timeout: 150_000 });
  return { folder, repo, profile, node, script, cli, command, git, env, model };
}

export async function localRelay(host, cleanup) {
  const signer = generateDeviceKey().signer, peer = generateDeviceKey().signer;
  const roomKey = generateDeviceKey().signer, unlock = randomBytes(32);
  cleanup.push(() => unlock.fill(0));
  const run = { ...provision(), participants: { host: signer.publicKey, controller: peer.publicKey } };
  const worker = await bundle(run);
  cleanup.push(() => worker.dispose());
  const settings = config(run, true);
  const runtime = localRuntime(worker.dir, readFileSync(join(worker.dir, settings.main), "utf8"), settings.vars);
  cleanup.push(() => runtime.dispose());
  const { origin } = await runtime.ready;
  const slot = await rehearsal(origin, run).reserveFor(0, roomKey.publicKey);
  cleanup.push(() => slot.remove());
  const linux = process.platform === "linux";
  const binary = linux && process.env.ZEROS_TEST_BWRAP ? realpathSync.native(process.env.ZEROS_TEST_BWRAP) : undefined;
  const bubblewrap = binary && { executable: binary, sha256: createHash("sha256").update(readFileSync(binary)).digest("hex") };
  const isolated = linux && await linuxTerminalReadiness(() => binary ?? "/usr/bin/bwrap") === null;
  let running;
  async function start(mode, publishing) {
    if (running) throw Error("Already started");
    const token = randomToken(32), abort = new AbortController();
    const child = fork(host.script, ["host", "relay"], {
      execPath: host.node, cwd: host.folder, env: host.env, execArgv: ["--no-global-search-paths"],
      stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced", windowsHide: true,
    });
    const exit = new Promise(resolve => child.once("exit", resolve));
    const link = new RelayChildLink(child);
    let connector;
    running = async (crash = false) => {
      abort.abort();
      const kill = setTimeout(() => child.kill("SIGKILL"), 20_000);
      try {
        if (crash) {
          expect(child.kill("SIGKILL")).toBe(true);
          expect(await exit).not.toBe(0);
        } else {
          if (child.connected) child.disconnect();
          expect(await exit).toBe(0);
        }
        await connector?.ended;
      } finally { clearTimeout(kill); link.close(); }
    };
    const replies = new Map();
    child.on("message", value => { if (value.channel === "host-admin") replies.set(value.id, value); });
    async function admin(action, input = {}) {
      const id = randomUUID();
      if (!child.connected) throw Error("Host stopped");
      child.send({ channel: "host-admin", id, action, ...input }, error => {
        if (error) replies.set(id, { ok: false });
      });
      await expect.poll(() => replies.has(id) || child.exitCode !== null, { timeout: 45_000 }).toBe(true);
      const reply = replies.get(id);
      replies.delete(id);
      if (!reply?.ok) throw Error("Host refused " + action);
      return reply;
    }
    const { identity } = await admin("start", { mode, unlock, token, root: host.profile, terminal: !linux || isolated,
      bubblewrap, publishing, environment: "staging", roomId: slot.roomId, roomKey: roomKey.publicKey });
    const options = { enabled: true, roomId: slot.roomId, token, slot: slot.slot, runtimeDir: "", roomKey, link,
      staging: { origin, signer }, signal: abort.signal };
    if (mode === "provision") await registerDevRoom(options, slot.ticket);
    connector = await RelayConnector.connect(options);
    await admin("publish");
    let relayEnded = false;
    void connector.ended.then(() => { relayEnded = true; });
    const status = () => ({ relayEnded, hostAlive: child.exitCode === null && child.signalCode === null, hostExitCode: child.exitCode });
    return { identity, admin, pid: child.pid, status, provider: () => providerRunning(child.pid) };
  }
  async function stop(crash = false) {
    if (!running) return;
    const close = running;
    running = undefined;
    await close(crash);
  }
  cleanup.push(stop);
  return { start, stop, staging: { signer: peer, origin } };
}
