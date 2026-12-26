import { randomUUID } from "node:crypto";
import { openHostProfile } from "../../../src/engine/host/start";
import { callHostAdmin } from "../../../src/engine/host/admin-channel";
import { enroll, permissions, result } from "./shared-host-cases";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { Client } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { remoteHostStateOf } from "../connection-state";
import { openSshCarrier, recordSshHostPin, sshCarrierArgs, sshConfigPath, type SshCarrierTarget } from "../ssh-carrier";
import { holdLoopbackSshd, loopbackSshdAvailability, startLoopbackSshd, tcpListeners, type LoopbackSshd } from "./loopback-sshd";
import { RemoteChallengeSchema } from "@zeros/protocol/remote-pairing";
import { admitThrough, introduce, reviewOnHost, runCarrierJourney, startServedHost, waitConfirmed, type OpenCarrier } from "./journey";
import type { RemoteHostEventView, RemoteHostSession } from "../controller";
import { testController } from "./controller-fixtures";
import { testHostKey } from "./ssh-keys";

const availability = loopbackSshdAvailability();

/** Whether a process is still running: an exited one waiting to be reaped (state Z) is not. */
function running(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z /s.test(fs.readFileSync(`/proc/${pid}/stat`, "latin1"));
  } catch {
    return false;
  }
}
/** Set by the designated Linux CI lane: there, a run that can't reach real OpenSSH fails instead of skipping. */
const REQUIRED = process.env.ZEROS_REQUIRE_LOOPBACK_SSHD === "1";
const REAL_SCENARIOS = 7;
let ran = 0;
const FLAG = "ZEROS_HOST_DEVICE_ADMISSION";
const saved = process.env[FLAG];
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await cleanUpHostProcesses();
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});
let held: (() => void) | null = null;
beforeAll(async () => {
  if (availability.available) held = await holdLoopbackSshd();
}, 16 * 60_000);
afterAll(() => {
  held?.();
});
afterAll(() => {
  if (REQUIRED && ran !== REAL_SCENARIOS) throw new Error(`only ${ran} of ${REAL_SCENARIOS} real OpenSSH scenarios ran`);
});

describe("loopback sshd fixture availability", () => {
  it("reports whether real OpenSSH can run here, and fails where the run requires it", () => {
    // Surfaced in the run's output so a skipped suite is never mistaken for a pass.
    console.info(availability.available ? "loopback sshd: available" : `loopback sshd: skipped, ${availability.reason}`);
    if (REQUIRED) expect(availability).toEqual({ available: true });
    expect(typeof availability.available).toBe("boolean");
  });
});

