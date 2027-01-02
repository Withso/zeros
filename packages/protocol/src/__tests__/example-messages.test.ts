// Makes the example file of the messages with which a signed-in device comes in without a code. No program answers them yet, so
// each is built from its schema, with keys that are made up here, and signed and sealed by the code that will do it.
import path from "node:path";
import { x25519 } from "@noble/curves/ed25519.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  aeadOpen, aeadSeal, concatBytes, fromBase64, hkdfSha256, identityPublicKey, sha256Hash, sign, toBase64, utf8Decode, utf8Encode, verify,
} from "../crypto/primitives";
import { issueCertificate, verifyCertificate } from "../relay/credentials";
import { PassBook } from "../relay/passes";
import { REMOTE_ADDING_CONTEXTS } from "../remote-adding";
import { REMOTE_DIRECTORY_CONTEXTS, RemoteDirectoryReplySchema, RemoteDirectoryRequestSchema, RemoteDirectorySchema, RemoteSignedTextSchema, type RemoteSignedText } from "../remote-directory";
import {
  openForEntry, REMOTE_ENTRY_CONTEXTS, RemoteDeviceRegistrationSchema, RemoteEntryAnswerSchema, RemoteEntryAskedSchema, RemoteEntryDirectorySchema, remoteEntryDigest,
  RemoteEntryMachineListSchema, RemoteEntryQuestionSchema, RemoteEntrySealedSchema, RemoteEntryWaitedSchema, RemoteEntryWaitSchema, sealForEntry, type RemoteEntryAnswer, type RemoteEntrySealed,
} from "../remote-entry";
import { REMOTE_MACHINE_PROOF_MS, RemoteMachineListSchema } from "../remote-machines";
import { sealFor } from "../remote-seal";

// ── The made-up keys ──

const made = (kind: "Ed25519" | "X25519", madeFrom: string) => {
  const secret = sha256Hash(utf8Encode(madeFrom));
  const publicKey = toBase64(kind === "Ed25519" ? identityPublicKey(secret) : x25519.getPublicKey(secret));
  return { kind, madeFrom, secret, publicKey, sign: (message: Uint8Array) => toBase64(sign(message, secret)) };
};
type Key = ReturnType<typeof made>;
const keys = {
  phone: made("Ed25519", "Zeros example: a phone"),
  mac: made("Ed25519", "Zeros example: a second Mac"),
  phoneSeals: made("X25519", "Zeros example: the phone's question"),
  phoneSealsBefore: made("X25519", "Zeros example: an earlier question of the phone"),
  macSeals: made("X25519", "Zeros example: the second Mac's question"),
  computer: made("Ed25519", "Zeros example: the computer"),
  anotherComputer: made("Ed25519", "Zeros example: somebody who says to be that computer"),
  server: made("Ed25519", "Zeros example: the server"),
  room: made("Ed25519", "Zeros example: the computer's room"),
  relay: made("X25519", "Zeros example: the Relay"),
};
const codeMac = made("Ed25519", "Zeros example: a Mac that came with a code").publicKey;

/** Everything random in these messages comes from here, the same in every run. */
let drawn = 0;
vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(into => {
  const bytes = into as unknown as Uint8Array;
  for (let at = 0; at < bytes.length; at += 32) bytes.set(sha256Hash(utf8Encode(`Zeros example: random ${++drawn}`)).subarray(0, bytes.length - at), at);
  return into;
});

const signed = (key: Key, purpose: string, value: object | string): RemoteSignedText => {
  const payload = typeof value === "string" ? value : JSON.stringify(value);
  return { payload, keyId: toBase64(sha256Hash(utf8Encode(key.publicKey))).slice(0, 16), signature: key.sign(utf8Encode(`${purpose}\0${payload}`)) };
};
const signedBy = (key: string, purpose: string, { payload, signature }: RemoteSignedText) => verify(fromBase64(signature), utf8Encode(`${purpose}\0${payload}`), fromBase64(key));
const another = (letter: string) => letter === "A" ? "B" : "A";
const changedSignature = (text: RemoteSignedText) => ({ ...text, signature: another(text.signature[0]!) + text.signature.slice(1) });

