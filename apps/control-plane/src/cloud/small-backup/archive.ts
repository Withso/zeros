import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { z } from "zod";
import { openCredentialBytes, sealCredentialBytes } from "../../agent-credentials/agent-credential-envelope.js";
import { drive, FILE_LIMIT, FRAME_BYTES, PACKED_LIMIT, privateFile, reasons, WORKSPACE_LIMIT, type SmallBackup } from "./format.js";
import { check } from "./git.js";
import { binding, type Address } from "./object.js";

const inflate = promisify(gunzip);
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const path = z.string().refine(p => !drive(p) && !p.includes("\0") &&
  p.split("/").every(s => s && s !== "." && s !== ".." && s !== ".git"));
const name = z.string().min(1).refine(s => !/[\s\x00-\x1f\x7f]/.test(s));
const kind = z.enum(["file", "link"]);
const index = z.strictObject({ mode: z.enum(["100644", "100755", "120000", "160000"]), oid, stage: z.int().min(0).max(3) });
const edit = z.strictObject({
  path, index: z.array(index).max(4).exactOptional(), file: z.strictObject({ oid, mode: z.int().min(0).max(0o777), kind }).nullable(),
});
const tree = z.strictObject({ name, head: oid, original: oid.exactOptional(), main: z.literal(true).exactOptional(), edits: z.array(edit) });
const manifest = z.strictObject({
  version: z.literal(2),
  project: z.array(z.strictObject({ path: path.refine(privateFile), oid, kind })),
  repositories: z.array(z.strictObject({
    id: z.string().min(1), bases: z.array(oid), branches: z.array(z.tuple([name, oid])), stashes: z.array(oid),
    trees: z.array(tree), objects: z.array(oid),
  })),
  omitted: z.array(z.strictObject({ repository: z.string(), tree: z.string(), path: z.string(), reason: z.enum(reasons) })),
  parts: z.array(z.tuple([oid, z.enum(["commit", "tree", "blob"]), z.int().min(0).max(WORKSPACE_LIMIT)])),
});

type Packed = Pick<SmallBackup, "packed" | "headerBytes" | "fingerprint">;
const listBinding = (address: Address) => Buffer.concat([binding(address), Buffer.from("list")]);
const bodyBinding = (address: Address, prefix: Buffer) =>
  Buffer.concat([binding(address), Buffer.from("body"), createHash("sha256").update(prefix).digest()]);

function seal(bytes: Buffer, aad: Buffer, key: Buffer) {
  const box = sealCredentialBytes(bytes, aad, key);
  return Buffer.concat([box.nonce, box.authTag, box.ciphertext]);
}

function open(bytes: Buffer, aad: Buffer, key: Buffer) {
  check(bytes.length > 28 && key.length === 32);
  return openCredentialBytes({
    nonce: bytes.subarray(0, 12), authTag: bytes.subarray(12, 28), ciphertext: bytes.subarray(28),
  }, aad, key);
}

// One immutable object. A range read authenticates the list by itself.
// The body is bound to this exact sealed prefix, including its nonce.
export function sealArchive({ packed, headerBytes, fingerprint }: Packed, address: Address, key: Buffer) {
  check(packed.length <= PACKED_LIMIT && headerBytes > 0 && headerBytes < packed.length && key.length === 32);
  check(/^[a-f0-9]{64}$/.test(fingerprint));
  const stamp = Buffer.alloc(8);
  stamp.writeBigUInt64BE(BigInt(address.madeAt));
  const list = seal(Buffer.concat([stamp, Buffer.from(fingerprint, "hex"), packed.subarray(0, headerBytes)]), listBinding(address), key);
  const prefix = Buffer.concat([Buffer.alloc(4), list]);
  prefix.writeUInt32BE(prefix.length);
  return Buffer.concat([prefix, seal(packed.subarray(headerBytes), bodyBinding(address, prefix), key)]);
}

async function decodeList(prefix: Buffer, address: Address, key: Buffer) {
  check(prefix.length < WORKSPACE_LIMIT && prefix.readUInt32BE() === prefix.length);
  const plain = open(prefix.subarray(4), listBinding(address), key);
  const madeAt = Number(plain.readBigUInt64BE());
  check(madeAt === address.madeAt);
  const compressed = plain.subarray(40);
  const raw = await inflate(compressed, { maxOutputLength: WORKSPACE_LIMIT });
  check(isUtf8(raw));
  const { parts, ...header } = manifest.parse(JSON.parse(raw.toString("utf8")));
  check(new Set(header.repositories.map(r => r.id)).size === header.repositories.length);
  return { list: { ...header, madeAt, fingerprint: plain.toString("hex", 8, 40) }, parts, raw, compressed };
}

export async function openList(prefix: Buffer, address: Address, key: Buffer) {
  try { return (await decodeList(prefix, address, key)).list; }
  catch { throw new Error("backup_invalid"); }
}

export async function openArchive(bytes: Buffer, address: Address, key: Buffer): Promise<SmallBackup> {
  try {
    check(bytes.length > FRAME_BYTES && bytes.length <= WORKSPACE_LIMIT);
    const prefix = bytes.subarray(0, bytes.readUInt32BE());
    const { list, parts, raw: header, compressed } = await decodeList(prefix, address, key);
    const body = open(bytes.subarray(prefix.length), bodyBinding(address, prefix), key);
    const raw = await inflate(body, { maxOutputLength: WORKSPACE_LIMIT });
    check(createHash("sha256").update(header).update(raw).digest("hex") === list.fingerprint);
    let offset = 0;
    const data: SmallBackup["data"] = new Map();
    for (const [id, type, length] of parts) {
      check(!data.has(id) && offset + length <= raw.length && (type !== "blob" || length <= FILE_LIMIT));
      const content = raw.subarray(offset, offset + length);
      const hash = createHash(id.length === 40 ? "sha1" : "sha256").update(type + " " + length + "\0").update(content);
      check(hash.digest("hex") === id);
      data.set(id, { type, bytes: content });
      offset += length;
    }
    check(offset === raw.length);
    for (const file of list.project) check(data.get(file.oid)?.type === "blob");
    for (const repo of list.repositories) {
      const objects = new Set(repo.objects);
      for (const id of objects) check(data.has(id));
      for (const tree of repo.trees) for (const edit of tree.edits) {
        if (edit.file) check(data.get(edit.file.oid)?.type === "blob");
        for (const e of edit.index ?? []) if (e.mode !== "160000") check(objects.has(e.oid) && data.get(e.oid)?.type === "blob");
      }
    }
    return { ...list, data, packed: Buffer.concat([compressed, body]), headerBytes: compressed.length };
  } catch { throw new Error("backup_invalid"); }
}
