import { hkdfSync } from "node:crypto";
import { sealCredentialBytes, type CloudAgentCredentialKeys } from "../../agent-credentials/agent-credential-envelope.js";
import type { CloudEnvironmentBinding, CloudEnvironmentEnvelope } from "../environment-envelope.js";

/** Encode the v1 storage format independently of today's variable admission policy. */
export function sealLegacyEnvironmentForTest(
  material: unknown,
  binding: CloudEnvironmentBinding,
  keys: CloudAgentCredentialKeys,
): CloudEnvironmentEnvelope {
  const domain = "zeros-cloud-workspace-environment-v1";
  const version = keys.currentKeyVersion;
  const key = Buffer.from(hkdfSync("sha256", Buffer.from(keys.keys[version]!, "base64url"), Buffer.alloc(0), domain, 32));
  const aad = Buffer.from(JSON.stringify([domain, binding.organizationId.toLowerCase(), binding.userId.toLowerCase(),
    binding.repositoryId, binding.versionId.toLowerCase(), binding.revision, version]));
  const plaintext = Buffer.from(JSON.stringify(material));
  try {
    const bytes = sealCredentialBytes(plaintext, aad, key);
    return { version: 1, keyVersion: version, nonce: bytes.nonce.toString("base64url"),
      ciphertext: bytes.ciphertext.toString("base64url"), authTag: bytes.authTag.toString("base64url") };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}
