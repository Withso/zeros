// The controller test driver's whole journey through the SSH carrier, with a
// fake ssh that relays to a served host's attach helper. The same journey runs
// through a real loopback sshd in driver-loopback.test.ts.

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { REPO_ROOT, relayingSsh } from "./fake-ssh";
import { reviewOnHost, startServedHost, waitConfirmed } from "./journey";
import { callHostAdmin } from "../../../src/engine/host/admin-channel";
import { hostProfileLayout } from "../../../src/engine/host/profile";
import { controllerProfile } from "../controller-identity";
import { DRIVER_EXIT, runRemoteDriver, type DriverDeps } from "../driver/driver";
import { initAndPair, runDriverJourney, ScriptedTerminal } from "./driver-journey";
import { lossyConnections } from "./lossy-connection";
import { testHostKey } from "./ssh-keys";

const FLAG = "ZEROS_HOST_DEVICE_ADMISSION";
const saved = process.env[FLAG];
const ends: Array<() => Promise<unknown>> = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const end of ends.splice(0)) await end();
  await cleanUpHostProcesses();
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});

describe("the controller test driver through the SSH carrier (fake-ssh relay to a served host)", () => {
  it("inits, pairs with the owner's approval on the host, works in one long connection, reconnects, resyncs in a new process, ends on a revoke, forgets and cleans up", async () => {
    process.env[FLAG] = "1";
    const host = provisioned();
    const served = await startServedHost(host.profile);
    ends.push(served.end);
    const dir = tempDir("zdr-");
    const relay = relayingSsh(dir, host.profile);
    const identity = testHostKey();
    const identityFile = path.join(dir, "driver ed25519.pub");
    fs.writeFileSync(identityFile, `${identity.algorithm} ${identity.key} driver\n`);
    await runDriverJourney({
      host,
      env: { ZEROS_REMOTE_DRIVER: "1", ZEROS_REMOTE_LIVE_ADMISSION: "1" },
      ssh: { sshPath: relay.path, agentSocket: null },
      target: { user: "owner", host: "127.0.0.1", port: 22 },
      identityFile,
      hostKey: testHostKey(),
    });
  }, 120_000);
});

describe("a destination changed after connect's early check (review 29)", () => {
  it("is refused where the SSH run opens: nothing is launched or sent", async () => {
    process.env[FLAG] = "1";
    const host = provisioned();
    const served = await startServedHost(host.profile);
    ends.push(served.end);
    const dir = tempDir("zdr-");
    const relay = relayingSsh(dir, host.profile);
    const identity = testHostKey();
    const identityFile = path.join(dir, "driver ed25519.pub");
    fs.writeFileSync(identityFile, `${identity.algorithm} ${identity.key} driver\n`);
    const lossy = lossyConnections();
    let move: (() => void) | null = null;
    const { profile, hostId, run } = await initAndPair({
      host,
      env: { ZEROS_REMOTE_DRIVER: "1", ZEROS_REMOTE_LIVE_ADMISSION: "1" },
      ssh: { sshPath: relay.path, agentSocket: null },
      target: { user: "owner", host: "127.0.0.1", port: 22 },
      identityFile,
      hostKey: testHostKey(),
    }, { connection: lossy.wrap, beforeConnect: () => move?.() });
    const hostsFile = controllerProfile(profile).hosts;
    const stored = fs.readFileSync(hostsFile, "utf8");
    move = () => {
      const moved = JSON.parse(stored) as { hosts: Array<{ carriers: { ssh: { host: string } } }> };
      moved.hosts[0]!.carriers.ssh.host = "192.0.2.10";
      fs.writeFileSync(hostsFile, JSON.stringify(moved));
    };
    const launches = lossy.launches;
    const sent = lossy.sent;
    const refused = run(["connect", hostId]);
    refused.terminal.type(JSON.stringify({ op: "quit" }));
    expect(await refused.exit).not.toBe(DRIVER_EXIT.ok);
    expect(refused.terminal.out).toContainEqual(expect.objectContaining({ reason: "loopback-only" }));
    expect(refused.terminal.out.some(value => value.type === "connected")).toBe(false);
    expect(lossy.launches).toBe(launches);
    expect(lossy.sent).toBe(sent);
    // The same profile, its destination put back, connects.
    move = null;
    fs.writeFileSync(hostsFile, stored);
    const session = run(["connect", hostId]);
    await session.terminal.waitFor(value => value.type === "connected", "the connection");
    session.terminal.type(JSON.stringify({ op: "quit" }));
    expect(await session.exit).toBe(DRIVER_EXIT.ok);
    expect(lossy.launches).toBe(launches + 1);
  }, 120_000);
});

