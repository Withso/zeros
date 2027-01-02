import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateEphemeralKeyPair, randomBytes, toBase64 } from "../crypto/primitives";
import { newSealKey, openForWish, sealForWish } from "../remote-adding";
import {
  openForEntry, RemoteDeviceRegistrationSchema, RemoteEntryAnswerSchema, RemoteEntryDirectorySchema, RemoteEntryMachineSchema, RemoteEntryQuestionSchema, RemoteEntryWaitedSchema,
  RemoteEntryWaitSchema, sealForEntry, type RemoteEntryDirectory,
} from "../remote-entry";
import { REMOTE_DIRECTORY_FORMATS, RemoteDirectorySchema } from "../remote-directory";
import { RemoteMachineSchema } from "../remote-machines";

const key = () => toBase64(randomBytes(32)), owner = randomUUID();
const ids = { machineId: randomUUID(), hostId: randomUUID(), profileId: randomUUID(), accountId: owner };
const question = (change: object = {}) => ({ ...ids, deviceKey: key(), deviceName: "iPhone 17", sealKey: newSealKey().publicKey, at: 1, ...change });

describe("the directory with signed-in devices", () => {
  const directory = (): RemoteEntryDirectory => ({
    format: 4, audience: { hostId: ids.hostId, profileId: ids.profileId, hostKey: key() }, revision: 1, nonce: key(), issuedAt: 1, maxAgeMs: 86_400_000,
    machine: { machineId: ids.machineId, kind: "organization", ownerId: randomUUID(), trustedPeople: false, offlineHistory: "allowed" }, projects: [],
    members: [owner, randomUUID()].map(accountId => ({ accountId, name: "Sam Example", role: "member", trusted: false, fullTerminal: false, git: null, devices: [key()],
      signedIn: [{ key: key(), kind: "phone" }, { key: key(), kind: "mac" }], projects: [] })),
  });
  it.each<[string, boolean, (value: RemoteEntryDirectory) => void]>([
    ["as it is", true, () => {}],
    ["nobody signed in", true, value => { value.members[0]!.signedIn = []; }],
    ["a person without that field", false, value => { delete (value.members[0]! as { signedIn?: unknown }).signedIn; }],
    ["an unknown kind", false, value => { value.members[0]!.signedIn[0]!.kind = "tablet" as never; }],
    ["a field nobody named", false, value => { Object.assign(value.members[0]!.signedIn[0]!, { name: "iPhone 17" }); }],
    ["21 signed-in devices", false, value => { value.members[0]!.signedIn = Array.from({ length: 21 }, () => ({ key: key(), kind: "mac" })); }],
    ["a device twice", false, value => { value.members[0]!.signedIn.push(value.members[0]!.signedIn[0]!); }],
    ["a device that came with a code already", false, value => { value.members[0]!.signedIn[0]!.key = value.members[0]!.devices[0]!; }],
    ["one device of two people", false, value => { value.members[0]!.signedIn[0]!.key = value.members[1]!.signedIn[0]!.key; }],
    ["an earlier format", false, value => { value.format = 3 as never; }],
    // What counted before still does.
    ["trust the machine forbids", false, value => { value.members[0]!.trusted = true; }],
    ["a personal machine with two people", false, value => { Object.assign(value, { maxAgeMs: null }); Object.assign(value.machine, { kind: "personal", ownerId: owner }); }],
  ])("%s", (_, valid, change) => {
    const value = directory();
    change(value);
    expect(RemoteEntryDirectorySchema.safeParse(value).success).toBe(valid);
  });

  it("isn't read by anybody yet", () => {
    expect(REMOTE_DIRECTORY_FORMATS.newest).toBe(3);
    expect(RemoteDirectorySchema.safeParse(directory()).success).toBe(false);
  });
});

it("says both things about a computer, or neither, and nothing where a person can't use it", () => {
  const computer = { machineId: ids.machineId, kind: "personal", organizationId: null, name: "Office PC", hostId: ids.hostId, profileId: ids.profileId, hostKey: key(), lastAnsweredAt: null, administer: true, devices: [] };
  const both = { entry: "ready", offlineHistory: "allowed" }, reads = (change: object) => RemoteEntryMachineSchema.safeParse({ ...computer, ...change }).success;
  expect([reads({}), reads(both), reads({ ...both, entry: "update-first" }), reads({ devices: null })]).toEqual([true, true, true, true]);
  expect([reads({ entry: "ready" }), reads({ offlineHistory: "allowed" }), reads({ ...both, devices: null }), reads({ ...both, entry: "soon" })]).toEqual([false, false, false, false]);
  // Today's app reads its list strictly, so it gets these only when it asks.
  expect(RemoteMachineSchema.safeParse({ ...computer, ...both }).success).toBe(false);
});

