import { z } from "zod";

/** This mirror is one-way: the cloud checkout is authoritative. */
export const SYNC_FEATURE = "sync-v1";
export const SYNC_CAPABILITY = "workspace-sync-v1";
/** Without this ENGINE_READY capability, the Mac reads files individually. */
export const SYNC_BATCH_CAPABILITY = "sync-batch-v1";
/** Only advertising workers accept multiple known commits in bootstrap. */
export const SYNC_HAVE_V2_CAPABILITY = "sync-have-v2";
export const SYNC_LIMITS = {
  fileBytes: 100 * 1024 * 1024,
  totalBytes: 5 * 1024 * 1024 * 1024,
  totalFiles: 200_000,
  /** `.context/`'s own budget, in walk order, so a huge one cannot stop the rest of the sync. */
  contextFiles: 20_000,
  contextBytes: 1024 * 1024 * 1024,
  chunkBytes: 4 * 1024 * 1024,
  pageEntries: 2_000,
  retainedDeltas: 2_000,
  pathChars: 4_096,
  /** A sync socket is re-authorized at least this often, or the worker closes it. */
  renewMs: 10 * 60_000,
  bundleLifetimeMs: 10 * 60_000,
  /** Files up to this size can be fetched in a batch. */
  batchFileBytes: 1024 * 1024,
  // The raw-byte cap leaves room for base64 encoding within the bridge frame limit.
  batchBytes: 4 * 1024 * 1024,
  batchFiles: 512,
  inFlight: 6,
  /** Keep encoded replies below the older worker's send-buffer limit on slow links. */
  macRequestBytes: 1024 * 1024,
  macInFlightBytes: 2 * 1024 * 1024,
} as const;

/** The Mac's direct socket through Boat's protected route (not the control-plane relay). */
export const SYNC_BRIDGE_PATH = "/v2/worker/sync";
export const SYNC_BRIDGE_PROTOCOL = "zeros.worker.sync.v1";
/** The worker answers a passive sync client only these. */
export const SYNC_PASSIVE_OPS = ["sync.snapshot", "sync.read", "sync.readBatch", "sync.bootstrap", "sync.bundleRead"] as const;
/** Byte transfers are admitted during a shared sync read. */
export const SYNC_TRANSFER_OPS: ReadonlySet<string> = new Set(["sync.read", "sync.readBatch", "sync.bundleRead"]);

/** The sync grant route returns port auth and a single-use Ed25519 grant valid for at most 60 seconds. */
export const SyncGrantReplySchema = z.object({
  url: z.string().url().refine(value => { try { const url = new URL(value); return url.protocol === "https:" && url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password; } catch { return false; } }, "Invalid route"),
  portAuth: z.string().regex(/^[A-Za-z0-9._~+/=-]{16,8192}$/),
  grant: z.string().regex(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/).max(4096),
  expiresAt: z.string().datetime(),
}).strict();
export type SyncGrantReply = z.infer<typeof SyncGrantReplySchema>;
/** direct-grant-life-v1: a terminal or read grant that keeps its socket DIRECT_GRANT_LIFE.lifeSeconds, not the
 * kind's fixed renewMs. Negotiated both ways, and minted only while the control plane's configuration allows it:
 * - The worker advertises the feature on hello; the control plane mints a `life` claim only for a boot that did.
 * - The Mac asks with DIRECT_GRANT_LIFE_HEADER on each terminal or read grant request; only then does the reply carry
 *   `deadlineAt` (DirectGrantLifeReplySchema). An older Mac sends no header, so it gets today's grant and reply.
 * - The worker closes the socket at the newest grant's signing (or its own acceptance, if its clock is earlier) plus
 *   `life`, less 30 s of skew, and still checks that deadline on every frame. `deadlineAt` is that instant by the
 *   control plane's clock: the Mac renews in-band once less than renewUnderMs remains, and only while it uses the
 *   socket. */
