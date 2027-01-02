import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import { encodeRemoteFrame, RemoteFrameDecoder } from "../../transport/remote-host";
import { setHostGitEnvironment } from "../../git/host-git-environment";
import type { HostAdmin } from "../admin";
import { callHostAdmin, watchDeviceConsent, HostAdminChannel, HostAdminChannelError, hostAdminPaths, HostNotRunningError, type HostStatus } from "../admin-channel";
import { HOST_CLI_EXIT, parseHostArgs, runDeviceCli, runHostCli } from "../cli";
import type { ListedController } from "../controllers";
import { HostDirectoryStore } from "../directory-store";
import { HostControllers } from "../controllers";
import { ensureHostIdentity, HostIdentityAmbiguousError, HostIdentityMismatchError, latestHostSchemaVersion, readHostIdentity } from "../host-db";
import { hostProfileEnv, hostProfileLayout } from "../profile";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { markHostFixtureProfile } from "../device-key-store";
import { Client, FULL } from "../../transport/__tests__/remote-host-fixtures";
import { cleanUpHostProcesses, connectController, createRequest, markFixtureProfile, provisioned, remoteRequest } from "./host-process-fixtures";
import { openSqlite } from "../../db/sqlite";
import { hostStateDbFile } from "../profile";
import { createHmac, randomUUID } from "node:crypto";
import { downgradeHostDbToVersion4 } from "./host-db-fixtures";
import {
  remoteComparisonCode, signRemotePairConfirm, signRemotePairRequest, verifyRemotePairOffer, verifyRemotePairVerdict,
  type RemoteChallenge, type RemoteIntroduction,
} from "@zeros/protocol/remote-pairing";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto } from "../device-keys";
import { readHostDeviceKey } from "../device-key-store";

// POSIX paths, /dev/null, FIFOs and profiles without a private Windows access
// list: Windows covers the admin channel in host-admin-windows.test.ts.
const posixOnly = describe.skipIf(process.platform === "win32");

const ENV_NAMES = [...Object.keys(hostProfileEnv(hostProfileLayout("/x"))), "HOME", "XDG_CONFIG_HOME", "ZEROS_STATE_ROOT", "ZEROS_LOG_DIR", "ZEROS_HOST_DEVICE_ADMISSION"];
const savedEnv = Object.fromEntries(ENV_NAMES.map(name => [name, process.env[name]]));
const dirs: string[] = [];
const running: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of running.splice(0)) await stop();
  await cleanUpHostProcesses();
  setHostGitEnvironment(null);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempProfile(): string {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zh-cli-")));
  dirs.push(t);
  return path.join(t, "p");
}

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
    cwd, env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/** Approves a repository and admits one controller with the profile closed, as an administrator would before serving. */
function provision(profile: string) {
  const repo = path.join(path.dirname(profile), "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "x");
  const opened = openHostProfile({ root: profile });
  try {
    const identity = ensureHostIdentity(opened.hostDb);
    markHostFixtureProfile(opened.layout.stateRoot);
    const repositories = new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots });
    repositories.approve("web", repo);
    const controllers = new HostControllers(opened.hostDb, identity, { repositoryActive: id => repositories.isActive(id) });
    return { identity, issued: controllers.issue({ repositories: { web: FULL } }) };
  } finally {
    opened.release();
  }
}

/** Runs `zeros host start` in this process until the returned stop is called. */
async function startHost(profile: string) {
  const out: string[] = [];
  const err: string[] = [];
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => (stop = resolve));
  let ready!: (status: HostStatus) => void;
  const readyAt = new Promise<HostStatus>(resolve => (ready = resolve));
  const exit = runHostCli(["start", "--profile", profile], {
    io: { out: line => out.push(line), err: line => err.push(line) },
    untilStopped: () => stopped,
    onReady: ready,
  });
  const status = await Promise.race([readyAt, exit.then(code => {
    throw new Error(`host start exited ${code}: ${err.join("\n")}`);
  })]);
  const end = async () => {
    stop();
    return exit;
  };
  running.push(end);
  return { status, end, out, err };
}

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runHostCli(args, { io: { out: line => out.push(line), err: line => err.push(line) } });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function hello(identity: { hostId: string; profileId: string }, controllerId: string, credential: string) {
  return { type: "hello", hello: { protocol: "zeros.remote", versions: [1], hostId: identity.hostId, profileId: identity.profileId }, controllerId, credential };
}

/** Sends raw frames on the admin socket and collects what comes back until it closes. */
async function adminExchange(socketPath: string, frames: unknown[]): Promise<{ results: unknown[]; closed: boolean }> {
  const socket = net.createConnection(socketPath);
  const decoder = new RemoteFrameDecoder();
  const results: unknown[] = [];
  socket.on("data", chunk => results.push(...decoder.push(chunk)));
  socket.on("error", () => undefined);
  await new Promise<void>(resolve => socket.once("connect", () => resolve()));
  for (const frame of frames) socket.write(encodeRemoteFrame(frame));
  const closed = await new Promise<boolean>(resolve => {
    socket.once("close", () => resolve(true));
    setTimeout(() => resolve(false), 300);
  });
  socket.destroy();
  return { results, closed };
}

posixOnly("zeros host arguments", () => {
  it("accepts only its own grammar", () => {
    expect(parseHostArgs(["start", "--profile", "/tmp/p"])).toEqual({ kind: "start", profile: "/tmp/p" });
    expect(parseHostArgs(["status", "--profile", "/tmp/p", "--json"])).toEqual({ kind: "status", profile: "/tmp/p", json: true });
    expect(parseHostArgs(["grants", "list", "--profile", "/tmp/p"])).toEqual({ kind: "grants-list", profile: "/tmp/p", json: false });
    const id = "0b9a7c3e-1d2f-4a5b-8c6d-7e8f9a0b1c2d";
    expect(parseHostArgs(["grants", "revoke", id, "--profile", "/tmp/p"])).toEqual({ kind: "grants-revoke", profile: "/tmp/p", controllerId: id });
    expect(parseHostArgs([])).toEqual({ kind: "help" });
    for (const bad of [
      ["start"], ["start", "--profile"], ["start", "--profile", "/a", "--profile", "/b"], ["start", "--port", "1", "--profile", "/a"],
      ["serve", "--profile", "/a"], ["grants", "revoke", "not-a-uuid", "--profile", "/a"], ["grants", "issue", "--profile", "/a"],
      ["start", "extra", "--profile", "/a"], ["grants", "revoke", id.toUpperCase(), "--profile", "/a"],
    ]) expect(() => parseHostArgs(bad), bad.join(" ")).toThrow();
  });

  it("reports usage, a missing profile and a stopped host with distinct exit codes", async () => {
    expect((await cli("bogus")).code).toBe(HOST_CLI_EXIT.usage);
    const profile = tempProfile();
    const stopped = await cli("status", "--profile", profile);
    expect(stopped.code).toBe(HOST_CLI_EXIT.notRunning);
    expect((await cli("grants", "list", "--profile", profile)).code).toBe(HOST_CLI_EXIT.failed);
    // Asking never creates a profile.
    expect(fs.existsSync(profile)).toBe(false);
  });

  it("means the one computer here when a command that only reads names no folder", async () => {
    const profile = tempProfile(), lines: string[] = [], io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    provision(profile);
    const run = async (here: string | null, ...args: string[]) => { lines.length = 0; return { code: await runHostCli(args, { io, here: () => here }), said: lines.join("\n") }; };
    for (const args of [["status"], ["status", "--json"], ["devices"], ["devices", "--json"]]) {
      const named = await run(null, ...args, "--profile", profile);
      expect(named.said).not.toMatch(/Usage/);
      expect(await run(profile, ...args)).toEqual(named);
      expect(await run("/elsewhere", ...args, "--profile", profile)).toEqual(named);
      expect(await run(null, ...args)).toEqual({ code: HOST_CLI_EXIT.usage, said: expect.stringContaining("--profile <dir>") });
    }
    for (const args of [["stop"], ["grants", "list"], ["devices", "projects", "2b7e1f0c-6a4d-4c51-9a0e-3f8d2b6c1e7a"], ["repositories", "list"]])
      expect((await run(profile, ...args)).code).toBe(HOST_CLI_EXIT.usage);
  });

  it("refuses to serve a direct host on Windows before it touches the profile", async () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const profile = tempProfile();
      const started = await cli("start", "--profile", profile);
      expect(started).toEqual({ code: HOST_CLI_EXIT.failed, out: "", err: "Direct SSH hosting requires macOS or Linux." });
      expect(fs.existsSync(profile)).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });
});

