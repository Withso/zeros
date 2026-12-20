import { createCipheriv, createDecipheriv, createPrivateKey, randomBytes, type KeyObject } from "node:crypto";
import type Database from "better-sqlite3";
import { hostDeviceSigner, readHostDeviceKey, type HostKeyStore } from "./device-key-store";
import { readHostIdentity } from "./host-db";

// Format v1: 12-byte nonce, 16-byte authentication tag and 80 bytes of
// ciphertext (48-byte Ed25519 PKCS#8 record and an independent 32-byte
// invitation key). Neither the unlock secret nor the plaintext goes to SQLite.
const unavailable = () => new Error("host-identity-unavailable");

/** The unlock key does not open this profile's sealed keys: authentication failed on a well-formed record. */
export class HostUnlockRejectedError extends Error {
  constructor() { super("host-identity-unavailable"); }
}

/** The profile's database is in the middle of a transaction; reading the keys again later can succeed. */
export class HostKeysBusyError extends Error {
  constructor() { super("host-identity-unavailable"); }
}

/** Under the profile lock. The trusted launcher supplies a per-installation
 * random secret over the inherited channel. A restart must never provision
 * a new device, even if the entire profile has disappeared. */
export function protectedHostKeys(
  db: Database.Database, unlock: Buffer, mode: "provision" | "resume",
): { store: HostKeyStore; invitationKey: Buffer } {
  const identity = readHostIdentity(db);
  if (db.inTransaction) throw new HostKeysBusyError();
  if (!identity || !Buffer.isBuffer(unlock) || unlock.length !== 32) throw unavailable();
  const context = Buffer.from(JSON.stringify(["zeros.host.keys.v1", identity.hostId, identity.profileId]));
  const row = () => db.prepare("SELECT sealed FROM host_sealed_keys WHERE singleton = 1").pluck().get() as Buffer | undefined;
  const decrypt = (sealed: Buffer) => {
    if (sealed.length !== 108) throw unavailable();
    const decipher = createDecipheriv("aes-256-gcm", unlock, sealed.subarray(0, 12));
    decipher.setAAD(context);
    decipher.setAuthTag(sealed.subarray(12, 28));
    const body = decipher.update(sealed.subarray(28));
    try {
      try { decipher.final(); } catch {
        // Only this means the key is wrong. Anything else is a damaged or unreadable profile.
        throw new HostUnlockRejectedError();
      }
      const key = createPrivateKey({ key: body.subarray(0, 48), format: "der", type: "pkcs8" });
      return { key, invitationKey: Buffer.from(body.subarray(48)) };
    } catch (error) {
      throw error instanceof HostUnlockRejectedError ? error : unavailable();
    } finally {
      body.fill(0);
    }
  };
  const existing = row();
  if (mode === "provision" && !existing && !readHostDeviceKey(db)) {
    // hostDeviceSigner commits intent before create() and checks that same
    // intent on recovery after a crash between insert and public-key pin.
    hostDeviceSigner(db, {
      kind: "protected", load: () => null,
      create(key?: KeyObject) {
        if (!key) throw unavailable();
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", unlock, nonce);
        cipher.setAAD(context);
        const der = key.export({ format: "der", type: "pkcs8" });
        try {
          const body = Buffer.concat([cipher.update(der), cipher.update(randomBytes(32)), cipher.final()]);
          const sealed = Buffer.concat([nonce, cipher.getAuthTag(), body]);
          db.prepare("INSERT INTO host_sealed_keys VALUES (1, ?)").run(sealed);
          if (!row()?.equals(sealed)) throw unavailable();
          return key;
        } finally {
          der.fill(0);
        }
      },
    });
  } else if (mode !== "resume" || !existing) {
    throw unavailable();
  }
  const { key, invitationKey } = decrypt(existing ?? row()!);
  const store: HostKeyStore = {
    kind: "protected", load: () => key, create: () => { throw unavailable(); },
  };
  hostDeviceSigner(db, store);
  return { store, invitationKey };
}