export const DIRECT_GRANT_LIFE_FEATURE = "direct-grant-life-v1";
export const DIRECT_GRANT_LIFE_HEADER = "x-zeros-grant-life";
export const DIRECT_GRANT_LIFE_HEADER_VALUE = "v1";
export const DIRECT_GRANT_LIFE = { lifeSeconds: 300, renewUnderMs: 60_000, skewSeconds: 30 } as const;
/** A terminal or read grant reply to a request that sent DIRECT_GRANT_LIFE_HEADER. */
export const DirectGrantLifeReplySchema = SyncGrantReplySchema.extend({
  /** When the worker closes the socket unless it is renewed first; absent when the grant has no `life` claim. */
  deadlineAt: z.string().datetime().optional(),
}).strict();
export type DirectGrantLifeReply = z.infer<typeof DirectGrantLifeReplySchema>;
/** The only frame on the sync socket that is not a bridge message: a fresh grant for the same user and device. */
export const SyncRenewFrameSchema = z.object({ t: z.literal("renew"), grant: SyncGrantReplySchema.shape.grant }).strict();

/**
 * sync-repositories-v1: a workspace of several repositories mirrors each repository into its own subfolder, named by
 * the repository's folder in the workspace. A client that does not ask gets today's 409 `sync_unsupported` unchanged.
 * - A repository is its position, its GitHub repository id and its folder together. A client asks for one grant per
 *   repository with that identity (SyncGrantRequestSchema); the control plane refuses one that no longer matches
 *   (409 `sync_repository_changed`) and signs it into the grant's `repo` claim, which the worker checks against its own
 *   repository at that position on every socket and renewal. A changed identity is a removed repository plus a new
 *   one: a client stops the old subfolder and never syncs another repository into it.
 * - The control plane mints these grants only with CLOUD_V2_SYNC_REPOSITORIES_ENABLED on, for a boot that advertised
 *   the feature; an older worker rejects a grant with an unknown claim, so it never serves its first repository instead.
 * - SYNC_LIMITS.totalBytes and totalFiles bound the whole mirror, not each repository: the worker admits repositories
 *   in position order, and the first one that would cross a total stops with too_many_bytes or too_many_files while
 *   those before it keep syncing. fileBytes and the `.context/` budget stay per repository.
 */
export const SYNC_REPOSITORIES_FEATURE = "sync-repositories-v1";
/** The close code of a sync socket whose repository is not (or no longer) the worker's at that position under that
 * folder, or whose grant names none on a workspace of several repositories. A client stops that subfolder only. */
export const SYNC_REPOSITORY_CLOSE_CODE = 4009;
/** A repository folder as the control plane names it (cloud_v2_workspace_repositories.folder). */
const repositoryFolder = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/).refine(value => ![".", "..", ".git"].includes(value));
export const SyncRepositorySchema = z.object({
  position: z.number().int().min(0).max(9),
  repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/),
  folder: repositoryFolder,
}).strict();
export type SyncRepository = z.infer<typeof SyncRepositorySchema>;
/** GET /v1/cloud-v2/workspaces/:id/sync/repositories, for a workspace of several repositories only (else 409
 * `sync_repositories_single`). A repository whose id or folder is not known yet is listed with null: it is not mirrored. */
export const SyncRepositoryListSchema = z.object({
  repositories: z.array(z.object({
    position: SyncRepositorySchema.shape.position,
    repository: z.string().min(3).max(201).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    repositoryId: SyncRepositorySchema.shape.repositoryId.nullable(),
    folder: repositoryFolder.nullable(),
  })).min(1).max(10),
});
export type SyncRepositoryList = z.infer<typeof SyncRepositoryListSchema>;
/** The sync grant request body: empty, or one repository's identity (sync-repositories-v1). */
export const SyncGrantRequestSchema = z.object({ repository: SyncRepositorySchema.optional() }).strict();
/** The reply to a grant request that named a repository: today's reply plus that identity. */
export const SyncRepositoryGrantReplySchema = SyncGrantReplySchema.extend({ repository: SyncRepositorySchema }).strict();

