import { it, expect } from "vitest";
import { open, setup, inspect, request } from "./client";
import { mf } from "./harness";
import {
  beginRelay,
  acceptRelay,
} from "../../../packages/protocol/src/crypto/noise/relay-noise";
import { generateEphemeralKeyPair } from "../../../packages/protocol/src/crypto/primitives";
import {
  RelayStream,
  ReassemblyBudget,
} from "../../../packages/protocol/src/relay/stream";
import {
  handshakeRecord,
  readHandshake,
} from "../../../packages/protocol/src/relay/records";

type Setup = Awaited<ReturnType<typeof setup>>;
type Link = Setup["host"];
const bytes = async (peer: Link) =>
  new Uint8Array((await peer.receive()) as ArrayBuffer);
function frame(value: unknown) {
  const body = new TextEncoder().encode(JSON.stringify(value));
  const out = new Uint8Array(body.length + 4);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}
function read(data: Uint8Array | null) {
  return JSON.parse(new TextDecoder().decode(data!.slice(4)));
}
async function connect(
  s: Setup,
  scope: "session" | "pairing" | "reentry" | "recovery" = "session",
) {
  const pass = await s.publish(s.book.issue(scope, Date.now()));
  const c = await open("/stream", pass);
  const { stream, generation } = await c.json();
  expect(await s.host.json()).toMatchObject({
    stream,
    generation,
    passId: pass.passId,
  });
  const id = {
    streamId: Buffer.from(stream, "base64url").readBigUInt64BE(),
    generation,
  };
  const keys = generateEphemeralKeyPair();
  const context = {
    environment: "dev" as const,
    roomId: new Uint8Array(Buffer.from(s.roomId, "base64url")),
    relayKeyGeneration: 1,
  };
  const start = beginRelay(context, keys.publicKey);
  c.binary(handshakeRecord(id, start.message));
  const host = acceptRelay(
    context,
    keys.secretKey,
    readHandshake(id, await bytes(s.host)),
  );
  s.host.binary(handshakeRecord(id, host.message));
  const client = start.finish(readHandshake(id, await bytes(c)));
  const sender = new RelayStream(
    id,
    client,
    "controller",
    new ReassemblyBudget(),
  );
  const receiver = new RelayStream(
    id,
    host.session,
    "host",
    new ReassemblyBudget(),
  );
  const command = (kind: string) => s.host.send({ kind, stream, generation });
  if (scope === "session") {
    command("admitted");
    expect(await s.host.json()).toMatchObject({ kind: "admitted", stream });
    sender.admit();
    receiver.admit();
  }
  return { c, sender, receiver, command, pass };
}

it.each(["other snapshot", "other read", "same read"])(
  "keeps encrypted controls moving through workerd during a stalled %s",
  async (scenario) => {
    const s = await setup();
    const a = await connect(s),
      b = scenario === "same read" ? a : await connect(s);
    const result = frame({
      kind: scenario.endsWith("snapshot") ? "snapshot" : "read",
      text: "x".repeat(4 * 1024 * 1024 - 128),
    });
    a.receiver.queue("bulk", result);
    for (let i = 0; i < 3; i++) {
      const packet = a.receiver.next()!;
      s.host.binary(packet);
      expect(a.sender.receive(await bytes(a.c))).toBeNull();
    }
    expect(a.receiver.next()).toBeNull();
    await mf.unsafeEvictDurableObject("relay", "Room", {
      name: s.roomId,
      webSockets: "hibernate",
    });
    const start = performance.now();
    const text = "🙂e\u0301אב".padEnd(4096, "\u0001");
    const turns = new Map([
      ["first", "running"],
      ["second", "waiting"],
    ]);
    for (const action of [
      { op: "AGENT_CANCEL", turn: "first" },
      { op: "answer", turn: "second", text },
    ]) {
      b.sender.queue("control", frame(action));
      b.c.binary(b.sender.next()!);
      const actual = read(b.receiver.receive(await bytes(s.host)));
      expect(actual).toEqual(action);
      turns.set(
        actual.turn,
        actual.op === "AGENT_CANCEL" ? "cancelled" : "answered",
      );
      b.receiver.queue("control", frame({ state: turns.get(actual.turn) }));
      s.host.binary(b.receiver.next()!);
      expect(read(b.sender.receive(await bytes(b.c)))).toEqual({
        state: turns.get(action.turn),
      });
    }
    expect(Array.from(turns.values())).toEqual(["cancelled", "answered"]);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(a.receiver.next()).toBeNull();
    for (let i = 0; i < 3; i++) expect(a.sender.takeBulk()).toBeNull();
    a.c.binary(a.sender.next()!);
    a.receiver.receive(await bytes(s.host));
    let complete: Uint8Array | null = null;
    for (let step = 0; step < 70 && !complete; step++) {
      const packet = a.receiver.next()!;
      expect(packet).toBeTruthy();
      s.host.binary(packet);
      a.sender.receive(await bytes(a.c));
      complete = a.sender.takeBulk();
      const credit = a.sender.next();
      if (credit) {
        a.c.binary(credit);
        a.receiver.receive(await bytes(s.host));
      }
    }
    expect(complete && Buffer.from(complete).equals(result)).toBe(true);
    expect(a.sender.next()).toBeNull();
    expect(a.receiver.next()).toBeNull();
    s.host.socket.close();
  },
  12000,
);