posixOnly("zeros host start and the admin channel", () => {
  it("keeps the same host and profile ids across restarts, with a new boot id each run", async () => {
    const profile = markFixtureProfile(tempProfile());
    const first = await startHost(profile);
    await first.end();
    const second = await startHost(profile);
    expect(second.status.hostId).toBe(first.status.hostId);
    expect(second.status.profileId).toBe(first.status.profileId);
    expect(second.status.bootId).not.toBe(first.status.bootId);
    const reported = await callHostAdmin(profile, { op: "status" });
    expect(reported).toMatchObject({ ok: true, status: { hostId: first.status.hostId, pid: process.pid, services: { localTransport: false, mcpGateway: false } } });
    await second.end();
  });

  it("listens in an owner-only folder, refuses a wrong or earlier run's token, and leaves nothing behind when it stops", async () => {
    const profile = markFixtureProfile(tempProfile());
    const host = await startHost(profile);
    const paths = hostAdminPaths(hostProfileLayout(profile).runtimeDir);
    expect(fs.statSync(paths.dir).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(paths.socketPath).mode & 0o777).toBe(0o600);
    const tokenFd = fs.openSync(paths.tokenFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let token: string;
    try {
      expect(fs.fstatSync(tokenFd).mode & 0o777).toBe(0o600);
      token = fs.readFileSync(tokenFd, "utf8");
    } finally {
      fs.closeSync(tokenFd);
    }

    const good = await adminExchange(paths.socketPath, [{ type: "admin", id: "a", token, profileRoot: profile, op: "grants.list" }]);
    expect(good.results).toEqual([{ type: "result", id: "a", result: { ok: true, grants: [] } }]);
    const wrong = await adminExchange(paths.socketPath, [{ type: "admin", id: "a", token: "0".repeat(64), profileRoot: profile, op: "status" }]);
    expect(wrong).toEqual({ results: [], closed: true });
    const unknown = await adminExchange(paths.socketPath, [{ type: "admin", id: "a", token, profileRoot: profile, op: "grants.issue" }]);
    expect(unknown).toEqual({ results: [], closed: true });
    const controllerFrame = await adminExchange(paths.socketPath, [{ type: "hello", hello: {}, controllerId: "x", credential: "y" }]);
    expect(controllerFrame).toEqual({ results: [], closed: true });

    await host.end();
    expect(fs.existsSync(paths.socketPath)).toBe(false);
    expect(fs.existsSync(paths.tokenFile)).toBe(false);
    await expect(callHostAdmin(profile, { op: "status" })).rejects.toBeInstanceOf(HostNotRunningError);

    await startHost(profile);
    const stale = await adminExchange(paths.socketPath, [{ type: "admin", id: "a", token, profileRoot: profile, op: "status" }]);
    expect(stale).toEqual({ results: [], closed: true });
  });

  it("prints why a create failed on the host's error output once, and never tells the controller", async () => {
    const profile = tempProfile();
    const { identity } = provision(profile);
    // A repository with no commits: the engine refuses to create a workspace in it.
    const empty = path.join(path.dirname(profile), "empty");
    fs.mkdirSync(empty);
    git(empty, "init", "-q", "-b", "main");
    const opened = openHostProfile({ root: profile });
    let issued: { controllerId: string; secret: string };
    try {
      const repositories = new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots });
      repositories.approve("empty", empty);
      issued = new HostControllers(opened.hostDb, identity, { repositoryActive: id => repositories.isActive(id) })
        .issue({ repositories: { empty: FULL } });
    } finally {
      opened.release();
    }
    const host = await startHost(profile);
    const { client, principal } = await connectController(host.status.controllerSocket!, identity, issued);
    const operationId = randomUUID();
    const create = remoteRequest(principal, "workspace.create", { kind: "repository", hostId: principal.hostId, repositoryId: "empty" }, {}, operationId);
    const first = await client.call("operate", create, 10_000);
    expect(first).toMatchObject({ ok: false, reason: "failed" });
    // The replayed receipt and the status read say the same, and nothing more.
    expect(await client.call("operate", create, 10_000)).toMatchObject({ ok: false, reason: "failed" });
    await client.call("status", create, 10_000);
    const told = JSON.stringify(client.frames);
    expect(told).toContain("host-operation-failed");
    expect(told).not.toMatch(/VALIDATION_FAILED|host-diagnostic|engine-create|empty\/|commits/i);

    const diagnostics = host.err.filter(line => line.includes("host-diagnostic")).map(line => JSON.parse(line));
    expect(diagnostics).toEqual([{
      type: "host-diagnostic", operationId, operation: "workspace.create", stage: "engine-create", category: "VALIDATION_FAILED", outcome: "failed",
    }]);
    expect(host.err.join("\n")).not.toContain(empty);
    await client.close();
    await host.end();
  });

  it("revokes a connected controller through the running host: its session closes and its credential stops admitting", async () => {
    const profile = tempProfile();
    const { identity, issued } = provision(profile);
    const host = await startHost(profile);
    const socket = host.status.controllerSocket!;
    const client = await Client.connect(socket);
    client.send(hello(identity, issued.controllerId, issued.secret));
    await client.waitFor(frame => frame.type === "welcome");

    const revoked = await cli("grants", "revoke", issued.controllerId, "--profile", profile);
    expect(revoked).toMatchObject({ code: HOST_CLI_EXIT.ok });
    await client.done;
    const retry = await Client.connect(socket);
    retry.send(hello(identity, issued.controllerId, issued.secret));
    await retry.done;
    expect(retry.frames.find(frame => frame.type === "welcome")).toBeUndefined();

    const listed = await cli("grants", "list", "--profile", profile, "--json");
    const grants = (JSON.parse(listed.out) as { grants: RemoteGrant[] }).grants;
    expect(grants).toEqual([expect.objectContaining({ controllerId: issued.controllerId, epoch: 2, revokedAt: expect.any(Number) })]);
    expect(listed.out).not.toContain(issued.secret);
    expect((await cli("grants", "revoke", "0b9a7c3e-1d2f-4a5b-8c6d-7e8f9a0b1c2d", "--profile", profile)).code).toBe(HOST_CLI_EXIT.failed);
    await host.end();
  });

  it("revokes with no host running, under the profile's lock, and the next start refuses the controller", async () => {
    const profile = tempProfile();
    const { identity, issued } = provision(profile);
    expect((await cli("grants", "revoke", issued.controllerId, "--profile", profile)).code).toBe(HOST_CLI_EXIT.ok);
    const host = await startHost(profile);
    expect(host.status.hostId).toBe(identity.hostId);
    const client = await Client.connect(host.status.controllerSocket!);
    client.send(hello(identity, issued.controllerId, issued.secret));
    await client.done;
    expect(client.frames.find(frame => frame.type === "welcome")).toBeUndefined();
    expect(host.status.controllers).toEqual({ active: 0, expired: 0, revoked: 1 });
  });
});

