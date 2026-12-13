import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { Client } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { remoteHostStateOf } from "../connection-state";
import { openSshCarrier, recordSshHostPin, type SshCarrierTarget } from "../ssh-carrier";
import { loopbackSshdAvailability, startLoopbackSshd, type LoopbackSshd } from "./loopback-sshd";
import { runCarrierJourney, startServedHost, type OpenCarrier } from "./journey";

const availability = loopbackSshdAvailability();
const FLAG = "ZEROS_HOST_DEVICE_ADMISSION";
const saved = process.env[FLAG];
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await cleanUpHostProcesses();
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});

describe("loopback sshd fixture availability", () => {
  it("reports whether real OpenSSH can run here, and never installs it", () => {
    // Surfaced in the run's output so a skipped suite is never mistaken for a pass.
    console.info(availability.available ? "loopback sshd: available" : `loopback sshd: skipped, ${availability.reason}`);
    expect(typeof availability.available).toBe("boolean");
  });
});

describe.skipIf(!availability.available)("the SSH carrier through a real loopback sshd (Linux fixture)", () => {
  async function setup(pinned: "right" | "wrong" | "none" = "right", identity: "controller" | "stranger" = "controller") {
    process.env[FLAG] = "1";
    const host = provisioned();
    const sshd: LoopbackSshd = await startLoopbackSshd(tempDir("zsl-"), host.profile);
    cleanups.push(sshd.stop);
    const controller = tempDir("zsc-");
    const target: SshCarrierTarget = {
      user: sshd.user, host: "127.0.0.1", port: sshd.port,
      identityFile: identity === "controller" ? sshd.identityFile : sshd.strangerIdentityFile,
      knownHostsFile: path.join(controller, "known_hosts"), hostKeyAlias: "zeros-loopback",
    };
    if (pinned === "right") recordSshHostPin(target.knownHostsFile, target.hostKeyAlias, sshd.hostKey);
    if (pinned === "wrong") recordSshHostPin(target.knownHostsFile, target.hostKeyAlias, { algorithm: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAIGq9QfJcI0yRk0Tqv1xYz3lmyQbH8C9p7bZ0QfY0aB1c" });
    const open: OpenCarrier = () => {
      const opened = openSshCarrier(target, { sshPath: sshd.ssh, agentSocket: sshd.agentSocket });
      if (!opened.ok) return { evidence: opened.evidence };
      return { client: Client.over(opened.connection.stream), connection: opened.connection };
    };
    return { host, sshd, target, open };
  }

  const endedWith = async (open: OpenCarrier) => {
    const attempt = open();
    if ("evidence" in attempt) return attempt.evidence;
    return attempt.connection.ended;
  };

  it("runs the full fixture journey through real OpenSSH and the forced command", async () => {
    const s = await setup();
    const served = await startServedHost(s.host.profile);
    cleanups.push(served.end);
    await runCarrierJourney(s.open, s.host);
    await served.end();
    expect(await endedWith(s.open)).toEqual({ kind: "host-not-running" });
  }, 180_000);

  it("tells a changed host key, a missing pin, a refused key and a closed port apart", async () => {
    expect(remoteHostStateOf(await endedWith((await setup("wrong")).open))).toEqual({ state: "ssh-key-changed" });
    expect(await endedWith((await setup("none")).open)).toEqual({ kind: "ssh-host-key-unpinned" });
    expect(remoteHostStateOf(await endedWith((await setup("right", "stranger")).open))).toEqual({ state: "ssh-access-denied" });
    const closed = await setup();
    await closed.sshd.stop();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(remoteHostStateOf(await endedWith(closed.open))).toMatchObject({ state: "unreachable" });
  }, 180_000);

  it("runs only the forced command, whatever the client asks", async () => {
    const s = await setup();
    // The system client, asked for a shell command, still gets only the helper (here: host not running).
    const run = spawnSync(s.sshd.ssh, [
      "-F", "none", "-o", "BatchMode=yes", "-o", `IdentityFile=${s.target.identityFile}`, "-o", "IdentitiesOnly=yes",
      "-o", `UserKnownHostsFile=${s.target.knownHostsFile}`, "-o", `HostKeyAlias=${s.target.hostKeyAlias}`, "-o", "StrictHostKeyChecking=yes",
      "-p", String(s.sshd.port), "-l", s.sshd.user, "127.0.0.1", "echo", "not-the-helper",
    ], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", SSH_AUTH_SOCK: s.sshd.agentSocket }, timeout: 30_000 });
    expect(run.stdout).not.toContain("not-the-helper");
    expect(run.status).toBe(3);
    expect(run.stderr).toContain("zeros-attach: host not running");
  }, 120_000);
});
