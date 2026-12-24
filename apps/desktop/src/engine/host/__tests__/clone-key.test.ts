import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { holdLoopbackSshd, loopbackSshdAvailability, startLoopbackSshd } from "../../../../electron/remote-hosts/__tests__/loopback-sshd";
import { operation } from "../../transport/__tests__/remote-host-fixtures";
import { HostAdminChannel } from "../admin-channel";
import { runHostCli } from "../cli";
import { cloneSshEnvironment } from "../clone-key";
import { generateDeviceKey } from "../device-keys";
import { HostDirectoryStore } from "../directory-store";
import { git, peopleOnOneHost } from "./people-fixtures";
import { itDirectHost } from "./profile-fixtures";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function world(personal: boolean) {
  const w = await peopleOnOneHost(["owner"], clean => cleanups.push(clean), personal);
  const { root, runtimeDir } = w.running.profile.layout;
  const channel = new HostAdminChannel({ profileRoot: root, runtimeDir, admin: w.services.admin, status: () => ({}) as never });
  await channel.start();
  cleanups.push(() => channel.stop());
  const cli = async (...args: string[]) => {
    const messages: string[] = [];
    const code = await runHostCli(["clone-key", ...args, "--profile", root], {
      io: { out: line => messages.push(line), err: line => messages.push(line) },
    });
    return { code, text: messages.join("\n") };
  };
  return { ...w, cli, root };
}

it("gives Windows OpenSSH ProgramData without replacing the clone's isolated Git home", () => {
  const { platform } = process;
  vi.stubEnv("SystemRoot", "C:\\Windows");
  vi.stubEnv("ProgramData", "D:\\System Data");
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const env = cloneSshEnvironment("C:\\Keys\\client");
    expect(env).toMatchObject({ ProgramData: "D:\\System Data", GIT_CONFIG_GLOBAL: "NUL" });
    expect(env.GIT_SSH_COMMAND).toContain("C:/Windows/System32/OpenSSH/ssh.exe");
    expect(env.GIT_SSH_COMMAND).toContain("StrictHostKeyChecking=yes");
    expect(env).not.toHaveProperty("USERPROFILE");
    expect(env).not.toHaveProperty("HOME");
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(cloneSshEnvironment("/keys/client")).not.toHaveProperty("ProgramData");
  } finally { Object.defineProperty(process, "platform", { value: platform }); }
});

itDirectHost("keeps the key off organization machines and outside the operation registry", async () => {
  const w = await world(false);
  const file = join(w.parent, "name");
  writeFileSync(file, "unused", { mode: 0o600 });
  expect(await w.cli("set", file)).toMatchObject({ code: 1, text: expect.stringMatching(/personal/) });
  expect(w.db.prepare("SELECT * FROM host_clone_key").all()).toEqual([]);
  expect(() => w.services.controllers.allowPreparation(w.principals.owner.controllerId,
    { sources: ["git@git.example:org/web"], capabilities: ["read", "create-workspace"] })).toThrow(/personal/);
  expect(await w.operate("owner", "clone-key.set", null, { file })).toMatchObject({ ok: false });
}, 30_000);

itDirectHost("keeps only the owner-selected path and forgets it on release", async () => {
  const w = await world(true);
  const file = join(w.parent, "my key"), link = join(w.parent, "link");
  writeFileSync(file, "fixture text", { mode: 0o600 });
  symlinkSync(file, link);
  expect((await w.cli("set", link)).code).toBe(1);
  expect((await w.cli("set", file)).code).toBe(0);
  expect(w.db.prepare("SELECT file FROM host_clone_key").pluck().get()).toBe(file);
  const show = await w.cli("show");
  expect(show.code).toBe(0);
  expect(show.text).not.toContain(file);
  expect(show.text).not.toContain("fixture text");
  new HostDirectoryStore(w.db).release(Date.now());
  expect(w.db.prepare("SELECT * FROM host_clone_key").all()).toEqual([]);
  expect(readFileSync(file, "utf8")).toBe("fixture text");
}, 30_000);

itDirectHost("reuses an approved checkout across forge spellings without crossing a private SSH account or port", async () => {
  const w = await world(true);
  const principal = w.principals.owner;
  const folder = join(w.parent, "clones");
  mkdirSync(folder, { mode: 0o700 });
  w.services.repositories.preparations.setFolder(folder);
  const prepare = (source: string, extra = {}) => {
    const sent = operation(principal, "repository.prepare", { kind: "host", hostId: w.hostId }, { source, ...extra });
    return w.services.adapter.operate(principal, sent.request, sent.params);
  };
  const allow = (source: string) => w.services.controllers.allowPreparation(principal.controllerId,
    { sources: [source], capabilities: ["read", "create-workspace"] });
  const web = "https://github.com/me/notes";
  const ssh = "git@github.com:me/notes";
  const custom = "ssh://owner@git.example:2222/org/notes.git";
  for (const [origin, source] of [
    [web + ".git", ssh + ".git"], [web, ssh + ".git"], [ssh, web + ".git"],
    [ssh + ".git", ssh], [ssh, "ssh://git@github.com:22/me/notes.git"],
    [custom, custom], ["owner@git.example:org/notes", "owner@git.example:org/notes"],
  ] as const) {
    git(w.repo, "remote", "set-url", "origin", origin);
    allow(source);
    expect(await prepare(source), source).toMatchObject({ ok: true, result: { origin: "existing", repositoryId: "web" } });
  }
  git(w.repo, "remote", "set-url", "origin", custom);
  for (const other of [custom.replace("2222", "2223"), custom.replace("owner@", "guest@")]) {
    allow(other);
    expect(await prepare(other, { repositoryId: "web" })).toMatchObject({ ok: false, error: { code: "repository-not-available" } });
  }
  git(w.repo, "remote", "set-url", "origin", web);
  allow(web);
  expect(await prepare(ssh)).toMatchObject({ ok: false, error: { code: "repository-source-not-allowed" } });
  allow(ssh);
  expect(await prepare(ssh, { cloneAgain: true })).toMatchObject({ ok: false, error: { code: "repository-ssh-key-missing" } });
  expect(readdirSync(folder)).toEqual([]);
}, 30_000);

