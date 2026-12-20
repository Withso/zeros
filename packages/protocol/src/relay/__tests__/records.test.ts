import { createHash } from "node:crypto";
import { CipherState } from "../../crypto/noise/vendor/protocol";
import { suite } from "../../crypto/noise/suite";
import { expect, it } from "vitest";
import {
  generateEphemeralKeyPair,
  randomBytes,
  utf8Encode,
} from "../../crypto/primitives";
import {
  acceptRelay,
  beginRelay,
  transport,
} from "../../crypto/noise/relay-noise";
import {
  RelayStream,
  RelayWriter,
  ReassemblyBudget,
  type Lane,
} from "../stream";
import {
  handshakeRecord,
  readHandshake,
  sealRecord,
  type StreamId,
} from "../records";

const id: StreamId = { streamId: 42n, generation: 1 };
function pair(
  memory = new ReassemblyBudget(),
  admitted = true,
  streamId = id.streamId,
) {
  const address = { ...id, streamId };
  const key = generateEphemeralKeyPair();
  const context = {
    environment: "dev",
    roomId: randomBytes(16),
    relayKeyGeneration: 1,
  } as const;
  const start = beginRelay(context, key.publicKey);
  const first = readHandshake(address, handshakeRecord(address, start.message));
  const host = acceptRelay(context, key.secretKey, first);
  const client = start.finish(
    readHandshake(address, handshakeRecord(address, host.message)),
  );
  const controller = new RelayStream(
    address,
    client,
    "controller",
    new ReassemblyBudget(),
  );
  const server = new RelayStream(address, host.session, "host", memory);
  if (admitted) {
    controller.admit();
    server.admit();
  }
  return { controller, server };
}

function frame(length: number) {
  const data = new Uint8Array(length + 4);
  new DataView(data.buffer).setUint32(0, length);
  for (let i = 4; i < data.length; i++) data[i] = i % 251;
  return data;
}

function request(value: unknown) {
  const data = utf8Encode(JSON.stringify(value));
  const bytes = frame(data.length);
  bytes.set(data, 4);
  return bytes;
}

function transfer(
  from: RelayStream,
  to: RelayStream,
  lane: Lane,
  data: Uint8Array,
) {
  from.queue(lane, data);
  const sent = from.next()!;
  return to.receive(sent);
}

it("preserves control priority after three full records until the consumer returns bulk credit", () => {
  const { server, controller } = pair();
  server.queue("bulk", frame(4 * 1024 * 1024));
  for (let i = 0; i < 3; i++) {
    const packet = server.next()!;
    expect(packet.length).toBe(65559);
    expect(controller.receive(packet)).toBeNull();
  }
  expect(server.next()).toBeNull();
  const stop = request({ type: "operate", request: { op: "AGENT_CANCEL" } });
  expect(transfer(controller, server, "control", stop)).toEqual(stop);
  expect(controller.next()).toBeNull();
});

function drain(from: RelayStream, to: RelayStream) {
  for (let step = 0; step < 600; step++) {
    const packet = from.next();
    if (packet) to.receive(packet);
    const data = to.takeBulk();
    const credit = to.next();
    if (credit) from.receive(credit);
    if (data) return data;
    if (!packet && !credit) break;
  }
  throw new Error("Transfer stalled");
}

function decode(data: Uint8Array | null) {
  if (!data) throw new Error("Missing control frame");
  return JSON.parse(new TextDecoder().decode(data.subarray(4)));
}