posixOnly("zeros host administers only the profile it names", () => {
  async function grantsOf(profile: string): Promise<RemoteGrant[]> {
    const listed = await callHostAdmin(profile, { op: "grants.list" });
    if (!listed.ok || !("grants" in listed)) throw new Error("no grants");
    return listed.grants;
  }

  it("refuses a profile whose runtime folder links to another profile's, before touching its sockets", async () => {
    const b = tempProfile();
    const { issued } = provision(b);
    await startHost(b);
    const a = tempProfile();
    fs.mkdirSync(a);
    fs.symlinkSync(hostProfileLayout(b).runtimeDir, hostProfileLayout(a).runtimeDir);

    const status = await cli("status", "--profile", a);
    expect(status.code).toBe(HOST_CLI_EXIT.failed);
    expect(status.err).toMatch(/is a link/);
    expect(status.out).toBe("");
    const revoke = await cli("grants", "revoke", issued.controllerId, "--profile", a);
    expect(revoke.code).toBe(HOST_CLI_EXIT.failed);
    expect((await cli("grants", "list", "--profile", a)).code).toBe(HOST_CLI_EXIT.failed);
    await expect(callHostAdmin(a, { op: "status" })).rejects.toThrow(/is a link/);
    expect((await grantsOf(b))[0]?.revokedAt).toBeUndefined();
  });

  it("refuses an admin socket or token that is another profile's under a second name", async () => {
    const b = tempProfile();
    const { issued } = provision(b);
    await startHost(b);
    const a = tempProfile();
    const aPaths = hostAdminPaths(hostProfileLayout(a).runtimeDir);
    const bPaths = hostAdminPaths(hostProfileLayout(b).runtimeDir);
    fs.mkdirSync(aPaths.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(aPaths.dir, 0o700);
    fs.linkSync(bPaths.socketPath, aPaths.socketPath);
    fs.linkSync(bPaths.tokenFile, aPaths.tokenFile);
    await expect(callHostAdmin(a, { op: "status" })).rejects.toThrow(/admin token is not a private file/);
    fs.rmSync(aPaths.tokenFile);
    fs.copyFileSync(bPaths.tokenFile, aPaths.tokenFile);
    fs.chmodSync(aPaths.tokenFile, 0o600);
    await expect(callHostAdmin(a, { op: "status" })).rejects.toThrow(/admin socket is not a private socket/);
    expect((await cli("grants", "revoke", issued.controllerId, "--profile", a)).code).toBe(HOST_CLI_EXIT.failed);
    // While the second name exists B's own socket has two names too, so even B's administrator is refused.
    await expect(callHostAdmin(b, { op: "status" })).rejects.toThrow(/admin socket is not a private socket/);
    fs.rmSync(aPaths.socketPath);
    expect((await grantsOf(b))[0]?.revokedAt).toBeUndefined();
  });

  it("refuses a FIFO in place of the admin token without blocking", async () => {
    const b = tempProfile();
    provision(b);
    await startHost(b);
    const paths = hostAdminPaths(hostProfileLayout(b).runtimeDir);
    fs.rmSync(paths.tokenFile);
    execFileSync("mkfifo", ["-m", "600", paths.tokenFile]);
    await expect(callHostAdmin(b, { op: "status" })).rejects.toThrow(/admin token is not a private file/);
  });

  it("answers no request that names another profile, even with this run's token", async () => {
    const b = tempProfile();
    const { issued } = provision(b);
    await startHost(b);
    const a = tempProfile();
    const paths = hostAdminPaths(hostProfileLayout(b).runtimeDir);
    const token = fs.readFileSync(paths.tokenFile, "utf8");
    for (const profileRoot of [a, `${b}/`, path.dirname(b)]) {
      const refused = await adminExchange(paths.socketPath, [{ type: "admin", id: "a", token, profileRoot, op: "grants.revoke", controllerId: issued.controllerId }]);
      expect(refused).toEqual({ results: [], closed: true });
    }
    const missing = await adminExchange(paths.socketPath, [{ type: "admin", id: "a", token, op: "status" }]);
    expect(missing).toEqual({ results: [], closed: true });
    expect((await grantsOf(b))[0]?.revokedAt).toBeUndefined();
    const own = await adminExchange(paths.socketPath, [{ type: "admin", id: "a", token, profileRoot: b, op: "grants.list" }]);
    expect(own.results).toEqual([{ type: "result", id: "a", result: { ok: true, grants: [expect.objectContaining({ controllerId: issued.controllerId })] } }]);
  });
});

posixOnly("workspace commands on the admin channel", () => {
  it("answers a removal however long it takes, and finishes it before the channel stops", async () => {
    const profile = tempProfile();
    provision(profile);
    const layout = hostProfileLayout(profile);
    let finish!: () => void;
    const removing = new Promise<void>(resolve => (finish = resolve));
    const remove = vi.fn(async () => {
      await removing;
      return { state: "removed" as const, branchRemoved: false };
    });
    const admin = { workspaces: { list: () => [], retire: () => false, remove } } as unknown as HostAdmin;
    const channel = new HostAdminChannel({ profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin, status: () => ({}) as HostStatus });
    await channel.start();
    const workspaceId = randomUUID();
    expect(await callHostAdmin(layout.root, { op: "workspaces.retire", workspaceId, generation: 1 })).toEqual({ ok: true, retired: false });
    const answered = callHostAdmin(layout.root, { op: "workspaces.remove", workspaceId, generation: 1, deleteBranch: false, discardChanges: true });
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(workspaceId, 1, { deleteBranch: false, discardChanges: true }));
    const { socketPath, tokenFile } = hostAdminPaths(layout.runtimeDir);
    const stopping = channel.stop();
    // The listener is closed, and the channel is still there while the removal runs.
    await vi.waitFor(() => new Promise<void>((resolve, reject) => {
      const probe = net.createConnection(socketPath);
      probe.once("connect", () => { probe.destroy(); reject(new Error("still listening")); });
      probe.once("error", () => resolve());
    }));
    expect(fs.existsSync(tokenFile)).toBe(true);
    finish();
    await stopping;
    expect(fs.existsSync(tokenFile)).toBe(false);
    await expect(answered).rejects.toThrow();
  });

  it("closes a connection whose answer cannot be sent, and keeps answering others", async () => {
    const profile = tempProfile();
    provision(profile);
    const layout = hostProfileLayout(profile);
    const admin = { workspaces: { list: () => [{ unsendable: 1n }], retire: () => true, remove: vi.fn() } } as unknown as HostAdmin;
    const channel = new HostAdminChannel({ profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin, status: () => ({}) as HostStatus });
    await channel.start();
    try {
      await expect(callHostAdmin(layout.root, { op: "workspaces.list" })).rejects.toThrow(HostAdminChannelError);
      expect(await callHostAdmin(layout.root, { op: "workspaces.retire", workspaceId: randomUUID(), generation: 1 })).toEqual({ ok: true, retired: true });
    } finally { await channel.stop(); }
  });

  it("stops only the idle host boot the updater saw", async () => {
    const profile = tempProfile();
    provision(profile);
    const layout = hostProfileLayout(profile);
    const bootId = randomUUID();
    const requestStop = vi.fn();
    let idle = false, adding = false, left = true;
    const channel = new HostAdminChannel({
      profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin: {} as HostAdmin, requestStop,
      status: () => ({ bootId, profileRoot: layout.root }) as HostStatus, prepareUpdate: byItself => idle && !(byItself && adding), leftRunning: async () => left,
    });
    await channel.start();
    const stop = (id: string) => callHostAdmin(layout.root, { op: "stop-if-idle", bootId: id }, 5_000, { prove: true });
    try {
      expect(await stop(bootId)).toMatchObject({ ok: false });
      idle = true;
      expect(await stop(randomUUID())).toMatchObject({ ok: false });
      expect(requestStop).not.toHaveBeenCalled();
      // Only an update that nobody asked for waits for what agents left running, and for a device that is being added.
      for (adding of [false, true]) {
        expect(await callHostAdmin(layout.root, { op: "stop-if-idle", bootId, byItself: true }, 5_000, { prove: true })).toMatchObject({ ok: false });
        left = false;
      }
      expect(await stop(bootId)).toEqual({ ok: true, stopping: true });
      await vi.waitFor(() => expect(requestStop).toHaveBeenCalledTimes(1));
    } finally {
      await channel.stop();
    }
  });

  it("doesn't stop for an updater that gave up while the host still looked at what runs", async () => {
    const profile = tempProfile();
    provision(profile);
    const layout = hostProfileLayout(profile), bootId = randomUUID(), requestStop = vi.fn();
    let looked!: (left: boolean) => void;
    const prepareUpdate = vi.fn(() => true);
    const channel = new HostAdminChannel({
      profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin: {} as HostAdmin, requestStop, prepareUpdate,
      status: () => ({ bootId, profileRoot: layout.root }) as HostStatus, leftRunning: () => new Promise(resolve => { looked = resolve; }),
    });
    await channel.start();
    try {
      await expect(callHostAdmin(layout.root, { op: "stop-if-idle", bootId, byItself: true }, 200)).rejects.toThrow("did not answer");
      // It still answers others, and by then it knows that the updater has gone.
      expect(await callHostAdmin(layout.root, { op: "status" })).toMatchObject({ ok: true });
      looked(false);
      expect(await callHostAdmin(layout.root, { op: "status" })).toMatchObject({ ok: true });
      expect([prepareUpdate.mock.calls.length, requestStop.mock.calls.length]).toEqual([0, 0]);
    } finally { await channel.stop(); }
  });

  it("takes requests that prove the token, as on Windows, and refuses a reply without the proof", async () => {
    const profile = tempProfile();
    provision(profile);
    const layout = hostProfileLayout(profile);
    const status = { profileRoot: layout.root } as HostStatus;
    const channel = new HostAdminChannel({ profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin: {} as HostAdmin, status: () => status, idleMs: 300 });
    await channel.start();
    const paths = hostAdminPaths(layout.runtimeDir);
    const token = fs.readFileSync(paths.tokenFile, "utf8");
    try {
      expect(await callHostAdmin(layout.root, { op: "status" }, 5_000, { prove: true })).toEqual({ ok: true, status });
      // A proof made with another token, or a token sent next to a proof, closes the connection.
      const nonce = "a".repeat(32);
      for (const frame of [
        { type: "admin", id: "a", nonce, profileRoot: layout.root, op: "status", mac: "0".repeat(64) },
        { type: "admin", id: "a", token, nonce, profileRoot: layout.root, op: "status" },
      ]) expect(await adminExchange(paths.socketPath, [frame])).toEqual({ results: [], closed: true });
      // The MAC covers the frame in the order it was signed: the same keys in another order are refused.
      const signed = { type: "admin", id: "b", nonce, profileRoot: layout.root, op: "status" };
      const mac = createHmac("sha256", token).update("zeros.host-admin.v1/request\0" + JSON.stringify(signed)).digest("hex");
      expect((await adminExchange(paths.socketPath, [{ ...signed, mac }])).results).toHaveLength(1);
      const reordered = { op: "status", profileRoot: layout.root, nonce, id: "b", type: "admin", mac };
      expect(await adminExchange(paths.socketPath, [reordered])).toEqual({ results: [], closed: true });
      // A connection that sends nothing receives nothing and is closed when idle.
      const idle = net.createConnection(paths.socketPath);
      const received: Buffer[] = [];
      idle.on("data", chunk => received.push(chunk));
      await new Promise(resolve => idle.once("close", resolve));
      expect(received).toEqual([]);
    } finally { await channel.stop(); }

    // Something else listening under the channel's name cannot answer for the host.
    fs.writeFileSync(paths.tokenFile, token, { mode: 0o600 });
    const impostor = net.createServer(socket => socket.on("data", () =>
      socket.write(encodeRemoteFrame({ type: "result", id: "1", result: { ok: true, stopping: true }, proof: "0".repeat(64) }))));
    await new Promise<void>(resolve => impostor.listen(paths.socketPath, resolve));
    fs.chmodSync(paths.socketPath, 0o600);
    try {
      await expect(callHostAdmin(layout.root, { op: "stop" }, 5_000, { prove: true }))
        .rejects.toThrow("Something other than this profile's host answered.");
      // Without the proof the CLI has only the socket's owner and mode to go on, as before.
      expect(await callHostAdmin(layout.root, { op: "stop" })).toEqual({ ok: true, stopping: true });
    } finally {
      await new Promise(resolve => impostor.close(resolve));
      fs.rmSync(paths.tokenFile, { force: true });
    }
  });

  it("hands only the owner's local question to the attached app and treats a lost answer as no", async () => {
    const profile = tempProfile();
    provision(profile);
    const layout = hostProfileLayout(profile);
    const hostId = randomUUID(), profileId = randomUUID(), controllerId = randomUUID();
    const admin = { listControllers: () => [{ controllerId, hostId, profileId, epoch: 1, deviceName: "Studio Mac" }] } as unknown as HostAdmin;
    const channel = new HostAdminChannel({ profileRoot: profile, runtimeDir: layout.runtimeDir, admin, status: () => ({ hostId, profileId }) as HostStatus });
    await channel.start();
    const ask = () => callHostAdmin(profile, { op: "grants.ask", controllerId, consent: "untracked-files", epoch: 1 });
    const stop = new AbortController();
    try {
      expect(await ask()).toMatchObject({ decision: "terminal" });
      const received: string[] = [];
      let answer!: (choice: "allow" | "deny") => void;
      await watchDeviceConsent(profile, { hostId, profileId }, stop.signal, async question => {
        received.push(question.device);
        return new Promise(resolve => { answer = resolve; });
      });
      const first = ask();
      await vi.waitFor(() => expect(received).toEqual(["Studio Mac"]));
      expect(await ask()).toMatchObject({ decision: "deny" });
      answer("allow");
      expect(await first).toMatchObject({ decision: "allow" });
      const second = ask();
      await vi.waitFor(() => expect(received).toHaveLength(2));
      stop.abort();
      expect(await second).toMatchObject({ decision: "deny" });
    } finally { stop.abort(); await channel.stop(); }
  });

  it("refuses workspace and Relay pairing commands on a host that cannot answer them", async () => {
    const profile = tempProfile();
    provision(profile);
    const layout = hostProfileLayout(profile);
    const channel = new HostAdminChannel({ profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin: {} as HostAdmin, status: () => ({}) as HostStatus });
    await channel.start();
    try {
      for (const op of [{ op: "workspaces.list" }, { op: "workspaces.retire", workspaceId: randomUUID(), generation: 1 },
        { op: "relay.invite" }, { op: "relay.review" }, { op: "relay.refuse", invitationId: "A".repeat(22) }] as const)
        expect(await callHostAdmin(layout.root, op)).toEqual({ ok: false, reason: "not-available" });
    } finally { await channel.stop(); }
  });

  it("asks a Relay host for a pairing invitation unless the request names a re-entry one", async () => {
    const profile = tempProfile();
    provision(profile);
    const layout = hostProfileLayout(profile);
    const modes: string[] = [];
    const relay = { invite: async (mode: string) => { modes.push(mode); return { mode }; } } as unknown as NonNullable<HostAdmin["relay"]>;
    const channel = new HostAdminChannel({ profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin: { relay } as HostAdmin, status: () => ({}) as HostStatus });
    await channel.start();
    try {
      expect(await callHostAdmin(layout.root, { op: "relay.invite" })).toEqual({ ok: true, invitation: { mode: "pair" } });
      expect(await callHostAdmin(layout.root, { op: "relay.invite", mode: "reentry" })).toEqual({ ok: true, invitation: { mode: "reentry" } });
      await expect(callHostAdmin(layout.root, { op: "relay.invite", mode: "owner" } as unknown as { op: "relay.invite" })).rejects.toThrow();
      expect(modes).toEqual(["pair", "reentry"]);
    } finally { await channel.stop(); }
  });
});

