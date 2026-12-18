import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { vi } from "vitest";

export function releaseFixture(source: string, version = 1, environment = "dev", platform: string = process.platform) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const body = Buffer.from(source);
  const sha256 = createHash("sha256").update(body).digest("hex");
  const fields = { version, environment, platform, arch: process.arch, bytes: body.length, sha256 };
  const message = JSON.stringify(["zeros.remote.host.v1", environment, platform, process.arch, version, body.length, sha256]);
  const signature = sign(null, Buffer.from(message), privateKey).toString("base64url");
  return { publicKey, release: { ...fields, signature }, download: vi.fn(async () => body) };
}
