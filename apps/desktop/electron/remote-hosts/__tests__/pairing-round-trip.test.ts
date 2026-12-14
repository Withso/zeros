// Add a Mac end to end with a fixture host (gate 2.6a): the window's pairing
// client drives Electron main's service over a real controller and a host
// harness, and sees each step main reports; a second window's client gets
// nothing and can answer nothing; gate-off drops everything on the window side.

import { afterEach, describe, expect, it } from "vitest";
import { FULL, settle, startHarness, tempDir, type Harness } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { RemoteHostsService, type RemoteHostsCaller } from "../service";
import { RemotePairingClient, type RemotePairingCommands } from "../../../src/renderer/platform/bridge/remote-host-pairing";
import { SSH, SSH_PIN, socketCarrier, testController } from "./controller-fixtures";

const A = { account: "account-a", session: "session-1" };
const OWNER: RemoteHostsCaller = { contents: 1, document: 0, appWindow: true };
const SECOND: RemoteHostsCaller = { contents: 2, document: 0, appWindow: false };

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.transport.stop();
    h.pairings?.close();
    h.db.close();
  }
});

async function until(check: () => boolean, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await settle(5);
  }
}

/** The window's commands as main's IPC handlers would run them for this caller. */
function commandsFor(service: RemoteHostsService, caller: RemoteHostsCaller): RemotePairingCommands {
  return {
    sshIdentity: async file => service.sshIdentity(caller, file),
    scanSshHost: (host, port) => service.scanSshHost(caller, { host, port }),
    pair: async request => service.startPairing(caller, request as never),
    answer: async (pairingId, go) => service.answerPairing(caller, pairingId, go),
    cancel: async pairingId => service.cancelPairing(caller, pairingId),
    pairings: async () => service.pairingState(caller),
    recover: (alias, controllerId) => service.recoverPairing(caller, alias, controllerId),
    abandon: async alias => service.abandonPairing(caller, alias),
    forget: async hostId => service.forget(caller, hostId),
  };
}

async function setup() {
  const h = await startHarness(tempDir(), { device: {} });
  harnesses.push(h);
  const c = await testController(socketCarrier(() => h.socketPath), { account: A.account, now: () => h.clock.now });
  const clients = new Map<number, RemotePairingClient>();
  const service = new RemoteHostsService({
    controller: () => c.controller,
    authorizer: { entitled: () => true },
    identity: () => A,
    // Main sends to the owner's document only: here, to the client of that window.
    emit: (owner, event) => clients.get(owner.contents)?.apply(event),
    now: () => h.clock.now,
  });
  const window = new RemotePairingClient({ commands: commandsFor(service, OWNER), active: () => true });
  const second = new RemotePairingClient({ commands: commandsFor(service, SECOND), active: () => true });
  clients.set(OWNER.contents, window);
  clients.set(SECOND.contents, second);
  expect(service.setEnabled(OWNER, true)).toEqual({ enabled: true });
  window.enable();
  second.enable();
  return { h, c, service, window, second };
}

