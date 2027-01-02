// Run with node --import tsx, the protocol source directory and the offline Swift executable.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";

const [, , source, command, ...args] = process.argv;
const load = name => import(resolve(source, name + ".ts"));
const { generateEphemeralKeyPair, identityPublicKey, sign, randomBytes, toBase64 } = await load("crypto/primitives");
const { acceptRelay } = await load("crypto/noise/relay-noise");
const { issueCertificate } = await load("relay/credentials");
const { RelayChallenge } = await load("relay/admission");
const { signReply } = await load("relay/replies");
const { PassBook } = await load("relay/passes");
const { handshakeRecord, readHandshake } = await load("relay/records");
const { RelayStream, ReassemblyBudget } = await load("relay/stream");
const { RemoteOperationRequestSchema } = await load("remote-host");

function check(ok) {
  if (!ok) throw new Error("Mismatch");
}

function rejects(action) {
  try { action(); } catch { return; }
  throw new Error("Expected refusal");
}

function signer() {
  const seed = randomBytes(32);
  return { publicKey: toBase64(identityPublicKey(seed)), sign: data => toBase64(sign(data, seed)) };
}

const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], timeout: 60000 });
const exited = once(child, "exit");
child.stdin.on("error", () => {});
const input = child.stdout[Symbol.asyncIterator]();
let buffered = Buffer.alloc(0);
async function take(n) {
  while (buffered.length < n) {
    const { value, done } = await input.next();
    check(!done);
    buffered = Buffer.concat([buffered, value]);
  }
  const part = buffered.subarray(0, n);
  buffered = buffered.subarray(n);
  return part;
}

async function read() {
  const size = (await take(4)).readUInt32BE();
  check(size <= 200000);
  return take(size);
}

function frame(data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
}
const send = bytes => child.stdin.write(frame(bytes));
const json = value => Buffer.from(JSON.stringify(value));
const uid = n => "00000000-0000-4000-8000-00000000000" + n;
const result = (id, name) => frame(json({ type: "result", id, result: { ok: true, result: { [name]: true } } }));

// The device writes its fields in alphabetical order.
const principal = { controllerId: uid(4), grantEpoch: 8, hostId: uid(1), profileId: uid(2) };
const answer = {
  id: "a",
  request: {
    answer: { destination: { hostId: uid(1), workspaceId: uid(5) }, kind: "permission", requestId: uid(8), resolverEpoch: 1, turnId: uid(7) },
    principal,
    response: { decision: "allow" },
  },
  type: "answer",
};
const stop = {
  id: "b",
  params: { chatId: uid(6), turnId: uid(7) },
  request: {
    destination: { hostId: uid(1), kind: "workspace", workspaceId: uid(5) },
    operation: "AGENT_CANCEL", operationId: uid(9), payloadDigest: "0".repeat(64), principal,
  },
  type: "operate",
};
RemoteOperationRequestSchema.parse(stop.request);

