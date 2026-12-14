// The controller test driver's whole journey through the SSH carrier, with a
// fake ssh that relays to a served host's attach helper. The same journey runs
// through a real loopback sshd in driver-loopback.test.ts.

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "vitest";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { relayingSsh } from "./fake-ssh";
import { startServedHost } from "./journey";
import { runDriverJourney } from "./driver-journey";
import { testHostKey } from "./ssh-keys";

const FLAG = "ZEROS_HOST_DEVICE_ADMISSION";
const saved = process.env[FLAG];
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
  await cleanUpHostProcesses();
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});

describe("the controller test driver through the SSH carrier (fake-ssh relay to a served host)", () => {
  it("inits, pairs with the owner's approval on the host, works in one long connection, reconnects, resyncs in a new process, forgets and cleans up", async () => {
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
