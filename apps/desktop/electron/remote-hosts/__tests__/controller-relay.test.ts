import { TransferPacer } from "../checkout-transfer";
import { mf, start } from "../../../../../apps/relay/test/harness";
import { inspect } from "../../../../../apps/relay/test/client";
import { RemoteHostsService } from "../service";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import { FULL, HOST, repoDestination } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { RemoteHostController, type ConnectOptions, type ControllerRelay, type RemoteControllerDeps } from "../controller";
import { DevControllerRelay } from "../controller-relay";
import { randomToken } from "@zeros/protocol/relay/credentials";
import { PassBook, type Pass } from "@zeros/protocol/relay/passes";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { pairWithHarness, profileText, socketCarrier, testController, type CarrierScript } from "./controller-fixtures";
import { relayFixture } from "./relay-fixture";

async function setup(script: CarrierScript = {}, rotateSoon = false,
  wrap: (relay: ControllerRelay) => Partial<RemoteControllerDeps> = relay => ({ relay }), harness: Parameters<typeof relayFixture>[1] = {}, grants = FULL) {
  const { h, port, connector, ingress, authority, restartConnector, registerAgain, publish, forget } = await relayFixture(rotateSoon, harness);
  const open = socketCarrier(() => h.socketPath, undefined, script);
  const c = await testController(open);
  const { profile, keys, store, notices, sealing } = c;
  const relay = new DevControllerRelay({ enabled: true, port, store, sealing, keys });
  const controller = c.controller = new RemoteHostController({ profile, store, keys, notices, open, timeoutMs: 3000, ...wrap(relay) });
  onTestFinished(() => {
    controller.shutdown();
    rmSync(c.dir, { recursive: true, force: true });
  });
  const host = await pairWithHarness(h, c, { web: grants });
  const select = (carrier: "ssh" | "relay") => controller.selectCarrier(host.hostId, host.pairingAlias, carrier);
  const connect = async (options?: ConnectOptions) => {
    const result = await controller.connect(HOST, options);
    if (!result.ok) throw new Error("connect failed: " + result.reading.state + "/" + result.reading.cause);
    return result.session;
  };
  return { ...c, h, open, host, select, connect, connector, ingress, authority, restartConnector, registerAgain, publish, forget, relay };
}

it("adds Relay explicitly over SSH, recovers a lost create result and returns to SSH with one pairing", async () => {
  let hold = false;
  const c = await setup({ inbound: () => hold ? "hold" : "pass" });
  const { host, controller, store, h, select, connect } = c;
  const direct = await connect();
  expect(select("relay")).toBe(false);
  expect(await direct.enableRelay()).toBe(true);
  const record = store.get(HOST)!;
  expect(record.carrier).toBe("ssh");
  expect(record.pairingAlias).toBe(host.pairingAlias);
  expect(record.carriers.ssh).toEqual(host.carriers.ssh);
  const seals = await store.relayCredentials(record, c.sealing, () => true);
  if (!("session" in seals)) throw new Error("missing credentials");
  const text = profileText(c.dir);
  expect(text.includes(seals.session.signature) || text.includes(seals.reentry.signature)).toBe(false);
  hold = true;
  const create = direct.operate("workspace.create", repoDestination("web"), {});
  await expect.poll(() => h.port.workspaces.size).toBe(1);
  expect(select("relay")).toBe(true);
  const uncertain = await create;
  expect(uncertain).toMatchObject({ ok: false, reason: "uncertain" });
  expect(direct.closed).toBe(true);
  const opened = c.open.opened;
  const overRelay = await connect();
  expect(c.open.opened).toBe(opened);
  expect(overRelay.mode).toBe("replayed");
  expect(overRelay.principal).toEqual(direct.principal);
  expect(overRelay.grant).toEqual(direct.grant);
  expect(await overRelay.enableRelay()).toBe(false);
  expect(await overRelay.statusOf(uncertain.operationId!)).toMatchObject({ ok: true, result: { state: "succeeded" } });
  expect(controller.uncertainSends(HOST)).toEqual([]);
  expect(h.port.workspaces.size).toBe(1);
  expect(store.get(HOST)!.carriers.relay!.session.passId).not.toBe(seals.session.passId);
  hold = false;
  expect(select("ssh")).toBe(true);
  expect(overRelay.closed).toBe(true);
  const again = await connect();
  expect(again.principal).toEqual(direct.principal);
  expect(again.mode).toBe("replayed");
  expect(c.open.opened).toBe(opened + 1);
  expect((await again.read("workspace.list")).ok).toBe(true);
  expect(store.get(HOST)!.pairingAlias).toBe(host.pairingAlias);
});

