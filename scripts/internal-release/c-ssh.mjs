import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { createPrivateWindowsProfile } from "../../apps/desktop/src/engine/host/windows-profile";

const windows = process.platform === "win32";
const bin = windows && join(process.env.SystemRoot, "System32", "OpenSSH");
const sshd = windows ? join(bin, "sshd.exe") : "/usr/sbin/sshd";
const keygen = windows ? join(bin, "ssh-keygen.exe") : "/usr/bin/ssh-keygen";

async function portNumber() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

export async function cloneOverSsh({ host, first, mark, step, cleanup }, bare, folder) {
  if (!existsSync(sshd)) return mark("ssh", "not available");
  step("ssh-keygen");
  const dir = join(host.folder, ".ssh");
  if (windows) createPrivateWindowsProfile(dir);
  else mkdirSync(dir, { mode: 0o700 });
  const file = name => join(dir, name).replaceAll("\\", "/");
  for (const name of ["server", "client"]) execFileSync(keygen, ["-q", "-t", "ed25519", "-N", "", "-C", "fixture", "-f", file(name)],
    { env: host.env, timeout: 10_000, windowsHide: true, stdio: "ignore" });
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
  const cli = (...args) => host.cli("host", ...args, "--profile", host.profile);
  step("ssh-select");
  cli("clone-key", "set", file("client"));
  step("ssh-grant");
  cli("preparation", "allow", first.controllerId, "--source", source, "--grant", "read,create-workspace");
  const clone = () => first.operate("repository.prepare", { kind: "host", hostId: host.id }, { source });
  step("ssh-unknown");
  expect(await clone()).toMatchObject({ ok: false, error: { code: "repository-ssh-host-unknown" } });
  step("ssh-clone");
  writeFileSync(file("known_hosts"), "[127.0.0.1]:" + port + " " + readFileSync(file("server.pub"), "utf8"), { flag: "wx", mode: 0o600 });
  const reply = await clone();
  expect(reply).toMatchObject({ ok: true, result: { origin: "cloned" } });
  expect(readFileSync(join(folder, reply.result.repositoryId, "shared.txt"), "utf8")).toBe("base\n");
  step("ssh-clear");
  cli("clone-key", "clear");
  mark("ssh");
}
