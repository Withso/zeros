// Mirror of packages/protocol/src/cloud-v2-file-links.ts for the standalone control plane (contract.test.ts checks
// parity); the CP deploys alone.
import { z } from "zod";

/**
 * file-link-v1: a server-owned, one-way link that copies text files from one personal Cloud workspace (or one
 * repository of it) to another of the same person. The control plane runs a pass about every minute while both
 * workspaces run; it never wakes either.
 *
 * A pass dials each worker over its protected route with an ordinary control grant and opens one link client there
 * with `link-open`. That frame carries a single-use grant the control plane signed (scope "link") naming the link, the
 * client's role, the creator, the workspace's access epoch, its repository and the digest of the link's paths. The
 * worker serves that client only the role's operations on exactly those paths, and never counts it as activity.
 *
 * A pass reads digests on both sides first and fetches source content only for the paths it will write, so a link
 * whose files match moves digests only. Content passes through the control plane in memory only, within one pass's
 * bound; it stores digests, sizes and closed codes.
 *
 * Neither role reads or writes through a link. Each worker resolves a path one component at a time from its checkout
 * with O_NOFOLLOW: a path with a symbolic link in any component, a folder, socket, FIFO or device, or a file with more
 * than one hard link is `unsupported`, reported without opening it. A pass leaves out a file it can't copy, says why,
 * and copies the others.
 *
 * file-link-v2 adds folders, more files and more names. The source lists a linked folder for a grant that names the
 * folder; every read and write still names each file. A link that needs none of it runs between v1 workers.
 */
export const FILE_LINK_FEATURE = "file-link-v1";
export const FILE_LINK_FOLDERS_FEATURE = "file-link-v2";
/** A client that reads FileLinkStatusSchema; any other gets FileLinkViewSchema. */
export const FILE_LINK_STATUS_FEATURE = "file-link-status-v1";

export const FILE_LINK_LIMITS = {
  /** Paths in one request, and in one link between v1 workers. */
  paths: 100,
  /** Files one link copies, those of its folders included. */
  files: 500,
  /** Folders of one link. */
  folders: 100,
  /** The worker's own text limit for one file. */
  fileBytes: 2_000_000,
  /** Source content one pass fetches for the files it writes (digest reads do not count). The rest wait for the next pass. */
  passBytes: 20_000_000,
  /** File bytes one read reply carries at most; the worker defers the rest of the request. */
  readBytes: 4_000_000,
  /** Links a person may hold that are not stopped. */
  activePerPerson: 20,
} as const;

const encoder = new TextEncoder();
const kept = (part: string) => /^(?:node_modules|credentials|secrets?|id_rsa|id_ed25519)(?:[.]|$)/i.test(part) || /\.(?:pem|key|p12|pfx|env)$/i.test(part);
/** What a link never copies and doesn't name either: hidden files, dependencies and names like secrets. */
export const fileLinkLeftOut = (path: string): boolean => path.split("/").some(part => part.startsWith(".") || kept(part));
/** The CLI copy's path rules: relative, no hidden or dependency folders, no credential-like names. */
export const FileLinkPathSchema = z.string().min(1).max(512).refine(value => value.split("/").every(part =>
  /^[a-zA-Z0-9_][a-zA-Z0-9 _.-]{0,119}$/.test(part) && !/[ .]$/.test(part) && !kept(part)), "Invalid file path");
/** file-link-v2: the same with every visible name, such as `[id].tsx`. */
export const FileLinkNameSchema = z.string().min(1).max(512).refine(value => value.split("/").every(part =>
  part !== "" && !part.startsWith(".") && !/[ .]$/.test(part) && !/[\u0000-\u001f\u007f-\u009f\\]|\p{Cs}/u.test(part) && !kept(part) &&
  encoder.encode(part).length <= 255), "Invalid file path");
export const FileLinkPathListSchema = z.array(FileLinkPathSchema).min(1).max(FILE_LINK_LIMITS.paths)
  .refine(paths => new Set(paths).size === paths.length, "Duplicate file path");

const names = (max: number) => z.array(FileLinkNameSchema).min(1).max(max).refine(paths => new Set(paths).size === paths.length, "Duplicate file path");
export const FileLinkNameListSchema = names(FILE_LINK_LIMITS.files);
export const FileLinkFolderListSchema = names(FILE_LINK_LIMITS.folders);