posixOnly("zeros host start cleanup and status", () => {
  it("drains controllers and releases the profile even when closing the admin channel fails", async () => {
    const profile = tempProfile();
    const { identity, issued } = provision(profile);
    const close = HostAdminChannel.prototype.stop;
    vi.spyOn(HostAdminChannel.prototype, "stop").mockImplementationOnce(async function (this: HostAdminChannel) {
      await close.call(this);
      throw new Error("admin cleanup failed");
    });
    const host = await startHost(profile);
    const controllerSocket = host.status.controllerSocket!;
    const client = await Client.connect(controllerSocket);
    client.send(hello(identity, issued.controllerId, issued.secret));
    await client.waitFor(frame => frame.type === "welcome");

    expect(await host.end()).toBe(HOST_CLI_EXIT.failed);
    expect(host.err.join("\n")).toMatch(/admin cleanup failed/);
    await client.done;
    expect(fs.existsSync(controllerSocket)).toBe(false);
    // The profile was released: the next start owns it.
    const again = await startHost(profile);
    expect(again.status.hostId).toBe(identity.hostId);
  });

  it("counts an expired grant as expired, not active, and reports both listening sockets", async () => {
    const profile = tempProfile();
    provision(profile);
    const opened = openHostProfile({ root: profile });
    try {
      const identity = ensureHostIdentity(opened.hostDb);
      const repositories = new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots });
      const past = Date.now() - 2 * 60 * 60_000;
      const controllers = new HostControllers(opened.hostDb, identity, { repositoryActive: id => repositories.isActive(id), now: () => past });
      controllers.issue({ repositories: { web: FULL }, expiresAt: past + 60 * 60_000 });
    } finally {
      opened.release();
    }
    const host = await startHost(profile);
    expect(host.status.controllers).toEqual({ active: 1, expired: 1, revoked: 0 });
    const paths = hostAdminPaths(hostProfileLayout(profile).runtimeDir);
    expect(host.status.adminSocket).toBe(paths.socketPath);
    const shown = await cli("status", "--profile", profile);
    expect(shown.out).toContain("1 active, 1 expired, 0 revoked");
    expect(shown.out).toContain(`Listening only on ${host.status.controllerSocket} and ${paths.socketPath}`);
  });
});

/** Takes a served profile's host.db back to schema 3, as a host from before identities were recorded left it. */
function downgradeToVersion3(profile: string): void {
  const db = openSqlite(hostStateDbFile(hostProfileLayout(profile)));
  try {
    downgradeHostDbToVersion4(db);
    db.exec(`
      DROP TRIGGER host_identity_once; DROP TRIGGER host_identity_fixed; DROP TRIGGER host_identity_kept;
      DROP TABLE host_identity;
      DELETE FROM schema_migrations WHERE version = 4;
    `);
  } finally {
    db.close();
  }
}

posixOnly("host identity across the schema 4 upgrade", () => {
  it("keeps a populated schema 3 profile's ids, so its grants still authenticate and its receipts replay", async () => {
    const { profile, identity, issued } = provisioned();
    const first = await startHost(profile);
    const A = await connectController(first.status.controllerSocket!, identity, issued);
    const create = createRequest(A.principal, randomUUID());
    const created = await A.client.call("operate", create);
    expect(created).toMatchObject({ ok: true });
    await A.client.close();
    await first.end();
    downgradeToVersion3(profile);

    const second = await startHost(profile);
    expect({ hostId: second.status.hostId, profileId: second.status.profileId }).toEqual(identity);
    const again = await connectController(second.status.controllerSocket!, identity, issued);
    expect(await again.client.call("operate", create)).toEqual({ ...created, replayed: true });
    await again.client.close();
    await second.end();
    const db = openSqlite(hostStateDbFile(hostProfileLayout(profile)));
    try {
      expect(readHostIdentity(db)).toEqual(identity);
    } finally {
      db.close();
    }
  });

  it("refuses to start a schema 3 profile whose rows name more than one identity", async () => {
    const profile = tempProfile();
    const { identity } = provision(profile);
    const opened = openHostProfile({ root: profile });
    try {
      const repositories = new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots });
      const other = { hostId: randomUUID(), profileId: identity.profileId };
      new HostControllers(opened.hostDb, other, { repositoryActive: id => repositories.isActive(id) }).issue({ repositories: { web: FULL } });
    } finally {
      opened.release();
    }
    downgradeToVersion3(profile);
    const err: string[] = [];
    const code = await runHostCli(["start", "--profile", profile], {
      io: { out: () => undefined, err: line => err.push(line) }, untilStopped: () => Promise.resolve(),
    });
    expect(code).toBe(HOST_CLI_EXIT.failed);
    expect(err.join("\n")).toMatch(/more than one host or profile id/);
    const db = openSqlite(hostStateDbFile(hostProfileLayout(profile)));
    try {
      expect(() => ensureHostIdentity(db)).toThrow(HostIdentityAmbiguousError);
      expect(readHostIdentity(db)).toBeNull();
    } finally {
      db.close();
    }
  });
});