it.each([false, true])("treats a signed access end as authoritative over Relay (one that serves few devices %s)", async few => {
  await mf.dispose();
  await start("1", "dev", few ? { TEST_PREVIOUS_FEATURES: "1" } : {});
  onTestFinished(async () => { await mf.dispose(); await start(); });
  const c = await setup();
  expect(!c.connector["pace"]).toBe(few);
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect();
  c.h.controllers.revoke(c.host.controllerId);
  expect(await session.ended).toMatchObject({ state: "access-revoked" });
});

/** A device on a Relay that serves many, whose computer waits its turn on one lane until `release`. */
async function waiting(lane: "control" | "bulk", child: boolean) {
  await mf.dispose();
  await start();
  onTestFinished(async () => { await mf.dispose(); await start(); });
  const c = await setup({}, false, undefined, { child });
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect();
  const pace = c.connector["pace"]!, original = pace.wait.bind(pace);
  const wait = vi.spyOn(pace, "wait").mockImplementation((at, bytes) => at === lane ? 5_000 : original(at, bytes));
  const reply = session.read("workspace.list");
  if (lane === "bulk") await expect.poll(() => c.connector["waiting"].bulk.size).toBe(1);
  else expect((await reply).ok).toBe(true);
  const release = () => { wait.mockRestore(); c.connector["flush"](); };
  return { ...c, session, reply, release };
}

it.each([
  ["control", false], ["control", true], ["bulk", false], ["bulk", true],
] as const)("tells a removed device that access ended while the computer waits its turn (%s, own process %s)", async (lane, child) => {
  const c = await waiting(lane, child);
  c.h.controllers.revoke(c.host.controllerId);
  // The engine has finished, and asked the Relay to end the pass. The device hasn't heard of it yet.
  await expect.poll(() => c.ingress["admitted"].size).toBe(0);
  const command = c.session.operate("workspace.create", repoDestination("web"), {});
  await delay(100);
  c.release();
  expect(await c.session.ended).toMatchObject({ state: "access-revoked" });
  expect((await command).ok).toBe(false);
  expect(c.h.port.workspaces.size).toBe(0);
  await c.reply;
  await c.authority.flush();
  expect(await c.controller.connect(HOST)).toMatchObject({ ok: false, reading: { cause: "relay-pass-revoked" } });
});

it("drops an admitted device's queue on revocation when it can't leave in time, and refuses its next connection", async () => {
  const c = await waiting("bulk", false);
  const from = performance.now();
  c.h.controllers.revoke(c.host.controllerId);
  await expect.poll(() => c.connector["links"].size, { timeout: 4_000 }).toBe(0);
  expect(performance.now() - from).toBeLessThan(2_600);
  c.release();
  await c.session.ended;
  expect((await c.reply).ok).toBe(false);
  await c.authority.flush();
  expect(await c.controller.connect(HOST)).toMatchObject({ ok: false, reading: { cause: "relay-pass-revoked" } });
  expect(c.select("ssh")).toBe(true);
  expect(await c.controller.connect(HOST)).toMatchObject({ ok: false, reading: { state: "access-revoked" } });
});

it("never opens SSH when Relay goes offline, and lets the same owner select SSH", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect();
  const opened = c.open.opened;
  c.connector.stop();
  await c.connector.ended;
  expect(await session.ended).toMatchObject({ state: "unreachable" });
  expect(await c.controller.connect(HOST)).toMatchObject({ ok: false, reading: { state: "unreachable" } });
  expect(c.open.opened).toBe(opened);
  expect(c.select("ssh")).toBe(true);
  expect((await c.connect()).principal).toEqual(session.principal);
});

it("reads a room Relay no longer knows as expired, and opens nothing else", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect();
  expect(await c.forget()).toBe("removed");
  expect(await session.ended).toMatchObject({ state: "unreachable" });
  const opened = c.open.opened;
  expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "unreachable", cause: "relay-room-expired" } });
  expect(c.open.opened).toBe(opened);
});

const DAY = 86_400_000, MINUTE = 60_000;
// Tomorrow's 00:00 UTC, so pairing and grants made now stay valid.
const nextMidnight = () => (Math.floor(Date.now() / DAY) + 2) * DAY;