export function compareFileLinkPaths(a: string, b: string): number {
  const left = encoder.encode(a), right = encoder.encode(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return left.length - right.length;
}
/** The paths in the order a grant's digest covers: sorted by their UTF-8 bytes. */
export const fileLinkPathOrder = (paths: readonly string[]): string[] => [...paths].sort(compareFileLinkPaths);
/** What a link grant's `paths` claim is the SHA-256 (hex) of: the ordered paths as JSON. */
export const fileLinkPathsDigestInput = (paths: readonly string[]): string => JSON.stringify(fileLinkPathOrder(paths));
/** The same for a grant that lets the source list folders; never equal to one for files. */
export const fileLinkFoldersDigestInput = (folders: readonly string[]): string => JSON.stringify({ folders: fileLinkPathOrder(folders) });

/** One repository of a workspace of several: its position, GitHub repository id and folder (as sync-repositories-v1). */
export const FileLinkRepositorySchema = z.strictObject({
  position: z.number().int().min(0).max(9),
  repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/),
  folder: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).refine(value => ![".", "..", ".git"].includes(value)),
});
export type FileLinkRepository = z.infer<typeof FileLinkRepositorySchema>;

export const FileLinkRoleSchema = z.enum(["source", "destination"]);
export type FileLinkRole = z.infer<typeof FileLinkRoleSchema>;

/** Control plane to worker, on a connection opened with a control grant. A worker without file-link-v1 has no such
 * frame and closes the connection. `paths` are the link's paths in fileLinkPathOrder; the grant names their digest. */
const open = { t: z.literal("link-open"), clientId: z.uuid(), grant: z.string().regex(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/).max(4096) };
export const FileLinkOpenFrameSchema = z.union([
  z.strictObject({ ...open, paths: FileLinkPathListSchema }),
  /** To a worker with file-link-v2: the files, or the folders whose files the source lists. */
  z.strictObject({ ...open, v: z.literal(2), paths: FileLinkNameListSchema }),
  z.strictObject({ ...open, v: z.literal(2), folders: FileLinkFolderListSchema }),
]);
export type FileLinkOpenFrame = z.infer<typeof FileLinkOpenFrameSchema>;

/** Either role reads the link's own paths with one consistent read: digests only, or with content. */
export const FILE_LINK_READ_OP = "sync.readPaths";
/** Only the destination writes, guarded by the digest of the text it read (or its absence). */
export const FILE_LINK_WRITE_OP = "file.write";
/** file-link-v2, source only: the files of one of its grant's folders. */
export const FILE_LINK_LIST_OP = "sync.listFolder";
export const FileLinkListParamsSchema = z.strictObject({ folder: FileLinkNameSchema });
/** A path as it can be shown: control characters are escaped, so it names no file. */
const shown = z.string().min(1).max(512).refine(value => !/[\u0000-\u001f\u007f-\u009f]/.test(value));
/** What Git tracks in the folder and what it neither tracks nor ignores, as paths of the checkout. A repository inside it
 * is one entry and is not entered. fileLinkLeftOut's names aren't counted. `refused`: other names a link can't carry.
 * `too-many`: more than FILE_LINK_LIMITS.files. `link`: a symbolic link. */
export const FileLinkListResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("ready"), files: z.array(FileLinkNameSchema).max(FILE_LINK_LIMITS.files), refused: z.array(shown).max(FILE_LINK_LIMITS.files) }),
  z.strictObject({ state: z.literal("too-many") }),
  z.strictObject({ state: z.literal("missing") }),
  z.strictObject({ state: z.literal("unsupported"), link: z.literal(true).optional() }),
  z.strictObject({ state: z.literal("git-busy") }),
]);
export type FileLinkListResult = z.infer<typeof FileLinkListResultSchema>;