it.each(["other snapshot", "other read", "same read"])(
  "delivers cancel and a maximum answer during a stalled %s",
  (scenario) => {
    const memory = new ReassemblyBudget();
    const a = pair(memory);
    const b = scenario === "same read" ? a : pair(memory, true, 43n);
    const writer = new RelayWriter();
    writer.add(a.server);
    writer.add(b.server);
    const text = "🙂e\u0301אב".padEnd(4096, "\u0001");
    const result = request({
      type: "result",
      kind: scenario.endsWith("snapshot") ? "snapshot" : "read",
      payload: "a".repeat(4 * 1024 * 1024 - 128),
    });
    a.server.queue("bulk", result);
    let inFlight = 0;
    for (let packet = writer.next(0); packet; packet = writer.next(0)) {
      inFlight += packet.length;
      a.controller.receive(packet);
    }
    expect(inFlight).toBe(3 * 65_559);
    const turns = new Map([
      ["first", "running"],
      ["second", "waiting"],
    ]);
    const before = performance.now();
    for (const action of [
      { type: "operate", request: { op: "AGENT_CANCEL", turnId: "first" } },
      { type: "answer", request: { turnId: "second", text } },
    ]) {
      const received = decode(
        transfer(b.controller, b.server, "control", request(action)),
      );
      if (received.request.op === "AGENT_CANCEL")
        turns.set(received.request.turnId, "cancelled");
      else if (received.type === "answer")
        turns.set(received.request.turnId, received.request.text);
      const reply = request({ ok: true, turnId: received.request.turnId });
      b.server.queue("control", reply);
      expect(decode(b.controller.receive(writer.next(0)!)).turnId).toBe(
        action.request.turnId,
      );
    }
    expect(performance.now() - before).toBeLessThan(2000);
    expect([...turns.values()]).toEqual(["cancelled", text]);
    expect(a.server.next()).toBeNull();
    expect(Buffer.compare(result, drain(a.server, a.controller))).toBe(0);
    for (const peer of [a.server, a.controller, b.server, b.controller])
      expect(peer.next()).toBeNull();
  },
);

it("reassembles the 16 MiB JSON body plus its existing length prefix", () => {
  const { controller, server } = pair();
  const data = frame(16 * 1024 * 1024);
  controller.queue("bulk", data);
  data[42] ^= 1;
  const result = drain(controller, server);
  expect(result[42]).toBe(42);
  data[42] ^= 1;
  expect(Buffer.compare(data, result)).toBe(0);
  expect(() => controller.queue("bulk", frame(data.length))).toThrow();
});

it("blocks before allocating over the shared budget and returns the reservation on interrupted transfer", () => {
  const memory = new ReassemblyBudget();
  const a = pair(memory);
  const b = pair(memory);
  const data = frame(256 * 1024);
  expect(memory.reserve(64 * 1024 * 1024 - data.length)).toBe(true);
  for (const { controller, server } of [a, b]) {
    transfer(controller, server, "bulk", data);
    expect(server.takeBulk()).toBeNull();
  }
  expect(a.server.next()).not.toBeNull();
  expect(b.server.next()).toBeNull();
  a.server.abort();
  expect(Buffer.compare(data, drain(b.controller, b.server))).toBe(0);
});

it("bounds setup independently and supports a large signed host response", () => {
  const { controller, server } = pair(undefined, false);
  expect(() => controller.queue("bulk", frame(30))).toThrow();
  expect(() => controller.queue("control", frame(1025))).toThrow();
  expect(transfer(controller, server, "control", frame(1024))?.length).toBe(
    1028,
  );
  expect(transfer(server, controller, "control", frame(12000))?.length).toBe(
    12004,
  );
  expect(() => server.queue("control", frame(32727))).toThrow();
});

it("prioritizes control before sealing and replenishes control independently", () => {
  const { controller, server } = pair();
  const max = frame(32726);
  server.queue("bulk", frame(80));
  server.queue("control", max);
  const control = server.next()!;
  expect(control.length).toBe(32808);
  expect(controller.receive(control)?.length).toBe(32730);
  server.queue("control", max);
  const bulk = server.next()!;
  expect(controller.receive(bulk)).toBeNull();
  expect(server.next()).toBeNull();
  server.receive(controller.next()!);
  expect(controller.receive(server.next()!)?.length).toBe(32730);
  expect(controller.takeBulk()).toEqual(frame(80));
});