/** Why a client does not mirror a listed repository; the others keep syncing. */
export const SYNC_REPOSITORY_REFUSALS = ["no_folder", "reserved_name", "unportable_name", "duplicate_name"] as const;
export type SyncRepositoryRefusal = typeof SYNC_REPOSITORY_REFUSALS[number];
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
/**
 * Whether a client may mirror a repository into `folder` beside the folders it already admitted (earlier positions).
 * Refused: no folder or id yet (`no_folder`); any spelling of `.git` or a name beginning `.zeros` (`reserved_name`);
 * anything outside the control plane's folder names, a Windows device name with or without an extension, or a
 * trailing dot or space (`unportable_name`); and a name a case-insensitive, normalizing volume already holds
 * (`duplicate_name`).
 */
export function syncRepositoryRefusal(entry: { repositoryId: string | null; folder: string | null },
  admitted: readonly string[]): SyncRepositoryRefusal | undefined {
  const { folder } = entry;
  if (folder === null || entry.repositoryId === null) return "no_folder";
  if (isGitName(folder) || volumeName(folder).startsWith(".zeros")) return "reserved_name";
  if (!repositoryFolder.safeParse(folder).success || WINDOWS_DEVICE.test(folder) || /[. ]$/.test(folder)) return "unportable_name";
  return admitted.some(other => volumeName(other) === volumeName(folder)) ? "duplicate_name" : undefined;
}

/** Code points HFS+ ignores in names, which Git itself strips before comparing with `.git` (is_hfs_dotgit). */
const HFS_IGNORABLE = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;
/** A name as a case-insensitive, normalizing volume (APFS, HFS+, NTFS) sees it: NFC, ignorables stripped,
 * lowercased, NTFS's trailing dots and spaces dropped. */
const volumeName = (part: string) => trimTrailingDotsAndSpaces(part.normalize("NFC").replace(HFS_IGNORABLE, "").toLowerCase());
/** Linear in the name's length, whatever it holds (a `/[. ]+$/` replace backtracks quadratically on long runs of spaces). */
function trimTrailingDotsAndSpaces(name: string): string {
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end--;
  return name.slice(0, end);
}
/** `.git` in any spelling such a volume or Git treats as the same, including NTFS's short name `git~1`. */
const isGitName = (part: string) => { const name = volumeName(part); return name === ".git" || name === "git~1"; };
const isSyncMetaName = (part: string) => volumeName(part) === ".zeros-sync";

/** A checkout-relative POSIX path: never absolute, `..`, empty segments, NUL,
 * any spelling of `.git` in any component, or the Mac's own `.zeros-sync` as
 * the first. Both sides enforce it (an APFS Mac would open `.GIT` as `.git`). */
export function isSyncPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > SYNC_LIMITS.pathChars || value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/")) return false;
  const parts = value.split("/");
  return parts.every(part => part !== "" && part !== "." && part !== ".." && !isGitName(part)) && !isSyncMetaName(parts[0]!);
}
/** A symlink is mirrored only when its target is relative and, judged
 * lexically from the link's own directory, stays inside the root (never the
 * root itself, never `.git`). The worker and the Mac apply the same rule. */