it("restores credit debt and usage after hibernation and settles on disconnect", async () => {
  const s = await setup(),
    a = await connect(s);

  for (let i = 0; i < 4; i++) {
    await mf.unsafeEvictDurableObject("relay", "Room", {
      name: s.roomId,
      webSockets: "hibernate",
    });
    a.sender.queue("control", frame({ i }));
    a.c.binary(a.sender.next()!);
    expect(read(a.receiver.receive(await bytes(s.host)))).toEqual({ i });
  }
  // Holding a direct inspection stub pins the object in the test runtime.
  const room = await inspect(s.roomId);
  const after = await room.inspect();
  expect(after.sizes.every((n) => n < 16384)).toBe(true);
  expect(after.progress).toEqual({ seq: 1, messages: 6, bytes: 144 + 4 * 296 });
  expect(after.usage?.messages).toBe(1000);
  s.host.socket.close();
  expect(await a.c.json()).toMatchObject({ code: "host-offline" });
  await expect
    .poll(async () => (await room.inspect()).usage?.messages)
    .toBe(after.progress!.messages);
  expect((await room.inspect()).usage?.bytes).toBe(after.progress!.bytes);
});

it.each([
  "storage",
  "progress",
  "flow",
  "incomplete",
  "epoch",
  "scope",
  "deadline",
  "lease",
])("drops the record when %s is invalid", async (kind) => {
  const s = await setup(),
    a = await connect(s);
  const room = await inspect(s.roomId);
  if (kind === "lease") {
    const ns = await mf.getDurableObjectNamespace("DIRECTORY");
    const control = ns.get(ns.idFromName("dev")) as unknown as {
      setEnabled(enabled: boolean): Promise<void>;
    };
    await control.setEnabled(false);
    await control.setEnabled(true);
  }
  await room.impair(kind);
  a.sender.queue("control", frame({ never: true }));
  a.c.binary(a.sender.next()!);
  expect(await a.c.json()).toMatchObject({
    code: kind === "deadline" ? "pass-expired" : "paused",
  });
  expect(await s.host.json()).toMatchObject({
    kind: kind === "deadline" ? "ended" : "relay-notice",
  });
});

it("keeps re-entry and recovery at the introduction budget and limits verified pairing to one", async () => {
  const s = await setup({ recovery: true });
  for (const scope of ["reentry", "recovery"] as const) {
    const a = await connect(s, scope);
    a.command("admitted");
    expect(await a.c.json()).toMatchObject({ code: "quota" });
    expect(await s.host.json()).toMatchObject({ kind: "ended" });
  }
  const p = await connect(s, "pairing");
  p.command("pairing-verified");
  expect(await s.host.json()).toMatchObject({ kind: "pairing-verified" });
  const q = await connect(s, "pairing");
  q.command("pairing-verified");
  expect(await q.c.json()).toMatchObject({ code: "quota" });
  s.host.socket.close();
});