// ── Who takes part ──

const NOW = Date.UTC(2027, 0, 2, 15, 10), HOUR = 60 * 60_000, DAY = 24 * HOUR;
const accountId = "3f0a6b52-7c1d-4e8a-9b30-5d2c8e1f4a60", machineId = "a1c4e7d2-58b3-4f96-8d0e-6b7f2a9c3e15";
const host = { hostId: "c9d2f4a8-1e37-4b65-9a7c-0f8e3b5d6a21", profileId: "5e8b1d3f-9a46-4c70-b2e5-7d1f6c0a8b94" };
const room = { environment: "production" as const, roomId: "TFq3672FqhtgR0l5wFNxLQ" };
const devices = [
  { who: "a phone", key: keys.phone, seals: keys.phoneSeals, deviceName: "iPhone 17", controllerId: "e2b7c5a1-4d68-4093-8f1b-9c3a7e5d0f26" },
  { who: "a Mac", key: keys.mac, seals: keys.macSeals, deviceName: "MacBook Pro", controllerId: "0b9e6f34-72ad-4c15-a8d3-41f5c7e2960b" },
] as const;
type Device = typeof devices[number];
const [phone] = devices;

// ── The examples ──

type Sent = { method: "GET" | "POST"; path: string; body?: string };
type Got = { status: number; body?: string };
/** What a reader checks, in this order. The first one that fails is the one an example names. */
type Check = "pinned key" | "signature" | "question" | "sealed" | "inside";
type Example = { name: string; call: string; right: boolean; refuse?: Check; sends: Sent; gets: Got[]; inside?: string };
const examples: Example[] = [];

const ROOT = "/v1/remote-hosts";
const text = (value: unknown) => JSON.stringify(value);
const ok = (value: unknown, status = 200): Got => ({ status, body: text(value) });
const error = (status: number, code: string, message: string): Got => ok({ error: { code, message } }, status);
const general = {
  over: error(401, "session_revoked", "This session was revoked."),
  form: error(400, "invalid_request", "That request can't be read"),
  notYet: error(403, "remote_machines_not_available", "Your account can't connect computers yet."),
  proof: error(403, "machine_proof_invalid", "The key did not sign this request"),
  clock: error(409, "machine_clock_wrong", "The clock on this computer or device is wrong. Correct it, then try again."),
  often: error(429, "rate_limited", "Too many requests — slow down"),
  paused: error(503, "remote-access-paused", "Zeros has paused connections between computers. Nothing was removed."),
  unavailable: error(503, "unavailable", "Try again"),
  unknown: error(404, "not_found", "Not found"),
};

const REGISTER = `POST ${ROOT}/devices`;
const registration = ({ key, deviceName }: Device, change: object = {}) => ({ accountId, deviceKey: key.publicKey, deviceName, at: NOW, ...change });
const registering = (body: RemoteSignedText): Sent => ({ method: "POST", path: `${ROOT}/devices`, body: text(body) });
const registers = (device: Device, change?: object) => registering(signed(device.key, REMOTE_ENTRY_CONTEXTS.device, registration(device, change)));

const ASK = `POST ${ROOT}/machines/<machineId>/entry`;
const question = ({ key, seals, deviceName }: Device, change: object = {}) =>
  ({ machineId, ...host, accountId, deviceKey: key.publicKey, deviceName, sealKey: seals.publicKey, at: NOW + 4_000, ...change });
const asking = (body: RemoteSignedText): Sent => ({ method: "POST", path: `${ROOT}/machines/${machineId}/entry`, body: text(body) });
const asks = (device: Device, change?: object) => signed(device.key, REMOTE_ENTRY_CONTEXTS.question, question(device, change));

const WAIT = `POST ${ROOT}/entry/answers`;
const waiting = (...ids: string[]): Sent => ({ method: "POST", path: `${ROOT}/entry/answers`, body: text({ ids }) });
const answers = (answered: RemoteEntryAnswer["answer"], about: string, change: object = {}) => ({ ...host, question: remoteEntryDigest(about), answer: answered, ...change });
const comes = (about: string, answer: RemoteSignedText): Got => ok({ answers: [{ id: remoteEntryDigest(about), answer }], gone: [] });

