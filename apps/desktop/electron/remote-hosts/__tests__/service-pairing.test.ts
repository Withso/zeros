// Add a Mac through Electron main (gate 2.6a, fixture): a pairing belongs to
// the owner's document that started it, only that document answers or
// cancels it, its steps reach only that document, and anything that ends the
// admission (gate-off, account change, a closed window) stops it at whatever
// step it is, leaving no key, pin or record unless the host may already have
// committed. Forget removes the host's pin and key.

import { randomUUID } from "node:crypto";
import { readdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FULL, settle, startHarness, tempDir, type Harness } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { deviceKeyFingerprint } from "../../../src/engine/host/device-key-fingerprint";
import {
  RemoteHostsService, type RemoteHostsCaller, type RemoteHostsEvent, type RemoteHostsIdentity, type RemotePairingProgress,
} from "../service";
import { SSH, SSH_PIN, socketCarrier, testController, type CarrierScript, type DropGate, type TestController } from "./controller-fixtures";
import { fakeOverdue, fakeEndings, fakeReconnects } from "./fake-host";
import { testHostKey } from "./ssh-keys";
import { readSshIdentity, sshKeyFingerprint, type SshHostScanner } from "../ssh-enrollment";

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

async function setup(options: { gate?: DropGate; script?: CarrierScript; scanSshHost?: SshHostScanner; github?: ConstructorParameters<typeof RemoteHostsService>[0]["github"] } = {}) {
  const h = await startHarness(tempDir(), { device: {} });
  harnesses.push(h);
  const carrier = socketCarrier(() => h.socketPath, options.gate, options.script);
  const c: TestController = await testController(carrier, {
    account: A.account, now: () => h.clock.now,
  });
  const other: TestController = await testController(carrier, { dir: c.dir, account: B.account, sealing: c.sealing, now: () => h.clock.now });
  const emitted: Array<{ owner: { contents: number; document: number; account: string }; event: RemoteHostsEvent }> = [];
  /** `probe` sees every identity read, which is how main checks the owner before it hands a result back. */
  const account = { key: A as RemoteHostsIdentity | null, entitled: true, probe: null as (() => void) | null };
  const service = new RemoteHostsService({
    controller: id => (id === A.account ? c.controller : id === B.account ? other.controller : null),
    authorizer: { entitled: () => account.entitled },
    identity: () => {
      account.probe?.();
      return account.key;
    },
    emit: (owner, event) => emitted.push({ owner, event }),
    now: () => h.clock.now,
    readSshIdentity,
    ...(options.scanSshHost ? { scanSshHost: options.scanSshHost } : {}),
    ...(options.github && { github: options.github }),
  });
  const steps = (pairingId: string): RemotePairingProgress[] => emitted.flatMap(({ event }) =>
    event.kind === "pairing" && event.pairingId === pairingId ? [event.progress] : []);
  const step = (pairingId: string) => steps(pairingId).at(-1)?.step;
  const files = () => ({ pins: readdirSync(c.profile.pins), keys: readdirSync(c.profile.keys) });
  return { h, c, other, carrier, service, emitted, account, steps, step, files };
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
    expect(s.service.hosts(OWNER).hosts).toMatchObject([{ reconnects: true }]);
    expect(s.service.pairingState(OWNER)).toEqual({ ok: true, result: { active: [], pending: [] } });
    await until(() => s.service.hosts(OWNER).hosts[0]!.connected, "the new computer to connect by itself");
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

it("takes the person's word for GitHub only from the window that added the computer, for that computer, once", async () => {
  const github = { connected: vi.fn(async () => {}), used: vi.fn(async () => {}), first: vi.fn(async () => ["me/web"]), shown: vi.fn(async () => {}) };
  const s = await setup({ github }), pairingId = await started(s);
  s.service.answerPairing(OWNER, pairingId, true);
  await approveOnHost(s.h);
  await until(() => s.step(pairingId) === "approved", "approval");
  const { hostId } = s.service.hosts(OWNER).hosts[0]!;
  for (const shown of [false, true]) {
    for (const [caller, id] of [[SECOND, hostId], [{ ...OWNER, contents: 9 }, hostId], [{ ...OWNER, document: 9 }, hostId], [OWNER, randomUUID()]] as const)
      expect(await s.service.githubAdded(caller, id, shown)).toEqual([]);
  }
  expect([github.first.mock.calls, github.shown.mock.calls]).toEqual([[], []]);
  expect(await s.service.githubAdded(OWNER, hostId, false)).toEqual(["me/web"]);
  for (const _ of [1, 2]) expect(await s.service.githubAdded(OWNER, hostId, true)).toEqual([]);
  expect([github.first.mock.calls, github.shown.mock.calls]).toEqual([[[hostId]], [[hostId]]]);
});

it("takes no word for it from a window that opened anew since", async () => {
  const github = { connected: vi.fn(async () => {}), used: vi.fn(async () => {}), first: vi.fn(async () => ["me/web"]), shown: vi.fn(async () => {}) };
  const s = await setup({ github }), pairingId = await started(s), anew = { ...OWNER, document: 9 };
  s.service.answerPairing(OWNER, pairingId, true);
  await approveOnHost(s.h);
  await until(() => s.step(pairingId) === "approved", "approval");
  const { hostId } = s.service.hosts(OWNER).hosts[0]!;
  expect(await s.service.githubAdded(OWNER, hostId, false)).toEqual(["me/web"]);
  expect(s.service.setEnabled(anew, true)).toEqual({ enabled: true });
  expect(s.service.hosts(anew).hosts).toHaveLength(1);
  expect(await s.service.githubAdded(anew, hostId, true)).toEqual([]);
  expect(github.shown).not.toHaveBeenCalled();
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
    const { pairing } = s.service.hosts(OWNER).hosts[0]!;
    expect(s.service.forget(OWNER, hostId, "0".repeat(32))).toEqual({ ok: false, reason: "binding-changed" });
    expect(s.files().keys).toHaveLength(1);
    expect(s.service.forget(OWNER, hostId, pairing)).toEqual({ ok: true });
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
      controller: () => (controller ? ({ paired: () => [], noAccess: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), addedAgain: fakeReconnects(), reconnects: fakeReconnects(), overdue: fakeOverdue() } as never) : null), authorizer: { entitled: () => true }, identity: () => A,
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

describe("cancelling while the host decides (review 19)", () => {
  it("a cancel that races the host's approval: the approval wins and the host is paired, nothing discarded", async () => {
    const gate: DropGate = { dropNext: false };
    const sent: string[] = [];
    const s = await setup({ gate, script: { outbound: frame => void sent.push(String(frame.type)) } });
    const pairingId = await started(s);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
    await until(() => s.h.pairings!.pending()[0]?.state === "confirmed", "the host's confirmed pairing");
    // The owner cancels, but the host's owner approves before the cancel reaches the host.
    gate.dropNext = true;
    expect(s.service.cancelPairing(OWNER, pairingId)).toEqual({ ok: true });
    await until(() => sent.includes("pair-cancel") && !gate.dropNext, "the signed cancel, lost on the way");
    await approveOnHost(s.h);
    // The cancel only asked: the host's verdict decides, and it approved.
    await until(() => s.step(pairingId) === "approved", "the approval");
    expect(s.service.hosts(OWNER).hosts).toEqual([expect.objectContaining({ grant: { repositories: { web: [...FULL] } } })]);
    expect(s.c.controller.pendingPairings()).toEqual([]);
    expect(s.files()).toEqual({ pins: [expect.any(String)], keys: [expect.any(String)] });
  });

  it("a verdict lost after the host approved: the cancelled pairing stays pending and the owner recovers it", async () => {
    let dropVerdicts = true;
    const s = await setup({
      script: { inbound: frame => (dropVerdicts && frame.type === "pair-verdict" ? [] : "pass") },
    });
    const pairingId = await started(s);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
    await approveOnHost(s.h);
    expect(s.service.cancelPairing(OWNER, pairingId)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "failed", "the end of the wait");
    const ended = s.steps(pairingId).at(-1);
    expect(ended).toMatchObject({ step: "failed", reason: "approval-unknown", pending: expect.stringMatching(/^zeros-/) });
    const alias = (ended as { pending: string }).pending;
    // Kept, key and pin included, so the approval the host may have made is not thrown away.
    const state = s.service.pairingState(OWNER) as { ok: true; result: { pending: Array<Record<string, unknown>> } };
    expect(state.result.pending).toEqual([expect.objectContaining({ alias, name: SSH.host })]);
    expect(s.files().keys).toHaveLength(1);
    dropVerdicts = false;
    const controllerId = s.h.controllers.byDeviceKey(s.c.store.getPending(alias)!.controllerKey)!.controllerId;
    const recovered = await s.service.recoverPairing(OWNER, alias, controllerId);
    expect(recovered).toMatchObject({ ok: true, result: { host: { grant: { repositories: { web: [...FULL] } } } } });
    expect(s.c.controller.pendingPairings()).toEqual([]);
  });
});

describe("who may answer a pairing (review 19, decision 4)", () => {
  it("a replacement document answers nothing until it owns the feature and recovers the pairing from main", async () => {
    const s = await setup();
    const pairingId = await started(s);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
    const next: RemoteHostsCaller = { contents: OWNER.contents, document: OWNER.document + 1, appWindow: true };
    // The window's new document, before main has ended the old one: not the owner, so nothing.
    expect(s.service.cancelPairing(next, pairingId)).toEqual({ ok: false, reason: "not-authorized" });
    expect(s.service.answerPairing(next, pairingId, false)).toEqual({ ok: false, reason: "not-authorized" });
    s.service.contentsEnded(OWNER.contents);
    await until(() => s.c.controller.pendingPairings().length === 1, "the stopped pairing");
    expect(s.service.setEnabled(next, true)).toEqual({ enabled: true });
    // The old pairing id is gone with its document; only main's pending record carries it on.
    expect(s.service.answerPairing(next, pairingId, true)).toEqual({ ok: false, reason: "not-found" });
    const state = s.service.pairingState(next) as { ok: true; result: { active: unknown[]; pending: Array<{ alias: string }> } };
    expect(state.result.active).toEqual([]);
    const alias = state.result.pending[0]!.alias;
    await approveOnHost(s.h);
    const controllerId = s.h.controllers.byDeviceKey(s.c.store.getPending(alias)!.controllerKey)!.controllerId;
    expect(await s.service.recoverPairing(next, alias, controllerId)).toMatchObject({ ok: true });
    expect(s.service.hosts(next).hosts).toHaveLength(1);
  });
});

describe("what the window learns about hosts (review 19)", () => {
  it("names, fingerprints, last seen and repository labels only: no key, SSH user, identity path or alias", async () => {
    const s = await setup();
    const pairingId = await started(s);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
    await approveOnHost(s.h);
    await until(() => s.step(pairingId) === "approved", "approval");
    const [host] = s.service.hosts(OWNER).hosts;
    const stored = s.c.store.list()[0]!;
    expect(Object.keys(host!).sort()).toEqual([
      "connected", "grant", "hostId", "hostKeyFingerprint", "lastSeen", "name", "pairing", "reconnects", "repositoryLabels", "savesHistory", "sshKeyFingerprint", "state",
    ]);
    expect(host).toMatchObject({
      name: SSH.host,
      hostKeyFingerprint: deviceKeyFingerprint(stored.hostKey),
      sshKeyFingerprint: sshKeyFingerprint(SSH_PIN.key),
      lastSeen: stored.lastSeen,
      repositoryLabels: {},
    });
    const everything = JSON.stringify([s.emitted, s.service.hosts(OWNER), s.service.pairingState(OWNER)]);
    for (const secret of [SSH.identityFile, stored.pairingAlias, stored.hostKey, stored.controllerKey, SSH_PIN.key, stored.controllerId]) {
      expect(everything).not.toContain(secret);
    }
    expect(everything).not.toContain('"user"');
  });

  it("labels a granted repository with the name the host last listed it under", async () => {
    const s = await setup();
    const pairingId = await started(s);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await approveOnHost(s.h);
    await until(() => s.step(pairingId) === "approved", "approval");
    const hostId = s.c.store.list()[0]!.hostId;
    s.c.controller.learnWorkspaces(hostId, [
      { workspaceId: "00000000-0000-4000-8000-0000000000a1", repository: { repositoryId: "web", name: "Web app" } },
      // Not in the grant: never labelled.
      { workspaceId: "00000000-0000-4000-8000-0000000000a2", repository: { repositoryId: "other", name: "Other" } },
    ], false);
    expect(s.service.hosts(OWNER).hosts[0]!.repositoryLabels).toEqual({ web: "Web app" });
  });
});

describe("Connect's checks before each step of a pairing or a recovery (review 22)", () => {
  type Change = "revalidation" | "account";
  const CHANGES: Change[] = ["revalidation", "account"];
  /** What ends the owner's right to act without ending the run: a revalidation, or an account change main has not announced yet. */
  const change = (s: Awaited<ReturnType<typeof setup>>, kind: Change) => {
    if (kind === "revalidation") return s.service.suspend();
    s.account.key = B;
    return null;
  };
  /** Holds the host's frames from the first `when` matches, while armed, until the carrier releases them. */
  const holdFrom = (when: (frame: Record<string, unknown>) => boolean) => {
    const state = { armed: false, held: 0 };
    const script: CarrierScript = {
      inbound: frame => {
        if (state.armed && (state.held > 0 || when(frame))) {
          state.held += 1;
          return "hold";
        }
        return "pass";
      },
    };
    return { state, script };
  };
  /** Every outcome of the controller's pairings and recoveries, as they settle. */
  const outcomes = (s: Awaited<ReturnType<typeof setup>>) => {
    const settled: unknown[] = [];
    const pair = s.c.controller.pair.bind(s.c.controller);
    const recover = s.c.controller.recoverPairing.bind(s.c.controller);
    s.c.controller.pair = input => pair(input).then(outcome => (settled.push(outcome), outcome));
    s.c.controller.recoverPairing = (...args) => recover(...args).then(outcome => (settled.push(outcome), outcome));
    return settled;
  };

  it("a change while the key is created: the carrier never opens, nothing is signed, nothing is kept", async () => {
    for (const kind of CHANGES) {
      const s = await setup();
      const settled = outcomes(s);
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
      const offers = s.h.pairings!.pending().length;
      expect(s.service.startPairing(OWNER, REQUEST)).toMatchObject({ ok: true });
      await until(() => reached, "key creation");
      const at = { opened: s.carrier.opened, signatures: s.c.keys.signatures };
      change(s, kind);
      release();
      await until(() => settled.length === 1, `the pairing's end (${kind})`);
      expect(settled[0], kind).toEqual({ ok: false, reason: "revalidating" });
      expect({ opened: s.carrier.opened, signatures: s.c.keys.signatures }, kind).toEqual(at);
      expect(s.h.pairings!.pending(), kind).toHaveLength(offers);
      expect(s.files(), kind).toEqual({ pins: [], keys: [] });
      expect(s.c.controller.pendingPairings(), kind).toEqual([]);
    }
  });

  it("a change while the host's challenge is held: nothing is signed, the host's offer is never confirmed, nothing is kept", async () => {
    for (const kind of CHANGES) {
      const { state, script } = holdFrom(frame => frame.type === "challenge");
      const s = await setup({ script });
      const settled = outcomes(s);
      expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
      state.armed = true;
      expect(s.service.startPairing(OWNER, REQUEST)).toMatchObject({ ok: true });
      await until(() => state.held > 0, "the held challenge");
      const signatures = s.c.keys.signatures;
      change(s, kind);
      state.armed = false;
      s.carrier.release();
      await until(() => settled.length === 1, `the pairing's end (${kind})`);
      expect(settled[0], kind).toEqual({ ok: false, reason: "revalidating" });
      expect(s.c.keys.signatures, kind).toBe(signatures);
      expect(s.h.pairings!.pending().filter(entry => entry.state === "confirmed"), kind).toEqual([]);
      await until(() => s.files().pins.length === 0 && s.files().keys.length === 0, "the pairing's files to go");
      expect(s.c.controller.pendingPairings(), kind).toEqual([]);
    }
  });

  it("a revalidation when the host's verdict arrives, after the confirmation left: the pairing stays pending and recovers once resumed", async () => {
    const s = await setup();
    const settled = outcomes(s);
    const pairingId = await started(s);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
    const token = s.service.suspend()!;
    await approveOnHost(s.h);
    await until(() => settled.length === 1, "the pairing's end");
    expect(settled[0]).toEqual({ ok: false, reason: "revalidating", pending: expect.stringMatching(/^zeros-/) });
    // Not completed while the owner could not act, and nothing thrown away: the host approved.
    expect(s.c.store.list()).toEqual([]);
    expect(s.c.controller.pendingPairings()).toHaveLength(1);
    expect(s.files().keys).toHaveLength(1);
    s.service.resume(token);
    const alias = (settled[0] as { pending: string }).pending;
    const controllerId = s.h.controllers.byDeviceKey(s.c.store.getPending(alias)!.controllerKey)!.controllerId;
    expect(await s.service.recoverPairing(OWNER, alias, controllerId)).toMatchObject({ ok: true });
    expect(s.c.store.list()).toHaveLength(1);
  });

  /** A pending pairing the host approved, as a replacement document finds it. */
  async function pendingApproved(options: { script?: CarrierScript } = {}) {
    const s = await setup(options);
    const pairingId = await started(s);
    expect(s.service.answerPairing(OWNER, pairingId, true)).toEqual({ ok: true });
    await until(() => s.step(pairingId) === "waiting", "waiting");
    s.service.contentsEnded(OWNER.contents);
    await until(() => s.c.controller.pendingPairings().length === 1, "the stopped pairing");
    const next: RemoteHostsCaller = { contents: OWNER.contents, document: OWNER.document + 1, appWindow: true };
    expect(s.service.setEnabled(next, true)).toEqual({ enabled: true });
    await approveOnHost(s.h);
    const alias = s.c.controller.pendingPairings()[0]!.alias;
    const controllerId = s.h.controllers.byDeviceKey(s.c.store.getPending(alias)!.controllerKey)!.controllerId;
    return { s, next, alias, controllerId };
  }

  it("a recovery across a change while its key loads: the carrier never opens, nothing is signed, the pairing stays pending", async () => {
    for (const kind of CHANGES) {
      const { s, next, alias, controllerId } = await pendingApproved();
      const settled = outcomes(s);
      const load = s.c.keys.load.bind(s.c.keys);
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      let reached = false;
      s.c.keys.load = async key => {
        reached = true;
        await gate;
        return load(key);
      };
      const recovering = s.service.recoverPairing(next, alias, controllerId);
      await until(() => reached, "the key load");
      const at = { opened: s.carrier.opened, signatures: s.c.keys.signatures };
      const token = change(s, kind);
      release();
      // The service holds the result until the revalidation ends.
      await until(() => settled.length === 1, `the recovery's end (${kind})`);
      if (token !== null) s.service.resume(token);
      await recovering;
      expect(settled[0], kind).toEqual({ ok: false, reason: "revalidating", pending: alias });
      expect({ opened: s.carrier.opened, signatures: s.c.keys.signatures }, kind).toEqual(at);
      expect(s.c.store.list(), kind).toEqual([]);
      expect(s.c.controller.pendingPairings().map(entry => entry.alias), kind).toEqual([alias]);
    }
  });

  it("a recovery across a change while the host's challenge is held: nothing is signed, nothing completes, the pairing stays pending", async () => {
    for (const kind of CHANGES) {
      const { state, script } = holdFrom(frame => frame.type === "challenge");
      const { s, next, alias, controllerId } = await pendingApproved({ script });
      const settled = outcomes(s);
      state.armed = true;
      const recovering = s.service.recoverPairing(next, alias, controllerId);
      await until(() => state.held > 0, "the held challenge");
      const signatures = s.c.keys.signatures;
      const token = change(s, kind);
      state.armed = false;
      s.carrier.release();
      await until(() => settled.length === 1, `the recovery's end (${kind})`);
      if (token !== null) s.service.resume(token);
      await recovering;
      expect(settled[0], kind).toMatchObject({ ok: false, pending: alias });
      expect(s.c.keys.signatures, kind).toBe(signatures);
      expect(s.c.store.list(), kind).toEqual([]);
      expect(s.c.controller.pendingPairings().map(entry => entry.alias), kind).toEqual([alias]);
    }
  });
  it("the offer's deadline passing during a change: no cancel is signed, nothing is kept, and a yes delivers the outcome", async () => {
    for (const kind of CHANGES) {
      const { state, script } = holdFrom(frame => frame.type === "pair-offer");
      const s = await setup({ script });
      const settled = outcomes(s);
      expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
      state.armed = true;
      const started = s.service.startPairing(OWNER, REQUEST);
      await until(() => state.held > 0, "the held offer");
      const signatures = s.c.keys.signatures;
      const token = change(s, kind);
      // The deadline passes while the offer is held: the controller finds it expired as soon as it reads it.
      s.h.clock.now += 60 * 60_000;
      state.armed = false;
      s.carrier.release();
      await until(() => settled.length === 1, `the pairing's end (${kind})`);
      expect(s.c.keys.signatures, kind).toBe(signatures);
      expect(s.h.pairings!.pending().filter(entry => entry.state === "confirmed"), kind).toEqual([]);
      await until(() => s.files().pins.length === 0 && s.files().keys.length === 0, "the pairing's files to go");
      expect(s.c.controller.pendingPairings(), kind).toEqual([]);
      if (token !== null) {
        expect(settled[0]).toEqual({ ok: false, reason: "revalidating" });
        // Held, not lost: a matching yes hands the outcome to the window that started the pairing.
        expect(s.step(started.pairingId!)).not.toBe("failed");
        s.service.resume(token);
        expect(s.steps(started.pairingId!).at(-1)).toEqual({ step: "failed", reason: "revalidating" });
        expect(s.service.pairingState(OWNER)).toMatchObject({ ok: true, result: { active: [] } });
      }
    }
  });

  it("a scan result that lands during a revalidation is held until it ends: a yes hands it back, a downgrade or an account change drops it", async () => {
    for (const ending of ["yes", "downgrade", "account"] as const) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      let reached = false;
      const s = await setup({
        scanSshHost: async () => {
          reached = true;
          await gate;
          return { ok: true, keys: [] };
        },
      });
      expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
      let result: unknown = null;
      const scanning = s.service.scanSshHost(OWNER, { host: "studio.local", port: 22 }).then(outcome => (result = outcome));
      await until(() => reached, "the scan");
      const token = s.service.suspend()!;
      release();
      await settle(30);
      expect(result, ending).toBeNull();
      if (ending === "downgrade") s.account.entitled = false;
      if (ending === "account") s.account.key = B;
      s.service.resume(token);
      await scanning;
      expect(result, ending).toEqual(ending === "yes" ? { ok: true, result: { keys: [] } } : { ok: false, reason: "feature-off" });
    }
  });

  it("a second revalidation that starts while a held scan result is handed off: no owner check runs under it, and a downgrade drops the result", async () => {
    // Depth 0 starts the second revalidation before the held work resumes; each further depth starts it one microtask later.
    for (const depth of [0, 1, 2, 3, 4]) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      let reached = false;
      const s = await setup({
        scanSshHost: async () => {
          reached = true;
          await gate;
          return { ok: true, keys: [] };
        },
      });
      expect(s.service.setEnabled(OWNER, true)).toEqual({ enabled: true });
      let result: unknown = null;
      const scanning = s.service.scanSshHost(OWNER, { host: "studio.local", port: 22 }).then(outcome => (result = outcome));
      await until(() => reached, "the scan");
      const first = s.service.suspend()!;
      release();
      await settle(30);
      expect(result, `depth ${depth}`).toBeNull();
      const checkedWhileSuspended: boolean[] = [];
      s.account.probe = () => checkedWhileSuspended.push(s.service.suspended);
      let second: number | null = null;
      const startSecond = (left: number): void => {
        if (left === 0) second = s.service.suspend();
        else queueMicrotask(() => startSecond(left - 1));
      };
      s.service.resume(first);
      startSecond(depth);
      await settle(30);
      expect(second, `depth ${depth}`).not.toBeNull();
      s.account.probe = null;
      expect(checkedWhileSuspended, `depth ${depth}`).not.toContain(true);
      s.account.entitled = false;
      s.service.resume(second!);
      await scanning;
      // Handed back only if main decided before the second revalidation began; otherwise the downgrade drops it.
      if (depth === 0) expect(result, `depth ${depth}`).toEqual({ ok: false, reason: "feature-off" });
      else expect([{ ok: true, result: { keys: [] } }, { ok: false, reason: "feature-off" }], `depth ${depth}`).toContainEqual(result);
    }
  });

  it("a second revalidation that starts while a held recovery result is handed off: no owner check runs under it, and the completed host stays paired", async () => {
    for (const depth of [0, 1, 2, 3, 4]) {
      const { s, next, alias, controllerId } = await pendingApproved();
      const recover = s.c.controller.recoverPairing.bind(s.c.controller);
      let release!: () => void;
      const gate = new Promise<void>(resolve => (release = resolve));
      let completed = false;
      s.c.controller.recoverPairing = async (...args) => {
        const outcome = await recover(...args);
        completed = true;
        await gate;
        return outcome;
      };
      let result: unknown = null;
      const recovering = s.service.recoverPairing(next, alias, controllerId).then(outcome => (result = outcome));
      await until(() => completed, "the recovery");
      const first = s.service.suspend()!;
      release();
      await settle(30);
      expect(result, `depth ${depth}`).toBeNull();
      const checkedWhileSuspended: boolean[] = [];
      s.account.probe = () => checkedWhileSuspended.push(s.service.suspended);
      let second: number | null = null;
      const startSecond = (left: number): void => {
        if (left === 0) second = s.service.suspend();
        else queueMicrotask(() => startSecond(left - 1));
      };
      s.service.resume(first);
      startSecond(depth);
      await settle(30);
      expect(second, `depth ${depth}`).not.toBeNull();
      s.account.probe = null;
      expect(checkedWhileSuspended, `depth ${depth}`).not.toContain(true);
      s.account.entitled = false;
      s.service.resume(second!);
      await recovering;
      if (depth === 0) expect(result, `depth ${depth}`).toEqual({ ok: false, reason: "feature-off" });
      else expect((result as { ok: boolean }).ok || (result as { reason?: string }).reason === "feature-off", `depth ${depth}`).toBe(true);
      expect(s.c.store.list(), `depth ${depth}`).toHaveLength(1);
    }
  });

  it("a recovery result that lands during a revalidation is held: a downgrade drops it, and the host it completed stays paired", async () => {
    const { s, next, alias, controllerId } = await pendingApproved();
    const recover = s.c.controller.recoverPairing.bind(s.c.controller);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let completed = false;
    s.c.controller.recoverPairing = async (...args) => {
      const outcome = await recover(...args);
      completed = true;
      await gate;
      return outcome;
    };
    let result: unknown = null;
    const recovering = s.service.recoverPairing(next, alias, controllerId).then(outcome => (result = outcome));
    await until(() => completed, "the recovery");
    const token = s.service.suspend()!;
    release();
    await settle(30);
    expect(result).toBeNull();
    s.account.entitled = false;
    s.service.resume(token);
    await recovering;
    expect(result).toEqual({ ok: false, reason: "feature-off" });
    expect(s.c.store.list()).toHaveLength(1);
  });
});
