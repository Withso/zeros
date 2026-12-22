import {
  REMOTE_DIRECTORY_CONTEXTS, REMOTE_DIRECTORY_FORMATS, REMOTE_DIRECTORY_MAX_BYTES, RemoteDirectoryKeySchema, RemoteDirectorySchema, RemoteSignedTextSchema,
  type RemoteDirectory,
} from "@zeros/protocol/remote-directory";
import { canonicalRemoteJson } from "@zeros/protocol/remote-host";
import { nodeRemoteCrypto } from "./device-keys";

/** The issuer key this host trusts now: pinned when it was enrolled, then moved only by that key's own word. */
export interface DirectoryTrust { sequence: number; key: string }

/**
 * `unsigned`: not this issuer's, or changed on the way. `unreadable-format`:
 * newer than this host reads, so it must update. Refusing one changes nothing:
 * the host keeps the directory it has until that is too old.
 */
export type DirectoryRefusal =
  | "invalid" | "too-large" | "unsigned" | "unreadable-format" | "wrong-host" | "not-fresh" | "older" | "conflict";
export type DirectoryAnswer = { ok: true; directory: RemoteDirectory; changed: boolean } | { ok: false; reason: DirectoryRefusal };

const refuse = (reason: DirectoryRefusal): DirectoryAnswer => ({ ok: false, reason });
const signedBy = (key: string, context: string, payload: string, signature: string) =>
  nodeRemoteCrypto.verify(key, Buffer.from(`${context}\0${payload}`, "utf8"), signature);

function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

/** What a revision stands for: everything but the answer it came in. */
const facts = ({ nonce: _nonce, issuedAt: _issuedAt, ...rest }: RemoteDirectory) => canonicalRemoteJson(rest);

/**
 * Reads the answer to this host's own question. `nonce` is the one it sent, so
 * a directory signed earlier, however genuine, never counts as new. One
 * revision means one thing, and a lower one is refused.
 */
export function acceptDirectory({ signed, trust, audience, nonce, held }: {
  signed: unknown; trust: DirectoryTrust; audience: RemoteDirectory["audience"]; nonce: string; held: RemoteDirectory | null;
}): DirectoryAnswer {
  const envelope = RemoteSignedTextSchema.safeParse(signed);
  if (!envelope.success) return refuse("invalid");
  const { payload, signature } = envelope.data;
  if (Buffer.byteLength(payload, "utf8") > REMOTE_DIRECTORY_MAX_BYTES) return refuse("too-large");
  if (!signedBy(trust.key, REMOTE_DIRECTORY_CONTEXTS.directory, payload, signature)) return refuse("unsigned");
  const value = parsed(payload);
  const format = (value as { format?: unknown } | null)?.format;
  if (typeof format === "number" && Number.isInteger(format) && format > REMOTE_DIRECTORY_FORMATS.newest) return refuse("unreadable-format");
  const document = RemoteDirectorySchema.safeParse(value);
  if (!document.success) return refuse("invalid");
  const directory = document.data;
  if (canonicalRemoteJson(directory.audience) !== canonicalRemoteJson(audience)) return refuse("wrong-host");
  if (directory.nonce !== nonce) return refuse("not-fresh");
  if (!held || directory.revision > held.revision) return { ok: true, directory, changed: true };
  if (directory.revision < held.revision) return refuse("older");
  return facts(directory) === facts(held) ? { ok: true, directory, changed: false } : refuse("conflict");
}

/**
 * Follows the issuer from the key this host trusts to its current one. Each
 * link must be the very next key, signed by the one before it. A host that was
 * away for several follows them all; anything else is passed over.
 */
export function followKeys(trust: DirectoryTrust, links: readonly unknown[]): DirectoryTrust {
  let current = trust;
  for (const link of links) {
    const envelope = RemoteSignedTextSchema.safeParse(link);
    if (!envelope.success || !signedBy(current.key, REMOTE_DIRECTORY_CONTEXTS.key, envelope.data.payload, envelope.data.signature)) continue;
    const next = RemoteDirectoryKeySchema.safeParse(parsed(envelope.data.payload));
    if (next.success && next.data.sequence === current.sequence + 1) current = { sequence: next.data.sequence, key: next.data.key };
  }
  return current;
}
