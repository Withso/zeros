import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readdirSync, rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import * as replies from "@zeros/protocol/relay/replies";
import type { RemotePairingProgress } from "../service";
import { FULL, HOST, repoDestination, tempDir, workspaceDestination } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { RemotePairingClient } from "../../../src/renderer/platform/bridge/remote-host-pairing";
import { RemoteHostController, type PairCodeView, type RelayPairInput } from "../controller";
import { DevControllerRelay } from "../controller-relay";
import { fixtureSealing, profileText, socketCarrier, testController } from "./controller-fixtures";
import { relayFixture } from "./relay-fixture";

async function setup() {
  const { h, port, authority, cert } = await relayFixture();
  const open = socketCarrier(() => h.socketPath);
  const c = await testController(open);
  const { profile, keys, store, notices, sealing } = c;
  const boot = (enabled = true) => {
    const relay = new DevControllerRelay({ enabled, port, keys, store, sealing });
    const controller = new RemoteHostController({ profile, store, keys, notices, open, relay });
    onTestFinished(() => controller.shutdown());
    return controller;
  };
  const controller = boot();
  onTestFinished(() => {
    rmSync(c.dir, { recursive: true, force: true });
    expect(open.opened).toBe(0);
  });
  const invitation = await authority.invite(cert);
  const views: PairCodeView[] = [];
  const input: RelayPairInput = {
    invitation, source: "qr", label: "Studio", controllerName: "Controller",
    confirmCode: async view => { views.push(view); return true; },
  };
  const confirm = async () => {
    await expect.poll(() => authority.review(), { timeout: 10_000 }).toMatchObject({ state: "connected", confirmed: true });
    const request = authority.review();
    if (request?.state !== "connected") throw new Error("no offer");
    expect(request.controllerKey).toBe(views.at(-1)?.controllerKey);
    return request;
  };
  const approve = async () => {
    const request = await confirm();
    authority.approve(request.pairingId, views.at(-1)!.code, { repositories: { web: FULL } });
  };
  return { ...c, port, controller, input, invitation, confirm, approve, views, h, authority, boot, cert };
}

it("confirms the code on the host, seals both generations of credentials and connects without SSH", async () => {
  const c = await setup();
  const pending = c.controller.pairRelay(c.input);
  const offer = await c.confirm();
  const [{ alias }] = c.controller.pendingRelayPairings();
  expect(c.controller.pendingPairings()).toEqual([]);
  expect(await c.controller.recoverPairing(alias, HOST)).toMatchObject({ reason: "not-pending" });
  expect(await c.controller.resumeRelay(alias, c.input)).toMatchObject({ reason: "pairing-busy" });
  expect(profileText(c.dir).includes(c.invitation.secret)).toBe(false);
  expect(profileText(c.dir).includes(c.invitation.pass.signature)).toBe(false);
  expect(() => c.authority.approve(offer.pairingId, "wrong", { repositories: { web: FULL } })).toThrow();
  await c.approve();
  expect(await pending).toMatchObject({ ok: true, host: { carrier: "relay", pairingAlias: alias } });
  expect(c.controller.pendingRelayPairings()).toEqual([]);
  expect((await c.controller.connect(HOST)).ok).toBe(true);
  const host = c.store.get(HOST)!;
  const secrets = await c.store.relayCredentials(host, c.sealing, () => true);
  if (!("session" in secrets)) throw new Error("missing passes");
  expect(profileText(c.dir).includes(secrets.session.signature)).toBe(false);
  expect(await c.controller.pairRelay(c.input)).toMatchObject({ reason: "already-paired" });
  expect(c.controller.selectCarrier(HOST, alias, "ssh")).toBe(false);
});

it("suspends before approval and requires another confirmation from the original key with the same deadline", async () => {
  const c = await setup();
  const first = c.controller.pairRelay(c.input);
  const previous = await c.confirm();
  c.controller.shutdown();
  expect(await first).toMatchObject({ reason: "approval-unknown" });
  await expect.poll(() => c.authority.review(), { timeout: 10_000 }).toMatchObject({ state: "suspended" });
  const next = c.boot();
  const [{ alias }] = next.pendingRelayPairings();
  const second = next.resumeRelay(alias, c.input);
  const current = await c.confirm();
  expect(current.pairingId).not.toBe(previous.pairingId);
  expect(current.deadline).toBe(previous.deadline);
  expect(current.controllerKey).toBe(previous.controllerKey);
  expect(c.views.length).toBe(2);
  expect(() => c.authority.approve(previous.pairingId, c.views[0].code, { repositories: { web: FULL } })).toThrow();
  await c.approve();
  expect((await second).ok).toBe(true);
});

