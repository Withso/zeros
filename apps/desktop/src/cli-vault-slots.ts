// The CLI vault's second format, written only once the person stores a CLI
// login key; until then every file stays in the first format. A login file
// holds a random data key D in two slots, one opened by the phrase and one
// by the stored key K. A Cloud mirror's record is sealed with a key derived
// from its login's D, so either credential opens it and dropping the login's
// stored slot closes every record at once.
//
// file   = MAGIC | header length (u32 BE) | header JSON | nonce | tag | body
// The body's AEAD covers everything before the nonce: the version, both
// slots and the binding (login, or login and mirror). A slot cannot be
// swapped, and a file cannot be moved to another login or mirror.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import { z } from "zod";

export const VAULT_V2_MAGIC = Buffer.from("ZCLIV2\r\n");

const b64 = z.base64().max(1024);
const Slot = z.strictObject({ nonce: b64, tag: b64, key: b64 });
const Header = z.discriminatedUnion("kind", [
  z.strictObject({ v: z.literal(2), kind: z.literal("login"), binding: z.string().max(256),
    phrase: z.strictObject({ salt: b64, nonce: b64, tag: b64, key: b64 }), stored: Slot.nullable() }),
  z.strictObject({ v: z.literal(2), kind: z.literal("record"), binding: z.string().max(256), login: z.string().max(256) }),
]);
export type VaultHeader = z.infer<typeof Header>;
export type LoginHeader = Extract<VaultHeader, { kind: "login" }>;

/** The stored CLI login key K, as `open` and `save` accept it in place of the phrase. */
export class StoredVaultKey {
  constructor(readonly key: Buffer) {
    if (key.length !== 32) throw new Error("CLI vault unavailable");
  }
}
export type VaultUnlock = string | StoredVaultKey;

const invalid = () => new Error("CLI vault unavailable");

export function phraseKey(phrase: string, salt: Buffer) {
  if (phrase.length < 12 || phrase.length > 1024) throw invalid();
  return scryptSync(phrase, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

function seal(key: Buffer, plain: Buffer, aad: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(aad);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { nonce, tag: cipher.getAuthTag(), body };
}

function open(key: Buffer, nonce: Buffer, tag: Buffer, body: Buffer, aad: Buffer) {
  if (nonce.length !== 12 || tag.length !== 16) throw invalid();
  const decipher = createDecipheriv("aes-256-gcm", key, nonce).setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

const slotAad = (which: "phrase" | "stored", binding: string) => Buffer.from(`zeros.cli.vault.v2/${which}/${binding}`);
const recordKey = (loginKey: Buffer, binding: string) =>
  Buffer.from(hkdfSync("sha256", loginKey, Buffer.alloc(0), "zeros.cli.vault.v2/record/" + binding, 32));

export const isVaultV2 = (bytes: Buffer) => bytes.length > 12 && bytes.subarray(0, 8).equals(VAULT_V2_MAGIC);

export function parseVaultV2(bytes: Buffer) {
  if (!isVaultV2(bytes)) throw invalid();
  const length = bytes.readUInt32BE(8);
  if (length > 4096 || bytes.length < 12 + length + 28) throw invalid();
  const prefix = bytes.subarray(0, 12 + length);
  const header = Header.parse(JSON.parse(bytes.subarray(12, 12 + length).toString("utf8")));
  const rest = bytes.subarray(12 + length);
  return { header, prefix, nonce: rest.subarray(0, 12), tag: rest.subarray(12, 28), body: rest.subarray(28) };
}

function encode(header: VaultHeader, key: Buffer, plain: Buffer) {
  const json = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const prefix = Buffer.concat([VAULT_V2_MAGIC, length, json]);
  const sealed = seal(key, plain, prefix);
  return Buffer.concat([prefix, sealed.nonce, sealed.tag, sealed.body]);
}

/** The login's data key D, through whichever slot `unlock` opens. */
export function loginDataKey(header: LoginHeader, unlock: VaultUnlock, binding: string): Buffer {
  if (header.binding !== binding) throw invalid();
  const raw = (value: string) => Buffer.from(value, "base64");
  if (unlock instanceof StoredVaultKey) {
    if (!header.stored) throw invalid();
    return open(unlock.key, raw(header.stored.nonce), raw(header.stored.tag), raw(header.stored.key), slotAad("stored", binding));
  }
  const key = phraseKey(unlock, raw(header.phrase.salt));
  try {
    return open(key, raw(header.phrase.nonce), raw(header.phrase.tag), raw(header.phrase.key), slotAad("phrase", binding));
  } finally { key.fill(0); }
}

/** A new login header for `dataKey`, with a phrase slot and, when `stored` is given, a stored slot. */
export function loginHeader(binding: string, dataKey: Buffer, phrase: string, stored: Buffer | null): LoginHeader {
  const salt = randomBytes(16);
  const key = phraseKey(phrase, salt);
  try {
    const p = seal(key, dataKey, slotAad("phrase", binding));
    const s = stored ? seal(stored, dataKey, slotAad("stored", binding)) : null;
    const b = (value: Buffer) => value.toString("base64");
    return {
      v: 2, kind: "login", binding,
      phrase: { salt: b(salt), nonce: b(p.nonce), tag: b(p.tag), key: b(p.body) },
      stored: s && { nonce: b(s.nonce), tag: b(s.tag), key: b(s.body) },
    };
  } finally { key.fill(0); }
}

/** The same header without its stored slot. */
export const withoutStoredSlot = (header: LoginHeader): LoginHeader => ({ ...header, stored: null });

export function encodeLogin(header: LoginHeader, dataKey: Buffer, record: unknown) {
  return encode(header, dataKey, Buffer.from(JSON.stringify(record)));
}

export function encodeRecord(binding: string, login: string, loginKey: Buffer, record: unknown) {
  const key = recordKey(loginKey, binding);
  try { return encode({ v: 2, kind: "record", binding, login }, key, Buffer.from(JSON.stringify(record))); } finally { key.fill(0); }
}

/** Opens a v2 file's body: a login with its own D, a record with its login's D. */
export function openVaultV2(bytes: Buffer, binding: string, loginKey: Buffer): unknown {
  const { header, prefix, nonce, tag, body } = parseVaultV2(bytes);
  if (header.binding !== binding) throw invalid();
  const key = header.kind === "record" ? recordKey(loginKey, binding) : loginKey;
  try { return JSON.parse(open(key, nonce, tag, body, prefix).toString("utf8")); } finally {
    if (key !== loginKey) key.fill(0);
  }
}
