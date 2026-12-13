import { createHash } from "node:crypto";

/**
 * A short, comparable fingerprint of a raw Zeros device key (base64url).
 * The host's pairing review and the controller's Add a Mac screen both show
 * it, so the owner can compare the same text on both Macs.
 */
export function deviceKeyFingerprint(key: string): string {
  const digest = createHash("sha256").update(Buffer.from(key, "base64url")).digest("base64url");
  return `SHA256:${digest.slice(0, 22)}`;
}
