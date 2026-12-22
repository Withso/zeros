import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { userInfo } from "node:os";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import { expect } from "vitest";
import { quoteSetupArgument } from "@zeros/protocol/run-actions";
import { hostGitPaths, hostProfileLayout } from "../../apps/desktop/src/engine/host/profile";
import { inspectWindowsStorage, createPrivateWindowsProfile } from "../../apps/desktop/src/engine/host/windows-profile";

const windows = process.platform === "win32";
const bin = windows && join(process.env.SystemRoot, "System32", "OpenSSH");
const sshd = windows ? join(bin, "sshd.exe") : "/usr/sbin/sshd";
const keygen = windows ? join(bin, "ssh-keygen.exe") : "/usr/bin/ssh-keygen";

export async function protectClientKey(dir) {
  const file = join(dir, "client"), stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== file) throw Error("Unexpected client file");
  if (!windows) return;
  // Give only the freshly generated client key an explicit owner-only ACL, independent of ssh-keygen's defaults.
  const protect = promisify(execFile)(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `
$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetOwner($me)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me, 'FullControl', 'Allow'))
[Console]::InputEncoding = [Text.Encoding]::UTF8
[IO.File]::SetAccessControl([Console]::In.ReadToEnd(), $acl)
`], { cwd: dir, timeout: 15_000, windowsHide: true });
  protect.child.stdin?.on("error", () => {});
  protect.child.stdin?.end(file);
  await protect;
  await inspectWindowsStorage(dir, [file]);
}

async function diagnoseClient(host, dir, port, trace) {
  const ssh = windows ? join(bin, "ssh.exe") : "/usr/bin/ssh";
  const path = name => join(dir, name).replaceAll("\\", "/");
  const args = ["-F", "none", "-oBatchMode=yes", "-oIdentitiesOnly=yes", "-oStrictHostKeyChecking=yes",
    "-oUpdateHostKeys=no", "-oPreferredAuthentications=publickey", "-oForwardAgent=no", "-oClearAllForwardings=yes",
    '-oUserKnownHostsFile="' + path("known_hosts") + '"', '-oIdentityFile="' + path("client") + '"',
    "-p", String(port), userInfo().username + "@127.0.0.1", "git-upload-pack '/org/web.git'"];
  try {
    const probe = promisify(execFile)(ssh, args, { cwd: dir, env: host.env, timeout: 10_000, windowsHide: true });
    probe.child.stdin?.on("error", () => {});
    probe.child.stdin?.end();
    await probe;
    trace.sshProbe(0, "");
  } catch (error) { trace.sshProbe(error.code, error.stderr ?? error.code ?? ""); }
  if (!windows) return;
  const { git, env, ProgramData } = gitProbeEnvironment(host, ssh, args);
  const source = "ssh://" + userInfo().username + "@127.0.0.1:" + port + "/org/web.git";
  const check = async (extra, report) => {
    try {
      const { stderr } = await promisify(execFile)(git, ["ls-remote", "--", source, "HEAD"],
        { cwd: dir, env: { ...env, ...extra }, timeout: 10_000, windowsHide: true });
      report(0, stderr);
    } catch (error) { report(error.code, error.stderr ?? error.code ?? ""); }
  };
  await check({}, trace.gitProbe);
  await check({ ProgramData }, (code, text) => trace.alternate("dataProbe", code, text));
  await check({ USERPROFILE: host.folder }, (code, text) => trace.alternate("profileProbe", code, text));
}

export function gitProbeEnvironment(host, ssh, args) {
  // Spreading process.env loses Windows' case-insensitive lookup.
  const values = new Map(Object.entries(host.env).map(([name, value]) => [name.toUpperCase(), value]));
  const SystemRoot = values.get("SYSTEMROOT") ?? process.env.SystemRoot, ProgramData = values.get("PROGRAMDATA") ?? process.env.ProgramData;
  const git = win32.join(values.get("PROGRAMFILES") ?? "C:\\Program Files", "Git", "cmd", "git.exe");
  const own = hostGitPaths(hostProfileLayout(host.profile));
  const env = {
    SystemRoot, ComSpec: values.get("COMSPEC"), PATHEXT: values.get("PATHEXT"), TEMP: values.get("TEMP"), TMP: values.get("TMP"),
    USERPROFILE: own.home,
    APPDATA: join(own.home, "AppData", "Roaming"), LOCALAPPDATA: join(own.home, "AppData", "Local"),
    PATH: win32.dirname(git) + ";" + win32.join(SystemRoot, "System32"), LANG: "C", LC_ALL: "C",
    HOME: own.home, XDG_CONFIG_HOME: own.xdgConfigHome, GIT_CONFIG_GLOBAL: "NUL", GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "ssh", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: [ssh.replaceAll("\\", "/"), ...args.slice(0, -4)].map(quoteSetupArgument).join(" "),
    GIT_SSH_VARIANT: "ssh", GIT_TRACE: "1",
  };
  return { git, env, ProgramData };
}

