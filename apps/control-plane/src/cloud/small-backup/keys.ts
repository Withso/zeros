// Server only. The machine receives one disposable data key, never a root.
import { hkdfSync, randomBytes } from "node:crypto";
import {
  openCredentialBytes, sealCredentialBytes, type CloudAgentCredentialKeys, type CloudAgentCredentialEnvelope,
} from "../../agent-credentials/agent-credential-envelope.js";
import { check } from "./git.js";
import { binding, type Address } from "./object.js";

export type Envelope = CloudAgentCredentialEnvelope & { keyVersion: number };
const purpose = "zeros-cloud-v2-small-backup-key-v2";

function withWrappingKey<T>(keys: CloudAgentCredentialKeys, version: number, use: (key: Buffer) => T) {
  const encoded = keys.keys[version];
  check(Number.isSafeInteger(version) && version > 0 && encoded);
  const root = Buffer.from(encoded, "base64url");
  try {
    check(root.length === 32 && root.toString("base64url") === encoded);
    const key = Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), purpose + "/" + version, 32));
    try { return use(key); } finally { key.fill(0); }
  } finally { root.fill(0); }
}

export function issueKey(address: Address, keys: CloudAgentCredentialKeys): Envelope {
  const keyVersion = keys.currentKeyVersion;
  return withWrappingKey(keys, keyVersion, key => {
    const secret = randomBytes(32);
    try { return { ...sealCredentialBytes(secret, binding(address), key), keyVersion }; }
    finally { secret.fill(0); }
  });
}

export function unlockKey(address: Address, envelope: Envelope, keys: CloudAgentCredentialKeys) {
  check(envelope.authTag.length === 16 && envelope.nonce.length === 12 && envelope.ciphertext.length === 32);
  return withWrappingKey(keys, envelope.keyVersion, key => openCredentialBytes(envelope, binding(address), key));
}
