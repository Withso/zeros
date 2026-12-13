import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import { encodeRemoteFrame, RemoteFrameDecoder } from "../../transport/remote-host";
import { setHostGitEnvironment } from "../../git/host-git-environment";
import { callHostAdmin, HostAdminChannel, hostAdminPaths, HostNotRunningError, type HostStatus } from "../admin-channel";
import { HOST_CLI_EXIT, parseHostArgs, runHostCli } from "../cli";
import { HostControllers } from "../controllers";
import { ensureHostIdentity, HostIdentityAmbiguousError, HostIdentityMismatchError, readHostIdentity } from "../host-db";
import { hostProfileEnv, hostProfileLayout } from "../profile";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { Client, FULL } from "../../transport/__tests__/remote-host-fixtures";
import { cleanUpHostProcesses, connectController, createRequest, provisioned } from "./host-process-fixtures";
import { openSqlite } from "../../db/sqlite";
import { hostStateDbFile } from "../profile";
import { randomUUID } from "node:crypto";

const ENV_NAMES = [...Object.keys(hostProfileEnv(hostProfileLayout("/x"))), "HOME", "XDG_CONFIG_HOME", "ZEROS_STATE_ROOT", "ZEROS_LOG_DIR"];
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

describe("zeros host arguments", () => {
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
});

describe("zeros host start and the admin channel", () => {
  it("keeps the same host and profile ids across restarts, with a new boot id each run", async () => {
    const profile = tempProfile();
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
    const profile = tempProfile();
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

describe("zeros host administers only the profile it names", () => {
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

describe("zeros host start cleanup and status", () => {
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
    db.exec(`
      DROP TRIGGER host_identity_once; DROP TRIGGER host_identity_fixed; DROP TRIGGER host_identity_kept;
      DROP TABLE host_identity;
      DELETE FROM schema_migrations WHERE version = 4;
    `);
  } finally {
    db.close();
  }
}

describe("host identity across the schema 4 upgrade", () => {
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

describe("host identity", () => {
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
