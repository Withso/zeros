import { pureJsCrypto as js } from "./vendor/js";
import type { KeyPair } from "./vendor/protocol";

export function checkedDh(result: Uint8Array): Uint8Array {
  if (result.length !== 32 || !result.some((byte) => byte !== 0))
    throw new Error("Invalid Noise shared secret");
  return result;
}

export const suite = {
  hash: js.hashSHA256,
  hkdf: js.getHKDF,
  generateKeypair: js.generateX25519KeyPair,
  dh(own: KeyPair, peer: Uint8Array) {
    return checkedDh(js.generateX25519SharedKey(own.privateKey, peer));
  },
  encrypt: js.chaCha20Poly1305Encrypt,
  decrypt: js.chaCha20Poly1305Decrypt,
};
export type NoiseCrypto = typeof suite;
