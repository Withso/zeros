import { readSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function read(size) {
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size; ) {
    const count = readSync(0, bytes, at, size - at);
    if (!count) throw Error();
    at += count;
  }
  return bytes;
}
function take() {
  const size = read(4).readUInt32BE();
  if (size > 65560) throw Error();
  return read(size);
}
function frame(bytes) {
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(bytes.length);
  return Buffer.concat([prefix, bytes]);
}
async function send(bytes) {
  await new Promise((resolve, reject) =>
    process.stdout.write(frame(bytes), (error) =>
      error ? reject(error) : resolve(),
    ),
  );
}
function rejects(action) {
  try {
    action();
  } catch {
    return;
  }
  throw Error();
}
const json = (value) => Buffer.from(JSON.stringify(value));
const load = (name) =>
  import(pathToFileURL(join(process.argv[2], name + ".ts")));

async function run() {
  const crypto = await load("crypto/primitives");
  const { RelayKeys } = await load("relay/rotation");
  const { RelayChallenge } = await load("relay/admission");
  const { PassBook } = await load("relay/passes");
  const { signReply } = await load("relay/replies");
  const { readHandshake, handshakeRecord } = await load("relay/records");
  const { RelayStream, ReassemblyBudget } = await load("relay/stream");
  const signer = (label) => {
    const seed = crypto.sha256Hash(Buffer.from(label));
    return {
      publicKey: crypto.toBase64(crypto.identityPublicKey(seed)),
      sign: (message) => crypto.toBase64(crypto.sign(message, seed)),
    };
  };
  const uid = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const now = 1_800_000_000_000;
  const host = signer("host-vector");
  const device = signer("controller-vector");
  const pin = {
    hostId: uid(1),
    profileId: uid(2),
    hostKey: host.publicKey,
    bootId: uid(3),
  };
  const room = {
    environment: "dev",
    roomId: crypto.toBase64(Uint8Array.from({ length: 16 }, (_, i) => i)),
  };
  const keys = new RelayKeys(host, room);
  const book = new PassBook(signer("room"), room.roomId, 1);
  const access = {
    device: (key) => (key === device.publicKey ? uid(5) : undefined),
  };
  const id = { streamId: 42n, generation: 1 };
  for (;;) {
    const mode = take().toString();
    if (mode === "done") return;
    const bound = mode.startsWith("bound-");
    if (bound) device.publicKey = crypto.toBase64(take());
    const cert = keys.current(now);
    await send(json(cert));
    const scope = ["reentry", "recovery"].includes(mode) ? mode : "session";
    await send(json(book.issue(scope, now)));
    const { message, session } = keys.accept(
      cert.generation,
      readHandshake(id, take()),
      now,
    );
    await send(handshakeRecord(id, message));
    if (mode === "late-handshake") continue;
    await send(session.binding);
    const stream = new RelayStream(id, session, "host", new ReassemblyBudget());
    const challenge = new RelayChallenge(session, room, cert.generation, pin);
    const receive = () =>
      JSON.parse(Buffer.from(stream.receive(take())).subarray(4));
    const control = (value) => {
      stream.queue("control", frame(json(value)));
      return Buffer.from(stream.next());
    };
    const first = take();
    if (mode === "bad-in" || mode === "large-in") {
      rejects(() => stream.receive(first));
      continue;
    }
    const intro = JSON.parse(Buffer.from(stream.receive(first)).subarray(4));
    if (mode === "replay-in") {
      const replay = take();
      if (!replay.equals(first)) throw Error();
      rejects(() => stream.receive(replay));
      continue;
    }
    const malformed = async () => {
      stream.queue("control", frame(Buffer.from("{")));
      await send(stream.next());
    };
    if (mode === "bound-challenge") {
      await malformed();
      continue;
    }
    const packet = control(challenge.receive(intro, access, now));
    if (mode === "bad-out") packet[0]++;
    await send(mode === "large-out" ? Buffer.alloc(65560) : packet);
    if (["bad-out", "large-out", "late-out"].includes(mode)) continue;
    if (mode === "replay-out") {
      await send(packet);
      continue;
    }
    const answer = receive();
    if (mode === "late-in") {
      rejects(() => challenge.verify(answer, now + 30000));
      continue;
    }
    const { transcript } = challenge.verify(answer, now);
    const body =
      mode === "ended"
        ? { type: "access-ended", reason: "revoked" }
        : {
            type: "welcome",
            controllerId: uid(5),
            grant: { grantEpoch: 2, repositories: { sample: ["read"] } },
            session: book.issue("session", now),
            reentry: book.issue("reentry", now),
          };
    if (mode === "expired-pass")
      body.session = book.issue("session", now - 1, now);
    if (mode === "wrong-controller") body.controllerId = uid(6);
    if (mode === "pass-reuse")
      body.session = { ...body.session, passId: body.reentry.passId };
    if (mode === "wrong-epoch") body.session = { ...body.session, epoch: 2 };
    if (mode === "grant-expiry") body.grant.expiresAt = now + 1;
    if (mode === "bound-reply") {
      await malformed();
      continue;
    }
    if (bound) {
      body.grant.expiresAt = now + 1000;
      body.session = book.issue("session", now, body.grant.expiresAt);
      body.reentry = book.issue("reentry", now, body.grant.expiresAt);
    }
    const result = signReply(
      host,
      mode === "wrong-binding" ? transcript + "x" : transcript,
      body,
    );
    await send(control(result));
    if (bound) {
      stream.admit();
      const event = { type: "event" };
      if (mode === "bound-urgent-credit") event.value = "x".repeat(65440);
      stream.queue("bulk", frame(json(event)));
      await send(stream.next());
      if (mode === "bound-terminal") await malformed();
    }
    if (mode.startsWith("bound-urgent-")) {
      if (mode === "bound-urgent-sent" && receive().id !== "second")
        throw Error();
      if (mode === "bound-urgent-credit") {
        if (receive().id !== "first") throw Error();
        const credit = take();
        if (credit[1] !== 2 || stream.receive(credit) !== null) throw Error();
      }
      await send(control({ type: "result", id: "second" }));
    }
    if (mode === "bound-expired-prompt")
      await send(control({ type: "prompt-pending" }));
    if (
      mode === "ended-later" ||
      mode.endsWith("-end") ||
      mode === "bound-ended"
    ) {
      await send(
        control(
          signReply(
            host,
            mode === "bound-wrong-end" ? transcript + "x" : transcript,
            {
              type: "access-ended",
              reason: "expired",
            },
          ),
        ),
      );
    }
    if (mode !== "exchange") continue;
    stream.admit();
    for (;;) {
      stream.receive(take());
      const data = stream.takeBulk();
      const credit = stream.next();
      if (credit) await send(credit);
      if (data) {
        if (!Buffer.from(data).equals(frame(Buffer.alloc(400000, 3))))
          throw Error();
        stream.queue("bulk", data);
        break;
      }
    }
    while (stream.unsent("bulk")) {
      const data = stream.next();
      if (data) await send(data);
      else stream.receive(take());
    }
    while (stream.unconfirmed("bulk") >= 65536) stream.receive(take());
    await send(stream.finish());
  }
}
run().catch(() => process.exit(1));
