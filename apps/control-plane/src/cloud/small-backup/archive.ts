import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { z } from "zod";
import { openCredentialBytes, sealCredentialBytes } from "../../agent-credentials/agent-credential-envelope.js";
import { drive, FILE_LIMIT, privateFile, reasons, WORKSPACE_LIMIT, type SmallBackup } from "./format.js";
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
const tree = z.strictObject({ name, head: oid, original: oid.exactOptional(), edits: z.array(edit) });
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

// The date belongs to the sealed save, outside the fingerprint used to
// recognize unchanged content. The outer frame is nonce | tag | ciphertext.
export const MAX_SEALED = WORKSPACE_LIMIT + 12 + 16 + 8;

export function sealArchive(packed: Buffer, address: Address, key: Buffer) {
  check(packed.length <= WORKSPACE_LIMIT && key.length === 32);
  const stamp = Buffer.alloc(8);
  stamp.writeBigUInt64BE(BigInt(address.madeAt));
  const box = sealCredentialBytes(Buffer.concat([stamp, packed]), binding(address), key);
  return Buffer.concat([box.nonce, box.authTag, box.ciphertext]);
}

export async function openArchive(bytes: Buffer, address: Address, key: Buffer): Promise<SmallBackup> {
  try {
    check(bytes.length > 36 && bytes.length <= MAX_SEALED && key.length === 32);
    const plain = openCredentialBytes({
      nonce: bytes.subarray(0, 12), authTag: bytes.subarray(12, 28), ciphertext: bytes.subarray(28),
    }, binding(address), key);
    const madeAt = Number(plain.readBigUInt64BE());
    check(madeAt === address.madeAt);
    const packed = plain.subarray(8);
    const raw = await inflate(packed, { maxOutputLength: WORKSPACE_LIMIT * 2 });
    let offset = raw.indexOf(10) + 1;
    check(offset > 0 && offset <= WORKSPACE_LIMIT && raw.length - offset <= WORKSPACE_LIMIT && isUtf8(raw.subarray(0, offset)));
    const { parts, ...header } = manifest.parse(JSON.parse(raw.toString("utf8", 0, offset)));
    const data: SmallBackup["data"] = new Map();
    for (const [id, type, length] of parts) {
      check(!data.has(id) && offset + length <= raw.length && (type !== "blob" || length <= FILE_LIMIT));
      const content = raw.subarray(offset, offset + length);
      const hash = createHash(id.length === 40 ? "sha1" : "sha256").update(type + " " + length + "\0").update(content);
      check(hash.digest("hex") === id);
      data.set(id, { type, bytes: content });
      offset += length;
    }
    check(offset === raw.length && new Set(header.repositories.map(r => r.id)).size === header.repositories.length);
    for (const file of header.project) check(data.get(file.oid)?.type === "blob");
    for (const repo of header.repositories) {
      const objects = new Set(repo.objects);
      for (const id of objects) check(data.has(id));
      for (const tree of repo.trees) for (const edit of tree.edits) {
        if (edit.file) check(data.get(edit.file.oid)?.type === "blob");
        for (const e of edit.index ?? []) if (e.mode !== "160000") check(objects.has(e.oid) && data.get(e.oid)?.type === "blob");
      }
    }
    return { ...header, data, packed, madeAt, fingerprint: createHash("sha256").update(raw).digest("hex") };
  } catch { throw new Error("backup_invalid"); }
}