/** `maxBytes` bounds the content one reply carries. `contents: false` reads sizes and digests only and defers nothing. */
export const FileLinkReadParamsSchema = z.union([
  z.strictObject({ paths: FileLinkNameListSchema, maxBytes: z.number().int().min(1).max(FILE_LINK_LIMITS.readBytes) }),
  z.strictObject({ paths: FileLinkNameListSchema, contents: z.literal(false) }),
  /** file-link-v2, source only: digests of the texts its branch began with, where All Changes starts. */
  z.strictObject({ paths: FileLinkNameListSchema, start: z.literal(true) }),
]);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** One requested path, in request order. A text's `content` is present exactly when the read asked for content.
 * `unsupported`: a link, folder, special file or hard-linked file (see above), never opened. `deferred`: it did not
 * fit this reply's maxBytes, or would have taken the serialized reply past the bridge's frame limit; ask again. The
 * first requested file is never deferred (one file of at most fileBytes fits a frame however its text escapes). */
export const FileLinkReadEntrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ path: FileLinkNameSchema, kind: z.literal("text"), bytes: bytes.max(FILE_LINK_LIMITS.fileBytes), sha256: digest,
    content: z.string().optional() }),
  z.strictObject({ path: FileLinkNameSchema, kind: z.literal("missing") }),
  z.strictObject({ path: FileLinkNameSchema, kind: z.literal("unsupported"),
    /** To a client opened with `v: 2` only: it, or a folder of it, is a symbolic link. */
    link: z.literal(true).optional() }),
  z.strictObject({ path: FileLinkNameSchema, kind: z.literal("binary"), bytes }),
  z.strictObject({ path: FileLinkNameSchema, kind: z.literal("too-large"), bytes }),
  z.strictObject({ path: FileLinkNameSchema, kind: z.literal("deferred") }),
  /** To a client opened with `v: 2` only: it changed while it was read. */
  z.strictObject({ path: FileLinkNameSchema, kind: z.literal("changing") }),
]);
export type FileLinkReadEntry = z.infer<typeof FileLinkReadEntrySchema>;
/** `git-busy`: the checkout has a merge, rebase, cherry-pick or revert in progress, or a requested path is unmerged.
 * `changing`: a file changed while it was read, so the reply would not be one consistent read. */
export const FileLinkReadResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("ready"), files: z.array(FileLinkReadEntrySchema).min(1).max(FILE_LINK_LIMITS.files) }),
  z.strictObject({ state: z.literal("git-busy") }),
  z.strictObject({ state: z.literal("changing") }),
]);
export type FileLinkReadResult = z.infer<typeof FileLinkReadResultSchema>;

/** Replaces the text whose SHA-256 the destination read, or creates a file that was missing (and its missing
 * folders); nothing else. Neither the target nor any of its folders may be a link. */
export const FileLinkWriteParamsSchema = z.union([
  z.strictObject({ path: FileLinkNameSchema, mirrorText: z.string(), expectedSha256: digest }),
  z.strictObject({ path: FileLinkNameSchema, mirrorText: z.string(), expectedMissing: z.literal(true) }),
]);
export type FileLinkWriteParams = z.infer<typeof FileLinkWriteParamsSchema>;
/** `changed`: the destination is no longer what the pass read, so nothing was written. `unsupported`: the target or
 * one of its folders is a link, special file or hard-linked file (or a folder stands at the target), so nothing was
 * written. */
export const FileLinkWriteResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("success"), path: FileLinkNameSchema, bytes }),
  z.strictObject({ kind: z.literal("changed"), path: FileLinkNameSchema }),
  z.strictObject({ kind: z.literal("too-large"), path: FileLinkNameSchema, bytes }),
  z.strictObject({ kind: z.literal("unsupported"), path: FileLinkNameSchema }),
  z.strictObject({ kind: z.literal("git-busy") }),
]);
export type FileLinkWriteResult = z.infer<typeof FileLinkWriteResultSchema>;
/** A worker's WORKSPACE_ERROR code for any operation or path outside the link client's role. */
export const FILE_LINK_REFUSED = "FILE_LINK_REFUSED";

/** The API (desktop sessions, the link's creator only). */
export const FileLinkStateSchema = z.enum(["active", "paused", "stopped"]);
/** Why a stopped link stopped. Only access_changed and repository_changed still stop one. The person fixes the cause and
 * resumes. */
export const FileLinkStopCodeSchema = z.enum(["conflict", "missing_file", "not_text", "too_large", "unsupported_file",
  "access_changed", "repository_changed", "worker_error"]);