it.each([false, true])("recovers a committed approval after a failed credential write, fresh invitation %s", async fresh => {
  const c = await setup();
  const pairing = c.controller.pairRelay(c.input);
  await c.confirm();
  vi.spyOn(c.sealing, "seal").mockRejectedValueOnce(new Error("locked"));
  await c.approve();
  expect(await pairing).toMatchObject({ reason: "approval-unknown" });
  const principal = c.h.controllers.byDeviceKey(c.views[0].controllerKey)!;
  c.controller.shutdown();
  const next = c.boot();
  const [{ alias }] = next.pendingRelayPairings();
  if (fresh) {
    c.authority.cancel(c.invitation.invitationId);
    await c.authority.flush();
  }
  const result = fresh
    ? await next.pairRelay({ ...c.input, invitation: await c.authority.invite(c.cert, "reentry"), pendingAlias: alias })
    : await next.resumeRelay(alias, c.input);
  expect(result).toMatchObject({ ok: true, host: { controllerId: principal.controllerId, pairingAlias: alias } });
  expect(c.views.length).toBe(1);
  expect((await next.connect(HOST)).ok).toBe(true);
});

it("binds a re-entry invitation to the existing controller and leaves the grant and carrier alone", async () => {
  const c = await setup();
  const first = c.controller.pairRelay(c.input);
  await c.approve();
  expect((await first).ok).toBe(true);
  const before = c.store.get(HOST)!;
  const invitation = await c.authority.invite(c.cert, "reentry");
  expect(await c.controller.pairRelay({ ...c.input, invitation: { ...invitation, profileId: HOST } }))
    .toMatchObject({ reason: "invalid-invitation" });
  expect((await c.controller.pairRelay({ ...c.input, invitation })).ok).toBe(true);
  const after = c.store.get(HOST)!;
  expect({ ...after, carriers: before.carriers }).toEqual(before);
  expect(after.carriers.relay?.session.passId).not.toBe(before.carriers.relay?.session.passId);
  expect(c.views.length).toBe(1);
  expect((await c.controller.connect(HOST)).ok).toBe(true);
});

it("requires an explicit trusted source, valid host identity and enabled development carrier", async () => {
  const c = await setup();
  expect((await c.boot(false).pairRelay(c.input)).ok).toBe(false);
  expect((await c.controller.pairRelay({ ...c.input, source: "link" as "qr" })).ok).toBe(false);
  expect((await c.controller.pairRelay({ ...c.input, invitation: { ...c.invitation, environment: "production" } })).ok).toBe(false);
  expect((await c.controller.pairRelay({ ...c.input, invitation: { ...c.invitation, profileId: HOST } })).ok).toBe(false);
  expect(c.controller.pendingRelayPairings()).toEqual([]);
  expect(c.views).toEqual([]);
  expect(c.authority.review()).toBeUndefined();
});

it("does not silently confirm when the owner changes during comparison", async () => {
  const c = await setup();
  let active = true;
  const outcome = await c.controller.pairRelay({ ...c.input, mayAct: () => active,
    confirmCode: async () => { active = false; return true; } });
  expect(outcome.ok).toBe(false);
  await expect.poll(() => c.authority.review(), { timeout: 10_000 }).toMatchObject({ state: "suspended" });
  const [{ alias }] = c.controller.pendingRelayPairings();
  expect(c.controller.abandonPairing(alias)).toBe(true);
  expect(await c.controller.resumeRelay(alias, c.input)).toMatchObject({ reason: "not-pending" });
  await expect(c.keys.load(alias)).rejects.toThrow();
});

it("cancels a declined comparison without leaving a registration or a recoverable key", async () => {
  const c = await setup();
  const outcome = await c.controller.pairRelay({ ...c.input, confirmCode: async () => false });
  expect(outcome).toMatchObject({ ok: false, reason: "cancelled" });
  expect(c.controller.pendingRelayPairings()).toEqual([]);
  expect(c.authority.review()).toBeUndefined();
});

