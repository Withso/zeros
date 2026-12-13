// Add a Mac through Electron main (gate 2.6a, fixture): a pairing belongs to
// the owner's document that started it, only that document answers or
// cancels it, its steps reach only that document, and anything that ends the
// admission (gate-off, account change, a closed window) stops it at whatever
// step it is, leaving no key, pin or record unless the host may already have
// committed. Forget removes the host's pin and key.

import { readdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FULL, settle, startHarness, tempDir, type Harness } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { deviceKeyFingerprint } from "../../../src/engine/host/device-key-fingerprint";
import {
  RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity, type RemotePairingProgress,
} from "../service";
import { SSH, SSH_PIN, socketCarrier, testController, type TestController } from "./controller-fixtures";
import { testHostKey } from "./ssh-keys";
import { sshKeyFingerprint } from "../ssh-enrollment";

const A = { account: "account-a", session: "session-1" };
const B = { account: "account-b", session: "session-1" };
const OWNER: RemoteHostsCaller = { contents: 1, document: 0, appWindow: true };
const SECOND: RemoteHostsCaller = { contents: 2, document: 0, appWindow: false };
const REQUEST = { ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac" };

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

async function setup() {
  const h = await startHarness(tempDir(), { device: {} });
  harnesses.push(h);
  const carrier = socketCarrier(() => h.socketPath);
  const c: TestController = await testController(carrier, { account: A.account, now: () => h.clock.now });
  const other: TestController = await testController(carrier, { dir: c.dir, account: B.account, sealing: c.sealing, now: () => h.clock.now });
  const emitted: Array<{ owner: { contents: number; document: number; account: string }; event: RemoteHostsEvent }> = [];
  const account = { key: A as RemoteHostsIdentity | null };
  const service = new RemoteHostsService({
    controller: id => (id === A.account ? c.controller : id === B.account ? other.controller : null),
    authorizer: { entitled: () => true },
    identity: () => account.key,
    emit: (owner, event) => emitted.push({ owner, event }),
    now: () => h.clock.now,
  });
  const steps = (pairingId: string): RemotePairingProgress[] => emitted.flatMap(({ event }) =>
    event.kind === "pairing" && event.pairingId === pairingId ? [event.progress] : []);
  const step = (pairingId: string) => steps(pairingId).at(-1)?.step;
  const files = () => ({ pins: readdirSync(c.profile.pins), keys: readdirSync(c.profile.keys) });
  return { h, c, other, service, emitted, account, steps, step, files };
}

/** Starts a pairing as the owner and waits until the owner is asked to compare the code. */
async function started(s: Awaited<ReturnType<typeof setup>>) {
  expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
  const outcome = s.service.startPairing(OWNER, REQUEST);
  expect(outcome).toMatchObject({ ok: true, pairingId: expect.any(String) });
  const pairingId = outcome.pairingId!;
  await until(() => s.step(pairingId) === "confirm-code", "the code");
  return pairingId;
}

/** Approves the confirmed pairing on the host, as its owner would. */
async function approveOnHost(h: Harness) {
  await until(() => h.pairings!.pending()[0]?.state === "confirmed", "the host's confirmed pairing");
  const approved = h.pairings!.approve(h.pairings!.pending()[0]!.pairingId, { repositories: { web: FULL } });
  if (!approved.ok) throw new Error(approved.reason);
}

describe("Add a Mac through main", () => {
  it("pairs: the code with both device keys as the host shows them, then waiting, then approved with the host's grant", async () => {
    const s = await setup();
    const pairingId = await started(s);
    const asked = s.steps(pairingId).at(-1);
    if (asked?.step !== "confirm-code") throw new Error("not asked");
    const offered = s.h.pairings!.pending()[0]!;
    expect(asked.code.code).toBe(offered.comparisonCode);
    expect(asked.code.hostKeyFingerprint).toBe(deviceKeyFingerprint(offered.hostKey));
    expect(asked.code.controllerKeyFingerprint).toBe(deviceKeyFingerprint(offered.controllerKey));
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
    await approveOnHost(s.h);
    await until(() => s.step(pairingId) === "approved", "approval");
    const approved = s.steps(pairingId).at(-1);
    expect(approved).toMatchObject({ step: "approved", host: { connected: false, grant: { repositories: { web: [...FULL] } } } });
    // The window hears the new host list, and the pairing is no longer in progress.
    expect(s.service.hosts(OWNER).hosts).toHaveLength(1);
    expect(s.service.pairingState(OWNER)).toEqual({ ok: true, result: { active: [], pending: [] } });
    // Nothing about keys or SSH reaches the window: only fingerprints.
    expect(JSON.stringify(s.emitted)).not.toContain(SSH_PIN.key);
    expect(JSON.stringify(s.emitted)).not.toContain(offered.controllerKey);
  });

  it("only the document that started a pairing answers or cancels it; another window and an unknown id are refused", async () => {
    const s = await setup();
    const pairingId = await started(s);
    expect(s.service.answerPairing(SECOND, pairingId, true)).toEqual({ ok: false, reason: "not-authorized" });
    expect(s.service.cancelPairing(SECOND, pairingId)).toEqual({ ok: false, reason: "not-authorized" });
    expect(s.service.pairingState(SECOND)).toEqual({ ok: false, reason: "not-authorized" });
    expect(s.service.answerPairing(OWNER, "00000000-0000-4000-8000-000000000000", true)).toEqual({ ok: false, reason: "not-found" });
    expect(s.service.startPairing(SECOND, REQUEST)).toEqual({ ok: false, reason: "not-authorized" });
    // Every pairing step went to the owner's document only.
    expect(s.emitted.every(entry => entry.owner.contents === OWNER.contents && entry.owner.document === OWNER.document)).toBe(true);
    expect(s.service.pairingState(OWNER)).toMatchObject({ ok: true, result: { active: [{ pairingId, progress: { step: "confirm-code" } }] } });
    // The owner's no cancels: nothing is left behind.
    expect(s.service.answerPairing(OWNER, pairingId, false)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "failed", "the cancel");
    expect(s.steps(pairingId).at(-1)).toMatchObject({ step: "failed", reason: "cancelled" });
    await until(() => s.files().pins.length === 0 && s.files().keys.length === 0, "the pairing's files to go");
    expect(s.c.controller.pendingPairings()).toEqual([]);
  });

  it("refuses an answer while the account's authorization is read again", async () => {
    const s = await setup();
    const pairingId = await started(s);
    const token = s.service.suspend()!;
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: false, reason: "revalidating" });
    s.service.resume(token);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
  });
});

