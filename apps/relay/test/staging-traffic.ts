import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { ed25519 } from "@noble/curves/ed25519.js";
import { generateEphemeralKeyPair } from "../../../packages/protocol/src/crypto/primitives";
import {
  acceptRelay,
  beginRelay,
} from "../../../packages/protocol/src/crypto/noise/relay-noise";
import { PassPublisher } from "../../../packages/protocol/src/relay/passes";
import {
  handshakeRecord,
  readHandshake,
} from "../../../packages/protocol/src/relay/records";
import {
  RelayStream,
  ReassemblyBudget,
} from "../../../packages/protocol/src/relay/stream";
import { encode } from "../src/ticket";
import { rooms } from "../src/staging-proof";
import { checkBudget, concurrency, type rehearsal } from "./staging-run";

type Run = ReturnType<typeof rehearsal>;
type Slot = Awaited<ReturnType<Run["reserve"]>>;
type Totals = {
  messages: number;
  bytes: number;
  credits: number;
  deliveries: number;
};
function check(v: unknown, stage: string): asserts v {
  if (!v) throw Error(stage);
}

// One sequential reader per socket. Keep a close notification behind every
// message already received, including a final paused notice.
function peer(
  run: Run,
  path: "/host" | "/stream",
  proof: unknown,
  totals: Totals,
) {
  const auth =
    "Bearer " + Buffer.from(JSON.stringify(proof)).toString("base64url");
  const ws = new WebSocket(run.origin.replace(/^http/, "ws") + path, {
    headers: run.headers(path, "", "", { authorization: auth }),
    handshakeTimeout: 10000,
    perMessageDeflate: false,
    maxPayload: 65559,
    followRedirects: false,
  });
  let refusal: number | undefined;
  ws.once("unexpected-response", (_request, response) => {
    refusal = response.statusCode;
    response.destroy();
    ws.terminate();
  });
  let wake: (() => void) | undefined;
  const q: (string | Buffer)[] = [];
  const ended = new Promise<number>((resolve) =>
    ws.once("close", () => {
      wake?.();
      resolve(performance.now());
    }),
  );
  ws.on("error", () => ws.terminate());
  ws.on("message", (data, binary) => {
    if (q.length >= 16 || !Buffer.isBuffer(data)) return ws.terminate();
    q.push(binary ? data : data.toString());
    wake?.();
  });
  async function take() {
    if (!q.length && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve, reject) => {
        const limit = setTimeout(
          () => reject(Error("response deadline")),
          10000,
        );
        wake = () => {
          clearTimeout(limit);
          resolve();
        };
      });
      wake = undefined;
    }
    const data = q.shift();
    check(data, "short stream");
    return data;
  }
  return {
    ended,
    async refused() {
      await Promise.race([ended, delay(10000, 0, { ref: false })]);
      return refusal;
    },
    close: () => ws.terminate(),
    send(value: object) {
      const data = value instanceof Uint8Array ? value : JSON.stringify(value);
      totals.bytes += data.length;
      checkBudget(run.requests, ++totals.messages, totals.bytes);
      ws.send(data);
    },
    async bytes() {
      const bytes = await take();
      check(Buffer.isBuffer(bytes), "expected encrypted record");
      return bytes;
    },
    async json(kind?: string) {
      const data = await take();
      check(typeof data === "string", "expected control");
      const value = JSON.parse(data);
      check(!kind || value.kind === kind, "expected " + kind);
      return value;
    },
    get open() {
      return ws.readyState === WebSocket.OPEN;
    },
  };
}
type Peer = ReturnType<typeof peer>;
async function room(run: Run, slot: Slot, totals: Totals, peers: Set<Peer>) {
  const { pair, roomId } = slot;
  const signer = {
    publicKey: encode(pair.publicKey),
    sign: (data: Uint8Array) => encode(ed25519.sign(data, pair.secretKey)),
  };
  function hostConnection() {
    const nonce = encode(randomBytes(16)),
      at = Date.now();
    const signature = signer.sign(
      new TextEncoder().encode(
        ["zeros.relay.v1/host", "staging", roomId, slot.slot, nonce, at].join(
          "\0",
        ),
      ),
    );
    return peer(
      run,
      "/host",
      { roomId, slot: slot.slot, at, nonce, signature },
      totals,
    );
  }
  const host = hostConnection();
  peers.add(host);
  const { challenge, epoch } = await host.json("ready");
  const publisher = new PassPublisher(signer, roomId, epoch, challenge);
  const keys = generateEphemeralKeyPair();
  const context = {
    environment: "staging" as const,
    roomId: Buffer.from(roomId, "base64url"),
    relayKeyGeneration: 1,
  };
  async function join() {
    const publish = publisher.issue("session", Date.now());
    host.send(publish);
    check(
      (await host.json("published")).passId === publish.pass.passId,
      "pass mismatch",
    );
    const client = peer(run, "/stream", publish.pass, totals);
    peers.add(client);
    const { stream, generation } = await client.json("stream");
    const incoming = await host.json("stream");
    check(
      incoming.stream === stream && incoming.generation === generation,
      "stream mismatch",
    );
    const id = {
      streamId: Buffer.from(stream, "base64url").readBigUInt64BE(),
      generation,
    };
    const init = beginRelay(context, keys.publicKey);
    client.send(handshakeRecord(id, init.message));
    const accept = acceptRelay(
      context,
      keys.secretKey,
      readHandshake(id, await host.bytes()),
    );
    host.send(handshakeRecord(id, accept.message));
    const controller = new RelayStream(
      id,
      init.finish(readHandshake(id, await client.bytes())),
      "controller",
      new ReassemblyBudget(),
    );
    const source = new RelayStream(
      id,
      accept.session,
      "host",
      new ReassemblyBudget(),
    );
    host.send({ kind: "admitted", stream, generation });
    await host.json("admitted");
    source.admit();
    controller.admit();
    return { client, controller, source };
  }
  async function fanout() {
    const left = await join(),
      right = await join();
    const frame = randomBytes(65536);
    frame.writeUInt32BE(frame.length - 4);
    for (const link of [left, right]) {
      link.source.queue("bulk", frame);
      while (link.source.queuedBytes("bulk")) {
        const packet = link.source.next();
        check(packet, "missing data");
        host.send(packet);
      }
    }
    for (const { client, controller, source } of [left, right]) {
      controller.receive(await client.bytes());
      controller.receive(await client.bytes());
      const decoded = controller.takeBulk();
      check(decoded && frame.equals(decoded), "delivery mismatch");
      totals.deliveries++;
      const credit = controller.next();
      check(credit, "credit missing");
      client.send(credit);
      check(source.receive(await host.bytes()) === null, "unexpected data");
      totals.credits++;
    }
  }
  return { host, fanout, hostConnection };
}
async function pool(
  count: number,
  job: (index: number) => Promise<void>,
  cleanup = false,
) {
  let next = 0,
    failed = false;
  const results = await Promise.allSettled(
    Array.from({ length: concurrency }, async () => {
      while (next < count && (!failed || cleanup)) {
        try {
          await job(next++);
        } catch (err) {
          failed = true;
          if (!cleanup) throw err;
        }
      }
    }),
  );
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
  check(!failed, "cleanup incomplete");
}

