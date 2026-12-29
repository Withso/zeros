// A room for many devices, and an account with many computers. Both are off until somebody switches them on, and then a
// room takes more only for a computer that says it can serve them.
import { afterEach, expect, it } from "vitest";
import { accept, inspect, open, request, setup } from "./client";
import { frame, hostCarrier, settled, stream, wires, type Setup } from "./carriers";
import { id, key, mf, ownerRooms, register, start, ticket } from "./harness";
import { features } from "../src/features";

type Headers = Record<string, string>;
const asks: Headers = { "x-relay-features": "split-rates, many" }, today: Headers = { "x-relay-features": "split-rates" };
const refused = { kind: "relay-notice", code: "quota" }, full = { kind: "relay-notice", code: "full" };

afterEach(() => { for (const wire of wires.splice(0)) wire.destroy(); });
async function restart(on: boolean) {
  await mf.dispose();
  await start("1", "dev", { MANY_DEVICES: on ? "1" : "0" });
}

/** One record as the room reads it: it checks the outside, and never what is encrypted. */
function record(to: { stream: string; generation: number }, kind: 0 | 1, lane: "bulk" | "control" = "bulk") {
  const bytes = new Uint8Array(kind === 0 ? 72 : 296);
  bytes.set([4, kind, lane === "control" ? 1 : 0]);
  bytes.set(Buffer.from(to.stream, "base64url"), 4);
  new DataView(bytes.buffer).setUint32(12, to.generation);
  return bytes;
}
/** A device up to where the computer has heard its handshake. */
async function greet(s: Setup, c: ReturnType<typeof accept>, pass: Awaited<ReturnType<Setup["publish"]>>) {
  const { stream, generation } = await c.json(), to = { stream, generation };
  c.binary(record(to, 0, "control"));
  await s.host.receive();
  s.host.binary(record(to, 0, "control"));
  await c.receive();
  return { ...c, to, pass };
}
/** A new device. The room's clock goes on, so the computer's messages always fit. */
async function knock(s: Setup, headers = asks) {
  await (await inspect(s.roomId)).later(200);
  const pass = await s.publish(s.book.issue("session", Date.now())), c = await open("/stream", pass, headers);
  expect(await s.host.json()).toMatchObject({ kind: "stream", passId: pass.passId });
  return greet(s, c, pass);
}
type Device = Awaited<ReturnType<typeof knock>>;
async function admit(s: Setup, device: Device) {
  s.host.send({ kind: "admitted", ...device.to });
  return s.host.json();
}
async function enter(s: Setup, count: number, headers = asks) {
  const devices: Device[] = [];
  for (let i = 0; i < count; i++) {
    const device = await knock(s, headers);
    expect(await admit(s, device)).toEqual({ kind: "admitted", ...device.to });
    devices.push(device);
  }
  return devices;
}
/** The computer asks for one more, and the room says no: to the device, and to the computer with the word it knows. */
async function turnedAway(s: Setup, headers: Headers) {
  const device = await knock(s, headers);
  expect(await admit(s, device)).toEqual({ kind: "ended", ...device.to, code: "quota" });
  const heard = await device.json();
  await expect.poll(() => device.socket.readyState).toBeGreaterThan(1);
  return heard;
}
/** Each of them is still connected and hears the computer, and nothing else. */
async function reaches(s: Setup, devices: Device[]) {
  await (await inspect(s.roomId)).later(10_000);
  for (const device of devices) s.host.binary(record(device.to, 1));
  for (const device of devices) expect(await device.receive()).toBeInstanceOf(ArrayBuffer);
}

it("hears from a computer and from a device that it knows many", () => {
  expect(features("many", "/host")).toEqual(["many"]);
  expect(features("many", "/stream")).toEqual(["many"]);
  expect(features("many", "/certificate")).toEqual([]);
});

