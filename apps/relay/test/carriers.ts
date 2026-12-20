// The carriers' own RelayPump and RelayWire at both ends of streams over the real worker.
import { expect } from "vitest";
import { open, type setup } from "./client";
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
import { RelayPace, RelayPump, RelayWire } from "../../desktop/src/engine/transport/relay-wire";

export type Setup = Awaited<ReturnType<typeof setup>>;
export type Notice = { kind?: string; code?: string };
export type Received = { frames: number; bytes: number; control: number[]; doneAt: number };

export const wires: RelayWire[] = [];

const routeKey = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return `${view.getBigUint64(4)}:${view.getUint32(12)}`;
};

export function frame(size: number, fill: number) {
  const out = Buffer.alloc(size + 4, fill);
  out.writeUInt32BE(size, 0);
  return out;
}

const counter = (): Received => ({ frames: 0, bytes: 0, control: [], doneAt: 0 });
const receiver = (received: Received) => (bytes: Uint8Array, lane: "bulk" | "control") => {
  if (lane === "control") return void received.control.push(performance.now());
  received.frames += 1;
  received.bytes += bytes.length;
  received.doneAt = performance.now();
};

/** The host end of one carrier: one pump and one socket for every stream. */
export function hostCarrier(s: Setup, pace = new RelayPace()) {
  const pump = new RelayPump(pace);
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
export async function stream(s: Setup, host: ReturnType<typeof hostCarrier>,
  options: { headers?: Record<string, string>; pace?: RelayPace } = {}) {
  const pass = await s.publish(s.book.issue("session", Date.now()));
  const c = await open("/stream", pass, options.headers);
  const opened = await c.json();
  const { stream: name, generation } = opened;
  const announced = await s.host.json();
  expect(announced).toMatchObject({ stream: name, generation });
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

  const received = counter(), uploaded = counter();
  const notices: Notice[] = [];
  const hostWire = new RelayWire(host.pump, id, accepted.session, host.sink, "host", receiver(uploaded));
  const controllerWire = new RelayWire(new RelayPump(options.pace ?? new RelayPace()), id, controllerSession,
    { send: (packet: Uint8Array) => c.binary(packet), close() {} }, "controller", receiver(received));
  wires.push(hostWire, controllerWire);
  host.routes.set(`${id.streamId}:${id.generation}`, hostWire);
  c.socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") return void notices.push(JSON.parse(event.data));
    controllerWire.packet(new Uint8Array(event.data as ArrayBuffer));
  });
  hostWire.stream.admit();
  controllerWire.stream.admit();
  return { hostWire, controllerWire, received, uploaded, notices, opened, announced };
}

export const quotaIn = (notices: Notice[][]) => notices.flat().find((notice) => notice.code?.startsWith("quota"));

/** Waits until `done`, failing at once on a quota close. */
export async function settled(done: () => boolean, ...notices: Notice[][]) {
  const deadline = Date.now() + 60_000;
  while (!done()) {
    expect(quotaIn(notices), "the room closed a stream with quota").toBeUndefined();
    expect(Date.now(), "the transfer did not finish in time").toBeLessThan(deadline);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Writes `total` bytes as frames of `size`, as fast as the wire takes them. */
export async function download(wire: RelayWire, total: number, size: number, ...notices: Notice[][]) {
  for (let sent = 0, fill = 0; sent < total; sent += size, fill++) {
    while (wire.writableLength > size) {
      if (quotaIn(notices)) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    wire.write(frame(size, fill));
  }
}