describe("ending the admission stops a pairing in progress", () => {
  it("gate-off while the owner compares the code: no confirmation leaves, nothing is left, no later step reaches a window", async () => {
    const s = await setup();
    const pairingId = await started(s);
    const seen = s.emitted.length;
    expect(s.service.setEnabled(OWNER, false)).toEqual({ enabled: false });
    await until(() => s.files().pins.length === 0 && s.files().keys.length === 0, "the pairing's files to go");
    expect(s.h.pairings!.pending().every(pairing => pairing.state !== "confirmed")).toBe(true);
    expect(s.c.controller.pendingPairings()).toEqual([]);
    expect(s.emitted.slice(seen).map(entry => entry.event)).toEqual([{ kind: "hosts", enabled: false, hosts: [] }]);
    // An immediate re-enable starts fresh.
    expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: false, reason: "not-found" });
    expect(s.service.pairingState(OWNER)).toEqual({ ok: true, result: { active: [], pending: [] } });
  });

  it("an account change while the key is being created: the old run launches nothing and leaves nothing", async () => {
    const s = await setup();
    expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    const create = s.c.keys.create.bind(s.c.keys);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let reached = false;
    s.c.keys.create = async alias => {
      reached = true;
      await gate;
      return create(alias);
    };
    const opened = s.h.pairings!.pending().length;
    const { pairingId } = s.service.startPairing(OWNER, REQUEST);
    await until(() => reached, "key creation");
    s.account.key = B;
    s.service.accountChanged();
    release();
    await until(() => s.files().pins.length === 0 && s.files().keys.length === 0, "the pairing's files to go");
    expect(s.h.pairings!.pending()).toHaveLength(opened);
    expect(s.steps(pairingId!)).toEqual([]);
    expect(s.c.controller.pendingPairings()).toEqual([]);
  });

  it("an account change while waiting for the host: the pairing stays pending, to be recovered, and no approval reaches a window", async () => {
    const s = await setup();
    const pairingId = await started(s);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
    s.account.key = B;
    s.service.accountChanged();
    await until(() => s.c.controller.pendingPairings().length === 1 && s.files().keys.length === 1, "the stopped pairing to settle");
    expect(s.steps(pairingId).map(step => step.step)).toEqual(["confirm-code", "waiting"]);
    // B sees none of it.
    expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
    expect(s.service.pairingState(OWNER)).toEqual({ ok: true, result: { active: [], pending: [] } });
  });

  it("the owner's window closing mid-pairing stops it the same way", async () => {
    const s = await setup();
    const pairingId = await started(s);
    const seen = s.emitted.length;
    s.service.contentsEnded(OWNER.contents);
    await until(() => s.files().pins.length === 0 && s.files().keys.length === 0, "the pairing's files to go");
    expect(s.emitted.length).toBe(seen);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: false, reason: "feature-off" });
  });
});