export async function closeSlots(
  begin: number,
  slots: Pick<Slot, "close">[],
  peers: Iterable<Pick<Peer, "ended">>,
) {
  const deadline = begin + 60_000;
  const left = () => Math.max(0, deadline - performance.now());
  check(left() > 0, "drain deadline");
  const signal = AbortSignal.timeout(Math.ceil(left()));
  // A hibernated WebSocket can survive code replacement. Wake each
  // current slot explicitly and verify closure from the client side.
  await pool(
    slots.length,
    async (i) => {
      check(!signal.aborted && left() > 0, "drain deadline");
      check((await slots[i].close(signal)).status === 204, "close slot");
    },
    true,
  );
  check(left() > 0, "drain deadline");
  const end = await Promise.race([
    Promise.all(Array.from(peers, (p) => p.ended)).then((times) =>
      Math.max(...times),
    ),
    delay(left(), 0, { ref: false }),
  ]);
  check(end >= begin && end <= deadline && left() > 0, "failed to drain");
  return end - begin;
}

export async function exercise(
  run: Run,
  count = rooms,
  immediate?: () => Promise<void>,
) {
  check(Number.isInteger(count) && count >= 3 && count <= rooms, "room count");
  const totals: Totals = { messages: 0, bytes: 0, credits: 0, deliveries: 0 };
  const slots: Slot[] = [];
  const peers = new Set<Peer>();
  const canaries: Awaited<ReturnType<typeof room>>[] = [];
  let removed = 0,
    excessMessages = 0,
    excessBytes = 0,
    unsettled = 0;
  const expected = new Map<Slot, { messages: number; bytes: number }>();
  const coldMs: number[] = [],
    warmMs: number[] = [];
  const start = performance.now();
  let freezeMs = 0,
    pauseMs = 0,
    redeployMs: number | null = null;
  let openAfterDeploy: number | null = null;
  let drainMs = 0;
  try {
    await pool(count, async (index) => {
      const started = performance.now();
      const slot = await run.reserve(index);
      slots.push(slot);
      check((await slot.register()).status === 201, "registration");
      const first = await room(run, slot, totals, peers);
      await first.fanout();
      coldMs.push(performance.now() - started);
      if (index % 10 === 0) {
        const warm = performance.now();
        const second = await room(run, slot, totals, peers);
        check(
          (await first.host.json("relay-notice")).code === "replaced",
          "reconnect",
        );
        await second.fanout();
        warmMs.push(performance.now() - warm);
      }
      // Each controller sends/receives two NK records, two padded bulk
      // fragments and one credit, all charged at their wire size.
      const n = index % 10 === 0 ? 4 : 2;
      expected.set(slot, {
        messages: 5 * n,
        bytes: (2 * 72 + 65559 + 296 + 296) * n,
      });
    });
    // Keep fresh sessions to measure active and hibernation-eligible drains.
    for (const slot of slots.slice(-3))
      canaries.push(await room(run, slot, totals, peers));
    const [active, sleeping, idle] = canaries.map((c) => c.host);
    const probe = async (host: Peer) => {
      host.send({ kind: "revoke", passId: encode(randomBytes(16)) });
      const result = await host.json();
      if (result.kind === "revoked") return true;
      check(
        result.kind === "relay-notice" && result.code === "paused",
        "unexpected pause",
      );
      return false;
    };
    const freeze = performance.now();
    check((await run.post("/freeze")).status === 204, "freeze");
    const blocked = canaries[0].hostConnection();
    peers.add(blocked);
    check((await blocked.refused()) === 503, "freeze ignored");
    freezeMs = performance.now() - freeze;
    check(await probe(active), "premature stop");
    const pause = performance.now();
    check((await run.post("/pause")).status === 204, "pause");
    while (await probe(active)) {
      check(performance.now() - pause < 65_000, "lease expired");
      await delay(1000);
    }
    pauseMs = performance.now() - pause;
    if (performance.now() - pause < 60_500)
      await delay(60_500 - (performance.now() - pause));
    check(!(await probe(sleeping)), "sleeping room still forwards");
    check(idle.open, "idle socket already closed");
    const begin = performance.now();
    if (immediate) {
      await immediate();
      redeployMs = performance.now() - begin;
      openAfterDeploy = Array.from(peers).filter((p) => p.open).length;
    }
    drainMs = await closeSlots(begin, slots, peers);
    for (const peer of peers) peer.close();
    await pool(slots.length, async (i) => {
      const slot = slots[i];
      const { messages, bytes } = expected.get(slot)!;
      let usage = await slot.counters();
      if (usage.unsettled) {
        await delay(500);
        usage = await slot.counters();
      }
      const m = usage.messages - messages,
        b = usage.bytes - bytes;
      check(
        Number.isSafeInteger(m) && Number.isSafeInteger(b) && m >= 0 && b >= 0,
        "usage undercount",
      );
      check(m <= 1875 + 64 && b <= 1.875 * 2 ** 20 + 65536, "usage overcount");
      excessMessages += m;
      excessBytes += b;
      unsettled += Number(usage.unsettled);
    });
  } finally {
    for (const peer of peers) peer.close();
    await pool(
      slots.length,
      async (i) => {
        check((await slots[i].remove()).status === 204, "cleanup");
        removed++;
      },
      true,
    );
  }
  const mean = (values: number[]) =>
    values.reduce((a, b) => a + b, 0) / values.length;
  return {
    rooms: count,
    removed,
    excessMessages,
    excessBytes,
    unsettled,
    coldMs: mean(coldMs),
    warmMs: mean(warmMs),
    ...totals,
    requests: run.requests,
    freezeMs,
    pauseMs,
    redeployMs,
    openAfterDeploy,
    drainMs,
    durationMs: performance.now() - start,
  };
}