const passes = new PassBook(keys.room, room.roomId, NOW - 2 * DAY);
const certificate = issueCertificate(keys.computer, room, 1, keys.relay.publicKey, NOW - 9 * DAY);
const seat = ({ controllerId }: Device, now = NOW): RemoteEntrySealed => ({
  version: 4, ...room, ...host, hostKey: keys.computer.publicKey, certificate, controllerId, session: passes.issue("session", now), reentry: passes.issue("reentry", now),
});

// 1. The device's key
for (const device of devices) examples.push({ name: `the key of ${device.who}`, call: REGISTER, right: true, sends: registers(device), gets: [{ status: 204 }] });
examples.push({ name: "the same key again, which announces nothing", call: REGISTER, right: true, sends: registers(phone), gets: [{ status: 204 }] });
const refusedKeys: [string, Sent, Got][] = [
  ["a sign-in that isn't from the Zeros app", registers(phone), error(403, "device_not_app", "Only the Zeros app can do this.")],
  ["a key that another account or another sign-in has, or that was signed out from another device", registers(phone), error(409, "device_key_used", "This key is used elsewhere. Make a new one.")],
  ["20 devices are signed in with this account", registers(phone), error(409, "device_limit", "20 devices are signed in. Sign out another one first.")],
  ["Zeros can't write the notice down, so it doesn't take the key either", registers(phone), general.unavailable],
  ["the sign-in is over", registers(phone), general.over],
  ["a field that isn't part of it", registers(phone, { platform: "ios" }), general.form],
  ["this account can't use other computers yet", registers(phone), general.notYet],
  ["a key with one changed letter in its signature", registering(changedSignature(signed(phone.key, REMOTE_ENTRY_CONTEXTS.device, registration(phone)))), general.proof],
  ["a key that was signed for another purpose", registering(signed(phone.key, REMOTE_ENTRY_CONTEXTS.question, registration(phone))), general.proof],
  ["a key with a time that is too old", registers(phone, { at: NOW - 11 * 60_000 }), general.clock],
  ["a key, too often", registers(phone), general.often],
  ["Zeros has paused connections for everybody", registers(phone), general.paused],
  ["an older Zeros, which doesn't know this message", registers(phone), general.unknown],
];
for (const [name, sends, got] of refusedKeys) examples.push({ name, call: REGISTER, right: false, sends, gets: [got] });

