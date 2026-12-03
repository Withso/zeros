import { createHmac, hkdfSync } from "node:crypto";
import { sealCredentialBytes, type CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import type { IosPushInstallation } from "./contract.js";

export type PushBinding = {
  userId: string; installationId: string; provider: string; sessionId: string;
  bundleId: IosPushInstallation["bundleId"]; environment: IosPushInstallation["apnsEnvironment"]; activityId: string | null;
};

export function sealIosPushRegistration(token: string, binding: PushBinding, keys: CloudAgentCredentialKeys) {
  const bytes = Buffer.from(token, "hex");
  const identity = ["zeros-ios-push-v1", binding.userId, binding.installationId, binding.provider,
    binding.sessionId, binding.bundleId, binding.environment, binding.activityId];
  const keyVersion = keys.currentKeyVersion;
  const tags = new Map<number, Buffer>();
  try {
    for (const [rawVersion, encoded] of Object.entries(keys.keys)) {
      const version = Number(rawVersion), root = Buffer.from(encoded, "base64url");
      const key = Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), "zeros-ios-push-equality-v1", 32));
      try {
        tags.set(version, createHmac("sha256", key).update(JSON.stringify([...identity, version])).update(bytes).digest());
      } finally { root.fill(0); key.fill(0); }
    }
    const root = Buffer.from(keys.keys[keyVersion]!, "base64url");
    const key = Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), "zeros-ios-push-encryption-v1", 32));
    try {
      const envelope = sealCredentialBytes(bytes, Buffer.from(JSON.stringify([...identity, keyVersion])), key);
      return { box: { keyVersion, nonce: envelope.nonce.toString("base64url"), ciphertext: envelope.ciphertext.toString("base64url"),
        authTag: envelope.authTag.toString("base64url") }, mac: tags.get(keyVersion)!, matches: [...tags.values()] };
    } finally { root.fill(0); key.fill(0); }
  } finally { bytes.fill(0); }
}