export type FileLinkStopCode = z.infer<typeof FileLinkStopCodeSchema>;
/** Why an active link is not copying right now; it resumes on its own. */
export const FileLinkWaitingSchema = z.enum(["waiting_source", "waiting_destination", "worker_unsupported", "git_busy"]);
export type FileLinkWaiting = z.infer<typeof FileLinkWaitingSchema>;
export const FileLinkEndSchema = z.strictObject({ workspaceId: z.uuid(), repository: FileLinkRepositorySchema.optional() });
const requested = names(FILE_LINK_LIMITS.paths).optional();
export const FileLinkCreateRequestSchema = z.strictObject({ source: FileLinkEndSchema, destination: FileLinkEndSchema,
  paths: requested, folders: requested }).refine(value => value.paths || value.folders, "Nothing to copy");
export const FileLinkPathsRequestSchema = z.strictObject({ add: requested, remove: requested, addFolders: requested, removeFolders: requested })
  .refine(value => value.add || value.remove || value.addFolders || value.removeFolders, "Nothing to change");
const end = z.strictObject({ workspaceId: z.uuid(), repository: FileLinkRepositorySchema.nullable() });
export const FileLinkViewSchema = z.strictObject({
  id: z.uuid(),
  state: FileLinkStateSchema,
  waiting: FileLinkWaitingSchema.nullable(),
  stop: z.strictObject({ code: FileLinkStopCodeSchema, path: FileLinkPathSchema.nullable() }).nullable(),
  source: end,
  destination: end,
  /** `confirmed`: the destination held the source's text at the last pass that read it. `sending`: a write's reply
   * was lost; the next pass confirms it. */
  paths: z.array(z.strictObject({ path: FileLinkPathSchema, status: z.enum(["pending", "sending", "confirmed"]) })).max(FILE_LINK_LIMITS.paths),
  lastPassAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type FileLinkView = z.infer<typeof FileLinkViewSchema>;
export const FileLinkListSchema = z.strictObject({ links: z.array(FileLinkViewSchema).max(50) });

/** Why a file or a folder isn't copied. The link goes on with the others and looks again at each pass. */
export const FileLinkSkipSchema = z.enum(["missing", "not_text", "too_large", "symbolic_link", "unsupported_file", "conflict", "name", "too_many_files"]);
export type FileLinkSkip = z.infer<typeof FileLinkSkipSchema>;
/** `worker_error`: a workspace kept refusing; asked again every few minutes. */
export const FileLinkStatusWaitingSchema = z.enum([...FileLinkWaitingSchema.options, "worker_error"]);
export type FileLinkStatusWaiting = z.infer<typeof FileLinkStatusWaitingSchema>;
const count = z.number().int().min(0).max(FILE_LINK_LIMITS.files);
/** A link for a client with FILE_LINK_STATUS_FEATURE. */
export const FileLinkStatusSchema = z.strictObject({
  id: z.uuid(),
  state: FileLinkStateSchema,
  waiting: FileLinkStatusWaitingSchema.nullable(),
  /** Which workspace it waits for, where one is known. */
  waitingEnd: FileLinkRoleSchema.nullable(),
  /** `end`: which workspace it stopped for; null for a link stopped before that was kept. */
  stop: z.strictObject({ code: FileLinkStopCodeSchema, path: FileLinkNameSchema.nullable(), end: FileLinkRoleSchema.nullable() }).nullable(),
  source: end,
  destination: end,
  /** Linked by their own name. */
  files: z.array(z.strictObject({ path: FileLinkNameSchema, status: z.enum(["pending", "sending", "confirmed", "skipped"]), reason: FileLinkSkipSchema.nullable() })).max(FILE_LINK_LIMITS.files),
  /** `files`: how many of its files the link copies; `pending`: how many of them are still to be confirmed. */
  folders: z.array(z.strictObject({ path: FileLinkNameSchema, files: count, pending: count, reason: FileLinkSkipSchema.nullable() })).max(FILE_LINK_LIMITS.folders),
  /** The files of folders that aren't copied, without fileLinkLeftOut's. */
  skipped: z.array(z.strictObject({ path: shown, reason: FileLinkSkipSchema })).max(FILE_LINK_LIMITS.files),
  lastPassAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type FileLinkStatus = z.infer<typeof FileLinkStatusSchema>;
export const FileLinkStatusListSchema = z.strictObject({ links: z.array(FileLinkStatusSchema).max(50) });