it.each([
  ["the Relay is switched off for it", false, asks, refused],
  ["the computer is an older one", true, today, full],
])("lets four devices in and never a fifth, while %s", async (_, on, headers, newer) => {
  await restart(on);
  const s = await setup({ headers });
  expect(s.ready).toEqual({ kind: "ready", epoch: expect.any(Number), challenge: expect.any(String), rates: "split" });
  const four = await enter(s, 4);
  for (let i = 0; i < 2; i++) {
    expect(await turnedAway(s, today)).toEqual(refused);
    // Only where many are served does a device that asks hear the new word.
    expect(await turnedAway(s, asks)).toEqual(newer);
  }
  await reaches(s, four);
  const waiting = [];
  for (let i = 0; i < 5; i++) {
    const pass = await s.publish(s.book.issue("session", Date.now()));
    waiting.push((await request("/stream", pass, asks)).status);
    if (i < 4) await s.host.json();
  }
  expect(waiting).toEqual([101, 101, 101, 101, 429]);
  await reaches(s, four);
});

it.each([
  ["30", "off", false, asks, 30],
  ["30", "on for an older computer", true, today, 30],
  ["120", "on", true, asks, 120],
])("counts %s attempts of all devices in a minute while the switch is %s", async (_, __, on, headers, most) => {
  await restart(on);
  const s = await setup({ headers }), passes = [], statuses: number[] = [];
  for (let i = 0; i < most / 7.5; i++) passes.push(await s.publish(s.book.issue("pairing", Date.now())));
  // An attempt counts once its pass is accepted, also if it gets no further because that device is connected already.
  for (let i = 0; i <= most; i++) statuses.push((await request("/stream", passes[i % passes.length], asks)).status);
  expect(tally(statuses)).toEqual({ 101: passes.length, 409: most - passes.length, 429: 1, last: 429 });
});

it("says quota as before when a second person pairs at the same time", async () => {
  await restart(true);
  const s = await setup({ headers: asks }), pair = async () => {
    const pass = await s.publish(s.book.issue("pairing", Date.now())), c = await open("/stream", pass, asks);
    expect(await s.host.json()).toMatchObject({ kind: "stream", scope: "pairing" });
    const device = await greet(s, c, pass);
    s.host.send({ kind: "pairing-verified", ...device.to });
    return { device, answer: await s.host.json() };
  };
  expect((await pair()).answer).toMatchObject({ kind: "pairing-verified" });
  const second = await pair();
  expect(second.answer).toMatchObject({ kind: "ended", code: "quota" });
  expect(await second.device.json()).toEqual(refused);
});

it("counts as many while the computer is away, until an older one takes its place", async () => {
  await restart(true);
  const s = await setup({ headers: asks }), room = await inspect(s.roomId), passes: Device["pass"][] = [];
  for (let i = 0; i < 8; i++) passes.push(await s.publish(s.book.issue("session", Date.now())));
  const tries = async (count: number) => {
    const statuses: number[] = [];
    for (let i = 0; i < count; i++) statuses.push((await request("/stream", passes[i % passes.length], asks)).status);
    return tally(statuses);
  };
  s.host.socket.close();
  await expect.poll(async () => (await room.inspect()).connections).toBe(0);
  // A sleeping room must remember the computer even after the Relay restarts.
  await restart(true);
  expect(await tries(40)).toEqual({ 503: 40, last: 503 });
  await s.connect();
  expect(await tries(1)).toEqual({ 101: 1, last: 101 });
  await s.connect(false, today);
  expect(await tries(1)).toEqual({ 429: 1, last: 429 });
});

/** How often each answer came, and the last one. */
const tally = (answers: (string | number)[]) => ({ ...Object.fromEntries([...new Set(answers)].map((one) => [one, answers.filter((answer) => answer === one).length])), last: answers.at(-1) });
/** The room's clock stands still: this many packets of the computer pass at once, and the next one is too many. */
async function sends(s: Setup, device: Device, count: number) {
  for (let i = 0; i < count; i++) s.host.binary(record(device.to, 1));
  for (let i = 0; i < count; i++) expect(await device.receive()).toBeInstanceOf(ArrayBuffer);
  s.host.binary(record(device.to, 1));
  expect(await device.json()).toEqual(refused);
  expect(await s.host.json()).toEqual({ kind: "ended", ...device.to, code: "quota" });
}