const CHILD = path.join(__dirname, "fixtures", "driver-child.ts");

/** The driver as a real process, its stdin held open as a terminal's would be. */
function driverProcess(argv: string[], ssh: string) {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD, ...argv], {
    cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ZEROS_REMOTE_DRIVER: "1", ZEROS_REMOTE_LIVE_ADMISSION: "1", ZEROS_TEST_SSH: ssh },
  });
  children.push(child);
  const lines: Array<Record<string, unknown>> = [];
  let buffered = "";
  child.stdout!.on("data", chunk => {
    buffered += String(chunk);
    for (let at = buffered.indexOf("\n"); at !== -1; at = buffered.indexOf("\n")) {
      lines.push(JSON.parse(buffered.slice(0, at)) as Record<string, unknown>);
      buffered = buffered.slice(at + 1);
    }
  });
  child.stderr!.resume();
  // "close", not "exit": every line the driver wrote has been read by then.
  const exited = new Promise<{ code: number | null; at: number }>(resolve => child.once("close", code => resolve({ code, at: Date.now() })));
  const until = async (match: () => boolean, what: string) => {
    for (const deadline = Date.now() + 30_000; !match();) {
      // Only the line types: a full line can hold the pairing comparison code.
      if (Date.now() > deadline || child.exitCode !== null)
        throw new Error(`timed out waiting for ${what}; lines: ${lines.map(line => String(line.type)).join(", ")}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  return { child, lines, exited, until };
}

describe("stopping the driver process (SIGTERM, stdin still open)", () => {
  async function paired() {
    process.env[FLAG] = "1";
    const host = provisioned();
    const served = await startServedHost(host.profile);
    ends.push(served.end);
    const dir = tempDir("zds-");
    const relay = relayingSsh(dir, host.profile);
    const identity = testHostKey();
    const identityFile = path.join(dir, "driver ed25519.pub");
    fs.writeFileSync(identityFile, `${identity.algorithm} ${identity.key} driver\n`);
    const { profile, hostId } = await initAndPair({
      host, env: { ZEROS_REMOTE_DRIVER: "1", ZEROS_REMOTE_LIVE_ADMISSION: "1" }, ssh: { sshPath: relay.path, agentSocket: null },
      target: { user: "owner", host: "127.0.0.1", port: 22 }, identityFile, hostKey: testHostKey(),
    });
    return { relay, profile, hostId };
  }

  /** It exits on its own, promptly, saying it stopped, and its profile is free for the next process. */
  async function stopsPromptly(driver: ReturnType<typeof driverProcess>, profile: string) {
    const sent = Date.now();
    driver.child.kill("SIGTERM");
    const { code, at } = await driver.exited;
    expect(at - sent).toBeLessThan(5_000);
    expect(code).toBe(1);
    expect(driver.lines.at(-1)).toEqual({ type: "stopped" });
    // Released on the way out: the lock file is gone.
    expect(fs.existsSync(path.join(profile, "driver.lock"))).toBe(false);
  }

  it("while connected and idle", async () => {
    const { relay, profile, hostId } = await paired();
    const driver = driverProcess(["connect", hostId, "--profile", profile], relay.path);
    await driver.until(() => driver.lines.some(line => line.type === "connected"), "the connection");
    await stopsPromptly(driver, profile);
    expect(driver.lines.filter(line => line.type === "ended")).toHaveLength(1);
  }, 120_000);

  it("while its admission is still on its way", async () => {
    const { relay, profile, hostId } = await paired();
    relay.slow(true);
    const driver = driverProcess(["connect", hostId, "--profile", profile], relay.path);
    await driver.until(() => relay.waiting(), "the slow ssh run");
    await stopsPromptly(driver, profile);
    expect(driver.lines.some(line => line.type === "connected")).toBe(false);
    // The SSH run had started: the driver waited for it to end, so its run folder is gone before the process exited.
    expect(fs.readdirSync(controllerProfile(profile).sshRuns)).toEqual([]);
  }, 120_000);

  it("while a reconnect is on its way", async () => {
    const { relay, profile, hostId } = await paired();
    const driver = driverProcess(["connect", hostId, "--profile", profile], relay.path);
    await driver.until(() => driver.lines.some(line => line.type === "connected"), "the connection");
    relay.slow(true);
    driver.child.stdin!.write(`${JSON.stringify({ id: 1, op: "reconnect" })}\n`);
    await driver.until(() => relay.waiting(), "the slow reconnect");
    await stopsPromptly(driver, profile);
    expect(driver.lines.filter(line => line.type === "connected")).toHaveLength(1);
  }, 120_000);

  it("while a pairing waits for the owner's answer", async () => {
    process.env[FLAG] = "1";
    const host = provisioned();
    const served = await startServedHost(host.profile);
    ends.push(served.end);
    const dir = tempDir("zds-");
    const relay = relayingSsh(dir, host.profile);
    const identity = testHostKey();
    const identityFile = path.join(dir, "driver ed25519.pub");
    fs.writeFileSync(identityFile, `${identity.algorithm} ${identity.key} driver\n`);
    const profile = path.join(tempDir("zds-"), "driver profile");
    const env = { ZEROS_REMOTE_DRIVER: "1" };
    const init = await runRemoteDriver(["init", "--profile", profile, "--sealer", "file"], {
      io: { out: () => undefined, err: () => undefined, line: async () => null }, env, platform: "linux",
      checks: { env, desktop: { profileRoots: [], appData: "/nonexistent-app-data" } },
    });
    expect(init).toBe(DRIVER_EXIT.ok);
    const pinned = testHostKey();
    const driver = driverProcess([
      "pair", "--user", "owner", "--host", "127.0.0.1", "--port", "22", "--identity", identityFile,
      "--host-key", `${pinned.algorithm} ${pinned.key}`, "--name", "Driver Mac", "--profile", profile,
    ], relay.path);
    await driver.until(() => driver.lines.some(line => line.type === "confirm"), "the confirm prompt");
    const sent = Date.now();
    driver.child.kill("SIGTERM");
    const { code, at } = await driver.exited;
    // Woken at once, not at the host's reply deadline.
    expect(at - sent).toBeLessThan(5_000);
    expect(code).not.toBe(0);
    expect(driver.lines.some(line => line.type === "paired")).toBe(false);
    expect(fs.existsSync(path.join(profile, "driver.lock"))).toBe(false);
  }, 120_000);

  it("while a recovery waits on a held SSH challenge (review 33)", async () => {
    process.env[FLAG] = "1";
    const host = provisioned();
    const served = await startServedHost(host.profile);
    ends.push(served.end);
    const dir = tempDir("zds-");
    const relay = relayingSsh(dir, host.profile);
    const identity = testHostKey();
    const identityFile = path.join(dir, "driver ed25519.pub");
    fs.writeFileSync(identityFile, `${identity.algorithm} ${identity.key} driver\n`);
    const profile = path.join(tempDir("zds-"), "driver profile");
    const env = { ZEROS_REMOTE_DRIVER: "1", ZEROS_REMOTE_LIVE_ADMISSION: "1" };
    const deps = (io: DriverDeps["io"]): DriverDeps => ({
      io, env, platform: "linux", ssh: { sshPath: relay.path, agentSocket: null },
      checks: { env, desktop: { profileRoots: [], appData: "/nonexistent-app-data" } },
    });
    const inProcess = async (argv: string[]) => {
      const out: Array<Record<string, unknown>> = [];
      const exit = await runRemoteDriver([...argv, "--profile", profile], deps({ out: value => out.push(value), err: () => undefined, line: async () => null }));
      return { exit, out };
    };
    const listGrants = async () => {
      const listed = await callHostAdmin(hostProfileLayout(host.profile).root, { op: "grants.list" });
      if (!listed.ok || !("grants" in listed)) throw new Error("the host listed no grants");
      return listed.grants;
    };
    const before = new Set((await listGrants()).map(grant => grant.controllerId));
    expect((await inProcess(["init", "--sealer", "file"])).exit).toBe(DRIVER_EXIT.ok);

    // A recoverable pending pairing: the owner approved on the host, and the verdict was lost with the connection.
    const lossy = lossyConnections();
    lossy.loseVerdict = true;
    const pinned = testHostKey();
    const terminal = new ScriptedTerminal();
    const pairing = runRemoteDriver([
      "pair", "--user", "owner", "--host", "127.0.0.1", "--port", "22", "--identity", identityFile,
      "--host-key", `${pinned.algorithm} ${pinned.key}`, "--name", "Driver Mac", "--profile", profile,
    ], { ...deps(terminal.io), connection: lossy.wrap });
    const code = String((await terminal.waitFor(value => value.type === "code", "the code")).code);
    await terminal.waitFor(value => value.type === "confirm", "the confirm prompt");
    terminal.type("yes");
    await waitConfirmed(host.profile);
    expect(await reviewOnHost(host.profile, [code, "read", "yes"])).toBe(0);
    expect(await pairing).toBe(DRIVER_EXIT.failed);
    expect(lossy.loseVerdict).toBe(false);
    const alias = (terminal.out.find(value => value.type === "pair-failed") as { pending?: string } | undefined)?.pending;
    if (!alias) throw new Error(`no recoverable pairing; lines: ${terminal.out.map(value => String(value.type)).join(", ")}`);
    // The owner reads the new controller's id on the host.
    const [controllerId] = (await listGrants()).map(grant => grant.controllerId).filter(id => !before.has(id));
    if (!controllerId) throw new Error("the host approved no new controller");

    // Stopped while the recovery's SSH run is held before the challenge: nothing completes, and the pairing stays pending.
    relay.slow(true);
    const recovery = driverProcess(["recover", alias, controllerId, "--profile", profile], relay.path);
    await recovery.until(() => relay.waiting(), "the held SSH run");
    const sent = Date.now();
    recovery.child.kill("SIGTERM");
    const { code: exit, at } = await recovery.exited;
    // The run is held until released or for 20 s: only the stop can have ended it this soon.
    expect(at - sent).toBeLessThan(2_500);
    expect(exit).not.toBe(0);
    expect(recovery.lines.some(line => line.type === "paired")).toBe(false);
    expect(fs.existsSync(path.join(profile, "driver.lock"))).toBe(false);
    expect(fs.readdirSync(controllerProfile(profile).sshRuns)).toEqual([]);
    const listed = await inProcess(["pairings"]);
    expect((listed.out[0] as { pending: Array<{ alias: string }> }).pending.map(entry => entry.alias)).toEqual([alias]);
    expect((await inProcess(["hosts"])).out[0]).toMatchObject({ hosts: [] });

    // Positive control: the same pending pairing still recovers once the network answers.
    relay.slow(false);
    const again = await inProcess(["recover", alias, controllerId]);
    expect(again.exit).toBe(DRIVER_EXIT.ok);
    expect(again.out.at(-1)).toMatchObject({ type: "paired", readScope: expect.stringMatching(/^Read access includes all existing and future remote workspaces/) });
  }, 120_000);
});
