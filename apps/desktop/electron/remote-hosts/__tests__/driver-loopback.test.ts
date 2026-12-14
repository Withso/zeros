// The controller test driver's whole journey through a real loopback sshd
// (Linux fixture evidence, not native macOS proof): the system's ssh-keyscan
// finds the host key, real OpenSSH carries the pairing and the long-lived
// connection, and the forced command serves the host's attach helper. The
// designated CI lane (scripts/ci/remote-ssh-loopback.sh) sets
// ZEROS_REQUIRE_LOOPBACK_SSHD=1, so a run that can't reach real OpenSSH fails
// there instead of skipping.

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { loopbackSshdAvailability, startLoopbackSshd } from "./loopback-sshd";
import { startServedHost } from "./journey";
import { runDriverJourney } from "./driver-journey";

const availability = loopbackSshdAvailability();
const REQUIRED = process.env.ZEROS_REQUIRE_LOOPBACK_SSHD === "1";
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
afterAll(() => {
  if (REQUIRED && ran !== 1) throw new Error("the driver's real OpenSSH journey did not run");
});

describe("loopback sshd for the driver", () => {
  it("reports whether real OpenSSH can run here, and fails where the run requires it", () => {
    console.info(availability.available ? "loopback sshd: available" : `loopback sshd: skipped, ${availability.reason}`);
    if (REQUIRED) expect(availability).toEqual({ available: true });
  });
});

describe.skipIf(!availability.available)("the controller test driver through a real loopback sshd (Linux fixture)", () => {
  it("scans, pairs, works in one long connection, reconnects, resyncs in a new process, forgets and cleans up", async () => {
    process.env[FLAG] = "1";
    const host = provisioned();
    const sshd = await startLoopbackSshd(tempDir("zdl-"), host.profile);
    cleanups.push(sshd.stop);
    const served = await startServedHost(host.profile);
    cleanups.push(served.end);
    const identityFile = path.join(tempDir("zdl-"), "driver ed25519.pub");
    fs.copyFileSync(sshd.identityFile, identityFile);
    await runDriverJourney({
      host,
      env: { ZEROS_REMOTE_DRIVER: "1", ZEROS_REMOTE_LIVE_ADMISSION: "1" },
      ssh: { sshPath: sshd.ssh, agentSocket: sshd.agentSocket },
      target: { user: sshd.user, host: "127.0.0.1", port: sshd.port },
      identityFile,
      hostKey: sshd.hostKey,
      scan: true,
    });
    ran += 1;
  }, 240_000);
});