export function isSyncLinkTarget(linkPath: string, target: string): boolean {
  if (!target || target.length > SYNC_LIMITS.pathChars || target.startsWith("/") || target.includes("\0") || target.includes("\\")) return false;
  const stack: string[] = linkPath.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!stack.length) return false; stack.pop(); continue; }
    stack.push(part);
  }
  return stack.length > 0 && !stack.some(isGitName) && !isSyncMetaName(stack[0]!);
}
const path = z.string().refine(isSyncPath, "Invalid sync path");
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const gitSha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
/** Keep the branch relative to refs/heads. */
const branch = z.string().min(1).max(255).regex(/^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[^\s~^:?*[\\\x00-\x1f\x7f]+$/).refine(value => !value.endsWith(".lock") && !value.endsWith("/") && !value.endsWith(".") && !value.startsWith("/"));

export const SyncEntrySchema = z.object({
  path,
  size: z.number().int().min(0).max(SYNC_LIMITS.fileBytes),
  mode: z.number().int().min(0).max(0o777),
  mtimeMs: z.number().nonnegative(),
  /** Of the bytes, or of the link target for a symlink. */
  sha256,
  /** A relative link target that resolves inside the checkout. */
  symlink: z.string().min(1).max(SYNC_LIMITS.pathChars).optional(),
}).strict();
export type SyncEntry = z.infer<typeof SyncEntrySchema>;

export const SYNC_RESYNC_REASONS = ["unknown_epoch", "retention_gap", "page_expired"] as const;
/** context_limit: reported once, as path `.context`, when its budget was spent. */
export const SYNC_SKIP_REASONS = ["too_large", "symlink_outside", "unsupported", "context_limit"] as const;
export const SYNC_STOP_REASONS = ["too_many_files", "too_many_bytes"] as const;

export const SyncSnapshotRequestSchema = z.object({
  epoch: z.string().uuid().optional(),
  seq: z.number().int().nonnegative().optional(),
  /** The next page of a frozen full inventory. */
  page: z.string().min(1).max(256).optional(),
}).strict();
export type SyncSnapshotRequest = z.infer<typeof SyncSnapshotRequestSchema>;

export const SyncSnapshotReplySchema = z.object({
  epoch: z.string().uuid(),
  seq: z.number().int().nonnegative(),
  /** A full inventory page (replaces the Mac's view once its last page lands). */
  full: z.array(SyncEntrySchema).max(SYNC_LIMITS.pageEntries).optional(),
  changes: z.array(SyncEntrySchema).max(SYNC_LIMITS.pageEntries).optional(),
  deletes: z.array(path).max(SYNC_LIMITS.pageEntries).optional(),
  resyncReason: z.enum(SYNC_RESYNC_REASONS).optional(),
  nextPage: z.string().min(1).max(256).optional(),
  skipped: z.array(z.object({ path, reason: z.enum(SYNC_SKIP_REASONS) }).strict()).max(SYNC_LIMITS.pageEntries).optional(),
  stopped: z.enum(SYNC_STOP_REASONS).optional(),
  /** The checkout's branch and HEAD; a change makes the Mac fetch a new bundle. Absent when detached. */
  head: z.object({ branch, sha: gitSha }).strict().optional(),
}).strict().refine(value => !(value.full && (value.changes || value.deletes)), "A reply is either a full page or changes")
  .refine(value => !value.nextPage || value.full, "Only a full inventory pages");
export type SyncSnapshotReply = z.infer<typeof SyncSnapshotReplySchema>;

/** File bytes for sync, bound to the content the inventory named. */
export const SyncReadRequestSchema = z.object({
  path, sha256,
  offset: z.number().int().min(0).max(SYNC_LIMITS.fileBytes),
  length: z.number().int().min(1).max(SYNC_LIMITS.chunkBytes),
}).strict();
export type SyncReadRequest = z.infer<typeof SyncReadRequestSchema>;
export const SyncReadReplySchema = z.object({ bytes: z.number().int().min(0).max(SYNC_LIMITS.chunkBytes), base64: z.string() }).strict();

/** Several whole small files in one round trip (sync-batch-v1), each bound to the inventory's sha256. */
export const SyncReadBatchRequestSchema = z.object({
  files: z.array(z.object({ path, sha256 }).strict()).min(1).max(SYNC_LIMITS.batchFiles),
}).strict();
export type SyncReadBatchRequest = z.infer<typeof SyncReadBatchRequestSchema>;
/** Answers a prefix of the request, in order, within batchBytes; the Mac asks again for the rest.
 * A file that no longer matches its sha256 (or is not a small regular file) says `changed`. */
export const SyncReadBatchReplySchema = z.object({
  entries: z.array(z.union([
    z.object({ path, bytes: z.number().int().min(0).max(SYNC_LIMITS.batchFileBytes), base64: z.string() }).strict(),
    z.object({ path, changed: z.literal(true) }).strict(),
  ])).max(SYNC_LIMITS.batchFiles),
}).strict();
export type SyncReadBatchReply = z.infer<typeof SyncReadBatchReplySchema>;

const HOST = "[A-Za-z0-9][A-Za-z0-9.-]*", PORT = "(?::[0-9]{1,5})?", REPO_PATH = "[A-Za-z0-9._~][A-Za-z0-9._~/-]*";
const SAFE_REMOTE = [
  new RegExp(`^https://${HOST}${PORT}/${REPO_PATH}$`),
  new RegExp(`^ssh://(?:git@)?${HOST}${PORT}/${REPO_PATH}$`),
  new RegExp(`^git@${HOST}:${REPO_PATH}$`),
];
/** A remote the Mac may write as origin: credential-free https, ssh (optionally as git@), or scp-like git@host:path.
 * Never another transport (ext::, file:, fd::, http), userinfo, query, whitespace or a leading dash. */
export function isSafeRemoteUrl(value: unknown): value is string {
  return typeof value === "string" && value.length <= 2048 && SAFE_REMOTE.some(pattern => pattern.test(value));
}

/** A Retry-After value, in seconds or as an HTTP date, as a wait in ms between 1 second and 5 minutes. Absent or
 * unreadable gives undefined, and the caller keeps its own backoff. Shared by the sync socket and the CLI's requests. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  // An HTTP date names its day and month; a bare or signed number that is not whole seconds is unreadable.
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : /^[a-z]{3}, /i.test(raw) ? Date.parse(raw) - now : NaN;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 1_000), 300_000) : undefined;
}

/** Only known ancestors can make an incremental bundle; older workers accept one known commit. */
export const SyncBootstrapRequestSchema = z.object({
  have: z.union([gitSha, z.array(gitSha).min(1).max(64).refine(values => new Set(values).size === values.length, "Each commit once")]).optional(),
}).strict();
export const SyncBootstrapReplySchema = z.object({
  branch, head: gitSha,
  /** The origin URL without credentials; anything unsafe reads as null (origin left unset). */
  remoteUrl: z.string().max(2048).nullable().transform(value => isSafeRemoteUrl(value) ? value : null).catch(null),
  /** Absent when `have` is already HEAD. */
  bundle: z.object({ id: z.string().uuid(), size: z.number().int().positive().max(SYNC_LIMITS.totalBytes), sha256, full: z.boolean() }).strict().optional(),
  stopped: z.enum(SYNC_STOP_REASONS).optional(),
}).strict();
export type SyncBootstrapReply = z.infer<typeof SyncBootstrapReplySchema>;
export const SyncBundleReadRequestSchema = z.object({
  id: z.string().uuid(), offset: z.number().int().min(0).max(SYNC_LIMITS.totalBytes), length: z.number().int().min(1).max(SYNC_LIMITS.chunkBytes),
}).strict();

/** Device connections require the signed-in account, this device's registration headers and X-Zeros-Sync-Wanted: 1. Accept additive reply fields. */
export const DeviceSyncConnectionSchema = z.object({
  workspaceId: z.string().uuid(),
  repository: z.string().min(3).max(201).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  number: z.number().int().positive().nullable(),
  name: z.string().min(1).max(120),
  syncWanted: z.boolean(),
  syncing: z.boolean().optional(),
}).passthrough();
export const DeviceSyncConnectionsReplySchema = z.object({
  connections: z.array(DeviceSyncConnectionSchema).max(200),
  nextCursor: z.string().uuid().nullable(),
}).passthrough();

/** The worker's live hint to passive clients after a debounced batch. */
export const SYNC_HINT_KIND = "workspaceSync";