// 2. The list, for a computer and for a device
const directoryFor = (formats: { oldest: number; newest: number }, signedIn?: { key: string; kind: string }[]) => {
  const nonce = toBase64(sha256Hash(utf8Encode(`Zeros example: a question up to format ${formats.newest}`))), format = signedIn ? 4 : 3;
  return {
    sends: { method: "POST", path: `${ROOT}/directory`, body: text(signed(keys.computer, REMOTE_DIRECTORY_CONTEXTS.request, { ...host, nonce, at: NOW + 2_000, formats, keySequence: 1, after: null })) } as Sent,
    gets: [ok({ state: "directory", directory: signed(keys.server, REMOTE_DIRECTORY_CONTEXTS.directory, {
      format, audience: { ...host, hostKey: keys.computer.publicKey }, revision: NOW + 123, nonce, issuedAt: NOW + 2_000, maxAgeMs: null,
      machine: { machineId, kind: "personal", ownerId: accountId, trustedPeople: false, offlineHistory: "allowed" }, projects: [],
      members: [{ accountId, name: "Sam Example", role: "owner", trusted: false, fullTerminal: false, git: null, devices: [codeMac], ...(signedIn && { signedIn }), projects: [] }],
    }), keys: [] })],
  };
};
const LIST = `GET ${ROOT}/machines`;
const DIRECTORY = `POST ${ROOT}/directory`;
examples.push(
  { name: "a computer's list with a phone and a Mac that are signed in", call: DIRECTORY, right: true,
    ...directoryFor({ oldest: 1, newest: 4 }, [{ key: keys.phone.publicKey, kind: "phone" }, { key: keys.mac.publicKey, kind: "mac" }]) },
  { name: "the list of an older computer, which names only devices that came with a code", call: DIRECTORY, right: true, ...directoryFor({ oldest: 1, newest: 3 }) },
);
const listed = (name: string, number: number, change: object = {}) => ({
  machineId: `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`, kind: "personal", organizationId: null as string | null, name,
  hostId: `00000000-0000-4000-9000-${String(number).padStart(12, "0")}`, profileId: `00000000-0000-4000-a000-${String(number).padStart(12, "0")}`,
  hostKey: made("Ed25519", `Zeros example: ${name}`).publicKey, lastAnsweredAt: null as string | null, offlineHistory: "allowed" as string | undefined, administer: true,
  devices: [] as string[] | null, entry: "ready" as string | undefined, ...change,
});
const organizationId = "00000000-0000-4000-b000-000000000001", neither = { entry: undefined, offlineHistory: undefined };
const office = listed("Office PC", 0, { machineId, ...host, hostKey: keys.computer.publicKey, lastAnsweredAt: "2027-01-02T15:08:41.000Z", devices: [codeMac] });
const computers = [
  office,
  listed("studio-linux", 1, { lastAnsweredAt: "2026-12-28T09:30:00.000Z", entry: "update-first" }),
  listed("build-server", 2, { kind: "organization", organizationId, lastAnsweredAt: "2027-01-02T15:09:12.000Z", administer: false, offlineHistory: "prohibited" }),
  listed("render-server", 3, { kind: "organization", organizationId, devices: null, ...neither }),
];
examples.push(
  { name: "the computers, and which of them may be asked", call: `${LIST}?entry=1`, right: true, sends: { method: "GET", path: `${ROOT}/machines?entry=1` }, gets: [ok({ machines: computers })] },
  { name: "the computers as an app gets them that doesn't ask for more", call: LIST, right: true, sends: { method: "GET", path: `${ROOT}/machines` },
    gets: [ok({ machines: computers.map(computer => ({ ...computer, ...neither })) })] },
  { name: "the computers from an older Zeros, which doesn't know what was asked", call: `${LIST}?entry=1`, right: true, sends: { method: "GET", path: `${ROOT}/machines?entry=1` },
    gets: [ok({ machines: computers.map(computer => ({ ...computer, ...neither })) })] },
  { name: "the first computer with another key than before", call: `${LIST}?entry=1`, right: false, refuse: "pinned key", sends: { method: "GET", path: `${ROOT}/machines?entry=1` },
    gets: [ok({ machines: [{ ...office, hostKey: keys.anotherComputer.publicKey }] })] },
);

// 3. The question to a computer, and its answer
const asked = new Map(devices.map(device => [device, asks(device)] as const));
const before = signed(phone.key, REMOTE_ENTRY_CONTEXTS.question, question(phone, { sealKey: keys.phoneSealsBefore.publicKey, at: NOW - HOUR }));
for (const [device, sends] of asked) examples.push({ name: `the question of ${device.who}`, call: ASK, right: true, sends: asking(sends), gets: [ok({ id: remoteEntryDigest(sends.payload) }, 201)] });
const own = asked.get(phone)!, nobody = asks(phone, { sealKey: toBase64(new Uint8Array(32)) });
examples.push({ name: "a question whose `sealKey` leads to a secret of only zeros: the computer never answers it", call: ASK, right: false, sends: asking(nobody),
  gets: [ok({ id: remoteEntryDigest(nobody.payload) }, 201)] });
