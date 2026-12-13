import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanUpHostProcesses, provisioned, tempDir } from "../../../src/engine/host/__tests__/host-process-fixtures";
import { Client } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { remoteHostStateOf } from "../connection-state";
import { openSshCarrier, recordSshHostPin, type SshCarrierTarget } from "../ssh-carrier";
import { relayingSsh } from "./fake-ssh";
import { admitThrough, runCarrierJourney, startServedHost, type OpenCarrier } from "./journey";

const FLAG = "ZEROS_HOST_DEVICE_ADMISSION";
const saved = process.env[FLAG];
const ends: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const end of ends.splice(0)) await end();
  await cleanUpHostProcesses();
  if (saved === undefined) delete process.env[FLAG];
  else process.env[FLAG] = saved;
});

/**
 * The carrier with a fake ssh that relays to the attach helper directly, as
 * the host's sshd would run it as the forced command. No sshd is needed, so
 * this journey runs everywhere; the loopback sshd test runs the same journey
 * through real OpenSSH where it is installed.
 */
function relayCarrier(profile: string): { open: OpenCarrier; argvOf: () => string[] | null } {
  const controller = tempDir("zsj-");
  const relay = relayingSsh(controller, profile, { askedProfile: path.join(controller, "not-this-profile") });
  const target: SshCarrierTarget = {
    user: "owner", host: "studio.local", port: 22,
    identityFile: path.join(controller, "controller_ed25519.pub"),
    pinDirectory: path.join(controller, "pins"),
    hostKeyAlias: "zeros-host-journey",
  };
  recordSshHostPin(target.pinDirectory, target.hostKeyAlias, { algorithm: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAIGq9QfJcI0yRk0Tqv1xYz3lmyQbH8C9p7bZ0QfY0aB1c" });
  const open: OpenCarrier = () => {
    const opened = openSshCarrier(target, { sshPath: relay.path, agentSocket: null });
    if (!opened.ok) return { evidence: opened.evidence };
    return { client: Client.over(opened.connection.stream), connection: opened.connection };
  };
  return { open, argvOf: relay.argv };
}

describe("a full fixture journey through the SSH carrier (fake-ssh relay)", () => {
  it("pairs, is approved, admits with its device key, creates a worktree, edits, diffs and reconnects; then reports the host not running", async () => {
    process.env[FLAG] = "1";
    const host = provisioned();
    const served = await startServedHost(host.profile);
    ends.push(served.end);
    const carrier = relayCarrier(host.profile);

    const journey = await runCarrierJourney(carrier.open, host);
    // Every run used the carrier's own argument vector, with no remote command.
    expect(carrier.argvOf()!.slice(0, 2)).toEqual(["-F", "none"]);
    expect(carrier.argvOf()!.at(-1)).toBe("studio.local");

    // The host stops: the next attempt is Host not running, from the helper's own evidence.
    await served.end();
    const attempt = carrier.open();
    if ("evidence" in attempt) throw new Error(attempt.evidence.kind);
    const evidence = await attempt.connection.ended;
    expect(evidence).toEqual({ kind: "host-not-running" });
    expect(remoteHostStateOf(evidence, { paired: true })).toEqual({ state: "host-not-running" });

    // Restarted, the same paired key is admitted again.
    const restarted = await startServedHost(host.profile);
    ends.push(restarted.end);
    const back = await admitThrough(carrier.open, journey.key, journey.controllerId, journey.pin);
    expect(back.principal.controllerId).toBe(journey.controllerId);
    back.session.connection.close();
    expect(await back.session.connection.ended).toMatchObject({ kind: "ended" });
  }, 120_000);
});
