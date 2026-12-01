import { createDecipheriv, randomBytes, webcrypto } from "node:crypto";

interface Keychain {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

// safeStorage's async API initializes keys asynchronously but encrypts the body
// on its calling thread. Wrap only a fresh AES key there; WebCrypto encrypts the snapshot.
const MAGIC = Buffer.from("ZTH2");
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class InvalidHistoryCiphertext extends Error {}
export function terminalHistoryCodec(keychain: Keychain) {
  return {
    isEncryptionAvailable: () => keychain.isEncryptionAvailable(),
    async encryptStringAsync(value: string): Promise<Buffer> {
      const raw = randomBytes(32);
      const wrapped = keychain.encryptString(raw.toString("base64"));
      const key = await webcrypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
      const iv = randomBytes(IV_BYTES);
      const body = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, key, Buffer.from(value));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(wrapped.length);
      return Buffer.concat([MAGIC, length, wrapped, iv, Buffer.from(body)]);
    },
    decryptString(bytes: Buffer): string {
      if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) return keychain.decryptString(bytes);
      const offset = MAGIC.length + 4;
      if (bytes.length < offset) throw new InvalidHistoryCiphertext();
      const end = offset + bytes.readUInt32BE(MAGIC.length);
      if (end + IV_BYTES + TAG_BYTES > bytes.length) throw new InvalidHistoryCiphertext();
      const key = Buffer.from(keychain.decryptString(bytes.subarray(offset, end)), "base64");
      // Keep keychain errors distinct from damage to a snapshot whose key was readable.
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(end, end + IV_BYTES));
        decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
        return Buffer.concat([decipher.update(bytes.subarray(end + IV_BYTES, -TAG_BYTES)), decipher.final()]).toString();
      } catch { throw new InvalidHistoryCiphertext(); }
    },
  };
}