it("checks every byte of the clear header against the encrypted copy", () => {
  for (let i = 0; i < 24; i++) {
    const { controller, server } = pair();
    server.queue("control", frame(80));
    const packet = server.next()!;
    packet[i] ^= 1;
    expect(() => controller.receive(packet)).toThrow();
    expect(() => controller.next()).toThrow();
  }
});

it("rejects a handshake for a different stream generation", () => {
  const packet = handshakeRecord(id, new Uint8Array(48));
  expect(() => readHandshake({ ...id, generation: 2 }, packet)).toThrow();
});

it("ends both peers on authenticated close", () => {
  const { controller, server } = pair();
  const end = server.finish()!;
  expect(controller.receive(end)).toBeNull();
  expect(() => controller.next()).toThrow();
  expect(() => server.next()).toThrow();
});

it("treats loss of a final response as interruption, even without another ciphertext", () => {
  const { server, controller } = pair();
  server.queue("control", request({ ok: true }));
  server.next();
  expect(controller.endOfInput()).toBe("interrupted");
  expect(() => controller.next()).toThrow();
});

it("observes the peer's close independently of carrier EOF", () => {
  const { server, controller } = pair();
  controller.receive(server.finish()!);
  expect(controller.endOfInput()).toBe("closed");
});

it("matches an independently encoded v4 record including both headers, tag and zero padding", () => {
  const session = transport({
    binding: new Uint8Array(32),
    send: new CipherState(
      suite,
      Uint8Array.from({ length: 32 }, (_, i) => i),
    ),
    receive: new CipherState(suite, new Uint8Array(32)),
  });
  const packet = sealRecord(session, id, {
    kind: "data",
    lane: "control",
    grant: 0,
    seq: 0,
    index: 0,
    count: 1,
    total: 6,
    bytes: request({}),
  });
  expect(createHash("sha256").update(packet).digest("hex")).toBe(
    "1f891b240178d2b01b8268a63f55e2e5ab8f08c600cb9d64330b0e8461693628",
  );
});

it("rejects even authenticated credit beyond the outstanding bytes", () => {
  const key = generateEphemeralKeyPair();
  const context = {
    environment: "dev",
    roomId: randomBytes(16),
    relayKeyGeneration: 2,
  } as const;
  const start = beginRelay(context, key.publicKey);
  const host = acceptRelay(context, key.secretKey, start.message);
  const receiver = new RelayStream(
    id,
    start.finish(host.message),
    "controller",
    new ReassemblyBudget(),
  );
  const packet = sealRecord(host.session, id, {
    kind: "credit",
    lane: "control",
    grant: 1,
    seq: 0,
    index: 0,
    count: 0,
    total: 0,
    bytes: new Uint8Array(),
  });
  expect(() => receiver.receive(packet)).toThrow();
  expect(() => receiver.next()).toThrow();
});

it("keeps interrupted status when a close discards buffered or partial data", () => {
  for (const consume of [true, false]) {
    const { controller, server } = pair();
    transfer(server, controller, "bulk", frame(200_000));
    if (consume) expect(controller.takeBulk()).toBeNull();
    controller.receive(server.finish()!);
    expect(controller.endOfInput()).toBe("interrupted");
  }
});