it("ends a held comparison on shutdown and never signs a stale answer", async () => {
  const c = await setup();
  let answer!: (ok: boolean) => void;
  const pending = c.controller.pairRelay({ ...c.input, confirmCode: () => new Promise(resolve => { answer = resolve; }) });
  await expect.poll(() => typeof answer, { timeout: 10_000 }).toBe("function");
  const count = c.keys.signatures;
  c.controller.shutdown();
  expect(await pending).toMatchObject({ reason: "approval-unknown" });
  answer(true);
  await expect.poll(() => c.authority.review(), { timeout: 10_000 }).toMatchObject({ state: "suspended" });
  expect(c.keys.signatures).toBe(count);
  const restarted = c.boot();
  // Wait for the fresh controller to send its own confirmation. Polling
  // the host before that point includes key loading and a new handshake
  // in the host's delivery deadline, and observes the suspended attempt.
  let sent!: () => void;
  const confirmed = new Promise<void>(resolve => { sent = resolve; });
  const retry = restarted.resumeRelay(restarted.pendingRelayPairings()[0].alias, {
    ...c.input, onWaiting: () => sent(),
  });
  const stage = await Promise.race([
    confirmed.then(() => "confirmed"),
    retry.then(result => result.ok ? "unexpected-approval" : result.reason),
  ]);
  expect(stage).toBe("confirmed");
  expect(c.views).toHaveLength(1);
  await c.approve();
  expect((await retry).ok).toBe(true);
});

it("abandon during verdict sealing cannot revive the forgotten pairing", async () => {
  const c = await setup();
  const outcome = c.controller.pairRelay(c.input);
  await c.confirm();
  const [{ alias }] = c.controller.pendingRelayPairings();
  const seal = c.sealing.seal.bind(c.sealing);
  vi.spyOn(c.sealing, "seal").mockImplementationOnce(async text => {
    const sealed = await seal(text);
    c.controller.abandonPairing(alias);
    return sealed;
  });
  await c.approve();
  expect((await outcome).ok).toBe(false);
  expect(c.store.get(HOST)).toBeUndefined();
  expect(c.store.pending()).toEqual([]);
  await expect(c.keys.load(alias)).rejects.toThrow();
});

it("withholds the device signature and comparison when the pairing pass lacks the matching secret", async () => {
  const c = await setup();
  const second = await c.authority.invite(c.cert);
  const result = await c.controller.pairRelay({
    ...c.input, invitation: { ...c.invitation, secret: second.secret },
  });
  expect(result.ok).toBe(false);
  expect(c.keys.signatures).toBe(0);
  expect(c.views).toEqual([]);
  expect(c.controller.pendingRelayPairings()).toEqual([]);
  expect(c.authority.review()).toBeUndefined();
});

it("admits from the owning window's invitation and restores the Relay connection from disk", async () => {
  const { dir, sealing, invitation, authority, port } = await setup();
  const { internalController } = await import("../internal-controller");
  const { RemoteHostsService } = await import("../service");
  const owner = { contents: 1, document: 3, appWindow: true };
  const unexpected = async () => { throw new Error("Unexpected pairing command"); };
  const client = new RemotePairingClient({
    active: () => true,
    commands: {
      pair: async request => {
        if (!("carrier" in request) || request.carrier !== "relay") throw new Error("Expected Relay");
        return service.startPairing(owner, request);
      },
      answer: async (id, go) => service.answerPairing(owner, id, go),
      sshIdentity: unexpected, scanSshHost: unexpected, cancel: unexpected, pairings: unexpected,
      recover: unexpected, abandon: unexpected, forget: unexpected,
    },
  });
  const service = new RemoteHostsService({
    controller: account => internalController(dir, account, sealing, { port }),
    identity: () => ({ account: "current", session: "1" }),
    authorizer: { entitled: () => true },
    deviceName: async () => `  Alex\u2019s\u202e MacBook\n Pro ${"x".repeat(80)}`,
    emit(_, event) {
      expect(JSON.stringify(event)).not.toContain(invitation.secret);
      client.apply(event);
    },
  });
  onTestFinished(() => { service.setEnabled(owner, false); });
  service.setEnabled(owner, true);
  const id = await client.pair({
    carrier: "relay", invitation, label: "Linux", source: "copied-text",
  });
  const progress = () => client.snapshot().pairings.find(pairing => pairing.pairingId === id)?.progress;
  await expect.poll(progress, { timeout: 10_000 }).toMatchObject({ step: "confirm-code" });
  const step = progress();
  if (step?.step !== "confirm-code") throw new Error("Missing comparison code");
  const { code } = step.code;
  expect(code).toHaveLength(6);
  expect(service.answerPairing({ ...owner, document: 4 }, id, true).ok).toBe(false);
  await client.answer(id, true);
  await expect.poll(() => authority.review(), { timeout: 10_000 }).toMatchObject({ confirmed: true, name: `Alex\u2019s MacBook Pro ${"x".repeat(45)}` });
  const offer = authority.review();
  if (offer?.state !== "connected") throw new Error("missing offer");
  authority.approve(offer.pairingId, code, { repositories: { web: FULL } });
  await expect.poll(() => service.hosts(owner).hosts, { timeout: 10_000 }).toHaveLength(1);
  await expect.poll(progress, { timeout: 10_000 }).toMatchObject({ step: "approved", host: { hostId: HOST } });
  expect(JSON.stringify(client.snapshot())).not.toContain(invitation.secret);
  service.setEnabled(owner, false);
  expect(client.snapshot().pairings).toEqual([]);
  await expect(client.pair({ carrier: "relay", resume: "zeros-" + id })).rejects.toThrow();
  service.setEnabled(owner, true);
  expect(service.hosts(owner).hosts).toMatchObject([{ hostId: HOST, carrier: "relay", name: "Linux" }]);
  expect(await service.connect(owner, HOST)).toMatchObject({ ok: true });
});