posixOnly("host identity", () => {
  it("is recorded once, never changes, and refuses a different seed", () => {
    const profile = tempProfile();
    const opened = openHostProfile({ root: profile });
    try {
      expect(readHostIdentity(opened.hostDb)).toBeNull();
      const seed = { hostId: "0b9a7c3e-1d2f-4a5b-8c6d-7e8f9a0b1c2d", profileId: "1b9a7c3e-1d2f-4a5b-8c6d-7e8f9a0b1c2d" };
      expect(ensureHostIdentity(opened.hostDb, seed)).toEqual(seed);
      expect(ensureHostIdentity(opened.hostDb)).toEqual(seed);
      expect(() => ensureHostIdentity(opened.hostDb, { hostId: "2b9a7c3e-1d2f-4a5b-8c6d-7e8f9a0b1c2d" })).toThrow(HostIdentityMismatchError);
      expect(() => ensureHostIdentity(opened.hostDb, { hostId: seed.hostId.toUpperCase() })).toThrow(HostIdentityMismatchError);
      expect(() => opened.hostDb.prepare("UPDATE host_identity SET host_id = ?").run(seed.profileId)).toThrow(/cannot change/);
      expect(() => opened.hostDb.prepare("DELETE FROM host_identity").run()).toThrow(/cannot be removed/);
      expect(readHostIdentity(opened.hostDb)).toEqual(seed);
    } finally {
      opened.release();
    }
  });
});

posixOnly("host controllers across the schema 5 rebuild", () => {
  it("keeps a populated schema 4 profile's credentials, epochs, revocation and receipts through real startup", async () => {
    const { profile, identity, issued } = provisioned();
    const opened = openHostProfile({ root: profile });
    let revokedId: string;
    try {
      const repositories = new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: opened.desktopRoots });
      const controllers = new HostControllers(opened.hostDb, identity, { repositoryActive: id => repositories.isActive(id) });
      const second = controllers.issue({ repositories: { web: FULL } });
      controllers.regrant(second.controllerId, { repositories: { web: ["read"] } });
      revokedId = controllers.revoke(second.controllerId)!.controllerId;
    } finally {
      opened.release();
    }
    const first = await startHost(profile);
    const A = await connectController(first.status.controllerSocket!, identity, issued);
    const create = createRequest(A.principal, randomUUID());
    const created = await A.client.call("operate", create);
    expect(created).toMatchObject({ ok: true });
    await A.client.close();
    await first.end();
    const db = openSqlite(hostStateDbFile(hostProfileLayout(profile)));
    try {
      downgradeHostDbToVersion4(db);
    } finally {
      db.close();
    }

    const second = await startHost(profile);
    expect(second.status.controllers).toEqual({ active: 1, expired: 0, revoked: 1 });
    const again = await connectController(second.status.controllerSocket!, identity, issued);
    expect(await again.client.call("operate", create)).toEqual({ ...created, replayed: true });
    await again.client.close();
    await second.end();
    const after = openSqlite(hostStateDbFile(hostProfileLayout(profile)));
    try {
      expect((after.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(latestHostSchemaVersion());
      expect(after.prepare("SELECT grant_epoch, revoked_at IS NOT NULL AS revoked FROM host_controllers WHERE controller_id = ?").get(revokedId))
        .toEqual({ grant_epoch: 3, revoked: 1 });
      // Fixture admission never needed a device key, so none was created.
      expect(readHostDeviceKey(after)).toBeNull();
    } finally {
      after.close();
    }
  });
});