const refusedQuestions: [string, Sent, Got][] = [
  ["a computer that has to be updated first", asking(own), error(409, "machine_update_required", "Update Zeros on this computer")],
  ["a question before the device gave its key, or after its sign-in ended", asking(own), error(409, "device_not_listed", "This device gives its key first.")],
  ["more than ten questions to one computer in an hour", asking(own), error(409, "entry_limit", "Too many questions to this computer. Wait an hour.")],
  ["a computer that isn't in the account any more", asking(own), error(404, "not_found", "Computer not found")],
  ["a question with one changed letter in its signature", asking(changedSignature(own)), general.proof],
  ["a question that was signed for another purpose", asking(signed(phone.key, REMOTE_ENTRY_CONTEXTS.device, question(phone))), general.proof],
  ["a question with a time that is too old", asking(asks(phone, { at: NOW - 11 * 60_000 })), general.clock],
];
for (const [name, sends, got] of refusedQuestions) examples.push({ name, call: ASK, right: false, sends, gets: [got] });

examples.push({ name: "no answer within 25 seconds", call: WAIT, right: true, sends: waiting(remoteEntryDigest(own.payload)), gets: [ok({ answers: [], gone: [] })] });
examples.push({ name: "a question that is over", call: WAIT, right: false, sends: waiting(remoteEntryDigest(own.payload)), gets: [ok({ answers: [], gone: [remoteEntryDigest(own.payload)] })] });
const says = (key: Key, answer: object, purpose: string = REMOTE_ENTRY_CONTEXTS.answer) => signed(key, purpose, answer);
for (const [device, { payload }] of asked) {
  const inside = text(seat(device));
  examples.push({ name: `come in, to ${device.who}`, call: WAIT, right: true, sends: waiting(remoteEntryDigest(payload)),
    gets: [comes(payload, says(keys.computer, answers({ state: "entered", sealed: sealForEntry(inside, payload) }, payload)))], inside });
  for (const [state, name] of Object.entries({
    "not-let-in": "nobody let this account in there yet", "asks-there": "each new device needs a code there", "removed-there": "somebody ended this device's access there",
    "not-listed": "the computer's newest list doesn't name this device", "device-limit": "no room for another device there",
  }) as [Exclude<RemoteEntryAnswer["answer"]["state"], "entered">, string][])
    examples.push({ name: `${name}, to ${device.who}`, call: WAIT, right: false, sends: waiting(remoteEntryDigest(payload)), gets: [comes(payload, says(keys.computer, answers({ state }, payload)))] });
}

const inside = text(seat(phone)), entered = (sealed: string, change?: object) => answers({ state: "entered", sealed }, own.payload, change);
/** Sealed so that a reader opens it who doesn't stop at a secret of only zeros. */
const sealedForEverybody = () => {
  const about = utf8Encode(own.payload), once = new Uint8Array(32), to = fromBase64(keys.phoneSeals.publicKey);
  const key = hkdfSha256(new Uint8Array(32), sha256Hash(about), concatBytes(utf8Encode("zeros.remote.entry.v1/seal"), once, to), 32);
  return toBase64(concatBytes(once, aeadSeal(key, new Uint8Array(12), utf8Encode(inside), about)));
};
const good = says(keys.computer, entered(sealForEntry(inside, own.payload)));
const wrongAnswers: [string, Check, RemoteSignedText][] = [
  ["an answer with one changed letter in its signature", "signature", changedSignature(good)],
  ["an answer that was signed for another purpose", "signature", says(keys.computer, entered(sealForEntry(inside, own.payload)), REMOTE_ADDING_CONTEXTS.answer)],
  ["an answer of the same computer with another key than before", "signature", says(keys.anotherComputer, entered(sealForEntry(inside, own.payload)))],
  ["an answer to another question", "question", says(keys.computer, entered(sealForEntry(inside, before.payload), { question: remoteEntryDigest(before.payload) }))],
  ["an answer of another computer", "question", says(keys.computer, entered(sealForEntry(inside, own.payload), { profileId: organizationId }))],
  ["an answer that was sealed for another question", "sealed", says(keys.computer, entered(sealForEntry(inside, before.payload)))],
  ["an answer that was sealed for another key", "sealed", says(keys.computer,
    entered(sealFor({ label: "zeros.remote.entry.v1/seal", sealKey: keys.macSeals.publicKey, question: own.payload }, inside)))],
  ["an answer whose `once` leads to a secret of only zeros", "sealed", says(keys.computer, entered(sealedForEverybody()))],
  ["an answer for another environment", "inside", says(keys.computer, entered(sealForEntry(text({ ...seat(phone), environment: "staging" }), own.payload)))],
  ["an answer whose passes are over", "inside", says(keys.computer, entered(sealForEntry(text(seat(phone, NOW - 100 * DAY)), own.payload)))],
];
for (const [name, refuse, answer] of wrongAnswers) examples.push({ name, call: WAIT, right: false, refuse, sends: waiting(remoteEntryDigest(own.payload)), gets: [comes(own.payload, answer)] });

