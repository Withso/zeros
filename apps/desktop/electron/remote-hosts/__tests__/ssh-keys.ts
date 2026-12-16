import { generateKeyPairSync } from "node:crypto";
import type { SshHostPin, SshPinAlgorithm } from "../ssh-carrier";

const CURVES = { "ecdsa-sha2-nistp256": ["P-256", "nistp256"], "ecdsa-sha2-nistp384": ["P-384", "nistp384"], "ecdsa-sha2-nistp521": ["P-521", "nistp521"] } as const;

/** One SSH wire-format string: a 4-byte big-endian length, then the bytes. */
export function sshString(value: Buffer | string): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "latin1") : value;
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** A fresh, real host public key of the given type, as an OpenSSH known_hosts key field. */
export function testHostKey(algorithm: SshPinAlgorithm = "ssh-ed25519"): SshHostPin {
  if (algorithm === "ssh-ed25519") {
    const jwk = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
    const record = Buffer.concat([sshString(algorithm), sshString(Buffer.from(jwk.x!, "base64url"))]);
    return { algorithm, key: record.toString("base64") };
  }
  const [namedCurve, name] = CURVES[algorithm];
  const jwk = generateKeyPairSync("ec", { namedCurve }).publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]);
  const record = Buffer.concat([sshString(algorithm), sshString(name), sshString(point)]);
  return { algorithm, key: record.toString("base64") };
}