// Keep the order of the final frame and the carrier's close, without logging a frame or a pass.
function traceRevocation(mine: Awaited<ReturnType<typeof relayFixture>>, controllerId: string, service: import("../service").RemoteHostsService) {
  const started = performance.now(), events: string[] = [];
  const note = (event: string) => events.push(`${Math.round(performance.now() - started)}ms ${event}`);
  const wire = [...mine.ingress["admitted"]].find(([, id]) => id === controllerId)?.[0];
  const session = service["sessions"].get(HOST);
  if (!wire || !session) return { events: ["no live relay session"], restore() {} };
  void session["link"].connection.ended.then(end => {
    note(`device connection ended (${end.kind === "relay-notice" ? end.code : end.kind})`);
  });

  const sign = replies.signReply, send = wire.sink.send.bind(wire.sink);
  const ws = mine.connector["ws"], forward = ws.send.bind(ws);
  let last: Uint8Array | undefined;
  const signed = vi.spyOn(replies, "signReply").mockImplementation((...args) => {
    const reply = sign(...args);
    if (reply.body.type === "access-ended") note("host signed access-ended");
    return reply;
  });
  // On end the host drops pending data. Its only remaining control data record is the signed reply.
  const sent = vi.spyOn(wire.sink, "send").mockImplementation(packet => {
    send(packet);
    if (wire.writableEnded && packet[1] === 1 && packet[2] === 1) {
      last = packet;
      note("host sent reply to connector");
    }
  });
  const forwarded = vi.spyOn(ws, "send").mockImplementation((data, ...args) => {
    forward(data, ...args);
    if (last && Buffer.isBuffer(data) && data.equals(last)) note("connector sent reply to relay");
  });
  wire.once("close", () => note("host stream closed"));
  return { events, restore() { signed.mockRestore(); sent.mockRestore(); forwarded.mockRestore(); } };
}