// ── What each side makes of them ──

const json = (value: string | undefined): unknown => JSON.parse(value!);
const codeOf = ({ body }: Got) => (json(body) as { error: { code: string } }).error.code;

/** What Zeros can tell from the message alone. */
function zerosRefuses({ body }: Sent, purpose: string, schema: typeof RemoteDeviceRegistrationSchema | typeof RemoteEntryQuestionSchema): string | undefined {
  const message = RemoteSignedTextSchema.parse(json(body)), said = schema.safeParse(json(message.payload));
  if (!said.success) return "invalid_request";
  if (!signedBy(said.data.deviceKey, purpose, message)) return "machine_proof_invalid";
  return Math.abs(said.data.at - NOW) > REMOTE_MACHINE_PROOF_MS ? "machine_clock_wrong" : undefined;
}

/** A device's four checks, in the order they have. It pinned the computer's key with its first list. */
function deviceReads(body: unknown, asked: string, secret: Uint8Array): Check | { state: string; inside?: string } {
  const pin = { ...host, hostKey: keys.computer.publicKey }, [{ id, answer: message }] = RemoteEntryWaitedSchema.parse(body).answers as [{ id: string; answer: RemoteSignedText }];
  expect(id).toBe(remoteEntryDigest(asked));
  if (!signedBy(pin.hostKey, REMOTE_ENTRY_CONTEXTS.answer, message)) return "signature";
  const said = RemoteEntryAnswerSchema.parse(json(message.payload));
  if (said.hostId !== pin.hostId || said.profileId !== pin.profileId || said.question !== id) return "question";
  if (said.answer.state !== "entered") return { state: said.answer.state };
  let inside: string;
  try { inside = openForEntry(said.answer.sealed, asked, secret); } catch { return "sealed"; }
  try {
    const seat = RemoteEntrySealedSchema.parse(json(inside));
    if (seat.environment !== room.environment || seat.hostKey !== pin.hostKey || seat.session.exp <= NOW || seat.reentry.exp <= NOW) return "inside";
    verifyCertificate(pin, seat, seat.certificate, NOW);
  } catch { return "inside"; }
  return { state: "entered", inside };
}