describe("Add a Mac from the window", () => {
  it("pairs with a fixture host: the window sees the code, waits, and sees the approved host with its grant", async () => {
    const s = await setup();
    const before = s.window.snapshot();
    const pairingId = await s.window.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac" });
    expect(s.window.snapshot()).not.toBe(before);
    const progress = () => s.window.snapshot().pairings.find(entry => entry.pairingId === pairingId)?.progress;
    await until(() => progress()?.step === "confirm-code", "the code");
    const asked = progress();
    if (asked?.step !== "confirm-code") throw new Error("not asked");
    expect(asked.code.code).toBe(s.h.pairings!.pending()[0]!.comparisonCode);
    // The second window's client hears nothing and can answer nothing.
    expect(s.second.snapshot().pairings).toEqual([]);
    await expect(s.second.answer(pairingId, true)).rejects.toMatchObject({ reason: "not-authorized" });
    await s.window.answer(pairingId, true);
    await until(() => progress()?.step === "waiting", "waiting");
    await until(() => s.h.pairings!.pending()[0]?.state === "confirmed", "the host's confirmed pairing");
    const approved = s.h.pairings!.approve(s.h.pairings!.pending()[0]!.pairingId, { repositories: { web: FULL } });
    expect(approved.ok).toBe(true);
    await until(() => progress()?.step === "approved", "approval");
    expect(progress()).toMatchObject({ step: "approved", host: { grant: { repositories: { web: [...FULL] } } } });
    // Seen: dismissed from the screens; main lists nothing in progress.
    s.window.dismiss(pairingId);
    await s.window.refresh();
    expect(s.window.snapshot()).toEqual({ pairings: [], pending: [] });
  });

  it("a verdict that lands during a revalidation reaches the window after a yes, and the window recovers the pairing", async () => {
    const s = await setup();
    // Only to know when main's run settled; what the window learns comes from main's reports alone.
    let ended = false;
    const pair = s.c.controller.pair.bind(s.c.controller);
    s.c.controller.pair = input => pair(input).finally(() => (ended = true));
    const pairingId = await s.window.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac" });
    const progress = () => s.window.snapshot().pairings.find(entry => entry.pairingId === pairingId)?.progress;
    await until(() => progress()?.step === "confirm-code", "the code");
    await s.window.answer(pairingId, true);
    await until(() => progress()?.step === "waiting", "waiting");
    const token = s.service.suspend()!;
    await until(() => s.h.pairings!.pending()[0]?.state === "confirmed", "the host's confirmed pairing");
    expect(s.h.pairings!.approve(s.h.pairings!.pending()[0]!.pairingId, { repositories: { web: FULL } }).ok).toBe(true);
    await until(() => ended, "main's pairing run to settle");
    expect(progress()?.step).toBe("waiting");
    s.service.resume(token);
    // The window hears the recoverable outcome, and main's list names the same pending pairing.
    await until(() => progress()?.step === "failed", "the held outcome");
    const outcome = progress();
    if (outcome?.step !== "failed" || !outcome.pending) throw new Error("no recoverable outcome");
    expect(outcome.reason).toBe("revalidating");
    await s.window.refresh();
    expect(s.window.snapshot().pending.map(entry => entry.alias)).toEqual([outcome.pending]);
    expect(progress()).toEqual(outcome);
    // The host owner reads the controller id on the host and the window completes the pairing with it.
    const [grant] = s.h.controllers.list();
    await s.window.recover(outcome.pending, grant!.controllerId);
    expect(s.window.snapshot().pending).toEqual([]);
    expect(s.service.hosts(OWNER).hosts).toHaveLength(1);
  });

  it("gate-off on main's side drops the window's pairings, and the window sends nothing more", async () => {
    const s = await setup();
    const pairingId = await s.window.pair({ ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac" });
    await until(() => s.window.snapshot().pairings[0]?.progress.step === "confirm-code", "the code");
    s.service.setEnabled(OWNER, false);
    expect(s.window.snapshot()).toEqual({ pairings: [], pending: [] });
    await expect(s.window.answer(pairingId, true)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    await until(() => s.c.controller.pendingPairings().length === 0, "nothing pending");
  });

  it("ignores a pairing report that is not in main's shapes", async () => {
    const s = await setup();
    const before = s.window.snapshot();
    s.window.apply({ kind: "pairing", pairingId: "x", progress: { step: "approved" } });
    s.window.apply({ kind: "pairing", pairingId: "00000000-0000-4000-8000-000000000001", progress: { step: "confirm-code", code: { code: "ABC" } } });
    expect(s.window.snapshot()).toBe(before);
    // A host shown with anything beyond names, fingerprints and its grant (here an identity path) is not taken either.
    const host = {
      hostId: "00000000-0000-4000-8000-000000000002", name: "studio.local", hostKeyFingerprint: "SHA256:abc",
      sshKeyFingerprint: `SHA256:${"A".repeat(43)}`, lastSeen: null, repositoryLabels: {}, connected: false, state: null,
      grant: { repositories: { web: ["read"] } }, pairing: "c".repeat(32),
    };
    s.window.apply({ kind: "pairing", pairingId: "00000000-0000-4000-8000-000000000003", progress: { step: "approved", host: { ...host, identityFile: "/Users/owner/.ssh/id.pub" } } });
    expect(s.window.snapshot()).toBe(before);
    s.window.apply({ kind: "pairing", pairingId: "00000000-0000-4000-8000-000000000003", progress: { step: "approved", host } });
    expect(s.window.snapshot()).not.toBe(before);
  });
});
