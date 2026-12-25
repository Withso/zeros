import { z } from "zod";
import {
  aeadOpen, aeadSeal, concatBytes, deriveSharedSecret, fromBase64, generateEphemeralKeyPair, hkdfSha256, sha256Hash, toBase64, utf8Decode, utf8Encode,
} from "./crypto/primitives";
import { RemoteDeviceKeySchema, RemoteDeviceNameSchema } from "./remote-pairing";

// ── Adding one's own computer without a line to paste ───────────────────────
//
// While `zeros setup` waits, the computer asks Zeros for the wish of a device of its owner, and answers it with an invitation.
// Zeros carries both and can read only the wish. It could also exchange them, so the code that both people see still decides
// (relay/pairing.ts). An invitation that came this way counts only when it takes no other code than that one.

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const bytes = (length: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((length * 4) / 3)}}$`));

export const REMOTE_ADDING_CONTEXTS = Object.freeze({
  listen: "zeros.remote.adding.v1/listen", wish: "zeros.remote.adding.v1/wish", answer: "zeros.remote.adding.v1/answer",
});
/** `hereMs`: how long after its last question a computer still counts as listening. `wishes`: for one computer, within `lifeMs`. */
export const REMOTE_ADDING_LIMITS = Object.freeze({ holdMs: 25_000, hereMs: 40_000, lifeMs: 10 * 60_000, wishes: 3, sealedLength: 8192 });

/** Signed by the computer, for as long as its setup waits. `listening`: a new number each time that setup begins to. */
export const RemoteAddingListenSchema = z.strictObject({ hostId: uuid, profileId: uuid, listening: bytes(32) });
/** Signed by the device. `sealKey`: made for this one wish, and its other half never leaves the device. `listening`: the computer's
 * number, so that an old wish counts nowhere and no clock has to be right. */
export const RemoteAddingWishSchema = z.strictObject({
  machineId: uuid, hostId: uuid, profileId: uuid, accountId: uuid, deviceKey: RemoteDeviceKeySchema, deviceName: RemoteDeviceNameSchema, sealKey: bytes(32), listening: bytes(32),
});
export type RemoteAddingWish = z.infer<typeof RemoteAddingWishSchema>;
/** Signed by the computer. `wish`: the digest of the one it answers. `refused`: it isn't for this computer or from its owner. */
export const RemoteAddingAnswerSchema = z.strictObject({
  hostId: uuid, profileId: uuid, wish: bytes(32),
  answer: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("invited"), sealed: z.string().regex(/^[A-Za-z0-9_-]+$/).max(REMOTE_ADDING_LIMITS.sealedLength) }),
    z.strictObject({ state: z.enum(["busy", "too-many", "refused"]) }),
  ]),
});

export const remoteAddingDigest = (wish: string): string => toBase64(sha256Hash(utf8Encode(wish)));

const LABEL = utf8Encode("zeros.remote.adding.v1/seal");
/** The key is new with every wish and every answer, so it seals one text only. */
const NONCE = new Uint8Array(12);
const keyOf = (own: Uint8Array, peer: Uint8Array, from: Uint8Array, to: Uint8Array, wish: Uint8Array) =>
  hkdfSha256(deriveSharedSecret(own, peer), sha256Hash(wish), concatBytes(LABEL, from, to), 32);

/** A device's key for one wish. */
export function newSealKey(): { publicKey: string; secretKey: Uint8Array } {
  const { publicKey, secretKey } = generateEphemeralKeyPair();
  return { publicKey: toBase64(publicKey), secretKey };
}

/** For the device that signed exactly this wish. */
export function sealForWish(text: string, wish: string): string {
  const to = fromBase64(RemoteAddingWishSchema.parse(JSON.parse(wish)).sealKey), once = generateEphemeralKeyPair(), about = utf8Encode(wish);
  return toBase64(concatBytes(once.publicKey, aeadSeal(keyOf(once.secretKey, to, once.publicKey, to, about), NONCE, utf8Encode(text), about)));
}

/** Throws for anything that wasn't sealed for this wish. */
export function openForWish(sealed: string, wish: string, secretKey: Uint8Array): string {
  const all = fromBase64(sealed), from = all.subarray(0, 32), about = utf8Encode(wish);
  const to = fromBase64(RemoteAddingWishSchema.parse(JSON.parse(wish)).sealKey);
  return utf8Decode(aeadOpen(keyOf(secretKey, from, from, to, about), NONCE, all.subarray(32), about));
}