it("says in each example what its message really says", () => {
  const first = new Map<string, string>();
  for (const { name, call, right, refuse, sends, gets: [got], inside } of examples) {
    const body = got!.body && json(got!.body);
    if (got!.status >= 400) {
      expect([right, refuse], name).toEqual([false, undefined]);
      z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) }).parse(body);
    }
    if (call === REGISTER || call === ASK) {
      const found = call === REGISTER ? zerosRefuses(sends, REMOTE_ENTRY_CONTEXTS.device, RemoteDeviceRegistrationSchema) : zerosRefuses(sends, REMOTE_ENTRY_CONTEXTS.question, RemoteEntryQuestionSchema);
      if (found || /changed letter|another purpose|too old|isn't part/.test(name)) expect([name, codeOf(got!)]).toEqual([name, found]);
      if (got!.status !== 201) continue;
      const { payload } = RemoteSignedTextSchema.parse(json(sends.body));
      expect(RemoteEntryAskedSchema.parse(body).id, name).toBe(remoteEntryDigest(payload));
      if (right) expect(sealForEntry("", payload), name).toBeTruthy(); else expect(() => sealForEntry("", payload), name).toThrow();
    } else if (call === DIRECTORY) {
      const question = RemoteSignedTextSchema.parse(json(sends.body)), reply = RemoteDirectoryReplySchema.parse(body);
      if (reply.state !== "directory") throw new Error(name);
      const { formats, nonce } = RemoteDirectoryRequestSchema.parse(json(question.payload)), said = json(reply.directory.payload) as { format: number };
      expect([signedBy(keys.computer.publicKey, REMOTE_DIRECTORY_CONTEXTS.request, question), signedBy(keys.server.publicKey, REMOTE_DIRECTORY_CONTEXTS.directory, reply.directory)], name).toEqual([true, true]);
      expect(said, name).toMatchObject({ format: formats.newest, nonce });
      expect([RemoteDirectorySchema.safeParse(said).success, RemoteEntryDirectorySchema.safeParse(said).success], name).toEqual([said.format === 3, said.format === 4]);
    } else if (call.startsWith(LIST)) {
      const { machines } = RemoteEntryMachineListSchema.parse(body);
      // An app that asks for nothing reads this strictly.
      expect(RemoteMachineListSchema.safeParse(body).success, name).toBe(machines.every(({ entry }) => entry === undefined));
      expect(machines.every(({ hostId, hostKey }) => (first.get(hostId) ?? first.set(hostId, hostKey).get(hostId)) === hostKey), name).toBe(refuse !== "pinned key");
    } else {
      const { ids } = RemoteEntryWaitSchema.parse(json(sends.body)), { answers, gone } = RemoteEntryWaitedSchema.parse(body);
      if (!answers.length) { expect(gone, name).toEqual(right ? [] : ids); continue; }
      const [device, { payload }] = [...asked].find(([, { payload }]) => remoteEntryDigest(payload) === ids[0])!, read = deviceReads(body, payload, device.seals.secret);
      if (refuse) expect(read, name).toBe(refuse);
      else expect(read, name).toEqual(right ? { state: "entered", inside } : { state: expect.not.stringMatching("entered") as string });
    }
  }
});

it("has an answer that opens with a secret of only zeros, for whoever doesn't refuse one", () => {
  const sealed = fromBase64(sealedForEverybody()), about = utf8Encode(own.payload), to = fromBase64(keys.phoneSeals.publicKey);
  const key = hkdfSha256(new Uint8Array(32), sha256Hash(about), concatBytes(utf8Encode("zeros.remote.entry.v1/seal"), new Uint8Array(32), to), 32);
  expect(utf8Decode(aeadOpen(key, new Uint8Array(12), sealed.subarray(32), about))).toBe(inside);
});

it("gives the list as today, letter for letter, to an app that doesn't ask for more", () => {
  const [machine] = (json(examples.find(({ call }) => call === LIST)!.gets[0]!.body) as { machines: object[] }).machines;
  expect(Object.keys(machine!)).toEqual(["machineId", "kind", "organizationId", "name", "hostId", "profileId", "hostKey", "lastAnsweredAt", "administer", "devices"]);
});

it("is the file that other programs build against", async () => {
  const about = "The messages with which a device that is signed in comes in without a code. No program answers them yet: example-messages.test.ts made each one from its schema. " +
    "The people, computers and keys are made up. The signatures and the seals are real, and everything happens at 15:10 UTC on 2 January 2027. " +
    "`call` is the address. `sends` is the request, `gets` the answer to it, and each `body` is the exact text that is sent. `right` is false where the device doesn't get what it asked for. " +
    "`refuse` stands at an answer that the device must not believe, and names its first check that fails: the key it remembers for this `hostId`, then the signature, the question, the seal, and what is inside it. " +
    "`inside` is the exact text in `sealed`. `keys` has both halves of each key. Each `private` is the SHA-256 digest of its `madeFrom`, so none of them ever belonged to anybody. " +
    "Some libraries sign the same text differently each time, so check a signature with these, and never compare it.";
  const both = Object.fromEntries(Object.entries(keys).map(([name, { kind, madeFrom, secret, publicKey }]) => [name, { kind, madeFrom, private: toBase64(secret), public: publicKey }]));
  await expect(`${JSON.stringify({ about, keys: both, examples }, null, 2)}\n`).toMatchFileSnapshot(path.resolve(import.meta.dirname, "fixtures/computers/new-messages.json"));
});
