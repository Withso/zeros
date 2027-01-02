import {
  aeadOpen, aeadSeal, concatBytes, deriveSharedSecret, fromBase64, generateEphemeralKeyPair, hkdfSha256, sha256Hash, toBase64, utf8Decode, utf8Encode,
} from "./crypto/primitives";

// A text that only the device that asked can read: for the key in its question, and bound to that question's exact text.

/** The key is new with every question and every answer, so it seals one text only. */
const NONCE = new Uint8Array(12);
/** Throws when the two halves lead to a secret of only zeros, which would be the same for everybody. */
const keyOf = (label: string, own: Uint8Array, peer: Uint8Array, from: Uint8Array, to: Uint8Array, about: Uint8Array) =>
  hkdfSha256(deriveSharedSecret(own, peer), sha256Hash(about), concatBytes(utf8Encode(label), from, to), 32);

/** `label`: what it is for, so a text sealed for one purpose never opens for another. */
export interface SealedFor { label: string; sealKey: string; question: string }

export function sealFor({ label, sealKey, question }: SealedFor, text: string): string {
  const to = fromBase64(sealKey), once = generateEphemeralKeyPair(), about = utf8Encode(question);
  return toBase64(concatBytes(once.publicKey, aeadSeal(keyOf(label, once.secretKey, to, once.publicKey, to, about), NONCE, utf8Encode(text), about)));
}

/** Throws for anything that wasn't sealed for exactly this. */
export function openFor({ label, sealKey, question }: SealedFor, sealed: string, secretKey: Uint8Array): string {
  const all = fromBase64(sealed), from = all.subarray(0, 32), about = utf8Encode(question);
  return utf8Decode(aeadOpen(keyOf(label, secretKey, from, from, fromBase64(sealKey), about), NONCE, all.subarray(32), about));
}