/** A relay host whose room, `skew` behind the controller, refuses with quota-daily until its own clock reaches `roomMidnight`. */
async function dailyRefusal(roomMidnight: number, skew: number, resetIn: (roomNow: number) => number | undefined) {
  const clock: { now?: number } = {};
  let dials = 0;
  const c = await setup({}, false, relay => ({
    now: () => clock.now ?? Date.now(),
    random: () => 0.5,
    relay: {
      invitations: relay.invitations,
      enable: input => relay.enable(input),
      admit: async input => {
        dials += 1;
        const roomNow = (clock.now ?? Date.now()) - skew;
        if (clock.now === undefined || roomNow >= roomMidnight) return relay.admit(input);
        const remaining = resetIn(roomNow);
        return { ok: false, reading: { state: "relay-allowance-used", cause: "relay-quota-daily", ...(remaining === undefined ? {} : { resetIn: remaining }) } };
      },
    },
  }));
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  return { c, clock, dials: () => dials };
}

async function holdsUntil(r: Awaited<ReturnType<typeof dailyRefusal>>, from: number, retryAt: number, checks: number[]) {
  r.clock.now = from;
  const held = { ok: false, reading: { state: "relay-allowance-used", cause: "relay-quota-daily", retryAt } };
  expect(await r.c.controller.connect(HOST)).toEqual(held);
  expect(r.c.controller.status(HOST).reading).toEqual(held.reading);
  const dials = r.dials();
  for (const at of [...checks, retryAt - 1]) {
    r.clock.now = at;
    expect(await r.c.controller.connect(HOST)).toEqual(held);
  }
  expect(r.dials()).toBe(dials);
  r.clock.now = retryAt;
  expect((await r.c.connect()).closed).toBe(false);
  expect(r.dials()).toBe(dials + 1);
}

it.each([
  ["no reset time", undefined],
  ["a reset time of zero", 0],
  ["a reset time over a day", DAY + 1],
])("dials a room that used its daily allowance and gave %s only after the next local 00:00 UTC, at a random point in the next ten minutes", async (_, resetIn) => {
  const midnight = nextMidnight();
  const r = await dailyRefusal(midnight, 0, () => resetIn);
  await holdsUntil(r, midnight - 10 * MINUTE, midnight + 5 * MINUTE, [midnight - 1_000, midnight]);
});

it.each([
  ["before", -10 * MINUTE],
  ["just after", MINUTE],
])("waits for the room's own reset when a controller 15 minutes ahead is refused %s its local midnight", async (_, offset) => {
  const midnight = nextMidnight(), skew = 15 * MINUTE;
  // The room's day turns at local midnight + 15 min, so a dial at local midnight + 5 min would be refused again.
  const r = await dailyRefusal(midnight, skew, roomNow => midnight - roomNow);
  const reset = midnight + skew;
  await holdsUntil(r, midnight + offset, reset + 5 * MINUTE, [midnight + 5 * MINUTE, reset - 1_000, reset]);
});

it("rejects a damaged SSH request without issuing passes", async () => {
  const c = await setup({ outbound(frame) {
    if (frame.type === "relay-pass") return { ...frame, signature: "A".repeat(86) };
  } });
  const direct = await c.connect();
  expect(await direct.enableRelay()).toBe(false);
  expect(c.store.get(HOST)?.carriers.relay).toBeUndefined();
  expect(c.h.db.prepare("SELECT count(*) AS n FROM host_relay_routes").get()).toEqual({ n: 0 });
  expect((await direct.read("workspace.list")).ok).toBe(true);
});

it("rejects an offer replayed across SSH sessions even when the controller is unchanged", async () => {
  let saved: Record<string, unknown> | undefined;
  let offerCount = 0;
  const c = await setup({ inbound(frame) {
    if (frame.type !== "result") return "pass";
    const result = frame.result as { result?: { signature?: string } };
    if (!result.result?.signature) return "pass";
    offerCount++;
    if (!saved) {
      saved = structuredClone(frame);
      return [{ ...frame, result: { ok: true, result: { ...result.result, signature: "A".repeat(86) } } }];
    }
    return [{ ...saved, id: frame.id }];
  } });
  const first = await c.connect();
  expect(await first.enableRelay()).toBe(false);
  first.close();
  await first.ended;
  expect(await (await c.connect()).enableRelay()).toBe(false);
  expect(offerCount).toBe(2);
  expect(c.store.get(HOST)?.carriers.relay).toBeUndefined();
});

it("does not install a route after Forget while the SSH offer is being sealed", async () => {
  const c = await setup();
  const session = await c.connect();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const seal = c.sealing.seal.bind(c.sealing);
  let waiting = false;
  c.sealing.seal = async text => {
    waiting = true;
    await held;
    return seal(text);
  };
  const enabling = session.enableRelay();
  await expect.poll(() => waiting).toBe(true);
  c.controller.forget(HOST);
  release();
  expect(await enabling).toBe(false);
  expect(c.store.get(HOST)).toBeUndefined();
});