async function portNumber() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

export async function cloneOverSsh({ host, first, mark, step, cleanup, trace }, bare, folder) {
  if (!existsSync(sshd)) return mark("ssh", "not available");
  step("ssh-keygen");
  const dir = join(host.folder, ".ssh");
  if (windows) createPrivateWindowsProfile(dir);
  else mkdirSync(dir, { mode: 0o700 });
  const file = name => join(dir, name).replaceAll("\\", "/");
  for (const name of ["server", "client"]) await promisify(execFile)(keygen, ["-q", "-t", "ed25519", "-N", "", "-C", "fixture", "-f", file(name)],
    { env: host.env, timeout: 10_000, windowsHide: true });
  step("ssh-key-acl");
  await protectClientKey(dir);
  step("ssh-config");
  const port = await portNumber();
  const git = host.gitBin.replaceAll("\\", "/");
  const repository = bare.replaceAll("\\", "/");
  if (/[\p{Cc}"$`%]/u.test(git + repository + dir)) throw Error("Unsupported fixture path");
  // One disposable host key, one client key, one read-only Git command, no account SSH configuration.
  const config = [
    "ListenAddress 127.0.0.1:" + port, 'HostKey "' + file("server") + '"', 'PidFile "' + file("pid") + '"',
    'AuthorizedKeysFile "' + file("client.pub") + '"', "AuthenticationMethods publickey", "PasswordAuthentication no",
    "KbdInteractiveAuthentication no", "PermitTTY no", "DisableForwarding yes", "PermitUserRC no",
    ...(windows ? [] : ["UsePAM no", "StrictModes no"]),
    'ForceCommand "' + git + '" upload-pack "' + repository + '"',
  ];
  writeFileSync(file("config"), config.join("\n") + "\n", { flag: "wx", mode: 0o600 });
  step("ssh-listen");
  const server = spawn(sshd, ["-D", "-e", "-f", file("config")], { cwd: dir, env: host.env, windowsHide: true, stdio: "ignore" });
  await once(server, "spawn");
  const exit = once(server, "exit");
  cleanup.push(async () => {
    if (server.exitCode === null && !server.signalCode) server.kill("SIGKILL");
    await exit;
  });
  await expect.poll(() => new Promise(resolve => {
    const socket = createConnection(port, "127.0.0.1");
    socket.on("error", () => resolve(false));
    socket.once("connect", () => { socket.destroy(); resolve(true); });
  }), { timeout: 10_000 }).toBe(true);
  expect(server.exitCode).toBeNull();
  const source = "ssh://" + userInfo().username + "@127.0.0.1:" + port + "/org/web.git";
  const cli = (...args) => host.command("host", ...args, "--profile", host.profile);
  step("ssh-select");
  await cli("clone-key", "set", join(dir, "client"));
  step("ssh-grant");
  await cli("preparation", "allow", first.controllerId, "--source", source, "--grant", "read,create-workspace");
  const clone = () => first.operate("repository.prepare", { kind: "host", hostId: host.id }, { source });
  step("ssh-session");
  expect((await first.read("workspace.list")).ok).toBe(true);
  step("ssh-unknown");
  const unknown = await clone();
  if (unknown.error?.code !== "repository-ssh-host-unknown") await diagnoseClient(host, dir, port, trace);
  expect(unknown).toMatchObject({ ok: false, error: { code: "repository-ssh-host-unknown" } });
  step("ssh-clone");
  writeFileSync(file("known_hosts"), "[127.0.0.1]:" + port + " " + readFileSync(file("server.pub"), "utf8"), { flag: "wx", mode: 0o600 });
  const reply = await clone();
  if (!reply.ok) await diagnoseClient(host, dir, port, trace);
  expect(reply).toMatchObject({ ok: true, result: { origin: "cloned" } });
  expect(readFileSync(join(folder, reply.result.repositoryId, "shared.txt"), "utf8")).toBe("base\n");
  step("ssh-clear");
  await cli("clone-key", "clear");
  mark("ssh");
}
