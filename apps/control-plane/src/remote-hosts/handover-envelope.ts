import { hkdfSync } from "node:crypto";
import { z } from "zod";
import { openCredentialBytes, sealCredentialBytes, type CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";

const purpose = "zeros-agent-handover-v1";
const Envelope = z.strictObject({ keyVersion: z.int().positive(), nonce: z.string().max(32), ciphertext: z.string().max(2_000_000), authTag: z.string().max(32) });
/** What is sealed, of which row and for whom. One opens nowhere else. */
export type HandoverSeal = { kind: "document" | "result" | "repositories"; id: string; userId: string };

function key(keys: CloudAgentCredentialKeys, version: number): Buffer {
  const encoded = keys.keys[version];
  if (!encoded) throw new Error("agent_handover_key_unavailable");
  const root = Buffer.from(encoded, "base64url");
  try {
    if (root.length !== 32 || root.toString("base64url") !== encoded) throw new Error("agent_handover_key_invalid");
    return Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), purpose, 32));
  } finally { root.fill(0); }
}
const aad = ({ kind, id, userId }: HandoverSeal, version: number) => Buffer.from(JSON.stringify([purpose, kind, id, userId, version]));

export function sealHandover(value: unknown, of: HandoverSeal, keys: CloudAgentCredentialKeys): string {
  const version = keys.currentKeyVersion, secret = key(keys, version), bytes = Buffer.from(JSON.stringify(value));
  try {
    const sealed = sealCredentialBytes(bytes, aad(of, version), secret);
    return JSON.stringify({ keyVersion: version, nonce: sealed.nonce.toString("base64url"), ciphertext: sealed.ciphertext.toString("base64url"), authTag: sealed.authTag.toString("base64url") });
  } finally { secret.fill(0); bytes.fill(0); }
}

export function openHandover<T>(value: unknown, schema: z.ZodType<T>, of: HandoverSeal, keys: CloudAgentCredentialKeys): T {
  const sealed = Envelope.parse(value), secret = key(keys, sealed.keyVersion);
  try {
    const bytes = openCredentialBytes({ nonce: Buffer.from(sealed.nonce, "base64url"), ciphertext: Buffer.from(sealed.ciphertext, "base64url"),
      authTag: Buffer.from(sealed.authTag, "base64url") }, aad(of, sealed.keyVersion), secret);
    try { return schema.parse(JSON.parse(bytes.toString("utf8"))); } finally { bytes.fill(0); }
  } finally { secret.fill(0); }
}