it("closes the carrier on a route switch while the Relay welcome is being sealed", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const before = c.store.get(HOST)!.carriers.relay!.reentry.passId;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const seal = c.sealing.seal.bind(c.sealing);
  let waiting = false;
  c.sealing.seal = async text => {
    waiting = true;
    await held;
    return seal(text);
  };
  const dialing = c.controller.connect(HOST);
  await expect.poll(() => waiting).toBe(true);
  expect(c.select("ssh")).toBe(true);
  await expect.poll(() => c.h.transport.connected(c.host.controllerId)).toBe(0);
  release();
  expect((await dialing).ok).toBe(false);
  expect(c.store.get(HOST)!.carriers.relay!.reentry.passId).toBe(before);
  const direct = await c.connect();
  expect(direct.host.carrier).toBe("ssh");
});

it("uses an expired session's re-entry pass only for refresh and then admits on a fresh session", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  const entry = c.store.get(HOST)!;
  const credentials = await c.store.relayCredentials(entry, c.sealing, () => true);
  if (!("session" in credentials)) throw new Error("missing credentials");
  // Age the local reference and its sealed copy. The expired bytes must
  // never be presented to the room, which would reject the old signature.
  const expired = Date.now() - 1;
  entry.carriers.relay!.session.exp = expired;
  credentials.session.exp = expired;
  await c.store.saveRelay(entry, credentials, c.sealing, Date.now(), () => true);
  expect(c.select("relay")).toBe(true);
  const prior = c.keys.signatures;
  const session = await c.connect();
  expect(c.keys.signatures - prior).toBe(4);
  expect(c.h.transport.connected(c.host.controllerId)).toBe(1);
  expect((await session.read("workspace.list")).ok).toBe(true);
  expect(c.store.get(HOST)!.carriers.relay!.session.exp).toBeGreaterThan(Date.now());
});

it("stops before signing a request if the owner changes during key loading", async () => {
  const c = await setup();
  let allowed = true;
  const session = await c.connect({ mayDispatch: () => allowed });
  const load = c.keys.load.bind(c.keys);
  c.keys.load = async alias => {
    const key = await load(alias);
    allowed = false;
    return key;
  };
  const before = c.keys.signatures;
  expect(await session.enableRelay()).toBe(false);
  expect(c.keys.signatures).toBe(before);
  expect(c.store.get(HOST)!.carriers.relay).toBeUndefined();
});

it("keeps the controller and host in agreement when permission is denied over Relay", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const events: import("../controller").RemoteHostEventView[] = [];
  const session = await c.connect({ onEvent: event => events.push(event) });
  const created = await session.operate("workspace.create", repoDestination("web"));
  const { workspaceId } = created.result as { workspaceId: string };
  const dest = { kind: "workspace" as const, hostId: HOST, workspaceId };
  const chatId = "88fc28d0-d7ea-4e2c-b4e7-6e52592bead5";
  expect((await session.operate("chats.upsert", dest, { chat: { chatId } })).ok).toBe(true);
  const turn = await session.operate("AGENT_PROMPT", dest, { chatId, prompt: "fixture" });
  const { turnId } = turn.result as { turnId: string };
  c.h.port.permission(turnId);
  await expect.poll(() => events.map(event => event.kind)).toEqual(["permission"]);
  const prompt = events[0];
  if (prompt.kind !== "permission") throw new Error("missing permission");
  expect(await session.answer({
    destination: { hostId: HOST, workspaceId }, kind: prompt.kind, turnId,
    requestId: prompt.requestId, resolverEpoch: prompt.resolverEpoch,
  }, { decision: "deny" })).toMatchObject({ ok: true });
  expect(c.h.port.answers).toMatchObject([{ response: { decision: "deny" } }]);
  expect(await session.operate("AGENT_CANCEL", dest, { chatId, turnId })).toMatchObject({ ok: true });
  await expect.poll(() => events.map(event => event.kind)).toEqual(["permission", "done"]);
});

it("uses re-entry once if the room retires a displaced session pass", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const record = c.store.get(HOST)!;
  const credentials = await c.store.relayCredentials(record, c.sealing, () => true);
  if (!("session" in credentials)) throw new Error("missing credentials");
  const { open, request } = await import("../../../../../apps/relay/test/client");
  let guest = await open("/stream", credentials.session);
  await guest.json();
  for (let i = 0; i < 3; i++) {
    const next = await open("/stream", credentials.session);
    expect(await guest.json()).toMatchObject({ code: "replaced" });
    await next.json();
    guest = next;
  }
  expect((await request("/stream", credentials.session)).status).toBe(403);
  expect(await guest.json()).toMatchObject({ code: "pass-revoked" });
  const opened = c.open.opened;
  expect((await c.connect()).principal.controllerId).toBe(record.controllerId);
  expect(c.open.opened).toBe(opened);
  expect(c.store.get(HOST)!.carriers.relay!.session.passId).not.toBe(credentials.session.passId);
});