it("serves 32 devices of a computer that can, refuses the 33rd, and leaves the 32 connected", async () => {
  await restart(true);
  const s = await setup({ headers: asks });
  expect(s.ready).toEqual({ kind: "ready", epoch: expect.any(Number), challenge: expect.any(String), rates: "split", features: ["many"] });
  const devices = await enter(s, 5);
  await reaches(s, devices);
  devices.push(...await enter(s, 27, today));
  await reaches(s, devices);
  expect(await turnedAway(s, asks)).toEqual(full);
  // An app that doesn't know the new word hears the one it knows.
  expect(await turnedAway(s, today)).toEqual(refused);
  await reaches(s, devices);
  expect(devices.map((device) => device.socket.readyState)).toEqual(Array(32).fill(1));
  // One leaves, and another one gets in.
  s.host.send({ kind: "ended", ...devices.pop()!.to });
  expect(await s.host.json()).toMatchObject({ kind: "ended" });
  devices.push(...await enter(s, 1));
  await reaches(s, devices);
  expect(await turnedAway(s, asks)).toEqual(full);
}, 30_000);

it("says full only when it is, and not for a pass that never lets a device in", async () => {
  await restart(true);
  const s = await setup({ headers: asks });
  for (const [scope, kind] of [["reentry", "admitted"], ["pairing", "admitted"], ["session", "pairing-verified"]] as const) {
    const pass = await s.publish(s.book.issue(scope, Date.now())), c = await open("/stream", pass, asks);
    expect(await s.host.json()).toMatchObject({ kind: "stream", scope });
    const device = await greet(s, c, pass);
    s.host.send({ kind, ...device.to });
    expect(await device.json()).toEqual(refused);
    expect(await s.host.json()).toMatchObject({ kind: "ended", code: "quota" });
  }
});

it("tells a computer that also restores passes both", async () => {
  await restart(true);
  expect((await setup({ headers: { "x-relay-features": "many, recovery" } })).ready.features).toEqual(["recovery", "many"]);
});

it("takes 200 packets at once and 50 a second from an older computer", async () => {
  await restart(true);
  const s = await setup({ headers: today }), room = await inspect(s.roomId), devices = await enter(s, 4);
  await room.later(60_000);
  await sends(s, devices.pop()!, 200);
  await room.later(1_000);
  await sends(s, devices.pop()!, 50);
});

it("takes five packets a second for each device, four times as many at once, and fewer again half a minute after they left", async () => {
  await restart(true);
  const s = await setup({ headers: asks }), room = await inspect(s.roomId), devices = await enter(s, 32);
  await room.later(4_000);
  await sends(s, devices.pop()!, 640);
  await room.later(1_000);
  await sends(s, devices.pop()!, 160);
  for (const device of devices.splice(3)) {
    s.host.send({ kind: "ended", ...device.to });
    expect(await s.host.json()).toMatchObject({ kind: "ended", ...device.to });
  }
  // The computer hears of it a moment later. Nothing that it sends until then ends a stream.
  await room.later(1_000);
  await sends(s, devices.pop()!, 160);
  for (let i = 0; i < 2; i++) {
    await room.later(13_000);
    s.host.binary(record(devices[0]!.to, 1));
    expect(await devices[0]!.receive()).toBeInstanceOf(ArrayBuffer);
  }
  await sends(s, devices.pop()!, 639);
  await room.later(31_000);
  await sends(s, devices.pop()!, 200);
}, 30_000);

it("takes no more than before from a device, and no more answers from the computer", async () => {
  await restart(true);
  const s = await setup({ headers: asks }), room = await inspect(s.roomId), devices = await enter(s, 32);
  await room.later(60_000);
  const [first, second] = devices;
  for (let i = 0; i < 201; i++) first!.binary(record(first!.to, 1));
  expect(await first!.json()).toEqual(refused);
  for (let i = 0; i < 200; i++) expect(await s.host.receive()).toBeInstanceOf(ArrayBuffer);
  expect(await s.host.json()).toEqual({ kind: "ended", ...first!.to, code: "quota" });
  for (let i = 0; i < 41; i++) s.host.binary(record(second!.to, 1, "control"));
  for (let i = 0; i < 40; i++) expect(await second!.receive()).toBeInstanceOf(ArrayBuffer);
  expect(await second!.json()).toEqual(refused);
}, 30_000);