posixOnly("zeros host pairing review and repositories", () => {
  async function review(profile: string, answers: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    /** Printed lines and prompts, in the order the owner saw them. */
    const seen: string[] = [];
    const code = await runHostCli(["pairing", "review", "--profile", profile], {
      io: { out: line => { out.push(line); seen.push(line); }, err: line => err.push(line) },
      prompt: async question => {
        asked.push(question);
        seen.push(question);
        return answers.shift() ?? "";
      },
    });
    return { code, out: out.join("\n"), err: err.join("\n"), asked, seen };
  }

  /** A controller asks to pair over the host's socket and confirms the offer, as the desktop would. */
  async function requestPairing(socketPath: string, key = generateDeviceKey().signer, versions = [2]) {
    const client = await Client.connect(socketPath);
    const intro: RemoteIntroduction = { type: "introduce", protocol: "zeros.remote", mode: "pair", versions, nonce: newRemoteNonce() };
    client.send(intro);
    const challenge = await client.waitFor(frame => frame.type === "challenge") as unknown as RemoteChallenge;
    const signed = signRemotePairRequest(nodeRemoteCrypto, key, intro, challenge, null, "Studio Mac");
    if (!signed.ok) throw new Error(signed.reason);
    client.send(signed.request);
    const offer = verifyRemotePairOffer(nodeRemoteCrypto, challenge.hostKey, signed.transcript, await client.waitFor(frame => frame.type === "pair-offer"));
    if (!offer.ok) throw new Error(offer.reason);
    client.send(signRemotePairConfirm(nodeRemoteCrypto, key, signed.transcript, offer.pairingId));
    const verdict = async () => verifyRemotePairVerdict(nodeRemoteCrypto, challenge.hostKey, signed.transcript, offer.pairingId,
      await client.waitFor(frame => frame.type === "pair-verdict"));
    return { client, code: remoteComparisonCode(nodeRemoteCrypto, signed.transcript, offer.pairingId), verdict };
  }

  async function confirmed(profile: string) {
    for (let i = 0; i < 100; i += 1) {
      const listed = await callHostAdmin(hostProfileLayout(profile).root, { op: "pairing.pending" });
      if (listed.ok && "pairings" in listed && listed.pairings[0]?.state === "confirmed") return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("The pairing was never confirmed.");
  }

  it("connects only a pending device after interactive review, then lists and disconnects that device", async () => {
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    const { profile } = provisioned();
    const host = await startHost(profile);
    const lines: string[] = [];
    const answers = ["read", "yes"];
    const prompt = vi.fn(async () => answers.shift() ?? "");
    const run = (...args: string[]) => runDeviceCli([...args, "--profile", profile], {
      prompt, io: { out: s => lines.push(s), err: s => lines.push(s) },
    });
    expect(await run("connect", "sensitive-input")).toBe(HOST_CLI_EXIT.usage);
    expect(lines.join("")).not.toContain("sensitive-input");
    expect(await run("connect", "123456")).toBe(HOST_CLI_EXIT.failed);
    const pairing = await requestPairing(host.status.controllerSocket!);
    await confirmed(profile);
    expect(await run("connect", pairing.code, "--yes")).toBe(HOST_CLI_EXIT.usage);
    expect(prompt).not.toHaveBeenCalled();
    // `zeros host pair` is the approval's name; `zeros connect <code> --profile` stays as its alias.
    expect(await runHostCli(["pair", pairing.code, "--profile", profile], { prompt, io: { out: s => lines.push(s), err: s => lines.push(s) } })).toBe(0);
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(lines.join("")).not.toContain(pairing.code);
    const verdict = await pairing.verdict();
    if (!verdict.ok || verdict.verdict.kind !== "approved") throw new Error("Missing approval");
    const id = verdict.verdict.controllerId;
    expect(await run("connect", pairing.code)).toBe(HOST_CLI_EXIT.failed);
    expect(await run("devices", "--json")).toBe(0);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ grants: expect.arrayContaining([expect.objectContaining({ controllerId: id })]) });
    expect(await run("disconnect", id)).toBe(0);
    expect(await run("devices", "--json")).toBe(0);
    expect(lines.at(-1)).not.toContain(id);
    await pairing.client.close();
  });

  it("stops only the serving host via its own authenticated admin channel", async () => {
    const profile = tempProfile();
    expect((await cli("stop", "--profile", profile)).code).toBe(HOST_CLI_EXIT.notRunning);
    expect(fs.existsSync(profile)).toBe(false);
    provision(profile);
    const host = await startHost(profile);
    expect((await cli("stop", "--profile", profile)).code).toBe(0);
    await vi.waitFor(() => expect(host.out.join(" ")).toContain("Zeros host stopped."));
    expect(fs.existsSync(hostProfileLayout(profile).lockFile)).toBe(false);
    expect(await host.end()).toBe(0);
  });

  it("refuses enrolled Run agent pairings without Edit and Terminal", async () => {
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    const { profile } = provisioned();
    const opened = openHostProfile({ root: profile });
    try {
      new HostDirectoryStore(opened.hostDb).enroll({ machineId: randomUUID(), personalOwner: null,
        origin: "http://127.0.0.1:1", trust: { sequence: 1, key: generateDeviceKey().signer.publicKey } }, Date.now());
    } finally { opened.release(); }
    const host = await startHost(profile);
    for (const extra of ["", " edit", " terminal", " edit terminal"]) {
      const pairing = await requestPairing(host.status.controllerSocket!);
      await confirmed(profile);
      const answer = await review(profile, [pairing.code, "read create-workspace run-agent" + extra, "yes"]);
      if (extra === " edit terminal") expect(answer.code).toBe(HOST_CLI_EXIT.ok);
      else {
        expect.soft(answer.code).toBe(HOST_CLI_EXIT.failed);
        expect.soft(answer.err).toMatch(/run-agent on web also needs edit and terminal/i);
      }
      expect.soft(await pairing.verdict()).toMatchObject({ verdict: { kind: extra === " edit terminal" ? "approved" : "refused" } });
      await pairing.client.close();
    }
  });

  it("asks an enrolled host's owner about a full terminal once the device is paired, and keeps it limited unless told yes", async () => {
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    const { profile } = provisioned();
    const opened = openHostProfile({ root: profile });
    try {
      new HostDirectoryStore(opened.hostDb).enroll({ machineId: randomUUID(), personalOwner: randomUUID(),
        origin: "http://127.0.0.1:1", trust: { sequence: 1, key: generateDeviceKey().signer.publicKey } }, Date.now());
    } finally { opened.release(); }
    const host = await startHost(profile);
    const grants = async () => (JSON.parse((await cli("grants", "list", "--profile", profile, "--json")).out) as { grants: ListedController[] }).grants;
    const pair = async (capabilities: string, answer?: string) => {
      const pairing = await requestPairing(host.status.controllerSocket!);
      await confirmed(profile);
      const reviewed = await review(profile, [pairing.code, capabilities, "yes", ...(answer === undefined ? [] : [answer])]);
      expect(reviewed.code).toBe(HOST_CLI_EXIT.ok);
      const verdict = await pairing.verdict();
      if (!verdict.ok || verdict.verdict.kind !== "approved") throw new Error("Missing approval");
      await pairing.client.close();
      const { controllerId } = verdict.verdict;
      return { ...reviewed, controllerId, listed: (await grants()).find(grant => grant.controllerId === controllerId) };
    };
    const computer = process.platform === "darwin" ? "Mac" : "computer";
    const yes = await pair("read edit terminal", "yes");
    expect(yes.seen.slice(-4)).toEqual([
      "Allow a full terminal?", `"Studio Mac" could run any command as you, use the network and read every file on this ${computer}. Its agents could do the same without asking.`,
      "Type yes to allow a full terminal, or press Enter to keep it limited: ", "Allowed a full terminal.",
    ]);
    expect(yes.listed).toMatchObject({ fullTerminal: true });
    const no = await pair("read edit terminal", "");
    expect(no.seen.at(-1)).toBe("Kept limited.");
    expect(no.listed).not.toHaveProperty("fullTerminal");
    // Without Terminal there is nothing to make full.
    expect((await pair("read")).seen.join("\n")).not.toContain("full terminal");

    expect((await cli("grants", "full-terminal", "withdraw", yes.controllerId, "--profile", profile)).code).toBe(0);
    expect((await grants()).some(grant => grant.fullTerminal)).toBe(false);
    expect(await cli("grants", "full-terminal", "allow", randomUUID(), "--profile", profile)).toMatchObject({ code: HOST_CLI_EXIT.failed });
    expect((await cli("grants", "full-terminal", yes.controllerId, "--profile", profile)).code).toBe(HOST_CLI_EXIT.usage);
    const change = async (what: string, answer: string) => {
      const lines: string[] = [];
      const code = await runHostCli(["grants", what, "allow", no.controllerId, "--profile", profile], {
        io: { out: line => lines.push(line), err: line => lines.push(line) },
        prompt: async question => { lines.push(question); return answer; },
      });
      return { code, lines };
    };
    expect((await change("full-terminal", "")).lines).toContain("Kept limited.");
    expect((await grants()).some(grant => grant.fullTerminal)).toBe(false);
    expect((await change("full-terminal", "yes")).code).toBe(0);
    expect((await change("untracked-files", "no")).lines).toContain("Show untracked files?");
    expect((await grants()).some(grant => grant.untrackedFiles)).toBe(false);
    expect((await change("untracked-files", "yes")).code).toBe(0);
    const devices = await cli("devices", "--profile", profile);
    expect(devices.out).toMatch(new RegExp(`${no.controllerId}.*full terminal.*untracked files`));
    expect((await grants()).filter(grant => grant.untrackedFiles).map(grant => grant.controllerId)).toEqual([no.controllerId]);
    expect((await cli("grants", "untracked-files", "show", no.controllerId, "--profile", profile)).out).toContain("allowed");
    expect((await cli("grants", "untracked-files", "withdraw", no.controllerId, "--profile", profile)).code).toBe(0);
    expect((await grants()).some(grant => grant.untrackedFiles)).toBe(false);
    expect((await cli("grants", "full-terminal", "show", no.controllerId, "--profile", profile)).out).toContain("allowed");
    expect((await cli("grants", "list", "--profile", profile)).out).toMatch(new RegExp(`${no.controllerId}.*  full terminal`));
  });

  it("approves only after the owner types the controller's code and picks capabilities from nothing", async () => {
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    const { profile } = provisioned();
    const host = await startHost(profile);
    expect(await review(profile, [])).toMatchObject({ code: HOST_CLI_EXIT.ok, out: "No pairing request is waiting." });

    const pairing = await requestPairing(host.status.controllerSocket!);
    await confirmed(profile);
    const approved = await review(profile, [pairing.code.toLowerCase(), "read run-agent", "yes"]);
    expect(approved.code).toBe(HOST_CLI_EXIT.ok);
    // The host never prints the code; every capability prompt starts empty.
    expect(approved.out).not.toContain(pairing.code);
    expect(approved.asked[1]).toMatch(/Capabilities for web \(Enter for none\)/);
    // What Read covers is said right after the capability list, before any repository's capabilities are chosen.
    const listed = approved.seen.findIndex(line => line.startsWith("Capabilities: "));
    expect(approved.seen[listed + 1]).toBe(
      "Read access includes all existing and future remote workspaces, tracked files, Git history, conversations and diffs in this repository, including those created by other paired devices.",
    );
    expect(approved.seen[listed + 2]).toMatch(/^Capabilities for web /);
    expect(await pairing.verdict()).toMatchObject({ ok: true, verdict: { kind: "approved", grant: { repositories: { web: ["read", "run-agent"] } } } });
    await pairing.client.close();

    for (const answers of [[""], ["ZZZZZZ"], ["CODE", "", ""], ["CODE", "bogus"], ["CODE", "read", "no"], ["CODE", "run-agent edit"]]) {
      const next = await requestPairing(host.status.controllerSocket!);
      await confirmed(profile);
      const refused = await review(profile, answers.map(answer => (answer === "CODE" ? next.code : answer)));
      expect(refused.code).toBe(HOST_CLI_EXIT.failed);
      // Read is never added for the owner: Run agent alone is refused before anything is approved.
      if (answers.includes("run-agent edit")) expect(refused.err).toMatch(/Pairing refused: run-agent on web needs read/);
      expect(await next.verdict()).toMatchObject({ ok: true, verdict: { kind: "refused" } });
      await next.client.close();
    }
    const grants = await cli("grants", "list", "--profile", profile, "--json");
    expect((JSON.parse(grants.out) as { grants: RemoteGrant[] }).grants).toHaveLength(2);
  });

  it("pairs a device on an empty host with only the permission to bring repositories, and tells an older one why it can't", async () => {
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    const profile = markFixtureProfile(tempProfile());
    const host = await startHost(profile);
    const folder = path.join(path.dirname(profile), "code");
    fs.mkdirSync(folder);

    const early = await requestPairing(host.status.controllerSocket!, undefined, [2, 3, 5]);
    await confirmed(profile);
    expect((await review(profile, [early.code])).err).toMatch(/no approved repositories\. .*zeros host repositories approve.*zeros host preparation folder/);
    await early.client.close();
    expect(await cli("preparation", "folder", folder, "--profile", profile)).toMatchObject({ code: 0, out: `Repositories brought by a paired device go in ${folder}.` });

    const bring = ["https://git.example/org file:///srv/git", "read create-workspace", "yes"];
    const older = await requestPairing(host.status.controllerSocket!, undefined, [2, 3]);
    await confirmed(profile);
    const refused = await review(profile, [older.code, ...bring]);
    expect(refused).toMatchObject({ code: HOST_CLI_EXIT.failed, err: expect.stringMatching(/"Studio Mac" runs an older version of Zeros.*Update Zeros on that device, or approve a repository/) });
    expect(await older.verdict()).toMatchObject({ ok: true, verdict: { kind: "refused" } });
    await older.client.close();

    for (const answers of [["https://git.example/org", ""], ["git@git.example:org", "read create-workspace", "yes"], ["https://git.example/org", "read", "yes"]]) {
      const next = await requestPairing(host.status.controllerSocket!, undefined, [2, 3, 5]);
      await confirmed(profile);
      expect((await review(profile, [next.code, ...answers])).code).toBe(HOST_CLI_EXIT.failed);
      await next.client.close();
    }

    const pairing = await requestPairing(host.status.controllerSocket!, undefined, [2, 3, 5]);
    await confirmed(profile);
    const approved = await review(profile, [pairing.code, ...bring]);
    expect(approved).toMatchObject({ code: 0, out: expect.stringMatching(/may bring repositories from https:\/\/git\.example\/org, file:\/\/\/srv\/git \(read, create-workspace\)/) });
    // The device is told of no repository, and never of the permission's terms.
    expect(await pairing.verdict()).toEqual({ ok: true, verdict: { kind: "approved", controllerId: expect.any(String), grant: { grantEpoch: 1, repositories: {} } } });
    await pairing.client.close();
    expect((await cli("grants", "list", "--profile", profile)).out).toMatch(/epoch 1 {2}no expiry {2}may bring repositories from https:\/\/git\.example\/org, file:\/\/\/srv\/git \(read, create-workspace\)$/);
  });

  it("lets the owner give and take back the permission, online and offline, listing what it gave", async () => {
    const { profile, t, issued } = provisioned();
    const folder = path.join(t, "code");
    fs.mkdirSync(folder);
    const on = (...args: string[]) => cli("preparation", ...args, "--profile", profile);
    const allow = () => on("allow", issued.controllerId, "--source", "https://git.example/org", "--source", "https://git.example/team", "--grant", "read,create-workspace");
    expect(await on("show")).toMatchObject({ code: 0, out: "No folder is chosen, so no device can bring a repository to this host." });
    expect(await on("folder", path.join(t, "missing"))).toMatchObject({ code: HOST_CLI_EXIT.failed, err: expect.stringMatching(/not a folder/) });
    expect((await on("folder", folder)).code).toBe(0);
    expect(await allow()).toMatchObject({ code: 0, out: expect.stringMatching(/epoch 1/) });
    const opened = openHostProfile({ root: profile });
    try {
      git(t, "clone", "-q", path.join(t, "remote.git"), path.join(folder, "app-1"));
      new HostRepositories(opened.hostDb, { profileRoot: opened.layout.root, desktopRoots: [] }).approve("app-1", path.join(folder, "app-1"), () =>
        opened.hostDb.prepare("INSERT INTO host_prepared_repositories (controller_id, repository_id, prepared_at) VALUES (?, 'app-1', 1)").run(issued.controllerId));
    } finally {
      opened.release();
    }

    await startHost(profile);
    const listed = await cli("grants", "list", "--profile", profile);
    expect(listed.out).toMatch(/web \([^)]*\); app-1 \(read, create-workspace; brought by this device\) {2}may bring repositories from https:\/\/git\.example\/org, https:\/\/git\.example\/team/);
    expect(JSON.parse((await cli("grants", "list", "--profile", profile, "--json")).out)).toMatchObject({ grants: [{ prepared: ["app-1"], preparation: { capabilities: ["read", "create-workspace"] } }] });
    expect(await on("show", "--json")).toMatchObject({ code: 0, out: JSON.stringify({ folder, usable: true }) });
    expect(await on("withdraw", issued.controllerId)).toMatchObject({ code: 0, out: expect.stringMatching(/epoch 1/) });
    const after = (await cli("grants", "list", "--profile", profile)).out;
    expect(after).not.toMatch(/app-1|may bring/);
    expect(await on("withdraw", randomUUID())).toMatchObject({ code: HOST_CLI_EXIT.failed, err: expect.stringMatching(/No controller/) });
    expect(await on("allow", randomUUID(), "--source", "https://git.example", "--grant", "read,create-workspace")).toMatchObject({ code: HOST_CLI_EXIT.failed });
    expect(await on("folder", "--none")).toMatchObject({ code: 0, out: "No device can bring a repository to this host now." });

    for (const args of [["folder"], ["folder", folder, "--none"], ["allow", issued.controllerId, "--grant", "read"], ["allow", issued.controllerId, "--source", "https://x.example"],
      ["allow", "nobody", "--source", "https://x.example", "--grant", "read"], ["allow", issued.controllerId, "--source", "https://x.example", "--grant", "sudo"], ["withdraw"], ["show", "x"]])
      expect((await on(...args)).code, args.join(" ")).toBe(HOST_CLI_EXIT.usage);
    expect((await cli("status", "--source", "https://x.example", "--profile", profile)).code).toBe(HOST_CLI_EXIT.usage);
  });

  /** The same key asks again after its verdict was lost: the host answers at once, with no confirm or review. */
  async function recoverPairing(socketPath: string, key: ReturnType<typeof generateDeviceKey>["signer"]) {
    const client = await Client.connect(socketPath);
    const intro: RemoteIntroduction = { type: "introduce", protocol: "zeros.remote", mode: "pair", versions: [2], nonce: newRemoteNonce() };
    client.send(intro);
    const challenge = await client.waitFor(frame => frame.type === "challenge") as unknown as RemoteChallenge;
    const signed = signRemotePairRequest(nodeRemoteCrypto, key, intro, challenge, null, "Studio Mac");
    if (!signed.ok) throw new Error(signed.reason);
    client.send(signed.request);
    const offer = verifyRemotePairOffer(nodeRemoteCrypto, challenge.hostKey, signed.transcript, await client.waitFor(frame => frame.type === "pair-offer"));
    if (!offer.ok) throw new Error(offer.reason);
    const verdict = verifyRemotePairVerdict(nodeRemoteCrypto, challenge.hostKey, signed.transcript, offer.pairingId,
      await client.waitFor(frame => frame.type === "pair-verdict"));
    await client.close();
    return verdict;
  }

  /** Changes a stored grant with the host stopped, as the passage of time or an offline administrator would. */
  function withHostDb(profile: string, change: (db: ReturnType<typeof openSqlite>) => void) {
    const db = openSqlite(hostStateDbFile(hostProfileLayout(profile)));
    try {
      change(db);
    } finally {
      db.close();
    }
  }

  it("reports a refusal only when the host confirmed it", async () => {
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    const { profile } = provisioned();
    let host = await startHost(profile);

    // Approval won while the owner was still typing: nothing was refused, and the CLI says so.
    const raced = await requestPairing(host.status.controllerSocket!);
    await confirmed(profile);
    const lateErr: string[] = [];
    const late = await runHostCli(["pairing", "review", "--profile", profile], {
      io: { out: () => undefined, err: line => lateErr.push(line) },
      prompt: async () => {
        const [pending] = (await callHostAdmin(hostProfileLayout(profile).root, { op: "pairing.pending" }) as { pairings: Array<{ pairingId: string }> }).pairings;
        expect(await callHostAdmin(hostProfileLayout(profile).root, { op: "pairing.approve", pairingId: pending!.pairingId, repositories: { web: ["read"] } }))
          .toMatchObject({ ok: true });
        return "";
      },
    });
    expect(late).toBe(HOST_CLI_EXIT.failed);
    expect(lateErr.join("\n")).toMatch(/Nothing was refused: the pairing had already ended/);
    expect(lateErr.join("\n")).not.toMatch(/Pairing refused/);
    expect(await raced.verdict()).toMatchObject({ ok: true, verdict: { kind: "approved" } });
    await raced.client.close();

    // The host went away before the refusal reached it: the outcome is unknown, not "refused".
    const orphan = await requestPairing(host.status.controllerSocket!);
    await confirmed(profile);
    const lostErr: string[] = [];
    const lost = await runHostCli(["pairing", "review", "--profile", profile], {
      io: { out: () => undefined, err: line => lostErr.push(line) },
      prompt: async () => {
        await host.end();
        return "";
      },
    });
    expect(lost).toBe(HOST_CLI_EXIT.failed);
    expect(lostErr.join("\n")).toMatch(/Could not confirm that the pairing was refused/);
    expect(lostErr.join("\n")).not.toMatch(/Pairing refused/);
    await orphan.client.close();

    host = await startHost(profile);
    const refused = await requestPairing(host.status.controllerSocket!);
    await confirmed(profile);
    const plain = await review(profile, [""]);
    expect(plain.err).toMatch(/Pairing refused: no code was entered/);
    expect(await refused.verdict()).toMatchObject({ ok: true, verdict: { kind: "refused" } });
    await refused.client.close();
  });

  it("recovers a committed approval whose verdict was lost across a restart, only while its grant still stands", async () => {
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    const { profile } = provisioned();
    const key = generateDeviceKey().signer;
    let host = await startHost(profile);
    const lost = await requestPairing(host.status.controllerSocket!, key);
    await confirmed(profile);
    expect((await review(profile, [lost.code, "read", "yes"])).code).toBe(HOST_CLI_EXIT.ok);
    // The verdict is never read: the controller drops the connection and the host restarts.
    await lost.client.close();
    await host.end();
    const listed = JSON.parse((await cli("grants", "list", "--profile", profile, "--json")).out) as { grants: RemoteGrant[] };
    const controllerId = listed.grants.find(grant => grant.repositories.web?.length === 1)!.controllerId;

    host = await startHost(profile);
    expect(await recoverPairing(host.status.controllerSocket!, key)).toMatchObject({
      ok: true, verdict: { kind: "approved", controllerId, grant: { grantEpoch: 1, repositories: { web: ["read"] } } },
    });
    await host.end();

    // Its lifetime ran out while nobody was connected: the same key learns nothing but a refusal.
    withHostDb(profile, db => db.prepare("UPDATE host_controllers SET expires_at = ?, grant_epoch = grant_epoch + 1 WHERE controller_id = ?").run(Date.now() - 1, controllerId));
    host = await startHost(profile);
    expect(await recoverPairing(host.status.controllerSocket!, key)).toMatchObject({ ok: true, verdict: { kind: "refused" } });
    await host.end();

    withHostDb(profile, db => db.prepare("UPDATE host_controllers SET expires_at = NULL, grant_epoch = grant_epoch + 1 WHERE controller_id = ?").run(controllerId));
    expect((await cli("grants", "revoke", controllerId, "--profile", profile)).code).toBe(HOST_CLI_EXIT.ok);
    host = await startHost(profile);
    expect(await recoverPairing(host.status.controllerSocket!, key)).toMatchObject({ ok: true, verdict: { kind: "refused" } });
    await host.end();
  });

  it("keeps a device profile on device admission across restarts without the flag, and never falls back", async () => {
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    const { profile } = provisioned();
    const first = await startHost(profile);
    const paired = await requestPairing(first.status.controllerSocket!);
    await confirmed(profile);
    expect((await review(profile, [paired.code, "read", "yes"])).code).toBe(HOST_CLI_EXIT.ok);
    expect(await paired.verdict()).toMatchObject({ ok: true, verdict: { kind: "approved" } });
    await paired.client.close();
    await first.end();

    // Without the flag the profile still pairs by device key: a v2 challenge, not a fixture hello.
    delete process.env.ZEROS_HOST_DEVICE_ADMISSION;
    const second = await startHost(profile);
    const again = await requestPairing(second.status.controllerSocket!);
    await again.client.close();
    await second.end();

    const stateRoot = hostProfileLayout(profile).stateRoot;
    const keyFile = path.join(stateRoot, "fixture-device-key.pem");
    const original = fs.readFileSync(keyFile);
    // A compiled build refuses the profile even with the flag back on.
    process.env.ZEROS_HOST_DEVICE_ADMISSION = "1";
    vi.stubGlobal("__ZEROS_HOST_FIXTURE_KEYS_BAKED__", false);
    try {
      await expect(startHost(profile)).rejects.toThrow(/never falls back to fixture credentials/);
    } finally {
      vi.unstubAllGlobals();
    }
    delete process.env.ZEROS_HOST_DEVICE_ADMISSION;

    fs.rmSync(keyFile);
    await expect(startHost(profile)).rejects.toThrow(/device key|missing/i);
    expect(fs.readdirSync(stateRoot)).not.toContain("fixture-device-key.pem");

    const other = generateDeviceKey().privateKey.export({ type: "pkcs8", format: "pem" });
    fs.writeFileSync(keyFile, other, { mode: 0o600, flag: "wx" });
    await expect(startHost(profile)).rejects.toThrow(/device key|match/i);
    expect(fs.readFileSync(keyFile, "utf8")).toBe(other);

    // Neither a missing nor a different key ever replaced the recorded one.
    fs.rmSync(keyFile);
    fs.writeFileSync(keyFile, original, { mode: 0o600, flag: "wx" });
    const restored = await startHost(profile);
    await restored.end();

    // An unmarked profile serves nothing, flag or not.
    fs.rmSync(path.join(stateRoot, "fixture-profile"));
    await expect(startHost(profile)).rejects.toThrow(/fixture/);
  });

  it("suggests an origin once and remembers only the owner's approved GitHub name online and offline", async () => {
    const { profile, t } = provisioned();
    const checkout = path.join(t, "docs");
    fs.mkdirSync(checkout);
    git(checkout, "init", "-q", "-b", "main");
    git(checkout, "remote", "add", "origin", "git@github.com:owner/.github.git");
    const run = (...args: string[]) => cli("repositories", ...args, "--profile", profile);
    const list = async () => (JSON.parse((await run("list","--json")).out).repositories as { repositoryId: string; github?: string }[]);
    const docs = async () => (await list()).find(row => row.repositoryId === "docs")?.github;
    expect((await run("approve","docs",checkout)).out).toContain("repositories github docs owner/.github");
    expect(await docs()).toBeUndefined();
    expect((await run("github","docs","owner/.github")).code).toBe(0);
    git(checkout, "remote", "set-url", "origin", "git@github.com:other/private.git");
    expect(await docs()).toBe("owner/.github");
    const web = path.join(t, "web2");
    fs.mkdirSync(web);
    git(web, "init", "-q", "-b", "main");
    expect((await run("approve","web2",web,"owner/web")).code).toBe(0);
    expect((await list()).find(row => row.repositoryId === "web2")?.github).toBe("owner/web");
    await startHost(profile);
    expect((await run("github","docs","org/other")).code).toBe(0);
    expect(await docs()).toBe("org/other");
    expect((await run("github","docs","owner/../bad")).code).not.toBe(0);
    expect((await run("github","missing","owner/web")).code).not.toBe(0);
    expect(await docs()).toBe("org/other");
  });

  it("approves, lists and retires repositories online and offline", async () => {
    const { profile, t } = provisioned();
    const other = path.join(t, "other");
    fs.mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(other, "README.md"), "x\n");
    git(other, "add", "README.md");
    git(other, "commit", "-q", "-m", "x");
    expect(await cli("repositories", "approve", "docs", other, "--profile", profile)).toMatchObject({ code: HOST_CLI_EXIT.ok });
    const offline = JSON.parse((await cli("repositories", "list", "--profile", profile, "--json")).out) as { repositories: Array<{ repositoryId: string; retired: boolean }> };
    expect(offline.repositories.map(row => [row.repositoryId, row.retired])).toEqual([["docs", false], ["web", false]]);
    // The list checks every folder again: a moved one reads as unavailable, not approved.
    fs.renameSync(other, `${other}-moved`);
    expect((await cli("repositories", "list", "--profile", profile)).out).toMatch(/docs\s+unavailable/);
    fs.renameSync(`${other}-moved`, other);
    expect((await cli("repositories", "list", "--profile", profile)).out).toMatch(/docs\s+approved/);

    await startHost(profile);
    expect(await cli("repositories", "retire", "docs", "--profile", profile)).toMatchObject({ code: HOST_CLI_EXIT.ok });
    expect(await cli("repositories", "retire", "docs", "--profile", profile)).toMatchObject({ code: HOST_CLI_EXIT.failed });
    const reused = await cli("repositories", "approve", "docs", other, "--profile", profile);
    expect(reused.code).toBe(HOST_CLI_EXIT.failed);
    expect(reused.err).toMatch(/already used/);
    expect((await cli("repositories", "list", "--profile", profile)).out).toMatch(/docs\s+retired/);
    expect(() => parseHostArgs(["repositories", "approve", "../x", "/tmp", "--profile", "/p"])).toThrow(/repository id/);
    expect(() => parseHostArgs(["repositories", "approve", "docs", "--profile", "/p"])).toThrow(/Unknown command/);
    expect(() => parseHostArgs(["repositories", "confirm", "docs", "--profile", "/p"])).toThrow(/Unknown command/);
  });
});

