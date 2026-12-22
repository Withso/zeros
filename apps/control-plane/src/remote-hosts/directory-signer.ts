import { createHash, createPrivateKey, createPublicKey, hkdfSync, sign, type KeyObject } from "node:crypto";
import { REMOTE_DIRECTORY_CONTEXTS, REMOTE_DIRECTORY_MAX_BYTES, RemoteDirectorySchema, type RemoteDirectory, type SignedText } from "./directory-contract.js";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
/** `sequence` numbers the keys in the order they came into use. It never repeats, whatever the secret. */
export type DirectorySecret = { sequence: number; secret: Buffer };
type SigningKey = { sequence: number; key: KeyObject; publicKey: string; keyId: string };

function signingKey({ sequence, secret }: DirectorySecret): SigningKey {
  if (secret.length < 32) throw new Error("Directory secret too short");
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Invalid directory key sequence");
  const seed = Buffer.from(hkdfSync("sha256", secret, "zeros.remote.directory.v1", "signing-key", 32));
  const key = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(key).export({ format: "der", type: "spki" });
  const publicKey = spki.subarray(spki.length - 32).toString("base64url");
  return { sequence, key, publicKey, keyId: createHash("sha256").update(publicKey).digest("base64url").slice(0, 16) };
}

export interface DirectorySigner {
  sequence: number;
  /** What a host pins when it is enrolled. */
  publicKey: string;
  sign(directory: RemoteDirectory): SignedText;
  /** Exact text under the directory context, for a host's own tests of what it refuses. */
  signText(payload: string): SignedText;
  /** What a host that trusts key `from` needs to reach the current one. Null when that key's secret is no longer here: it must be enrolled again. */
  links(from: number): SignedText[] | null;
}

/**
 * Signs directories with the newest secret. Earlier ones stay configured only
 * to vouch for the key after them, for hosts that were away when it changed.
 */
export function directorySigner(secrets: readonly DirectorySecret[]): DirectorySigner {
  const keys = secrets.map(signingKey).sort((a, b) => a.sequence - b.sequence);
  const current = keys.at(-1);
  if (!current || keys.some((key, index) => key.sequence !== keys[0]!.sequence + index)) throw new Error("Directory keys must follow each other");
  const by = ({ key, keyId }: SigningKey, context: string, payload: string): SignedText =>
    ({ payload, keyId, signature: sign(null, Buffer.from(`${context}\0${payload}`, "utf8"), key).toString("base64url") });
  const links = keys.slice(1).map((next, index) => by(keys[index]!, REMOTE_DIRECTORY_CONTEXTS.key,
    JSON.stringify({ format: 1, sequence: next.sequence, key: next.publicKey })));
  const signText = (payload: string) => by(current, REMOTE_DIRECTORY_CONTEXTS.directory, payload);
  return {
    sequence: current.sequence, publicKey: current.publicKey, signText,
    sign(directory) {
      const payload = JSON.stringify(RemoteDirectorySchema.parse(directory));
      if (Buffer.byteLength(payload) > REMOTE_DIRECTORY_MAX_BYTES) throw new Error("Directory too large");
      return signText(payload);
    },
    links(from) {
      if (from === current.sequence) return [];
      const first = keys[0]!.sequence;
      return from >= first && from < current.sequence ? links.slice(from - first) : null;
    },
  };
}