it.each([5, 120])("replays a turn after connector loss and a %i-second host clock advance across key rotation", async seconds => {
  const c = await setup({}, true);
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const events: string[] = [];
  const options: ConnectOptions = { onEvent: event => events.push(event.kind) };
  const session = await c.connect(options);
  const created = await session.operate("workspace.create", repoDestination("web"));
  const { workspaceId } = created.result as { workspaceId: string };
  const dest = { kind: "workspace" as const, hostId: HOST, workspaceId };
  const chatId = randomUUID();
  expect((await session.operate("chats.upsert", dest, { chat: { chatId } })).ok).toBe(true);
  const turn = await session.operate("AGENT_PROMPT", dest, { chatId, prompt: "continue offline" });
  const { turnId } = turn.result as { turnId: string };
  c.h.clock.now += 500;
  expect((await c.publish()).generation).toBe(2);
  c.h.port.text(turnId, "still here");
  await expect.poll(() => events).toEqual(["text"]);
  c.connector.stop();
  await session.ended;
  expect(c.h.port.turns.get(turnId)?.running).toBe(true);
  // The explicit long run holds the connector down in wall time too.
  if (process.env.ZEROS_TEST_RELAY_OUTAGES === "1") await delay(seconds * 1000);
  c.h.clock.now += seconds * 1000;
  c.h.port.text(turnId, "offline");
  c.h.port.finish(turnId);
  await c.restartConnector();
  const resumed = await c.connect(options);
  expect(resumed.mode).toBe("replayed");
  expect(events).toEqual(["text", "text", "done"]);
  expect(c.h.port.turns.size).toBe(1);
  expect(c.store.get(HOST)?.carriers.relay?.certificate.generation).toBe(2);
  expect(resumed.principal).toEqual(session.principal);
}, process.env.ZEROS_TEST_RELAY_OUTAGES === "1" ? 150_000 : 15_000);

it("lists a paired Relay host in main and connects without any SSH fallback", async () => {
  const { controller, host, open, select, connect } = await setup();
  const ssh = await connect();
  expect(await ssh.enableRelay()).toBe(true);
  expect(select("relay")).toBe(true);
  const count = open.opened;
  const owner = { contents: 1, document: 0, appWindow: true };
  const service = new RemoteHostsService({
    controller: () => controller, identity: () => ({ account: "a", session: "s" }),
    authorizer: { entitled: () => true }, emit() {},
  });
  expect(service.setEnabled(owner, true)).toEqual({ enabled: true });
  const view = service.hosts(owner);
  expect(view.hosts).toMatchObject([{ hostId: HOST, carrier: "relay", sshKeyFingerprint: null }]);
  expect(JSON.stringify(view)).not.toContain(host.pairingAlias);
  expect(await service.connect(owner, HOST)).toMatchObject({ ok: true });
  expect(service.hosts(owner).hosts[0]?.connected).toBe(true);
  service.setEnabled(owner, false);
  expect(open.opened).toBe(count);
});