describe("paired hosts", () => {
  it("Forget removes the host's record, SSH pin and device key, and the window hears an empty list", async () => {
    const s = await setup();
    const pairingId = await started(s);
    s.service.answerPairing(OWNER, pairingId, true);
    await approveOnHost(s.h);
    await until(() => s.step(pairingId) === "approved", "approval");
    expect(s.files().pins).toHaveLength(1);
    expect(s.files().keys).toHaveLength(1);
    const hostId = s.service.hosts(OWNER).hosts[0]!.hostId;
    expect(s.service.forget(SECOND, hostId)).toEqual({ ok: false, reason: "not-authorized" });
    expect(s.service.forget(OWNER, hostId)).toEqual({ ok: true });
    expect(s.files()).toEqual({ pins: [], keys: [] });
    expect(s.service.hosts(OWNER).hosts).toEqual([]);
    expect(s.emitted.at(-1)?.event).toEqual({ kind: "hosts", enabled: true, hosts: [] });
    expect(s.service.forget(OWNER, hostId)).toEqual({ ok: false, reason: "not-paired" });
  });

  it("abandons a pending pairing it will not recover", async () => {
    const s = await setup();
    const pairingId = await started(s);
    s.service.answerPairing(OWNER, pairingId, true);
    await until(() => s.step(pairingId) === "waiting", "waiting");
    s.service.setEnabled(OWNER, false);
    await until(() => s.c.controller.pendingPairings().length === 1, "the stopped pairing");
    s.service.setEnabled(OWNER, true);
    const alias = s.c.controller.pendingPairings()[0]!.alias;
    expect(s.service.abandonPairing(SECOND, alias)).toEqual({ ok: false, reason: "not-authorized" });
    expect(s.service.abandonPairing(OWNER, alias)).toEqual({ ok: true });
    expect(s.files()).toEqual({ pins: [], keys: [] });
    expect(s.service.abandonPairing(OWNER, alias)).toEqual({ ok: false, reason: "not-pending" });
  });
});

describe("the SSH steps before pairing", () => {
  it("reads only the public half of the owner's SSH identity, from a .pub regular file", async () => {
    const s = await setup();
    s.service.setEnabled(OWNER, true);
    const dir = tempDir("zrc-ssh-");
    const identity = testHostKey();
    const file = path.join(dir, "zeros_controller.pub");
    writeFileSync(file, `${identity.algorithm} ${identity.key} owner@studio\n`);
    expect(s.service.sshIdentity(OWNER, file)).toEqual({
      ok: true, result: { algorithm: identity.algorithm, key: identity.key, fingerprint: sshKeyFingerprint(identity.key) },
    });
    expect(s.service.sshIdentity(SECOND, file)).toEqual({ ok: false, reason: "not-authorized" });
    expect(s.service.sshIdentity(OWNER, path.join(dir, "zeros_controller"))).toEqual({ ok: false, reason: "not-public-key" });
    const link = path.join(dir, "link.pub");
    symlinkSync(file, link);
    expect(s.service.sshIdentity(OWNER, link)).toEqual({ ok: false, reason: "unreadable" });
    writeFileSync(path.join(dir, "bad.pub"), "ssh-ed25519 not-a-key\n");
    expect(s.service.sshIdentity(OWNER, path.join(dir, "bad.pub"))).toEqual({ ok: false, reason: "unsupported-key" });
  });

  it("scans the host's SSH keys only for the owner, and only where a controller exists", async () => {
    const key = { ...testHostKey(), fingerprint: "" };
    key.fingerprint = sshKeyFingerprint(key.key);
    const scanned: Array<{ host: string; port: number }> = [];
    const service = (controller: boolean) => new RemoteHostsService({
      controller: () => (controller ? ({ paired: () => [] } as never) : null), authorizer: { entitled: () => true }, identity: () => A,
      emit: () => {}, scanSshHost: async target => {
        scanned.push(target);
        return { ok: true, keys: [key] };
      },
    });
    const live = service(true);
    live.setEnabled(OWNER, true);
    expect(await live.scanSshHost(OWNER, { host: "studio.local", port: 22 })).toEqual({ ok: true, result: { keys: [key] } });
    expect(await live.scanSshHost(SECOND, { host: "studio.local", port: 22 })).toEqual({ ok: false, reason: "not-authorized" });
    const production = service(false);
    production.setEnabled(OWNER, true);
    expect(await production.scanSshHost(OWNER, { host: "studio.local", port: 22 })).toEqual({ ok: false, reason: "not-available" });
    expect(production.startPairing(OWNER, REQUEST)).toEqual({ ok: false, reason: "not-available" });
    expect(scanned).toEqual([{ host: "studio.local", port: 22 }]);
  });
});