it("allows four pending streams, and a replacement session only on the same pass", async () => {
  const s = await setup();
  const passes = await Promise.all(
    Array.from({ length: 5 }, () => s.book.issue("session", Date.now())),
  );
  for (const pass of passes) await s.publish(pass);
  const clients = [];
  for (const p of passes.slice(0, 4)) {
    const c = await open("/stream", p);
    clients.push(c);
    await c.json();
    await s.host.json();
  }
  expect((await request("/stream", passes[4])).status).toBe(429);
  const next = await open("/stream", passes[0]);
  expect(await next.json()).toMatchObject({ generation: 2 });
  expect(await clients[0].json()).toMatchObject({ code: "replaced" });
  s.host.socket.close();
});

it("charges exactly the records carried across 1440 minute-spaced hibernations", async () => {
  const s = await setup(),
    a = await connect(s);
  s.host.socket.send("simulate-minutes");
  const { first } = await s.host.json();
  for (let minute = 0; minute < 1440; minute++) {
    await mf.unsafeEvictDurableObject("relay", "Room", {
      name: s.roomId,
      webSockets: "hibernate",
    });
    const fromController = minute % 2 === 0;
    const [from, to] = fromController
      ? [a.sender, a.receiver]
      : [a.receiver, a.sender];
    const [source, peer] = fromController ? [a.c, s.host] : [s.host, a.c];
    from.queue("control", frame({ minute }));
    source.binary(from.next()!);
    expect(read(to.receive(await bytes(peer)))).toEqual({ minute });
  }
  const room = await inspect(s.roomId);
  const n = Math.floor((first % 86400000) / 60000);
  s.host.socket.close();
  expect(await a.c.json()).toMatchObject({ code: "host-offline" });
  await expect
    .poll(async () => (await room.inspect()).usage)
    .toMatchObject(
      n
        ? { messages: n, bytes: n * 296 }
        : { messages: 1442, bytes: 1440 * 296 + 144 },
    );
}, 180000);

it("responds to host pings without counting application messages and drops stale hosts", async () => {
  const s = await setup(),
    a = await connect(s);
  const room = await inspect(s.roomId);
  const { progress } = await room.inspect();
  s.host.socket.send("ping");
  expect(await s.host.receive()).toBe("pong");
  expect((await room.inspect()).progress).toEqual(progress);
  s.host.socket.close();
  expect(await a.c.json()).toMatchObject({ code: "host-offline" });
  const b = await s.connect();
  const pass = await b.publish(b.book.issue("session", Date.now()));
  await room.impair("stale");
  expect((await request("/stream", pass)).headers.get("X-Relay-Notice")).toBe(
    "host-stale",
  );
  expect(await b.host.json()).toMatchObject({ code: "host-stale" });
  expect((await request("/stream", pass)).headers.get("X-Relay-Notice")).toBe(
    "host-offline",
  );
});
it("pauses existing streams on global budget exhaustion", async () => {
  const s = await setup(),
    a = await connect(s);
  const ns = await mf.getDurableObjectNamespace("DIRECTORY");
  const directory = ns.get(ns.idFromName("dev")) as unknown as {
    setBudgetAvailable(ok: boolean): Promise<void>;
  };
  await directory.setBudgetAvailable(false);
  try {
    await (await inspect(s.roomId)).impair("lease");
    a.sender.queue("control", frame({ never: true }));
    a.c.binary(a.sender.next()!);
    expect(await a.c.json()).toMatchObject({ code: "paused" });
    expect(await s.host.json()).toMatchObject({ code: "paused" });
  } finally {
    await directory.setBudgetAvailable(true);
  }
});

it("retires a session pass on the fourth displacement in ten minutes", async () => {
  const s = await setup();
  const pass = await s.publish(s.book.issue("session", Date.now()));
  let c = await open("/stream", pass);
  await c.json();
  for (let i = 0; i < 3; i++) {
    const next = await open("/stream", pass);
    expect(await c.json()).toMatchObject({ code: "replaced" });
    await next.json();
    c = next;
  }
  expect((await request("/stream", pass)).status).toBe(403);
  expect(await c.json()).toMatchObject({ code: "pass-revoked" });
  expect((await request("/stream", pass)).status).toBe(403);
  s.host.socket.close();
});