async function run(mode) {
  const now = 1_800_000_000_000;
  const roomId = Uint8Array.from({ length: 16 }, (_, i) => i);
  const room = { environment: "dev", roomId: toBase64(roomId) };
  const host = signer(), keys = generateEphemeralKeyPair();
  const cert = issueCertificate(host, room, 7, toBase64(keys.publicKey), now);
  const passes = new PassBook(signer(), room.roomId, 1);
  const pass = passes.issue(mode === "refresh" ? "reentry" : "session", now);
  send(Buffer.from(mode));
  send(Buffer.from(host.publicKey, "base64url"));
  send(json(cert));
  send(json(pass));
  const device = toBase64(await read());
  const id = { streamId: 17n, generation: 3 };
  const context = { environment: "dev", roomId, relayKeyGeneration: 7 };
  const { message, session } = acceptRelay(context, keys.secretKey, readHandshake(id, await read()));
  send(handshakeRecord(id, message));
  if (["lateNoise", "stale", "lostIntro"].includes(mode)) return;
  const stream = new RelayStream(id, session, "host", new ReassemblyBudget());
  const receive = async () => JSON.parse(Buffer.from(stream.receive(await read())).subarray(4));
  function control(value) {
    stream.queue("control", frame(json(value)));
    send(stream.next());
  }
  const pin = { hostId: uid(1), profileId: uid(2), bootId: uid(3), hostKey: host.publicKey };
  const admission = new RelayChallenge(session, room, 7, pin);
  const access = { device: key => key === device ? uid(4) : undefined, invitation: () => undefined };
  const challenge = admission.receive(await receive(), access, now);
  check(challenge);
  if (mode === "wrongPin") challenge.profileId = uid(6);
  if (mode === "expired") challenge.expiresAt = now;
  if (mode === "downgrade") challenge.version = 3;
  control(challenge);
  if (["wrongPin", "expired", "lateChallenge", "downgrade", "staleHello", "lostHello"].includes(mode)) return;
  const hello = await receive();
  if (mode === "lateHello") {
    rejects(() => admission.verify(hello, now + 30000));
    return;
  }
  const verified = admission.verify(hello, now);
  check(verified.mode === "admit" && verified.controllerId === uid(4));
  rejects(() => admission.verify(hello, now));
  const grant = { grantEpoch: 8, repositories: { "a/b": ["edit"], "Z": ["read"], "12": ["terminal"], "2": ["read"] } };
  if (mode === "badGrant") grant.expiresAt = now + 1;
  const atExpiry = mode.startsWith("endAfterExpiry");
  const until = mode.startsWith("grant") || atExpiry ? now + 1000 : undefined;
  if (until) grant.expiresAt = until;
  const reentry = { ...passes.issue("reentry", now, until) };
  if (mode === "wrongRoom") reentry.roomId = toBase64(randomBytes(16));
  if (mode === "wrongEpoch") reentry.epoch++;
  const body = mode === "ended" ? { type: "access-ended", reason: "revoked" } :
    { type: "welcome", grant, controllerId: uid(4), session: passes.issue("session", now, until), reentry };
  control(signReply(mode === "badSignature" ? signer() : host, verified.transcript, body));
  if (["badSignature", "badGrant", "staleWelcome", "lateReply", "wrongRoom", "wrongEpoch", "refresh", "ended"].includes(mode)) return;
  check((await read()).equals(Buffer.from(verified.transcript)));
  stream.admit();
  const tiny = frame(json({ type: "result", id: "a" }));
  if (["staleQueue", "staleSend", "grantSend"].includes(mode)) return;
  if (mode === "staleRead" || mode === "grantRead") {
    stream.queue("control", tiny);
    send(stream.next());
    return;
  }
  if (mode === "staleBulk" || mode.startsWith("endAfter")) {
    stream.queue("bulk", tiny);
    send(stream.next());
    if (mode === "staleBulk") return;
    const transcript = mode === "endAfterStale" ? verified.transcript + " " : verified.transcript;
    const end = signReply(host, transcript, { type: "access-ended", reason: atExpiry ? "expired" : "revoked" });
    if (mode === "endAfterExpiryTampered") end.body.reason = "revoked";
    if (mode === "endAfterMalformed") delete end.signature;
    if (mode === "endAfterWrongLane") {
      stream.queue("bulk", frame(json(end)));
      send(stream.next());
    } else control(end);
    stream.queue("control", tiny);
    send(stream.next());
    return;
  }
  const packet = await read();
  if (mode === "malformedHost") {
    packet[3] ^= 1;
    rejects(() => stream.receive(packet));
    return;
  }
  if (mode === "oversizedHost") {
    rejects(() => stream.receive(Buffer.alloc(65560)));
    return;
  }
  // Only a control record is delivered at once.
  check(frame(json(answer)).equals(stream.receive(packet)));
  if (mode === "replayHost") {
    rejects(() => stream.receive(packet));
    return;
  }
  stream.queue("control", result("a", "answered"));
  const reply = stream.next();
  if (mode === "malformedDevice") reply[3] ^= 1;
  if (mode === "replayDevice") send(reply);
  send(mode === "oversizedDevice" ? Buffer.alloc(65560) : reply);
  if (mode !== "exchange") return;
  check(frame(json(stop)).equals(stream.receive(await read())));
  stream.queue("control", result("b", "cancelled"));
  send(stream.next());
  const event = { type: "event", data: "" };
  const bulk = frame(json({ ...event, data: "%".repeat(160000 - json(event).length) }));
  for (let i = 0; i < 3; i++) check(!stream.receive(await read()));
  check(bulk.equals(stream.takeBulk()));
  send(stream.next());
  stream.queue("bulk", bulk);
  for (let i = 0; i < 3; i++) send(stream.next());
  check(!stream.receive(await read()) && stream.unconfirmed("bulk") === 0);
  send(stream.finish());
}

const modes = ["exchange", "refresh", "ended", "lateNoise", "lateChallenge", "lateHello", "lateReply",
  "wrongPin", "expired", "downgrade", "badSignature", "badGrant", "wrongRoom", "wrongEpoch", "stale",
  "lostIntro", "staleHello", "lostHello", "staleWelcome", "staleQueue", "staleSend", "staleRead", "staleBulk",
  "grantSend", "grantRead", "endAfterWelcome", "endAfterStale", "endAfterMalformed", "endAfterWrongLane",
  "endAfterExpiry", "endAfterExpiryTampered", "endAfterExpiryClosed", "endAfterExpiryStale",
  "replayDevice", "replayHost", "malformedDevice", "malformedHost", "oversizedDevice", "oversizedHost"];
let passed = 0;
try {
  for (const mode of modes) {
    await run(mode);
    check((await read()).length === 0);
    passed++;
  }
  send(Buffer.alloc(0));
  check((await exited)[0] === 0);
  console.log("Relay interop passed", passed);
} catch {
  child.kill();
  console.error("Relay interop failed", modes[passed] ?? "exit");
  process.exitCode = 1;
}
