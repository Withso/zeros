import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { generateEphemeralKeyPair, generateIdentityKeyPair, randomBytes, toBase64 } from "../crypto/primitives";
import { openForWish, RemoteAddingAnswerSchema, RemoteAddingListenSchema, RemoteAddingWishSchema, remoteAddingDigest, sealForWish } from "../remote-adding";

const ids = { machineId: randomUUID(), hostId: randomUUID(), profileId: randomUUID(), accountId: randomUUID() };
function wish(change: Record<string, unknown> = {}) {
  const once = generateEphemeralKeyPair();
  const said = { ...ids, deviceKey: toBase64(generateIdentityKeyPair().publicKey), deviceName: "Arun’s MacBook", sealKey: toBase64(once.publicKey), listening: toBase64(randomBytes(32)), ...change };
  return { said, text: JSON.stringify(said), secret: once.secretKey };
}

it("opens an invitation only with the wish and the key that it was sealed for", () => {
  const mine = wish(), other = wish(), text = JSON.stringify({ secret: "for one device" }), sealed = sealForWish(text, mine.text);
  expect(openForWish(sealed, mine.text, mine.secret)).toBe(text);
  expect(sealed).not.toBe(sealForWish(text, mine.text));
  expect(() => openForWish(sealed, mine.text, other.secret)).toThrow();
  // The same key in another wish: somebody put another device's name or account around it.
  for (const change of [{ deviceName: "Another" }, { accountId: randomUUID() }, { deviceKey: other.said.deviceKey }])
    expect(() => openForWish(sealed, JSON.stringify({ ...mine.said, ...change }), mine.secret)).toThrow();
  for (const at of [0, 31, 32, 40]) {
    const bytes = Buffer.from(sealed, "base64url"); bytes[at]! ^= 1;
    expect(() => openForWish(bytes.toString("base64url"), mine.text, mine.secret)).toThrow();
  }
  expect(() => openForWish("", mine.text, mine.secret)).toThrow();
  // A point that makes the secret the same for everybody.
  expect(() => sealForWish(text, wish({ sealKey: toBase64(new Uint8Array(32)) }).text)).toThrow();
});

it("knows a wish by the digest of its exact text", () => {
  const { said, text } = wish();
  expect(remoteAddingDigest(text)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(remoteAddingDigest(text)).not.toBe(remoteAddingDigest(JSON.stringify({ ...said, deviceName: "Another" })));
});

it("takes only what each side says", () => {
  const { said } = wish(), { hostId, profileId } = ids, digest = toBase64(randomBytes(32));
  expect(RemoteAddingWishSchema.parse(said)).toEqual(said);
  for (const change of [{ extra: 1 }, { sealKey: "short" }, { deviceName: "a\nb" }, { accountId: ids.accountId.toUpperCase() }]) expect(RemoteAddingWishSchema.safeParse({ ...said, ...change }).success).toBe(false);
  expect(RemoteAddingListenSchema.safeParse({ hostId, profileId, listening: digest }).success).toBe(true);
  const answer = (value: object) => RemoteAddingAnswerSchema.safeParse({ hostId, profileId, wish: digest, answer: value }).success;
  expect([answer({ state: "invited", sealed: "AAAA" }), answer({ state: "busy" }), answer({ state: "too-many" })]).toEqual([true, true, true]);
  expect([answer({ state: "invited" }), answer({ state: "busy", sealed: "AAAA" }), answer({ state: "invited", sealed: "A".repeat(8193) })]).toEqual([false, false, false]);
});