it("schedules the shared host pipe before sealing, fairly within each priority", () => {
  const a = pair();
  const b = pair(undefined, true, 43n);
  const writer = new RelayWriter();
  writer.add(a.server);
  writer.add(b.server);
  const body = frame(300_000);
  for (const peer of [a, b]) peer.server.queue("bulk", body);
  expect(writer.next(65_559)).toBeNull();
  // A full socket must not advance either stream's cipher or spend its window.
  const urgent = frame(30);
  b.server.queue("control", urgent);
  expect(b.controller.receive(writer.next(65_558)!)).toEqual(urgent);
  for (const peer of [a, b, a, b]) {
    const next = writer.next(0)!;
    expect(next.length).toBe(65_559);
    expect(peer.controller.receive(next)).toBeNull();
  }
  transfer(b.controller, b.server, "bulk", frame(100_000));
  expect(b.server.takeBulk()).toBeNull();
  a.server.queue("control", urgent);
  expect(a.controller.receive(writer.next(0)!)).toEqual(urgent);
  const credit = writer.next(0)!;
  expect(credit[1]).toBe(2);
  expect(b.controller.receive(credit)).toBeNull();
  writer.close(b.server);
  b.controller.receive(writer.next(0)!);
  expect(b.controller.endOfInput()).toBe("interrupted");
  expect(writer.next(0)?.length).toBe(65_559);
  expect(writer.next(0)).toBeNull();
});

it("waits for control credit before closing and keeps the other stream writable", () => {
  const a = pair();
  const b = pair(undefined, true, 43n);
  const writer = new RelayWriter();
  writer.add(a.server);
  writer.add(b.server);
  for (const size of [32768, 16384, 8192, 4096, 2048, 1024, 512]) {
    a.server.queue("control", frame(size - 42));
    a.controller.receive(writer.next(0)!);
  }
  writer.close(a.server);
  b.server.queue("bulk", frame(64));
  b.controller.receive(writer.next(0)!);
  expect(b.controller.takeBulk()).toEqual(frame(64));
  expect(writer.next(0)).toBeNull();
  a.server.receive(a.controller.next()!);
  a.controller.receive(writer.next(0)!);
  expect(a.controller.endOfInput()).toBe("closed");
});

it.each(["data", "credit", "close"] as const)(
  "authenticates %s records even under loss or reordering",
  (kind) => {
    for (const mutation of ["header", "tag", "replay", "gap"] as const) {
      const { server, controller } = pair();
      if (kind === "credit") {
        transfer(controller, server, "bulk", frame(100_000));
        server.takeBulk();
      }
      if (mutation === "gap") {
        server.queue("control", frame(32));
        server.next();
      }
      if (kind === "data") server.queue("bulk", frame(32));
      const record = (kind === "close" ? server.finish() : server.next())!;
      expect(record[1]).toBe({ data: 1, credit: 2, close: 3 }[kind]);
      if (mutation === "header") record[12] ^= 1;
      if (mutation === "tag") record[record.length - 1] ^= 1;
      if (mutation === "replay") controller.receive(record);
      expect(() => controller.receive(record)).toThrow();
      expect(() => controller.next()).toThrow();
    }
  },
);

it("names each record's lane and exact size before sealing, and holds back only what the caller refuses", () => {
  const a = pair();
  const b = pair(undefined, true, 43n);
  const writer = new RelayWriter();
  writer.add(a.server);
  writer.add(b.server);
  a.server.queue("bulk", frame(100_000));
  b.server.queue("control", frame(30));
  const asked: Array<[Lane, number]> = [];
  // Control refused: bulk still leaves, and the control frame waits unsealed.
  const bulk = writer.next(0, (lane, size) => { asked.push([lane, size]); return lane === "bulk"; })!;
  expect(asked).toEqual([["control", 296], ["bulk", 65_559]]);
  expect(bulk.length).toBe(65_559);
  expect(a.controller.receive(bulk)).toBeNull();
  expect(writer.next(0, () => false)).toBeNull();
  const upcoming = b.server.upcoming();
  const control = writer.next(0, (lane, size) => lane === "control" && size === upcoming?.size)!;
  expect(control.length).toBe(upcoming!.size);
  expect(b.controller.receive(control)).toEqual(frame(30));
  const rest = a.server.upcoming()!;
  expect(rest).toEqual({ lane: "bulk", size: writer.next(0)!.length });
  writer.close(b.server);
  expect(b.server.upcoming(true)).toEqual({ lane: "control", size: 296 });
});