it("takes only what each side says", () => {
  const registers = (change: object = {}) => RemoteDeviceRegistrationSchema.safeParse({ accountId: owner, deviceKey: key(), deviceName: "iPhone 17", at: 1, ...change }).success;
  expect([registers(), registers({ deviceName: "a".repeat(64) })]).toEqual([true, true]);
  expect([registers({ extra: 1 }), registers({ deviceName: " iPhone" }), registers({ deviceName: "a\nb" }), registers({ deviceName: "a".repeat(65) }), registers({ accountId: owner.toUpperCase() }), registers({ at: -1 })])
    .toEqual(Array(6).fill(false));
  const asks = (change: object = {}) => RemoteEntryQuestionSchema.safeParse(question(change)).success;
  expect([asks(), asks({ extra: 1 }), asks({ sealKey: "short" }), asks({ at: 1.5 })]).toEqual([true, false, false, false]);
  const answers = (answer: object) => RemoteEntryAnswerSchema.safeParse({ hostId: ids.hostId, profileId: ids.profileId, question: key(), answer }).success;
  expect([answers({ state: "entered", sealed: "A".repeat(8192) }), ...["not-let-in", "asks-there", "removed-there", "not-listed", "device-limit"].map(state => answers({ state }))]).toEqual(Array(6).fill(true));
  expect([answers({ state: "entered" }), answers({ state: "entered", sealed: "A".repeat(8193) }), answers({ state: "not-let-in", sealed: "AAAA" }), answers({ state: "refused" })]).toEqual(Array(4).fill(false));
  const waits = (count: number) => RemoteEntryWaitSchema.safeParse({ ids: Array.from({ length: count }, key) }).success;
  expect([waits(1), waits(50), waits(0), waits(51)]).toEqual([true, true, false, false]);
  expect(RemoteEntryWaitedSchema.safeParse({ answers: [], gone: [] }).success).toBe(true);
});

it("opens an answer only with the question and the key that it was sealed for", () => {
  const { publicKey, secretKey } = newSealKey(), said = question({ sealKey: publicKey }), mine = JSON.stringify(said), sealed = sealForEntry("for one device", mine);
  expect(openForEntry(sealed, mine, secretKey)).toBe("for one device");
  expect(() => openForEntry(sealed, mine, newSealKey().secretKey)).toThrow();
  for (const change of [{ deviceName: "Another" }, { accountId: randomUUID() }, { at: 2 }]) expect(() => openForEntry(sealed, JSON.stringify({ ...said, ...change }), secretKey)).toThrow();
  for (const at of [0, 31, 32, 40]) {
    const bytes = Buffer.from(sealed, "base64url"); bytes[at]! ^= 1;
    expect(() => openForEntry(bytes.toString("base64url"), mine, secretKey)).toThrow();
  }
  // The same key and text, for what is sealed while a computer is added with a code.
  const { at: _, ...wish } = said, both = JSON.stringify({ ...wish, listening: key() });
  expect(() => openForWish(sealForEntry("x", mine), both, secretKey)).toThrow();
  expect(openForWish(sealForWish("x", both), both, secretKey)).toBe("x");
});

it.each([
  ["0", "00".repeat(32)], ["1", "01" + "00".repeat(31)], ["p - 1", "ec" + "ff".repeat(30) + "7f"], ["p", "ed" + "ff".repeat(30) + "7f"], ["p + 1", "ee" + "ff".repeat(30) + "7f"],
  ["order 8", "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800"], ["order 8, the other", "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157"],
])("refuses a key that leads to a secret of only zeros, on both sides: %s", (_, hex) => {
  const point = Buffer.from(hex, "hex"), { publicKey, secretKey } = generateEphemeralKeyPair();
  expect(() => sealForEntry("x", JSON.stringify(question({ sealKey: point.toString("base64url") })))).toThrow(/invalid private or public key/);
  const mine = JSON.stringify(question({ sealKey: toBase64(publicKey) }));
  const sealed = Buffer.concat([point, Buffer.from(sealForEntry("x", mine), "base64url").subarray(32)]).toString("base64url");
  // Before anything is decrypted: a wrong seal says something else.
  expect(() => openForEntry(sealed, mine, secretKey)).toThrow(/invalid private or public key/);
});
