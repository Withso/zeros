import type { FileMediaDescriptor, FileMediaRangeResult } from "@zeros/protocol/file-media";

export type DriveCode =
  | "conflict"
  | "name"
  | "key"
  | "size"
  | "taken"
  | "reused"
  | "gone"
  | "full"
  | "text"
  | "io"
  | "invalid";
export type DriveUnavailable = {
  available: false;
  message?: string;
  reason: DriveCode | "cloud" | "organization" | "remote" | "off";
};
export type DriveReply<T> = DriveUnavailable | ({ available: true } & T);
export interface DriveInfo {
  id: string;
  name: string;
  finder: string;
  files: number;
  current: number;
  history: number;
  bin: number;
  counter: number;
}
interface Change {
  versionId: string;
  bytes: number;
  when: number;
  who: string;
  /** The account that wrote it, or the one its agent worked for. Only in an organization. */
  person?: string;
  chatId: string | null;
}
export interface DriveFile extends Change {
  fileId: string;
  path: string;
  versions: number;
  /** On this Mac and not with the others yet. */
  waits?: "sending" | "full";
  /** On its way to this Mac: bytes that are here. */
  received?: number;
  /** Present on deleted files. Group by groupId across pages. Times are Unix milliseconds. */
  groupId?: string;
  groupCount?: number;
  groupFolder?: string;
  until?: number;
  /** Deleted before this Mac's drive was shared. Only this person sees it. */
  here?: true;
  line?: number;
  text?: string;
}
export interface DriveVersion extends Change {
  number: number;
  kind: "added" | "saved" | "merged" | "beside" | "deleted" | "restored";
  contributors?: { who: string; person?: string; chatId: string | null; bytes: number }[];
  /** From before this Mac's drive was shared. Only this person sees it. */
  here?: true;
}
export interface DriveStream {
  path: string;
  versionId: string;
  bytes: number;
  media: FileMediaDescriptor;
}
export interface DrivePreview extends DriveStream {
  kind: "text" | "image" | "video" | "binary" | "too-large" | "away";
  received?: number;
  content?: string;
  encoding?: string;
}
export interface DriveSource {
  source: string;
  replace?: string;
  keepBoth?: boolean;
}
export interface DriveUpload {
  source: string;
  path: string;
  code?: DriveCode;
  versionId?: string;
}
export type DriveTarget = { fileId: string; versionId: string };
export type DriveKind = "project" | "private" | "project-private" | "bot" | "organization";
export interface DriveEntry {
  id: string;
  kind: DriveKind;
  name: string;
  owner: string;
  files: number;
  bytes: number;
  changed: number | null;
  limit?: number;
  /** The organization it lies in. The Mac's own have none. */
  organization?: string;
  organizationId?: string;
  /** Projects of organizations with the same repository, while this Mac's drive is separate and has files.
   * `refused` files hold a key or are too large, and stay here. */
  share?: { answered: boolean; targets: DriveShareTarget[]; refused?: number };
}
export type DriveShareTarget = { id: string; name: string; organization: string };
export type DriveFolder = { path: string; files: number };
export type DriveHit = { id: string; path: string; kind: "folder" | "file" };
type DriveId = { id: string };
type Project = { repoRoot: string } | DriveId;
type Location = DriveId & { folder: string };
type Item = DriveId & { path: string; kind: "folder" | "file" };
type Page = Project & { page?: number };
type Files = { files: DriveFile[]; more: boolean };
export interface DriveChatChange {
  fileId: string;
  path: string;
  before: string | null;
  after: string;
  kind: "added" | "changed" | "deleted";
}
export interface DriveOperations {
  drives: [Record<string, never>, { drives: DriveEntry[]; offline?: boolean; full?: { upgrade: boolean }; ended?: { id: string; name: string } }];
  folder: [Location & { after?: string }, { folders: DriveFolder[]; files: DriveFile[]; after: string | null }];
  find: [{ search: string }, { hits: DriveHit[]; more: boolean; cancelled?: boolean }];
  rename: [Item & { name: string; fileId?: string }, { path: string; count: number }];
  create: [Item, { path: string; file?: DriveFile }];
  save: [
    DriveId & { path?: string; base: string; text: string; encoding?: string },
    { file: DriveFile; beside?: string },
  ];
  deleteFolder: [Location, { count: number; groupId: string | null; skipped: number; kept: boolean }];
  /** With `groupId` the folder as it was when it was deleted. */
  downloadFolder: [Location & { groupId?: string }, { saved: string }];
  chatChanges: [{ chatId: string; turnId?: string }, { changes: (DriveChatChange & { turnId: string })[] }];
  undoChange: [Pick<DriveChatChange, "fileId" | "before" | "after">, { change: DriveChatChange }];
  get: [Project, DriveInfo];
  list: [Page & { search?: string }, Files & { pinned?: DriveFile[] }];
  search: [Project & { search: string; after?: string }, { files: DriveFile[]; after: string | null }];
  bin: [Page, Files];
  changes: [Project & { since: number }, Files & { next: number; reset: boolean }];
  history: [{ fileId: string; before?: number }, { versions: DriveVersion[]; before: number | null }];
  read: [{ versionId: string }, DrivePreview];
  readRange: [{ versionId: string; offset: number; length: number }, FileMediaRangeResult];
  export: [{ fileId: string } | { versionId: string }, DriveStream];
  upload: [Project & { sources: DriveSource[]; folder?: string }, { results: DriveUpload[] }];
  delete: [
    { files: DriveTarget[] },
    {
      groupId: string | null;
      count: number;
      skipped: { fileId: string; path: string }[];
    },
  ];
  undoDelete: [{ groupId: string }, { count: number; besideCount: number; beside: string[] }];
  restore: [{ versionId: string }, { file: DriveFile }];
  configure: [{ enabled: boolean }, { enabled: boolean }];
}
