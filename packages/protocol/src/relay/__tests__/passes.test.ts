import { expect, it } from "vitest";
import { generateIdentityKeyPair, sign, toBase64 } from "../../crypto/primitives";
import { randomToken } from "../credentials";
import { PassPublisher, RelayRecoveryPassResultSchema } from "../passes";

function signer() {
  const key = generateIdentityKeyPair();
  return { publicKey: toBase64(key.publicKey), sign: (bytes: Uint8Array) => toBase64(sign(bytes, key.secretKey)) };
}

it("signs a recovery pass of an earlier registration again exactly as its device holds it", () => {
  const key = signer(), roomId = randomToken(16), now = Date.now();
  const earlier = new PassPublisher(key, roomId, 1, randomToken(32));
  const { pass } = earlier.issue("recovery", now);
  const later = new PassPublisher(key, roomId, 2, randomToken(32));
  expect(later.resign(pass)).toEqual(pass);
  // Only for another registration's epoch, and only as a recovery pass.
  expect(() => earlier.resign(pass)).toThrow("current-epoch");
  const { pass: session } = earlier.issue("session", now);
  expect(later.resign(session)).toMatchObject({ scope: "recovery", passId: session.passId });
  expect(later.resign(session).signature).not.toBe(session.signature);
  // Another room key signs another pass.
  expect(new PassPublisher(signer(), roomId, 2, randomToken(32)).resign(pass).signature).not.toBe(pass.signature);
});

it("answers a recovery pass read with exactly one recovery pass, or current", () => {
  const publisher = new PassPublisher(signer(), randomToken(16), 1, randomToken(32));
  const { pass } = publisher.issue("recovery", Date.now());
  expect(RelayRecoveryPassResultSchema.parse({ pass })).toEqual({ pass });
  expect(RelayRecoveryPassResultSchema.safeParse({ pass: publisher.issue("reentry", Date.now()).pass }).success).toBe(false);
  expect(RelayRecoveryPassResultSchema.safeParse({ pass, extra: 1 }).success).toBe(false);
  expect(RelayRecoveryPassResultSchema.safeParse({ pass: { ...pass, signature: "x" } }).success).toBe(false);
  // Or that the pass the controller holds stays its live one.
  expect(RelayRecoveryPassResultSchema.parse({ current: true })).toEqual({ current: true });
  for (const answer of [{ current: false }, { current: true, pass }, {}])
    expect(RelayRecoveryPassResultSchema.safeParse(answer).success, JSON.stringify(answer)).toBe(false);
});