it("has them all back at the same moment, sixteen at a time", async () => {
  await restart(true);
  const first = await setup({ headers: asks }), before = await enter(first, 32);
  // Another connection of the computer ends every device's, and they all try again at once.
  const s = { ...first, ...await first.connect() }, room = await inspect(s.roomId), back: Device[] = [];
  await expect.poll(() => before.every((device) => device.socket.readyState > 1)).toBe(true);
  for (let missing = before.map((device) => device.pass); missing.length;) {
    await room.later(4_000);
    const answers = await Promise.all(missing.map(async (pass) => ({ pass, response: await request("/stream", pass, asks) })));
    const waiting = answers.filter(({ response }) => response.status === 101);
    expect(waiting).toHaveLength(16);
    missing = answers.filter(({ response }) => response.status === 429).map(({ pass }) => pass);
    expect(missing).toHaveLength(answers.length - 16);
    for (const _ of waiting) expect(await s.host.json()).toMatchObject({ kind: "stream" });
    for (const { pass, response } of waiting) {
      await room.later(200);
      const device = await greet(s, accept(response), pass);
      expect(await admit(s, device)).toMatchObject({ kind: "admitted" });
      back.push(device);
    }
  }
  expect(back).toHaveLength(32);
  await reaches(s, back);
}, 30_000);

it("keeps the others going while one of 32 reads nothing", async () => {
  await restart(true);
  const s = await setup({ headers: asks }), room = await inspect(s.roomId), host = hostCarrier(s);
  const devices: Awaited<ReturnType<typeof stream>>[] = [];
  for (let i = 0; i < 32; i++) {
    await room.later(200);
    devices.push(await stream(s, host, { headers: asks }));
  }
  await room.run();
  const [slow, ...others] = devices, notices = [host.notices, ...devices.map((device) => device.notices)];
  slow!.controllerWire.pauseBulk(true);
  slow!.hostWire.write(frame(2 * 1024 * 1024, 1));
  for (const device of others) device.hostWire.write(frame(1000, 2));
  await settled(() => others.every((device) => device.received.frames === 1), ...notices);
  expect(slow!.received.frames).toBe(0);
  slow!.controllerWire.pauseBulk(false);
  await settled(() => slow!.received.frames === 1, ...notices);
  expect(notices.flat().filter(({ kind }) => kind === "relay-notice" || kind === "ended")).toEqual([]);
}, 60_000);

it.each([["off", false, 10, 30], ["on", true, 200, 400]])("holds as many computers of an account as fit while the switch is %s", async (_, on, rooms, tickets) => {
  await restart(on);
  const owner = key(), ledger = await ownerRooms(owner), all = Array.from({ length: rooms }, () => ({ room: id(), key: key() }));
  const reserve = async (computer: { room: string; key: string }) => (await ledger.reserve(owner, computer.room, computer.key)).status;
  const first = [];
  for (const computer of all) first.push(await reserve(computer));
  expect(tally(first)).toEqual({ issued: rooms, last: "issued" });
  expect(await reserve({ room: id(), key: key() })).toBe("room-limit");
  // Each of them may ask again, until the hour's tickets are used.
  const again = [];
  for (let i = 0; i <= tickets - rooms; i++) again.push(await reserve(all[i % rooms]!));
  expect(tally(again)).toEqual({ issued: tickets - rooms, "ticket-limit": 1, last: "ticket-limit" });
}, 60_000);

it("keeps every computer an account has when the switch goes off again, and takes no more", async () => {
  await restart(true);
  const owner = key(), all = [];
  for (let i = 0; i < 12; i++) all.push(await ticket(owner));
  for (const { headers } of all) expect(await register(headers)).toBe(201);
  await restart(false);
  for (const { headers } of all) expect(await register(headers)).toBe(204);
  expect((await (await ownerRooms(owner)).reserve(owner, id(), key())).status).toBe("room-limit");
}, 30_000);

it("serves a room as before from the moment the switch goes off", async () => {
  await restart(true);
  const s = await setup({ headers: asks }), passes = (await enter(s, 5)).map(({ pass }) => pass), statuses: number[] = [];
  await restart(false);
  // Its computer isn't back yet.
  for (let i = 0; i < 31; i++) statuses.push((await request("/stream", passes[i % 5], asks)).status);
  expect(tally(statuses)).toEqual({ 503: 25, 429: 6, last: 429 });
  expect((await s.connect()).ready.features).toBeUndefined();
}, 30_000);