it("adds a computer again only in place of an entry whose access that same computer ended", async () => {
  const [mine, stranger] = [await relayFixture(false, { sharedTurns: true }), await relayFixture()];
  const { internalController } = await import("../internal-controller");
  const { RemoteHostsService } = await import("../service");
  const dir = tempDir("zra-"), owner = { contents: 1, document: 3, appWindow: true }, sealing = fixtureSealing(), said: RemotePairingProgress[] = [];
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  let controller!: ReturnType<typeof internalController>;
  const service = new RemoteHostsService({
    controller: account => controller = internalController(dir, account, sealing, { port: mine.port }),
    identity: () => ({ account: "current", session: "1" }), authorizer: { entitled: () => true },
    emit(_, event) {
      if (event.kind !== "pairing") return;
      said.push(event.progress);
      if (event.progress.step === "confirm-code") service.answerPairing(owner, event.pairingId, true);
    },
  });
  onTestFinished(() => { service.setEnabled(owner, false); });
  service.setEnabled(owner, true);
  const add = async ({ authority, cert }: typeof mine) => {
    said.length = 0;
    const invitation = await authority.invite(cert);
    expect(service.startPairing(owner, { carrier: "relay", invitation, label: "Studio", source: "copied-text" })).toMatchObject({ ok: true });
    await expect.poll(() => said.at(-1)?.step === "failed" || authority.review(), { timeout: 10_000 }).toSatisfy(row => row === true || row?.confirmed === true);
    const offer = authority.review(), code = said.flatMap(step => step.step === "confirm-code" ? [step.code.code] : [])[0];
    if (offer?.state === "connected") authority.approve(offer.pairingId, code!, { repositories: { web: FULL } });
    await expect.poll(() => said.at(-1)?.step, { timeout: 10_000 }).toMatch(/approved|failed/);
    return said.at(-1);
  };
  const rows = () => service.hosts(owner).hosts, already = { step: "failed", reason: "already-paired" };
  expect(await add(mine)).toMatchObject({ step: "approved" });
  expect(await service.connect(owner, HOST)).toMatchObject({ ok: true });
  const first = rows();
  const { workspaceId } = (await service.operate(owner, HOST, "workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const chatId = randomUUID(), waiting = () => service.devicePrompts(owner, { hostId: HOST, workspaceId, chatId }, { do: "list" });
  await service.operate(owner, HOST, "chats.upsert", workspaceDestination(workspaceId), { chat: { chatId } });
  await service.openWorkspace(owner, HOST, workspaceId);
  service.disconnect(owner, HOST);
  await expect.poll(() => rows()[0]?.connected, { timeout: 10_000 }).toBe(false);
  expect(await service.devicePrompts(owner, { hostId: HOST, workspaceId, chatId }, { do: "save", operationId: randomUUID(), text: "Later" })).toMatchObject({ ok: true });

  expect(await add(mine)).toMatchObject(already);
  expect(await add(stranger)).toMatchObject(already);
  expect(await waiting()).toMatchObject({ result: { prompts: [{ text: "Later" }] } });

  const [{ controllerId }] = mine.h.controllers.list();
  expect(await service.connect(owner, HOST)).toMatchObject({ ok: true });
  const trace = traceRevocation(mine, controllerId, service);
  try {
    mine.h.controllers.revoke(controllerId);
    await expect.poll(() => ({
      states: rows().map(row => row.state),
      reading: controller.status(HOST).reading,
    }), { timeout: 10_000 }).toEqual({ states: ["access-revoked"], reading: { state: "access-revoked" } });
  } catch (cause) {
    throw new Error(`Revocation: ${trace.events.join(" → ")}`, { cause });
  } finally { trace.restore(); }
  expect(await add(stranger)).toMatchObject(already);
  expect(rows()).toMatchObject([{ pairing: first[0]!.pairing, state: "access-revoked" }]);

  // After a restart only what was kept still says it.
  await expect.poll(rows).toMatchObject([{ endedBy: "computer" }]);
  service.setEnabled(owner, false);
  service.setEnabled(owner, true);
  expect(rows()).toMatchObject([{ pairing: first[0]!.pairing, state: null, endedBy: "computer" }]);
  expect(await add(mine)).toMatchObject({ step: "approved" });
  expect(rows()[0]).not.toHaveProperty("endedBy");
  expect(rows()).toHaveLength(1);
  expect(rows()[0]!.pairing).not.toBe(first[0]!.pairing);
  expect(await service.connect(owner, HOST)).toMatchObject({ ok: true });

  // An administrator took the person off it. The connection stays, and names nobody.
  const second = rows()[0]!.pairing, alias = controller.paired()[0]!.pairingAlias;
  expect(await add(mine)).toMatchObject(already);
  controller.noAccess.set(alias, true, [alias]);
  expect(rows()).toMatchObject([{ connected: true, noAccess: true }]);
  expect(await add(stranger)).toMatchObject(already);
  expect(await add(mine)).toMatchObject({ step: "approved" });
  expect(rows()).toHaveLength(1);
  expect(rows()[0]!.pairing).not.toBe(second);
  expect(rows()[0]).not.toHaveProperty("noAccess");
  expect(await service.connect(owner, HOST)).toMatchObject({ ok: true });
});

const proofs = (dir: string) => readdirSync(dir, { recursive: true, encoding: "utf8" })
  .filter(path => /relay-zeros-.*\.sealed$/.test(path));

it("erases the sealed proof and device key on a cancel with no acknowledgement", async () => {
  const c = await setup();
  const stop = new AbortController();
  const pairing = c.controller.pairRelay({ ...c.input, signal: stop.signal });
  const offer = await c.confirm();
  const [{ alias }] = c.controller.pendingRelayPairings();
  expect(proofs(c.dir)).toHaveLength(1);
  vi.spyOn(c.authority, "cancel").mockImplementation(() => {});
  stop.abort();
  await expect.poll(() => c.store.pending().length, { timeout: 2000 }).toBe(0);
  expect(proofs(c.dir)).toHaveLength(0);
  await expect(c.keys.load(alias)).rejects.toThrow();
  expect(await pairing).toMatchObject({ ok: false, reason: "cancelled" });
  expect(c.h.controllers.byDeviceKey(offer.controllerKey)).toBeUndefined();
}, 10_000);

it("restores a valid interrupted comparison only until the host's code deadline, then removes it without a paste", async () => {
  const c = await setup();
  const pairing = c.controller.pairRelay(c.input);
  const offer = await c.confirm();
  const [{ alias }] = c.controller.pendingRelayPairings();
  c.controller.shutdown();
  expect(await pairing).toMatchObject({ reason: "approval-unknown" });
  const next = c.boot();
  expect(next.pendingRelayPairings()[0]?.expiresAt).toBe(offer.deadline);
  expect(proofs(c.dir)).toHaveLength(1);
  const now = vi.spyOn(Date, "now").mockReturnValue(offer.deadline);
  try {
    expect(c.boot().pendingRelayPairings()).toEqual([]);
    expect(proofs(c.dir)).toEqual([]);
    await expect(c.keys.load(alias)).rejects.toThrow();
  } finally { now.mockRestore(); }
});

it("destroys the pending proof when the owner refuses a comparison", async () => {
  const c = await setup();
  const pairing = c.controller.pairRelay(c.input);
  await c.confirm();
  expect(proofs(c.dir)).toHaveLength(1);
  c.authority.cancel(c.invitation.invitationId);
  expect(await pairing).toMatchObject({ ok: false, reason: "refused" });
  expect(c.controller.pendingRelayPairings()).toEqual([]);
  expect(proofs(c.dir)).toHaveLength(0);
});

it("deletes a suspended proof on deadline even if the person leaves Machines closed", async () => {
  const c = await setup();
  const pairing = c.controller.pairRelay(c.input);
  const offer = await c.confirm();
  c.controller.shutdown();
  expect(await pairing).toMatchObject({ reason: "approval-unknown" });
  vi.useFakeTimers();
  try {
    const next = c.boot();
    vi.advanceTimersByTime(offer.deadline - Date.now() - 1);
    expect(proofs(c.dir)).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(proofs(c.dir)).toHaveLength(0);
    expect(next.pendingRelayPairings()).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it("delivers Cancel after confirmation so the host can stop asking its owner", async () => {
  const c = await setup();
  const stop = new AbortController();
  const pairing = c.controller.pairRelay({ ...c.input, signal: stop.signal });
  await c.confirm();
  stop.abort();
  expect(await pairing).toMatchObject({ ok: false, reason: "cancelled" });
  await expect.poll(() => c.authority.review(), { timeout: 10_000 }).toBeUndefined();
  expect(c.controller.pendingRelayPairings()).toEqual([]);
});

it("shows the code that the computer makes of both numbers, and takes no offer that leaves its own out", async () => {
  const c = await setup();
  const pending = c.controller.pairRelay(c.input);
  const { pairingId } = await c.confirm();
  // The computer compares with what it made itself, so the approval proves that both have the same.
  c.authority.approve(pairingId, c.views[0]!.code, { repositories: { web: FULL } });
  expect((await pending).ok).toBe(true);

  const other = await setup();
  vi.spyOn(replies, "signReply").mockImplementationOnce((signer, transcript, body) => {
    const { number, ...silent } = body as typeof body & { number?: string };
    expect(number).toBeDefined();
    return replies.signReply(signer, transcript, silent as typeof body);
  });
  expect((await other.controller.pairRelay(other.input)).ok).toBe(false);
  expect(other.views).toEqual([]);
});

it("makes three codes in ten minutes for an invitation that asks for this code alone, each on a press, also over a restart", async () => {
  const c = await setup();
  c.authority.cancel(c.invitation.invitationId);
  const press = async (invitation: unknown, controller = c.controller) => {
    const shown = c.views.length;
    const result = controller.pairRelay({ ...c.input, invitation });
    await expect.poll(() => c.views.length).toBe(shown + 1);
    await c.confirm();
    return { result, alias: controller.pendingRelayPairings()[0]!.alias };
  };
  const first = await press(await c.authority.invite(c.cert, "pair", "required"));
  // The connection ends after this Mac's number has left.
  c.controller.shutdown();
  expect(await first.result).toMatchObject({ reason: "approval-unknown" });
  let next = c.boot();
  await delay(200);
  expect(c.views).toHaveLength(1);
  expect(c.authority.review()).toMatchObject({ state: "suspended" });

  for (let n = 2; n <= 3; n++) {
    const again = next.resumeRelay(first.alias, c.input);
    await expect.poll(() => c.views.length).toBe(n);
    await c.confirm();
    next.shutdown();
    await again;
    next = c.boot();
  }
  expect(new Set(c.views.map(view => view.code)).size).toBe(3);
  next.abandonPairing(first.alias);
  await c.authority.flush();
  const refused = await next.pairRelay({ ...c.input, invitation: await c.authority.invite(c.cert, "pair", "required") });
  expect(refused).toEqual({ ok: false, reason: "too-many-codes" });
  expect(c.views).toHaveLength(3);
  expect(next.pendingRelayPairings()).toEqual([]);
  expect(c.authority.review()).toBeUndefined();

  // An invitation that the person brought isn't counted.
  const line = next.pairRelay({ ...c.input, invitation: await c.authority.invite(c.cert) });
  await expect.poll(() => c.views.length).toBe(4);
  await c.approve();
  expect((await line).ok).toBe(true);
});

async function throughZeros() {
  const c = await setup(), invitation = await c.authority.invite(c.cert, "pair", "required"), asked: number[] = [];
  let answer!: (yes: boolean) => void;
  const input: RelayPairInput = { ...c.input, invitation, confirmConnected: until => { asked.push(until); return new Promise(resolve => { answer = resolve; }); } };
  const question = async (times = 1) => { await expect.poll(() => asked.length, { timeout: 10_000 }).toBe(times); return (yes: boolean) => answer(yes); };
  return { ...c, input, asked, question };
}

it("keeps a computer that Zeros named only once its person sees it say Connected", async () => {
  const c = await throughZeros(), pending = c.controller.pairRelay(c.input);
  await c.approve();
  const press = await c.question();
  expect([c.asked, c.controller.paired()]).toEqual([[c.views[0]!.expiresAt], []]);
  press(true);
  expect(await pending).toMatchObject({ ok: true, host: { hostId: HOST } });
  expect((await c.controller.connect(HOST)).ok).toBe(true);
});

it("keeps nothing of it after a No, or without anybody to ask", async () => {
  for (const asks of [true, false]) {
    const c = await throughZeros();
    if (!asks) delete c.input.confirmConnected;
    const pending = c.controller.pairRelay(c.input);
    await c.approve();
    if (asks) (await c.question())(false);
    expect(await pending).toEqual({ ok: false, reason: "not-seen" });
    expect([c.controller.paired(), c.controller.pendingRelayPairings(), c.asked.length]).toEqual([[], [], asks ? 1 : 0]);
  }
});

it("asks again after a restart, and keeps nothing when it's cancelled then", async () => {
  const c = await throughZeros(), first = c.controller.pairRelay(c.input);
  await c.approve();
  await c.question();
  c.controller.shutdown();
  expect(await first).toMatchObject({ ok: false, reason: "approval-unknown" });
  const next = c.boot(), { alias } = next.pendingRelayPairings()[0]!, stop = new AbortController();
  const { invitation: _, ...again } = c.input;
  const resumed = next.resumeRelay(alias, { ...again, signal: stop.signal });
  await c.question(2);
  expect(next.paired()).toEqual([]);
  stop.abort();
  expect(await resumed).toEqual({ ok: false, reason: "cancelled" });
  expect([next.paired(), next.pendingRelayPairings()]).toEqual([[], []]);
});

it("asks nothing more for an invitation that the person carried themselves", async () => {
  const c = await setup(), confirmConnected = vi.fn(async () => false);
  const pending = c.controller.pairRelay({ ...c.input, confirmConnected });
  await c.approve();
  expect((await pending).ok).toBe(true);
  expect(confirmConnected).not.toHaveBeenCalled();
});

/** The window presses Add beside its own computer. */
async function pressedAdd() {
  const { dir, sealing, authority, cert, port, h } = await setup(), { internalController } = await import("../internal-controller"), { RemoteHostsService } = await import("../service");
  const owner = { contents: 1, document: 3, appWindow: true }, machineId = randomUUID(), asked: unknown[] = [], steps: RemotePairingProgress[] = [];
  let runs!: () => void, id = "";
  const ownComputers = { invitation: async (machine: string, name: string, signal: AbortSignal, idle: () => void) => {
    asked.push(machine, name);
    idle();
    await new Promise<void>(resolve => { runs = resolve; signal.addEventListener("abort", () => resolve()); });
    return signal.aborted ? { ok: false as const, reason: "cancelled" } : { ok: true as const, name: "studio", invitation: await authority.invite(cert, "pair", "required") };
  } };
  const service = new RemoteHostsService({
    controller: account => internalController(dir, account, sealing, { port }), identity: () => ({ account: "current", session: "1" }), authorizer: { entitled: () => true },
    deviceName: async () => "Arun’s MacBook", ownComputers: () => ownComputers, emit(_, event) { client.apply(event); if (event.kind === "pairing") steps.push(event.progress); },
  });
  const unexpected = async () => { throw new Error("Unexpected pairing command"); };
  const client = new RemotePairingClient({ active: () => true, commands: {
    pair: async request => service.startPairing(owner, request as never), answer: async (pairing, go) => service.answerPairing(owner, pairing, go), cancel: async pairing => service.cancelPairing(owner, pairing),
    sshIdentity: unexpected, scanSshHost: unexpected, pairings: unexpected, recover: unexpected, abandon: unexpected, forget: unexpected,
  } });
  onTestFinished(() => { service.setEnabled(owner, false); });
  service.setEnabled(owner, true);
  const progress = () => client.snapshot().pairings.find(pairing => pairing.pairingId === id)?.progress;
  const at = (step: string) => expect.poll(() => progress()?.step, { timeout: 10_000 }).toBe(step);
  const add = async () => { id = await client.pair({ carrier: "relay", machineId }); await at("run-setup"); };
  /** Until the question, with the code typed there. */
  const code = async () => {
    runs();
    await at("confirm-code");
    const shown = progress() as Extract<RemotePairingProgress, { step: "confirm-code" }>;
    await client.answer(id, true);
    await expect.poll(() => authority.review(), { timeout: 10_000 }).toMatchObject({ confirmed: true });
    const offer = authority.review();
    if (offer?.state !== "connected") throw new Error("missing offer");
    authority.approve(offer.pairingId, shown.code.code, { repositories: { web: FULL } });
    await at("confirm-connected");
    return shown.code;
  };
  return { h, machineId, asked, steps, progress, at, add, code, yes: () => client.answer(id, true), cancel: () => client.cancel(id), hosts: () => service.hosts(owner).hosts };
}

it("adds one's own computer for the window that asked: setup, code, question, done", async () => {
  const w = await pressedAdd();
  await w.add();
  expect(w.asked).toEqual([w.machineId, "Arun’s MacBook"]);
  await w.cancel();
  await w.at("failed");
  expect(w.progress()).toEqual({ step: "failed", reason: "cancelled" });
  await w.add();
  const { expiresAt } = await w.code();
  expect([w.progress(), w.hosts()]).toEqual([{ step: "confirm-connected", expiresAt }, []]);
  await w.yes();
  await w.at("approved");
  expect(w.hosts()).toMatchObject([{ hostId: HOST, name: "studio", connected: true }]);
  expect(w.steps.map(step => step.step)).toEqual(["run-setup", "failed", "run-setup", "connecting", "confirm-code", "waiting", "confirm-connected", "approved"]);
  expect(JSON.stringify(w.steps)).not.toMatch(/secret|pass"/);
});

it("doesn't keep a computer that gave up waiting for the Yes", async () => {
  const w = await pressedAdd();
  await w.add();
  await w.code();
  w.h.controllers.revoke(w.h.controllers.list()[0]!.controllerId);
  await w.yes();
  await w.at("failed");
  expect([w.progress(), w.hosts()]).toEqual([{ step: "failed", reason: "not-seen" }, []]);
});

it("keeps a computer that can't be reached at the Yes", async () => {
  const w = await pressedAdd();
  await w.add();
  await w.code();
  await w.h.transport.stop();
  await w.yes();
  await w.at("approved");
  expect(w.hosts()).toMatchObject([{ hostId: HOST, connected: false }]);
});
