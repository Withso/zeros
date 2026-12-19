// Healthy traffic must stay inside the room's per-host-socket rates: the room
// closes a stream that misses them with "quota". The senders here are the
// carriers' own RelayPump and RelayWire over the real worker.
import { afterEach, expect, it } from "vitest";
import { open, setup } from "./client";
import {
  beginRelay,
  acceptRelay,
  type RelaySession,
} from "../../../packages/protocol/src/crypto/noise/relay-noise";
import { generateEphemeralKeyPair } from "../../../packages/protocol/src/crypto/primitives";
import {
  handshakeRecord,
  readHandshake,
  type StreamId,
} from "../../../packages/protocol/src/relay/records";
import { RELAY_SOCKET_RATES, RelayPump, RelayWire } from "../../desktop/src/engine/transport/relay-wire";
import { rateLimits } from "../src/meter";

type Setup = Awaited<ReturnType<typeof setup>>;
type Notice = { kind?: string; code?: string };

it("paces to the room's own rates", () => {
  expect(RELAY_SOCKET_RATES).toEqual(rateLimits);
});

const wires: RelayWire[] = [];
afterEach(() => {
  for (const wire of wires.splice(0)) wire.destroy();
});

const routeKey = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return `${view.getBigUint64(4)}:${view.getUint32(12)}`;
};

function frame(size: number, fill: number) {
  const out = Buffer.alloc(size + 4, fill);
  out.writeUInt32BE(size, 0);
  return out;
}

/** The host end of one carrier: one pump and one socket for every stream. */
function hostCarrier(s: Setup) {
  const pump = new RelayPump();
  const routes = new Map<string, RelayWire>();
  const notices: Notice[] = [];
  s.host.socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") return void notices.push(JSON.parse(event.data));
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    routes.get(routeKey(bytes))?.packet(bytes);
  });
  const sink = { send: (packet: Uint8Array) => s.host.binary(packet), close() {} };
  return { pump, routes, notices, sink };
}

/** An admitted stream with a RelayWire at each end; the controller end has its own carrier. */
async function stream(s: Setup, host: ReturnType<typeof hostCarrier>) {
  const pass = await s.publish(s.book.issue("session", Date.now()));
  const c = await open("/stream", pass);
  const { stream: name, generation } = await c.json();
  expect(await s.host.json()).toMatchObject({ stream: name, generation });
  const id: StreamId = { streamId: Buffer.from(name, "base64url").readBigUInt64BE(), generation };
  const keys = generateEphemeralKeyPair();
  const context = { environment: "dev" as const, roomId: new Uint8Array(Buffer.from(s.roomId, "base64url")), relayKeyGeneration: 1 };
  const start = beginRelay(context, keys.publicKey);
  c.binary(handshakeRecord(id, start.message));
  const accepted = acceptRelay(context, keys.secretKey, readHandshake(id, new Uint8Array((await s.host.receive()) as ArrayBuffer)));
  s.host.binary(handshakeRecord(id, accepted.message));
  const controllerSession: RelaySession = start.finish(readHandshake(id, new Uint8Array((await c.receive()) as ArrayBuffer)));
  s.host.send({ kind: "admitted", stream: name, generation });
  expect(await s.host.json()).toMatchObject({ kind: "admitted", stream: name });

  const received = { frames: 0, bytes: 0, control: [] as number[], doneAt: 0 };
  const notices: Notice[] = [];
  const hostWire = new RelayWire(host.pump, id, accepted.session, host.sink, "host", () => {});
  const controllerWire = new RelayWire(new RelayPump(), id, controllerSession,
    { send: (packet: Uint8Array) => c.binary(packet), close() {} }, "controller", (bytes, lane) => {
      if (lane === "control") return void received.control.push(performance.now());
      received.frames += 1;
      received.bytes += bytes.length;
      received.doneAt = performance.now();
    });
  wires.push(hostWire, controllerWire);
  host.routes.set(`${id.streamId}:${id.generation}`, hostWire);
  c.socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") return void notices.push(JSON.parse(event.data));
    controllerWire.packet(new Uint8Array(event.data as ArrayBuffer));
  });
  hostWire.stream.admit();
  controllerWire.stream.admit();
  return { hostWire, received, notices };
}

/** Waits until `done`, failing at once on a quota close. */
async function settled(done: () => boolean, ...notices: Notice[][]) {
  const deadline = Date.now() + 60_000;
  while (!done()) {
    expect(quotaIn(notices), "the room closed a stream with quota").toBeUndefined();
    expect(Date.now(), "the transfer did not finish in time").toBeLessThan(deadline);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const quotaIn = (notices: Notice[][]) => notices.flat().find((notice) => notice.code === "quota");

/** Writes `total` bytes as frames of `size`, as fast as the wire takes them. */
async function download(wire: RelayWire, total: number, size: number, ...notices: Notice[][]) {
  for (let sent = 0, fill = 0; sent < total; sent += size, fill++) {
    while (wire.writableLength > size) {
      if (quotaIn(notices)) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    wire.write(frame(size, fill));
  }
}

it("delivers a burst of 300 small frames on one stream without a quota close", async () => {
  const s = await setup();
  const host = hostCarrier(s);
  const a = await stream(s, host);
  for (let i = 0; i < 300; i++) a.hostWire.write(frame(120, i));
  await settled(() => a.received.frames === 300, host.notices, a.notices);
}, 70_000);

it("carries a 24 MiB download at full speed on one stream without a quota close", async () => {
  const s = await setup();
  const host = hostCarrier(s);
  const a = await stream(s, host);
  const total = 24 * 1024 * 1024;
  await download(a.hostWire, total, 4 * 1024 * 1024, host.notices, a.notices);
  await settled(() => a.received.bytes === total + 6 * 4, host.notices, a.notices);
}, 70_000);

it("carries two 12 MiB downloads at once on one host socket without a quota close", async () => {
  const s = await setup();
  const host = hostCarrier(s);
  const a = await stream(s, host), b = await stream(s, host);
  const each = 12 * 1024 * 1024;
  const notices = [host.notices, a.notices, b.notices];
  await Promise.all([download(a.hostWire, each, 4 * 1024 * 1024, ...notices), download(b.hostWire, each, 4 * 1024 * 1024, ...notices)]);
  await settled(() => a.received.bytes === each + 3 * 4 && b.received.bytes === each + 3 * 4, ...notices);
}, 70_000);

it("keeps control frames first and small events moving beside a download on the same host socket", async () => {
  const s = await setup();
  const host = hostCarrier(s);
  const a = await stream(s, host), b = await stream(s, host);
  const notices = [host.notices, a.notices, b.notices];
  const total = 8 * 1024 * 1024;
  const downloading = download(a.hostWire, total, 4 * 1024 * 1024, ...notices);
  await settled(() => a.received.bytes > 1024 * 1024, ...notices);
  const sent: number[] = [];
  for (let i = 0; i < 10; i++) {
    sent.push(performance.now());
    a.hostWire.writeControl(frame(64, i));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (let i = 0; i < 60; i++) b.hostWire.write(frame(120, i));
  await settled(() => a.received.control.length === 10 && b.received.frames === 60, ...notices);
  // Each control frame overtakes the queued download records instead of waiting behind them.
  for (const [i, at] of a.received.control.entries()) expect(at - sent[i]).toBeLessThan(1000);
  await downloading;
  await settled(() => a.received.bytes === total + 2 * 4, ...notices);
  expect(b.received.doneAt).toBeLessThan(a.received.doneAt);
}, 70_000);