it.skipIf(!loopbackSshdAvailability().available)("clones through the selected agent identity only after the owner trusts the loopback server", async () => {
  const w = await world(true);
  cleanups.push(await holdLoopbackSshd());
  const ssh = join(w.parent, "ssh"), folder = join(w.parent, "clones");
  mkdirSync(ssh, { mode: 0o700 });
  mkdirSync(folder, { mode: 0o700 });
  const server = await startLoopbackSshd(ssh, w.root, { keyLine: ({ marker, publicKey }) =>
    `restrict,command="/usr/bin/env ${marker} /usr/bin/git-upload-pack '${join(w.parent, "origin.git")}'" ${publicKey.algorithm} ${publicKey.key}` });
  cleanups.push(() => server.stop());
  const home = join(ssh, "home");
  vi.stubEnv("HOME", home);
  vi.stubEnv("SSH_AUTH_SOCK", server.agentSocket);
  const known = join(home, ".ssh", "known_hosts");
  mkdirSync(join(home, ".ssh"), { mode: 0o700 });
  const source = "ssh://" + server.user + "@127.0.0.1:" + server.port + "/org/web.git";
  const principal = w.principals.owner;
  w.services.repositories.preparations.setFolder(folder);
  w.services.controllers.allowPreparation(principal.controllerId, { sources: [source], capabilities: ["read", "create-workspace"] });
  const prepare = () => {
    const sent = operation(principal, "repository.prepare", { kind: "host", hostId: w.hostId }, { source, cloneAgain: true });
    return w.services.adapter.operate(principal, sent.request, sent.params);
  };
  const refused = (code: string) => ({ ok: false, error: { code } });
  expect(await prepare()).toMatchObject(refused("repository-ssh-key-missing"));
  expect((await w.cli("set", server.identityFile)).code).toBe(0);
  expect(await prepare()).toMatchObject(refused("repository-ssh-host-unknown"));
  expect(existsSync(known)).toBe(false);
  writeFileSync(known, "[127.0.0.1]:" + server.port + " " + server.hostKey.algorithm + " " + server.hostKey.key + "\n");
  expect((await w.cli("set", server.strangerIdentityFile)).code).toBe(0);
  expect(await prepare()).toMatchObject(refused("repository-credentials-required"));
  const key = join(ssh, "owner's private key");
  renameSync(server.identityFile.slice(0, -4), key);
  const prompt = join(ssh, "prompt");
  writeFileSync(prompt, '#!/bin/sh\nprintf "%s\\n" "$FIXTURE"\n', { mode: 0o700 });
  const encrypted = spawnSync("/usr/bin/ssh-keygen", ["-p", "-P", "", "-f", key], {
    stdio: "ignore", timeout: 10_000, env: { HOME: home, FIXTURE: randomUUID(), SSH_ASKPASS: prompt, SSH_ASKPASS_REQUIRE: "force", DISPLAY: ":0" },
  });
  expect(encrypted.status).toBe(0);
  expect((await w.cli("set", key)).code).toBe(0);
  vi.stubEnv("SSH_AUTH_SOCK", undefined);
  expect(await prepare()).toMatchObject(refused("repository-credentials-required"));
  expect(readdirSync(folder)).toEqual([]);
  vi.stubEnv("SSH_AUTH_SOCK", server.agentSocket);
  const { controllers } = w.services;
  const deviceKey = generateDeviceKey().signer.publicKey;
  const owner = w.plane.facts.members[0]!;
  w.plane.publish({ members: [{ ...owner, devices: [...owner.devices, deviceKey] }] });
  await w.heard();
  const laptop = controllers.register({ deviceKey, displayName: "Laptop", repositories: { web: ["read", "edit"] } });
  for (const id of [principal.controllerId, laptop.controllerId])
    controllers.personalProjects(id, { preview: controllers.personalProjects(id).preview, capabilities: ["read", "edit"] });
  const reply = await prepare();
  expect(reply, !reply.ok ? reply.error?.code ?? reply.reason : "").toMatchObject({ ok: true, result: { origin: "cloned" } });
  const { repositoryId } = (reply as { result: { repositoryId: string } }).result;
  expect(readFileSync(join(folder, repositoryId, "README.md"), "utf8")).toBe("shared\n");
  expect(controllers.personalProjects(laptop.controllerId).covered).toContain(repositoryId);
  expect(controllers.grant(laptop.controllerId)?.repositories[repositoryId]).toEqual(["read", "edit"]);
  expect(controllers.grant(principal.controllerId)?.repositories[repositoryId]).toEqual(["read", "create-workspace"]);
  const restore = await server.changeHostKey();
  expect(await prepare()).toMatchObject(refused("repository-ssh-host-unknown"));
  await restore();
  expect((await w.cli("clear")).code).toBe(0);
  expect(await prepare()).toMatchObject(refused("repository-ssh-key-missing"));
}, 60_000);