describe.skipIf(!availability.available)("the SSH carrier through a real loopback sshd (Linux fixture)", () => {
  /**
   * The controller's files live where a macOS profile keeps them: under a
   * folder with a space, here with a `%` and a `#` too, which OpenSSH would
   * otherwise split, expand or cut.
   */
  function controllerFolder(): string {
    const dir = path.join(tempDir("zsc-"), "Application Support", "Zeros %h #1");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async function setup(pinned: "right" | "wrong" | "none" = "right", identity: "controller" | "stranger" = "controller") {
    process.env[FLAG] = "1";
    const host = provisioned();
    const sshd: LoopbackSshd = await startLoopbackSshd(tempDir("zsl-"), host.profile);
    cleanups.push(sshd.stop);
    const controller = controllerFolder();
    const identityFile = path.join(controller, "controller ed25519.pub");
    fs.copyFileSync(identity === "controller" ? sshd.identityFile : sshd.strangerIdentityFile, identityFile);
    // A "wrong" pin is one the owner confirmed by mistake: the carrier runs it, and OpenSSH reports the changed key.
    const confirmed = pinned === "wrong" ? testHostKey() : sshd.hostKey;
    const target: SshCarrierTarget = {
      user: sshd.user, host: "127.0.0.1", port: sshd.port, identityFile,
      pinDirectory: path.join(controller, "ssh pins"), hostKeyAlias: "zeros-loopback", expectedPin: confirmed,
    };
    if (pinned !== "none") expect(recordSshHostPin(target.pinDirectory, target.hostKeyAlias, confirmed)).toBe("recorded");
    const open: OpenCarrier = () => {
      const opened = openSshCarrier(target, { sshPath: sshd.ssh, agentSocket: sshd.agentSocket, sessionDirectory: controller });
      if (!opened.ok) return { evidence: opened.evidence };
      return { client: Client.over(opened.connection.stream), connection: opened.connection };
    };
    return { host, sshd, target, open, controller };
  }

  const endedWith = async (open: OpenCarrier) => {
    const attempt = open();
    if ("evidence" in attempt) return attempt.evidence;
    return attempt.connection.ended;
  };

  it("runs the full fixture journey through real OpenSSH and the forced command, then through a host restart and re-admission", async () => {
    const s = await setup();
    const served = await startServedHost(s.host.profile);
    cleanups.push(served.end);
    const journey = await runCarrierJourney(s.open, s.host);
    await served.end();
    expect(await endedWith(s.open)).toEqual({ kind: "host-not-running" });
    // Restarted, the same paired device key is admitted again through real OpenSSH.
    const restarted = await startServedHost(s.host.profile);
    cleanups.push(restarted.end);
    const back = await admitThrough(s.open, journey.key, journey.controllerId, journey.pin);
    expect(back.principal.controllerId).toBe(journey.controllerId);
    back.session.connection.close();
    expect(await back.session.connection.ended).toMatchObject({ kind: "ended" });
    // Each run's private known_hosts is gone once ssh exits.
    expect(fs.readdirSync(s.controller).filter(name => name.startsWith("zeros-ssh-"))).toEqual([]);
    ran += 1;
  }, 240_000);

  it("applies the signed directory and GitHub consent on an enrolled host through OpenSSH", async () => {
    const { host, sshd, target } = await setup("none");
    const { profile, identity: { hostId, profileId } } = host;
    const before = await startServedHost(profile);
    cleanups.push(before.end);
    async function pair() {
      const accountId = randomUUID();
      const c = await testController(ssh => openSshCarrier(ssh, {
        sshPath: sshd.ssh, agentSocket: sshd.agentSocket, sessionDirectory: c.profile.sshRuns,
      }), { account: accountId, timeoutMs: 30_000 });
      cleanups.push(async () => { c.controller.shutdown(); });
      let code = "";
      const pairing = c.controller.pair({
        ssh: { user: sshd.user, host: "127.0.0.1", port: sshd.port, identityFile: target.identityFile },
        sshPin: sshd.hostKey, controllerName: "Desktop",
        confirmCode: async view => { code = view.code; return true; },
      });
      await Promise.race([waitConfirmed(profile), pairing.then(reply => {
        if (!reply.ok) throw new Error("SSH pairing refused: " + reply.reason + " " + reply.reading?.state);
      })]);
      expect(await reviewOnHost(profile, [code, permissions.join(" "), "yes"])).toBe(0);
      expect((await pairing).ok).toBe(true);
      const { controllerKey, hostKey } = c.store.get(hostId)!;
      const events: RemoteHostEventView[] = [];
      return { accountId, controllerKey, hostKey, events, async connect() {
        const reply = await c.controller.connect(hostId, {
          announce: ["authority", "agent-sessions", "grant-updates"], onEvent: event => events.push(event),
        });
        if (!reply.ok) throw new Error("SSH admission failed: " + reply.reading.state);
        return reply.session;
      } };
    }
    const owner = await pair(), guest = await pair();
    await before.end();
    const opened = openHostProfile({ root: profile });
    const plane = await enroll(opened.hostDb, { hostId, profileId, hostKey: owner.hostKey }, [owner, guest])
      .finally(() => opened.release());
    plane.publish({ members: plane.facts.members.map(member => member.accountId !== guest.accountId ? member : {
      ...member, projects: member.projects.map(p => ({ ...p, capabilities: p.capabilities.filter(c => c !== "commit-local") })),
    }) });
    const served = await startServedHost(profile);
    cleanups.push(served.end);
    await expect.poll(() => plane.asked.some(q => q.after === plane.facts.revision), { timeout: 10_000 }).toBe(true);
    const project = "example/web";
    expect((await callHostAdmin(profile, { op: "repositories.github", repositoryId: "web", project })).ok).toBe(true);
    const first = await owner.connect(), second = await guest.connect();
    const { workspaceId } = result<{ workspaceId: string }>(await first.operate("workspace.create",
      { hostId, kind: "repository", repositoryId: "web" }, {}));
    const dest = { hostId, kind: "workspace" as const, workspaceId };
    expect(await second.read("workspace.list")).toMatchObject({ ok: true, result: { workspaces: [] } });
    expect(await second.read("workspace.get", dest)).toMatchObject({ ok: false, reason: "unknown-workspace" });
    const ask = vi.fn(async () => false);
    const refused = await first.operate("git.push", dest, { project, expectedHead: "a".repeat(40), expectedRemote: null }, ask);
    expect(refused).toMatchObject({ ok: false, reason: "github-declined", operationId: expect.any(String) });
    expect(ask).toHaveBeenCalledWith(expect.any(String), expect.any(String), project, false);
    expect(plane.github).toHaveLength(0);
    const chatId = randomUUID();
    result(await first.operate("chats.upsert", dest, { chat: { chatId, agentId: "fixture" } }));
    result(await first.operate("workspace.share", dest, { visibility: "shared", accounts: [guest.accountId], expectedRevision: 1 }));
    expect(await second.read("workspace.list")).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } });
    const { indexFingerprint } = result<{ indexFingerprint: string }>(await second.read("git.status", dest));
    expect(await second.operate("git.commit", dest, { message: "denied", expectedIndexFingerprint: indexFingerprint }))
      .toMatchObject({ ok: false, reason: "capability-not-granted", started: false });
    const { turnId } = result<{ turnId: string }>(await second.operate("AGENT_PROMPT", dest, { chatId, prompt: "edit" }));
    await expect.poll(() => guest.events.some(e => e.kind === "permission" && e.turnId === turnId)).toBe(true);
    const permission = guest.events.find(e => e.kind === "permission" && e.turnId === turnId);
    if (permission?.kind !== "permission") throw new Error("Missing the running turn's permission");
    plane.publish({ members: plane.facts.members.filter(m => m.accountId !== guest.accountId) });
    await expect.poll(() => owner.events.some(e => e.kind === "done" && e.turnId === turnId && e.stopReason === "interrupted"),
      { timeout: 10_000 }).toBe(true);
    expect((await second.answer({ destination: { hostId, workspaceId }, kind: "permission", turnId,
      requestId: permission.requestId, resolverEpoch: permission.resolverEpoch }, { decision: "allow" })).ok).toBe(false);
    expect((await second.read("workspace.get", dest)).ok).toBe(false);
    expect((await first.read("workspace.get", dest)).ok).toBe(true);
    await served.end();
    const checked = openHostProfile({ root: profile });
    try {
      expect(checked.hostDb.prepare("SELECT 1 FROM remote_receipts WHERE operation_id = ?").get(refused.operationId)).toBeUndefined();
    } finally { checked.release(); }
    ran += 1;
  }, 120_000);

  it("runs the controller client end to end through real OpenSSH: pairing, work, replay, Host not running, resync and Forget", async () => {
    const s = await setup("none");
    const served = await startServedHost(s.host.profile);
    cleanups.push(served.end);
    // The controller's own profile, under the same awkward folder name.
    const userData = path.join(s.controller, "userData");
    fs.mkdirSync(userData, { mode: 0o700 });
    let runs = "";
    const c = await testController(target => openSshCarrier(target, { sshPath: s.sshd.ssh, agentSocket: s.sshd.agentSocket, sessionDirectory: runs }), {
      dir: userData, timeoutMs: 30_000,
    });
    runs = c.profile.sshRuns;
    const sessions: RemoteHostSession[] = [];
    cleanups.push(async () => {
      for (const session of sessions) session.close();
    });

    let code = "";
    const pairing = c.controller.pair({
      ssh: { user: s.sshd.user, host: "127.0.0.1", port: s.sshd.port, identityFile: s.target.identityFile },
      sshPin: s.sshd.hostKey, controllerName: "Loopback Mac",
      confirmCode: async view => {
        code = view.code;
        return true;
      },
    });
    await waitConfirmed(s.host.profile);
    expect(await reviewOnHost(s.host.profile, [code, "read create-workspace run-agent", "yes"])).toBe(0);
    const paired = await pairing;
    if (!paired.ok) throw new Error(`pairing failed: ${paired.reason} ${JSON.stringify(paired.reading)}`);
    const hostId = paired.host.hostId;
    expect(paired.host.grant.repositories).toEqual({ web: ["read", "create-workspace", "run-agent"] });

    const connect = async () => {
      const outcome = await c.controller.connect(hostId);
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.reading));
      sessions.push(outcome.session);
      return outcome.session;
    };
    const first = await connect();
    expect(first.mode).toBe("resynced");
    const created = await first.operate("workspace.create", { kind: "repository", hostId, repositoryId: "web" }, {});
    expect(created.ok).toBe(true);
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    expect(await first.read("workspace.list")).toMatchObject({ ok: true, result: { workspaces: [{ workspaceId }] } });
    // Refused locally: Edit was not granted, so nothing reaches the host.
    expect(await first.operate("git.stage", { kind: "workspace", hostId, workspaceId }, { paths: ["README.md"] }))
      .toEqual({ ok: false, reason: "capability-not-granted" });
    first.close();
    await first.ended;

    const second = await connect();
    expect(second.mode).toBe("replayed");
    second.close();
    await second.ended;

    await served.end();
    expect(await c.controller.connect(hostId)).toEqual({ ok: false, reading: { state: "host-not-running" } });
    const restarted = await startServedHost(s.host.profile);
    cleanups.push(restarted.end);
    const third = await connect();
    expect(third.mode).toBe("resynced");
    expect((third.snapshot as { workspaces: Array<{ workspaceId: string }> }).workspaces.map(row => row.workspaceId)).toEqual([workspaceId]);
    third.close();
    await third.ended;

    // Every ssh run's private known_hosts is gone, and Forget removes this pairing's pin and key.
    expect(fs.readdirSync(c.profile.sshRuns)).toEqual([]);
    c.controller.forget(hostId);
    expect(fs.readdirSync(c.profile.pins)).toEqual([]);
    expect(fs.readdirSync(c.profile.keys)).toEqual([]);
    ran += 1;
  }, 240_000);

  it("tells a changed host key, a missing pin, a refused key and a stopped server apart", async () => {
    const paired = { paired: true };
    expect(remoteHostStateOf(await endedWith((await setup("wrong")).open), paired)).toEqual({ state: "ssh-key-changed" });
    expect(await endedWith((await setup("none")).open)).toEqual({ kind: "ssh-host-key-unpinned" });
    expect(remoteHostStateOf(await endedWith((await setup("right", "stranger")).open), paired)).toEqual({ state: "ssh-access-denied" });
    const closed = await setup();
    // stop() resolves only once sshd exited and its port accepts nothing.
    await closed.sshd.stop();
    expect(remoteHostStateOf(await endedWith(closed.open), paired)).toMatchObject({ state: "unreachable" });
    ran += 1;
  }, 180_000);

  it("adds only its own loopback listener, and ends every session process of an active attachment when it stops", async () => {
    const before = tcpListeners();
    const s = await setup();
    const served = await startServedHost(s.host.profile);
    cleanups.push(served.end);
    const added = tcpListeners().filter(listener => !before.includes(listener));
    // No other loopback sshd suite runs meanwhile (holdLoopbackSshd), so in the designated lane any other new listener came from the fixture.
    if (REQUIRED) expect(added).toEqual([`127.0.0.1:${s.sshd.port}`]);
    else expect(added).toContain(`127.0.0.1:${s.sshd.port}`);

    // An attachment that stays open: the forced command is relaying to the running host.
    const attempt = s.open();
    if ("evidence" in attempt) throw new Error(`carrier refused: ${JSON.stringify(attempt.evidence)}`);
    // A signed-handshake challenge from this host proves the attachment is relaying, not just spawned.
    const { challenge } = await introduce(attempt.client, "admit");
    expect(RemoteChallengeSchema.parse(challenge)).toMatchObject({ hostId: s.host.identity.hostId, profileId: s.host.identity.profileId });
    let sessions: number[] = [];
    for (const deadline = Date.now() + 30_000; !(sessions = s.sshd.sessionProcesses()).length;) {
      if (Date.now() > deadline) throw new Error("no session process appeared");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await s.sshd.stop();
    expect(s.sshd.sessionProcesses()).toEqual([]);
    // The marker scan misses a session process still finishing its exit (environment released, not yet a zombie),
    // so its end is awaited briefly rather than read at once.
    for (const pid of sessions) await vi.waitFor(() => expect(running(pid), String(pid)).toBe(false), { timeout: 5_000, interval: 50 });
    expect(await attempt.connection.ended).toMatchObject({ kind: expect.any(String) });
    const left = tcpListeners().filter(listener => !before.includes(listener));
    if (REQUIRED) expect(left).toEqual([]);
    else expect(left).not.toContain(`127.0.0.1:${s.sshd.port}`);
    ran += 1;
  }, 120_000);

  it("runs only the forced command, whatever the client asks", async () => {
    const s = await setup();
    const known = path.join(s.controller, "known hosts");
    fs.writeFileSync(known, `${s.target.hostKeyAlias} ${s.sshd.hostKey.algorithm} ${s.sshd.hostKey.key}\n`, { mode: 0o600, flag: "wx" });
    // The system client, asked for a shell command, still gets only the helper (here: host not running).
    const run = spawnSync(s.sshd.ssh, [
      "-F", "none", "-o", "BatchMode=yes", "-o", `IdentityFile=${sshConfigPath(s.target.identityFile)}`, "-o", "IdentitiesOnly=yes",
      "-o", `UserKnownHostsFile=${sshConfigPath(known)}`, "-o", `HostKeyAlias=${s.target.hostKeyAlias}`, "-o", "StrictHostKeyChecking=yes",
      "-p", String(s.sshd.port), "-l", s.sshd.user, "127.0.0.1", "echo", "not-the-helper",
    ], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", SSH_AUTH_SOCK: s.sshd.agentSocket }, timeout: 30_000 });
    expect(run.stdout).not.toContain("not-the-helper");
    expect(run.status).toBe(3);
    expect(run.stderr).toContain("zeros-attach: host not running");
    ran += 1;
  }, 120_000);

  it("gives the real client the carrier's exact argument vector, which it reads as one identity file and one known_hosts file", async () => {
    const s = await setup();
    const known = path.join(s.controller, "known hosts");
    // `ssh -G` prints the configuration the real client resolved from these exact arguments, and connects to nothing.
    const run = spawnSync(s.sshd.ssh, ["-G", ...sshCarrierArgs(s.target, s.sshd.hostKey, known)], {
      encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 30_000,
    });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const lines = run.stdout.split("\n");
    // Expanded or not, each is exactly the one path given: never split at the space, cut at `#` or expanded from `%h`.
    const one = (key: string, file: string) => {
      const found = lines.filter(line => line.startsWith(`${key} `));
      expect(found, key).toHaveLength(1);
      expect([`${key} ${file}`, `${key} ${file.replace(/%/g, "%%")}`], key).toContain(found[0]);
    };
    one("userknownhostsfile", known);
    one("identityfile", s.target.identityFile);
    expect(lines).toContain("hostkeyalias zeros-loopback");
    expect(lines).toContain("globalknownhostsfile /dev/null");
    ran += 1;
  }, 120_000);
});
