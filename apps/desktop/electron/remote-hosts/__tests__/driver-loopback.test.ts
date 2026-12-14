// The controller test driver's whole journey through a real loopback sshd
// (Linux fixture evidence, not native macOS proof): the system's ssh-keyscan
// finds the host key, real OpenSSH carries the pairing and the long-lived
// connection, and the forced command serves the host's attach helper. The
// authorized_keys line is the one the host fixture helper's `enroll` prints,
// with the checkout, node and host profile all at paths holding spaces and
// apostrophes, so sshd itself proves the line's quoting. The
// designated CI lane (scripts/ci/remote-ssh-loopback.sh) sets
// ZEROS_REQUIRE_LOOPBACK_SSHD=1, so a run that can't reach real OpenSSH fails
// there instead of skipping.

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { restrictedKeyLine } from "../../../src/engine/host/fixture-entry";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { REPO_ROOT } from "./fake-ssh";
import { holdLoopbackSshd, loopbackSshdAvailability, startLoopbackSshd } from "./loopback-sshd";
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
let held: (() => void) | null = null;
beforeAll(async () => {
  if (availability.available) held = await holdLoopbackSshd();
}, 16 * 60_000);
afterAll(() => {
  held?.();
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
  it("scans, pairs, works in one long connection, reconnects, resyncs in a new process, is refused on a changed host key and after a revoke, forgets and cleans up", async () => {
    process.env[FLAG] = "1";
    const host = provisioned({ profileName: "the host's profile" });
    const odd = path.join(tempDir("zdl-"), "it's a dir");
    fs.mkdirSync(odd);
    const checkout = path.join(odd, "the checkout's link");
    fs.symlinkSync(REPO_ROOT, checkout);
    const sshd = await startLoopbackSshd(tempDir("zdl-"), host.profile, {
      // The fixture tracks its sessions by a marker in their environment: node is reached through a wrapper that adds it.
      keyLine: ({ marker, publicKey }) => {
        const node = path.join(odd, "node 'wrapped'");
        const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
        fs.writeFileSync(node, `#!/bin/sh\nexec /usr/bin/env ${marker} ${quote(process.execPath)} "$@"\n`, { mode: 0o700, flag: "wx" });
        return restrictedKeyLine(host.profile, publicKey, { node, checkout });
      },
    });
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
      changeHostKey: sshd.changeHostKey,
    });
    ran += 1;
  }, 240_000);
});
