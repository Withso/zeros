import { isUtf8 } from "node:buffer";
import type Database from "better-sqlite3";
import { digest, type DriveBlobs } from "./blobs";
import type { Entry, Version } from "./decide";
import { maxTextBytes } from "./merge";
import { DriveError, Refusal } from "./names";

type Db = Database.Database;
export function newLine(current: Buffer, input: Buffer) {
  if (!isUtf8(current) || current.includes(0) || !isUtf8(input) || input.includes(0))
    throw new Refusal("text", "Choose a UTF-8 text file.");
  const line = Buffer.concat([
    current.length && current.at(-1) !== 10 ? Buffer.from("\n") : Buffer.alloc(0),
    input,
    input.at(-1) === 10 ? Buffer.alloc(0) : Buffer.from("\n"),
  ]);
  if (current.length + line.length > maxTextBytes) throw new Refusal("size", "Begin a new file.");
  return line;
}

// The public version covers the whole minute. Every add also gets an immutable
// ID so a workspace that saw a shorter prefix still has its exact merge base.
export function prefix(db: Db, id: string): Version | undefined {
  const snapshot = db.prepare("SELECT snapshot FROM drive_additions WHERE id=?").pluck().get(id) as string | undefined;
  return snapshot ? JSON.parse(snapshot) : undefined;
}
export function group(db: Db, head: Entry) {
  const first = db
    .prepare(
      "SELECT base_bytes,base_hash,snapshot FROM drive_additions WHERE file_id=? AND number=? ORDER BY bytes LIMIT 1",
    )
    .get(head.file_id, head.number) as { base_bytes: number; base_hash: string | null; snapshot: string };
  return {
    baseBytes: first.base_bytes,
    baseHash: first.base_hash,
    started: (JSON.parse(first.snapshot) as Version).created_at,
  };
}
export function contributors(db: Db, v: Version) {
  const rows = db
    .prepare(
      "SELECT snapshot,length(fragment) AS length FROM drive_additions WHERE file_id=? AND number=? AND bytes<=? ORDER BY bytes",
    )
    .all(v.file_id, v.number, v.bytes) as { snapshot: string; length: number }[];
  const authors = new Map<
    string,
    { who: string; chat: string | null; additions: { offset: number; bytes: number; when: number }[] }
  >();
  for (const row of rows) {
    const part = JSON.parse(row.snapshot) as Version;
    const who = part.author ?? part.who;
    const key = part.chat_id ?? who;
    const author = authors.get(key) ?? { who, chat: part.chat_id, additions: [] };
    author.additions.push({ offset: part.bytes - row.length, bytes: row.length, when: part.created_at });
    authors.set(key, author);
  }
  return [...authors.values()];
}
export async function readAddition(db: Db, blobs: DriveBlobs, v: Version, preview = false, search = false) {
  const limit = preview ? Math.min(65536, v.bytes) : v.bytes;
  const first = db
    .prepare("SELECT base_hash,base_bytes FROM drive_additions WHERE file_id=? AND number=? ORDER BY bytes LIMIT 1")
    .get(v.file_id, v.number) as { base_hash: string | null; base_bytes: number } | undefined;
  if (!first) throw new DriveError("This addition is no longer available.");
  const info = first.base_hash ? { sha256: first.base_hash, bytes: first.base_bytes } : null;
  const base = info ? await (search ? blobs.search(info) : preview ? blobs.preview(info) : blobs.read(info)) : Buffer.alloc(0);
  if (preview && base.length >= limit) return base.subarray(0, limit);
  const parts = db
    .prepare(
      `SELECT substr(fragment,1,? - (bytes-length(fragment))) FROM drive_additions
    WHERE file_id=? AND number=? AND bytes<=? AND bytes-length(fragment)<? ORDER BY bytes`,
    )
    .pluck()
    .all(limit, v.file_id, v.number, v.bytes, limit) as Buffer[];
  const result = Buffer.concat([base, ...parts]).subarray(0, limit);
  if (result.length !== limit || (!search && limit === v.bytes && (await digest(result)) !== v.sha256))
    throw new DriveError("Drive content failed verification.");
  return result;
}
