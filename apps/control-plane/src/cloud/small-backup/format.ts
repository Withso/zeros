import { createHash } from "node:crypto";

export type Source = { id: string; root: string; workspaceRoot: string; bases: string[] };
export type IndexEntry = { mode: string; oid: string; stage: number };
export type Edit = { path: string; index?: IndexEntry[]; file: { oid: string; mode: number; kind: "file" | "link" } | null };
export type Tree = { name: string; head: string; edits: Edit[]; original?: string; main?: true };
export type Repository = { id: string; bases: string[]; branches: [string, string][]; stashes: string[]; trees: Tree[];
  objects: string[] };
export const reasons = ["file_limit", "workspace_limit", "unsafe", "drive", "dependency", "unreadable", "missing", "history", "encoding", "outside", "unstable", "timeout"] as const;
export type Omission = { repository: string; tree: string; path: string; reason: typeof reasons[number] };
export type Payload = { type: string; bytes: Buffer };
export type SmallBackup = { version: 2; madeAt: number; project: { path: string; oid: string; kind: "file" | "link" }[]; repositories: Repository[]; omitted: Omission[]; data: Map<string, Payload>; fingerprint: string; packed: Buffer; headerBytes: number };

export const FILE_LIMIT = 5_000_000, WORKSPACE_LIMIT = 20_000_000;
// The list length, two nonces and tags, sealed timestamp and fingerprint
// count against the same cap as the two compressed streams.
export const FRAME_BYTES = 4 + 2 * (12 + 16) + 8 + 32;
export const PACKED_LIMIT = WORKSPACE_LIMIT - FRAME_BYTES;
export const drive = (path: string) => /(?:^|\/)\.context\/drive(?:-private)?(?:\/|$)/.test(path);
export const privateFile = (path: string) => /(?:^|\/)(?:\.env(?:\.[^/]*)?$|\.context\/)/.test(path);

export function blobId(bytes: Buffer, head: string) {
  return createHash(head.length === 64 ? "sha256" : "sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}