it("asks at every session start for the recovery pass, naming the one it holds, and replaces one whose answer was lost", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const held = () => c.store.recoveryPass(c.store.get(HOST)!, c.sealing, Date.now(), () => true);
  // Each session's request, what it named, and whether a new pass was kept.
  const runs: { named?: string; kept: Promise<boolean> }[] = [];
  let lose = false;
  const recover = c.relay.recover.bind(c.relay);
  c.relay.recover = input => {
    const run: { named?: string; kept: Promise<boolean> } = { kept: Promise.resolve(false) };
    runs.push(run);
    run.kept = recover({ ...input, read: async named => {
      run.named = named;
      // A lost answer: the host replaced the pass (here asked as if none were held), and nothing came back.
      if (!lose) return input.read(named);
      await input.read();
      return null;
    } });
    return run.kept;
  };
  const session = async (announce = true) => {
    const s = await c.connect(announce ? { announce: ["relay-recovery"] } : {});
    expect((await s.read("workspace.list")).ok).toBe(true);
    const kept = runs.length ? await runs.at(-1)!.kept : undefined;
    s.close();
    await s.ended;
    return kept;
  };
  // Not negotiated: never asked.
  await session(false);
  expect(runs).toEqual([]);
  expect(await held()).toBeNull();
  expect(await session()).toBe(true);
  expect(runs.at(-1)!.named).toBeUndefined();
  const first = (await held())!;
  expect(first).toMatchObject({ scope: "recovery", roomId: c.store.get(HOST)!.carriers.relay!.roomId });
  // Held and live: the host answers current, and the same pass is kept.
  expect(await session()).toBe(false);
  expect(runs.at(-1)!.named).toBe(first.passId);
  expect(await held()).toEqual(first);
  // The host replaced it but the answer was lost; the next session names the revoked pass and gets a new one.
  c.h.clock.now += 10 * 60_000;
  lose = true;
  expect(await session()).toBe(false);
  expect(await held()).toEqual(first);
  lose = false;
  c.h.clock.now += 10 * 60_000;
  expect(await session()).toBe(true);
  expect(runs.at(-1)!.named).toBe(first.passId);
  const replaced = (await held())!;
  expect(replaced.passId).not.toBe(first.passId);
  expect(await session()).toBe(false);
  expect(runs.at(-1)!.named).toBe(replaced.passId);

  // Only a recovery pass of this room, ending within the grant, is kept.
  const book = new PassBook(generateDeviceKey().signer, replaced.roomId, 1);
  const grantEnd = Date.now() + 15 * 86_400_000;
  const other = new PassBook(generateDeviceKey().signer, randomToken(16), 1);
  const refused: unknown[] = [
    null, { ok: false, reason: "not-available" }, { ok: true, result: { current: true } },
    { ok: true, result: { pass: book.issue("reentry", Date.now()) } },
    { ok: true, result: { pass: book.issue("recovery", Date.now(), grantEnd + 1) } },
    { ok: true, result: { pass: book.issue("recovery", Date.now()), extra: 1 } },
    { ok: true, result: { pass: other.issue("recovery", Date.now(), grantEnd) } },
  ];
  const ask = (answer: unknown) => recover({
    host: c.store.get(HOST)!, grant: { grantEpoch: 1, repositories: {}, expiresAt: grantEnd }, current: () => true,
    read: async () => answer as never,
  });
  for (const answer of refused) {
    expect(await ask(answer), JSON.stringify(answer)).toBe(false);
    expect(await held()).toEqual(replaced);
  }
  const valid: Pass = book.issue("recovery", Date.now(), grantEnd);
  expect(await ask({ ok: true, result: { pass: valid } })).toBe(true);
  expect(await held()).toEqual(valid);
});

it("presents the recovery pass once both passes of the pair ended, keeps it, and admits on the new pair", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect({ announce: ["relay-recovery"] });
  const held = () => c.store.recoveryPass(c.store.get(HOST)!, c.sealing, Date.now(), () => true);
  await expect.poll(held).not.toBeNull();
  const recovery = (await held())!;
  session.close();
  await session.ended;
  // Age both local references and their sealed copies: neither may be presented again.
  const entry = c.store.get(HOST)!;
  const credentials = await c.store.relayCredentials(entry, c.sealing, () => true);
  if (!("session" in credentials)) throw new Error("missing credentials");
  const expired = Date.now() - 1;
  for (const pass of [entry.carriers.relay!.session, entry.carriers.relay!.reentry, credentials.session, credentials.reentry]) pass.exp = expired;
  await c.store.saveRelay(entry, credentials, c.sealing, Date.now(), () => true);
  const again = await c.connect();
  expect((await again.read("workspace.list")).ok).toBe(true);
  const renewed = c.store.get(HOST)!.carriers.relay!;
  expect(renewed.session.exp).toBeGreaterThan(Date.now());
  expect(renewed.reentry.exp).toBeGreaterThan(Date.now());
  expect(await held()).toEqual(recovery);
});

it("keeps the recovery pass while the room registered again does not know it yet, and is let in once the host restores it", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect({ announce: ["relay-recovery"] });
  const held = () => c.store.recoveryPass(c.store.get(HOST)!, c.sealing, Date.now(), () => true);
  await expect.poll(held).not.toBeNull();
  const recovery = (await held())!;
  // Hold the host's restore round back, as between the new registration and its first round.
  const restore = c.authority.restore.bind(c.authority);
  let epoch: number | undefined;
  c.authority.restore = async next => {
    epoch = next;
    return { restored: 0, refused: {}, limited: false, interrupted: false };
  };
  const reads = c.store.recoveryPass.bind(c.store);
  let presented = 0;
  c.store.recoveryPass = async (...args) => { presented++; return reads(...args); };
  await c.registerAgain();
  await session.ended;
  await expect.poll(() => epoch).toBeDefined();
  // The room refuses a pass it does not hold as it refuses a revoked one; each Connect presents it once, and keeps it.
  for (let i = 0; i < 2; i++) {
    presented = 0;
    expect(await c.controller.connect(HOST)).toEqual({ ok: false, reading: { state: "unreachable", cause: "relay-pass-revoked" } });
    expect(presented).toBe(1);
    expect(await held()).toEqual(recovery);
  }
  expect(await restore(epoch!, { live: () => true })).toMatchObject({ restored: 1 });
  const again = await c.connect();
  expect((await again.read("workspace.list")).ok).toBe(true);
  expect(await held()).toEqual(recovery);
});