posixOnly("Mac invitation endpoint", () => {
  it("opens only for the local user with Remote access on, refuses host controls and grants only the current Mac projects", async () => {
    const profile = tempProfile();
    provision(profile);
    const { runtimeDir } = hostProfileLayout(profile);
    const { socketPath, tokenFile, dir } = hostAdminPaths(runtimeDir);
    let selected: readonly string[] | null = null;
    const approve = vi.fn(() => ({ controllerId: randomUUID(), grantEpoch: 1 }));
    const invite = vi.fn(async () => "offer");
    const status = vi.fn(() => ({}) as HostStatus);
    const channel = new HostAdminChannel({
      profileRoot: profile, runtimeDir, status, admin: { relay: { approve, invite } } as unknown as HostAdmin,
      macProjects: () => selected,
    });
    running.push(() => channel.stop());
    await channel.start();
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(tokenFile)).toBe(false);
    selected = ["first"];
    await channel.start();
    expect(fs.statSync(dir).mode & 0o077).toBe(0);
    expect(fs.statSync(tokenFile).mode & 0o077).toBe(0);
    expect(fs.statSync(dir).uid).toBe(process.getuid!());
    expect(await callHostAdmin(profile, { op: "relay.invite" })).toEqual({ ok: true, invitation: "offer" });
    for (const op of ["status", "stop", "workspaces.list", "pairing.pending", "grants.list"] as const)
      expect(await callHostAdmin(profile, { op })).toEqual({ ok: false, reason: "not-available" });
    expect(status).not.toHaveBeenCalled();
    expect(await callHostAdmin(profile, { op: "desktop.standing", account: randomUUID() })).toEqual({ ok: false, reason: "not-available" });
    expect(await callHostAdmin(profile, { op: "relay.invite", mode: "reentry" })).toEqual({ ok: false, reason: "not-available" });
    invite.mockImplementationOnce(async () => { selected = null; return "late"; });
    expect(await callHostAdmin(profile, { op: "relay.invite" })).toEqual({ ok: false, reason: "not-available" });
    selected = ["second"];
    const pairingId = randomUUID();
    const command = { op: "relay.approve" as const, code: "TEST01", pairingId, repositories: { first: FULL }, ownWorkspaces: true as const };
    expect(await callHostAdmin(profile, command)).toMatchObject({ ok: true });
    expect(approve).toHaveBeenCalledExactlyOnceWith(pairingId, "TEST01", { repositories: { second: ["read", "run-agent"] } });
    selected = null;
    expect(await callHostAdmin(profile, command)).toEqual({ ok: false, reason: "not-available" });
    expect(approve).toHaveBeenCalledTimes(1);
    await channel.stop();
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(tokenFile)).toBe(false);
  });
});