it("delivers 300 changed workspaces over Relay after negotiating authority", async () => {
  const changed = Array.from({ length: 300 }, () => ({ workspaceId: randomUUID(), accessRevision: "a".repeat(64) }));
  const c = await setup({}, false, undefined, {
    sharedTurns: true,
    accessFrames: {
      refusal: () => null,
      frame: () => ({ type: "access", machine: null, account: null, expiresInMs: null, changed, removed: [] }),
    },
  });
  const direct = await c.connect({ announce: ["authority"] });
  expect(await direct.enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect({ announce: ["authority", "grant-updates"] });
  expect(await session.read("workspace.list")).toMatchObject({ ok: true });
  expect(session).toMatchObject({ access: { changed } });
  expect(session.closed).toBe(false);
});

it("hears a computer's question to this app over Relay, answers it and keeps the line", async () => {
  const c = await setup(), askId = randomUUID(), asked: unknown[] = [], answered: unknown[] = [];
  c.h.adapter.openHandouts = (_session, send) => ({
    read(request) {
      const { operation, params } = request as { operation: string; params: unknown };
      if (operation === "handout.open") {
        send({ type: "handout", ask: { askId, kind: "places" } });
        send({ type: "handout", over: askId });
        return { ok: true, result: { asks: [] } };
      }
      answered.push(params);
      return { ok: true, result: { taken: true } };
    },
    close() {},
  });
  const direct = await c.connect();
  expect(await direct.enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect({ onHandout: frame => asked.push(frame) }), here = { kind: "host", hostId: HOST } as const;
  expect(await session.read("handout.open", here, {})).toEqual({ ok: true, result: { asks: [] } });
  expect(asked).toEqual([{ type: "handout", ask: { askId, kind: "places" } }, { type: "handout", over: askId }]);
  const answer = { askId, answer: { places: [] } };
  expect(await session.read("handout.answer", here, answer)).toEqual({ ok: true, result: { taken: true } });
  expect(answered).toEqual([answer]);
  expect(session.closed).toBe(false);
});

it("ends the line for a kind that it doesn't know, and names it in the app's log", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {}); onTestFinished(() => { warn.mockRestore(); });
  const c = await setup();
  c.h.adapter.openHandouts = (_session, send) => ({ read() { (send as (frame: object) => void)({ type: "later", words: "private" }); return { ok: true, result: { asks: [] } }; }, close() {} });
  const direct = await c.connect();
  expect(await direct.enableRelay()).toBe(true); expect(c.select("relay")).toBe(true);
  const session = await c.connect();
  void session.read("handout.open", { kind: "host", hostId: HOST }, {});
  await session.ended;
  expect(warn.mock.calls.flat()).toEqual([`[remote-hosts] connection ended here computer=${HOST.slice(0, 8)} reason=relay-frame detail=later`]);
});

it("says in the app's log that it ended the line for a message that nobody can read", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); });
  const c = await setup(), direct = await c.connect();
  expect(await direct.enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  const session = await c.connect(), host = c.h.transport as unknown as { write(session: unknown, frame: Buffer, urgent?: boolean): boolean }, write = host.write.bind(host);
  const words = Buffer.from("private words"), length = Buffer.alloc(4);
  length.writeUInt32BE(words.length);
  host.write = (to, _frame, urgent) => write(to, Buffer.concat([length, words]), urgent);
  void session.read("workspace.list");
  await session.ended;
  expect(warn.mock.calls.flat()).toEqual([`[remote-hosts] connection ended here computer=${HOST.slice(0, 8)} reason=bad-frame`]);
});

it("changes pace on the same live connection and keeps large reads behind the computer's shared budget", async () => {
  await mf.dispose();
  await start();
  onTestFinished(async () => { await mf.dispose(); await start(); });
  const c = await setup({}, false, undefined, {}, [...FULL, "edit", "terminal"]);
  const terminalId = randomUUID();
  const typed = vi.fn();
  c.h.port.terminalIsolation = () => "anyone";
  c.h.port.terminal = async (_native, _repo, _scope, command) => {
    if (command.operation === "PTY_WRITE") typed(command.params);
    return { terminalId };
  };
  const pace = vi.spyOn(c.h.adapter, "relaySlow");
  const direct = await c.connect();
  expect(await direct.enableRelay()).toBe(true);
  const { workspaceId } = (await direct.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const dest = { kind: "workspace" as const, hostId: HOST, workspaceId };
  expect(c.select("relay")).toBe(true);
  const events: string[] = [];
  const live = await c.connect({ onEvent: event => events.push(event.kind) });
  const chatId = randomUUID();
  await live.operate("chats.upsert", dest, { chat: { chatId } });
  const { turnId } = (await live.operate("AGENT_PROMPT", dest, { chatId, prompt: "go" })).result as { turnId: string };
  const room = await inspect(c.store.get(HOST)!.carriers.relay!.roomId);
  expect(live.slow).toBe(false);
  await room.impair("daily");
  expect((await live.read("workspace.list")).ok).toBe(true);
  await expect.poll(() => live.slow).toBe(true);
  expect(pace).toHaveBeenLastCalledWith(true);
  const began = performance.now();
  const reads = [0, 1].map(() => live.read("checkout.read", dest, { path: "test", encoding: "base64", maxBytes: 192 * 1024 }));
  c.h.port.open.set("ask", { turnId, kind: "question" });
  c.h.port.emit({ kind: "question", turnId, providerRequestId: "ask", prompt: "Which?" });
  const input = { terminalId, data: "x" };
  expect(await live.operate("PTY_WRITE", dest, input)).toMatchObject({ ok: true });
  expect(typed).toHaveBeenCalledWith(input);
  await expect.poll(() => events.includes("question")).toBe(true);
  expect(performance.now() - began).toBeLessThan(1000);
  await Promise.all(reads);
  expect(performance.now() - began).toBeGreaterThan(1500);
  await room.impair("rollover");
  expect((await live.read("workspace.list")).ok).toBe(true);
  await expect.poll(() => live.slow).toBe(false);
  expect(pace).toHaveBeenLastCalledWith(false);
}, 15_000);

it("paces full terminal answers for older apps without delaying typing, Ctrl-C or short answers", async () => {
  await mf.dispose();
  await start();
  onTestFinished(async () => { await mf.dispose(); await start(); });
  const c = await setup({}, false, undefined, {}, [...FULL, "edit", "terminal"]);
  const terminalId = randomUUID(), other = randomUUID(), sent = vi.fn();
  const page = { terminalId, output: "\x1b[0m".repeat(8192), next: 32_768, gap: false };
  c.h.port.terminalIsolation = () => "anyone";
  c.h.port.terminal = async (_native, _repo, scope, command) => {
    if (command.operation !== "PTY_LIST") return { terminalId };
    if ("terminalId" in command.params && command.params.terminalId === terminalId) {
      void scope.answer?.then(sent);
      return page;
    }
    return { terminalId: other, output: "$ ", next: 2, gap: false };
  };
  const direct = await c.connect();
  expect(await direct.enableRelay()).toBe(true);
  const { workspaceId } = (await direct.operate("workspace.create", repoDestination("web"), {})).result as { workspaceId: string };
  const dest = { kind: "workspace" as const, hostId: HOST, workspaceId };
  expect(c.select("relay")).toBe(true);
  const live = await c.connect();
  const room = await inspect(c.store.get(HOST)!.carriers.relay!.roomId);
  await room.impair("daily");
  await live.read("workspace.list");
  await expect.poll(() => live.slow).toBe(true);
  let release!: () => void;
  const take = vi.spyOn(TransferPacer.prototype, "take").mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  try {
    const pending = live.read("PTY_LIST", dest, { terminalId, after: 0 });
    await expect.poll(() => take.mock.calls.length).toBe(1);
    expect(take).toHaveBeenCalledWith(Buffer.byteLength(JSON.stringify(page)));
    expect((await live.read("PTY_LIST", dest, { terminalId: other, after: 0 })).ok).toBe(true);
    expect((await live.operate("PTY_WRITE", dest, { terminalId, data: "a\x03" })).ok).toBe(true);
    expect(take).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
    release();
    expect((await pending).ok).toBe(true);
    expect(sent).toHaveBeenCalledOnce();
  } finally { release?.(); take.mockRestore(); }
}, 20_000);

it("distinguishes a local read failure from a Relay that never answered", async () => {
  const c = await setup();
  expect(await (await c.connect()).enableRelay()).toBe(true);
  expect(c.select("relay")).toBe(true);
  vi.spyOn(c.store, "relayCredentials").mockRejectedValueOnce(new Error("unavailable"));
  expect(await c.controller.connect(HOST)).toMatchObject({ ok: false, reading: { state: "unreachable", cause: "relay-unknown" } });
  const request = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("unavailable"));
  try {
    expect(await c.controller.connect(HOST)).toMatchObject({ ok: false, reading: { cause: "relay-unavailable" } });
  } finally { request.mockRestore(); }
});
