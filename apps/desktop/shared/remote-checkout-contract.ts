import { z } from "zod";
import { REMOTE_GIT_CHANGE_PARAMS, RemoteCheckoutPathSchema, RemoteGitInProgressParamsSchema, RemoteRefListParamsSchema, RemoteRefTargetsSchema } from "@zeros/protocol/remote-operation-catalog";
import { RemoteGithubBranchSchema, RemoteGithubProjectSchema, RemoteSignedIntentSchema } from "@zeros/protocol/remote-github";

export const MAX_TEXT_BYTES = 96 * 1024;
// Older controllers reject binary replies above 512 KiB. Larger reads require an explicit limit.
export const DEFAULT_BINARY_READ_BYTES = 512 * 1024;
export const MAX_TRANSFER_BYTES = 2 * 1024 * 1024;
/** The largest file a resumable transfer moves, in chunks of at most MAX_TRANSFER_BYTES each. */
export const MAX_RESUMABLE_BYTES = 100 * 1024 * 1024;
/** What one device can have half sent to a computer at a time. */
export const UPLOADS_PER_DEVICE = 4;
const encoding = z.literal("base64");
// Reject ambiguous encodings, including nonzero unused bits, before claiming a receipt.
export const base64 = z.string().refine(value => {
  if (value.length % 4 || value.length > Math.ceil(MAX_TRANSFER_BYTES / 3) * 4) return false;
  const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (value.length * 3 / 4 - pad > MAX_TRANSFER_BYTES || /[^a-zA-Z0-9+/]/.test(value.slice(0, value.length - pad))) return false;
  if (pad === 2) return /[AQgw]==$/.test(value);
  return pad === 0 || /[AEIMQUYcgkosw048]=$/.test(value);
});
/** Decoded length of canonical base64. */
export const base64Bytes = (value: string) => value.length / 4 * 3 - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
export const MAX_ENTRIES = 200;
const empty = z.strictObject({});
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const utf8 = z.string().max(MAX_TEXT_BYTES).refine(value =>
  !value.includes("\0") && new TextEncoder().encode(value).byteLength <= MAX_TEXT_BYTES && !/[\uD800-\uDFFF]/u.test(value));

export const checkoutPath = RemoteCheckoutPathSchema;
const paths = z.array(checkoutPath).min(1).max(50).refine(list =>
  new Set(list).size === list.length && list.join("").length <= 8192);
const indexPaths = z.strictObject({ paths });
const page = z.strictObject({ offset: z.int().min(0).max(1_000_000).optional(), limit: z.int().min(1).max(MAX_ENTRIES).optional() });
const ref = z.string().min(1).max(2048);
const names = z.strictObject({ names: z.array(ref).max(MAX_ENTRIES), truncated: z.boolean() });
const refList = names.extend({ targets: RemoteRefTargetsSchema.optional() })
  .refine(list => !list.targets || list.targets.length === list.names.length);

export function answersRefList(params: unknown, result: unknown) {
  return !!(params as { includeTargets?: boolean } | undefined)?.includeTargets === Object.hasOwn(result as object, "targets");
}

const file = z.strictObject({ path: checkoutPath, digest });

const revisionFile = z.strictObject({ sha: oid, path: checkoutPath });
/** One side of a conflicted file in the index: 1 the common ancestor, 2 this branch, 3 the incoming commit. */
const stageFile = z.strictObject({ stage: z.union([z.literal(1), z.literal(2), z.literal(3)]), path: checkoutPath });
const newRef = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/).refine(value =>
  value !== "HEAD" && !value.includes("..") && value.split("/").every(part =>
    part && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock")));
const createRef = z.strictObject({ name: newRef, expectedHead: oid });
const createdRef = z.strictObject({ name: newRef, sha: oid });
const count = z.int().nonnegative();
const positive = z.int().min(1).max(1000000);

export const checkoutReads = {
  "git.changeCounts": empty,
  "git.changeLineCounts": empty,
  "git.show": z.union([revisionFile, stageFile]),
  "git.blame": revisionFile.extend({ start: positive.optional(), limit: z.int().min(1).max(MAX_ENTRIES).optional() }),
  "git.remoteBranches": empty,
  /** The branch this workspace merges into, by its name on the remote. With `published`, also its own branch's name on GitHub,
   * which a fetch, a push and a merge then take as `branch`. With `tracking`, how far the two are apart. */
  "git.target": z.strictObject({ published: z.literal(true).optional(), tracking: z.literal(true).optional() }),
  "git.listAllBranches": empty,
  "checkout.list": page,
  // With an offset, a binary read returns one chunk of a file up to MAX_RESUMABLE_BYTES and the whole file's digest.
  "checkout.read": z.strictObject({
    path: checkoutPath, encoding: encoding.optional(), maxBytes: z.int().positive().max(MAX_TRANSFER_BYTES).optional(),
    offset: z.int().min(0).max(MAX_RESUMABLE_BYTES).optional(),
  }).refine(params => (params.maxBytes === undefined && params.offset === undefined) || params.encoding === "base64"),
  "git.status": page.extend({
    includeFirstPush: z.literal(false).optional(), includeOperation: z.literal(true).optional(), includeUntracked: z.literal(true).optional(),
  }),
  "git.hasChanges": empty,
  "git.log": page,
  "git.stashList": page,
  "git.branches": RemoteRefListParamsSchema,
  "git.tagList": RemoteRefListParamsSchema,
};

export const checkoutSwitches = new Set(["git.checkoutBranch", "git.merge", "git.continue", "git.abort",
  "git.stashApply", "git.stashPop", "git.stashSave", "git.renameBranch", "git.reset", "git.cherryPick", "git.rebase", "git.revert"]);
const abortable = z.enum(["merge", "cherry-pick", "revert", "rebase"]);
const conflicts = { conflicts: z.array(checkoutPath).max(MAX_ENTRIES), truncated: z.boolean() };

const publishProject = RemoteGithubProjectSchema;
/** A fetch as a window asks for it. The host's own rule below wants the intent main signs for it. */
export const unsignedFetch = z.strictObject({ project: publishProject.optional(), branch: RemoteGithubBranchSchema.optional() });
const remoteBranch = { branch: RemoteGithubBranchSchema, project: publishProject };

export const checkoutFileChanges = {
  "git.discard": REMOTE_GIT_CHANGE_PARAMS["git.discard"],
  "git.restore": REMOTE_GIT_CHANGE_PARAMS["git.restore"],
  "git.clean": REMOTE_GIT_CHANGE_PARAMS["git.clean"],
  "git.discardHunk": REMOTE_GIT_CHANGE_PARAMS["git.discardHunk"],
  "git.stageHunk": REMOTE_GIT_CHANGE_PARAMS["git.stageHunk"],
  "git.unstageHunk": REMOTE_GIT_CHANGE_PARAMS["git.unstageHunk"],
  "git.reset": REMOTE_GIT_CHANGE_PARAMS["git.reset"],
};

export const checkoutRefChanges = {
  "git.deleteBranch": REMOTE_GIT_CHANGE_PARAMS["git.deleteBranch"],
  "git.renameBranch": REMOTE_GIT_CHANGE_PARAMS["git.renameBranch"],
  "git.tagDelete": REMOTE_GIT_CHANGE_PARAMS["git.tagDelete"],
  "git.stashSave": REMOTE_GIT_CHANGE_PARAMS["git.stashSave"],
  "git.stashApply": REMOTE_GIT_CHANGE_PARAMS["git.stashApply"],
  "git.stashPop": REMOTE_GIT_CHANGE_PARAMS["git.stashPop"],
  "git.stashDrop": REMOTE_GIT_CHANGE_PARAMS["git.stashDrop"],
};

export const checkoutWrites = {
  ...checkoutRefChanges,
  ...checkoutFileChanges,
  "git.cherryPick": REMOTE_GIT_CHANGE_PARAMS["git.cherryPick"],
  "git.revert": REMOTE_GIT_CHANGE_PARAMS["git.revert"],
  "git.rebase": REMOTE_GIT_CHANGE_PARAMS["git.rebase"],
  // `intent` is required on an enrolled host. Every other host refuses it, so it is sent only after an `access` frame that names a machine.
  "git.fetch": z.strictObject({ project: publishProject, branch: RemoteGithubBranchSchema, intent: RemoteSignedIntentSchema }).partial()
    .refine(params => (params.project === undefined) === (params.intent === undefined)),
  // `merge` also joins diverged histories, and may stop with conflicts to resolve, then continue or abort.
  // `includeUntracked` asks for the `untracked` reply, which older controllers cannot parse; without it they are told `dirty`.
  // Older hosts refuse the field as invalid params, so a controller sends it only to a host whose protocol version accepts it.
  "git.merge": z.strictObject({
    mode: z.enum(["ff-only", "merge"]), expectedHead: oid, expectedTarget: oid, branch: RemoteGithubBranchSchema.optional(), includeUntracked: z.literal(true).optional(),
  }),
  // Both name the in-progress operation and the index the controller reviewed, as `git.status` reported them.
  "git.continue": RemoteGitInProgressParamsSchema,
  "git.abort": RemoteGitInProgressParamsSchema,
  "git.push": z.strictObject({ expectedHead: oid, expectedRemote: oid.nullable(), project: publishProject, branch: RemoteGithubBranchSchema.optional(), intent: RemoteSignedIntentSchema.optional() }),
  "git.checkoutBranch": createRef.extend({ expectedTarget: oid }),
  "git.createBranch": createRef,
  // Only the workspace's own record: no branch, commit or pull request changes.
  "git.setTarget": z.strictObject({ base: newRef, expectedBase: ref }),
  "git.tagCreate": createRef,
  "checkout.create": z.union([
    z.strictObject({ path: checkoutPath, text: utf8 }), z.strictObject({ path: checkoutPath, encoding, base64 }),
  ]),
  "checkout.delete": z.strictObject({ path: checkoutPath, expectedDigest: digest }),
  "checkout.rename": z.strictObject({ path: checkoutPath, expectedDigest: digest, to: checkoutPath }),
  "checkout.write": z.union([
    z.strictObject({ path: checkoutPath, text: utf8, expectedDigest: digest }),
    z.strictObject({ path: checkoutPath, encoding, base64, expectedDigest: digest }),
  ]),
  // One chunk of a file of `size` bytes and `digest`. The host stages chunks privately and places the file only once
  // every byte arrived and matches: a new file, or with `expectedDigest` a replacement of that tracked file.
  // A chunk may repeat bytes already received but never leave a gap, so resending after a lost reply is safe.
  "checkout.upload": z.strictObject({
    uploadId: z.uuid().lowercase(), path: checkoutPath, size: z.int().min(1).max(MAX_RESUMABLE_BYTES), digest,
    expectedDigest: digest.optional(), offset: z.int().min(0).max(MAX_RESUMABLE_BYTES - 1), encoding, base64,
  }).refine(params => params.base64.length > 0 && params.offset + base64Bytes(params.base64) <= params.size),
  "git.stage": indexPaths,
  "git.unstage": indexPaths,
  "git.commit": z.strictObject({
    message: z.string().min(1).max(4096).refine(s => !!s.trim() && !s.includes("\0")),
    expectedIndexFingerprint: digest,
  }),
};

const status = z.strictObject({
  indexFingerprint: digest, truncated: z.boolean(),
  files: z.array(z.strictObject({ path: checkoutPath, index: z.string().length(1), worktree: z.string().length(1) })).max(MAX_ENTRIES),
  /** Only when asked for. `offset`, `limit` and `truncated` count these on from `files`, in one list. */
  untracked: z.array(checkoutPath).max(MAX_ENTRIES).optional(),
});

export const checkoutReadResults = {
  "git.changeCounts": z.strictObject({ all: count, uncommitted: count, staged: count, unstaged: count }),
  "git.changeLineCounts": z.strictObject({ additions: count, deletions: count }),
  "git.show": z.union([revisionFile.extend({ text: utf8, digest }), stageFile.extend({ text: utf8, digest })]),
  "git.blame": revisionFile.extend({
    lines: z.array(z.strictObject({ sha: oid, line: positive })).max(MAX_ENTRIES), truncated: z.boolean(),
  }),
  "git.remoteBranches": names,
  "git.target": z.strictObject({
    base: ref, published: RemoteGithubBranchSchema.optional(),
    // Only when asked for. Null: the branch isn't on GitHub, as far as Git there knows.
    tracking: z.strictObject({ ahead: count, behind: count }).nullable().optional(),
    /** Whether `git push` in a chat there reaches this repository on GitHub. */
    agentsPush: z.boolean().optional(),
  }),
  "git.listAllBranches": z.strictObject({ local: names, remote: names }),
  "checkout.list": z.strictObject({ paths: z.array(checkoutPath).max(MAX_ENTRIES), truncated: z.boolean() }),
  "checkout.read": z.union([
    file.extend({ text: utf8 }), file.extend({ encoding, base64 }),
    file.extend({ encoding, base64, offset: count, size: z.int().min(0).max(MAX_RESUMABLE_BYTES) }),
  ]),
  "git.status": z.union([status, status.extend({
    // Only when asked for. `target` is the commit being merged, picked or reverted, or the one a rebase stopped at.
    operation: z.strictObject({ kind: z.enum(["merge", "rebase", "cherry-pick", "revert"]), target: oid.nullable() }).nullable(),
  })]),
  "git.hasChanges": z.strictObject({ changed: z.boolean() }),
  "git.log": z.strictObject({
    commits: z.array(z.strictObject({ sha: oid, subject: z.string().max(1024) })).max(MAX_ENTRIES),
    truncated: z.boolean(),
  }),
  "git.stashList": z.strictObject({
    stashes: z.array(z.strictObject({
      index: count, ref: z.string().max(20), sha: oid, date: count, message: z.string().max(1024),
      messageTruncated: z.literal(true).optional(),
    }).refine(row => row.ref === `stash@{${row.index}}`)).max(MAX_ENTRIES),
    truncated: z.boolean(),
  }),
  "git.branches": refList,
  "git.tagList": refList,
} satisfies Record<keyof typeof checkoutReads, z.ZodType>;

export type StashPage = z.infer<(typeof checkoutReadResults)["git.stashList"]>;

export function answersStashPage(params: unknown, { stashes, truncated }: StashPage) {
  const request = page.safeParse(params ?? {});
  if (!request.success) return false;
  const { offset = 0, limit = MAX_ENTRIES } = request.data;
  return stashes.length <= limit && (!truncated || stashes.length === limit) &&
    stashes.every((row, i) => row.index === offset + i);
}

const sequenceResult = (state: string) => z.union([
  z.strictObject({ state: z.enum([state, "dirty"]), sha: oid }),
  z.strictObject({ state: z.literal("conflicted"), sha: oid, ...conflicts }),
]);

const stashResult = z.strictObject({ stashRef: oid });
const appliedStash = stashResult.extend(conflicts);
const deletedRef = z.strictObject({ name: ref, sha: oid });

export const checkoutWriteResults = {
  "git.deleteBranch": deletedRef,
  "git.renameBranch": createdRef,
  "git.tagDelete": deletedRef,
  "git.stashSave": stashResult,
  "git.stashPop": appliedStash,
  "git.stashApply": appliedStash,
  "git.stashDrop": stashResult,
  "git.discard": indexPaths,
  "git.restore": indexPaths,
  "git.clean": z.strictObject({ removed: paths }),
  "git.discardHunk": indexPaths,
  "git.stageHunk": indexPaths,
  "git.unstageHunk": indexPaths,
  "git.reset": z.strictObject({ sha: oid }),
  "git.cherryPick": sequenceResult("picked"),
  "git.revert": sequenceResult("reverted"),
  "git.rebase": sequenceResult("rebased"),
  // `conflicted`: the merge stopped with HEAD unchanged and these paths unmerged.
  // `untracked`: refused untouched, because it would overwrite these files Git does not track here, ignored ones included.
  "git.merge": z.union([
    z.strictObject({ state: z.enum(["merged", "dirty", "diverged"]), sha: oid }),
    z.strictObject({ state: z.literal("conflicted"), sha: oid, ...conflicts }),
    z.strictObject({ state: z.literal("untracked"), sha: oid, paths: z.array(checkoutPath).max(MAX_ENTRIES), truncated: z.boolean() }),
  ]),
  "git.continue": z.union([
    z.strictObject({ state: z.enum(["merged", "continued"]), sha: oid }),
    z.strictObject({ state: z.literal("conflicted"), sha: oid, ...conflicts }),
  ]),
  "git.abort": z.strictObject({ state: z.literal("aborted"), kind: abortable, sha: oid }),
  "git.fetch": z.union([
    z.strictObject({ ...remoteBranch, state: z.literal("missing"), sha: z.null() }),
    z.strictObject({ ...remoteBranch, state: z.literal("fetched"), sha: oid }),
  ]),
  "git.push": z.union([
    z.strictObject({ ...remoteBranch, state: z.literal("conflict"), sha: oid.nullable() }),
    z.strictObject({ ...remoteBranch, state: z.literal("published"), sha: oid }),
    z.strictObject({ ...remoteBranch, state: z.literal("rejected") }),
  ]),
  "git.checkoutBranch": createdRef,
  "git.createBranch": createdRef,
  "git.setTarget": z.strictObject({ base: ref }),
  "git.tagCreate": createdRef,
  "checkout.create": file,
  "checkout.rename": file,
  "checkout.delete": file,
  "checkout.write": file,
  // `restart`: the host holds no staged upload under this id (it expired, or the bytes did not match), so start again.
  "checkout.upload": z.union([
    z.strictObject({ uploadId: z.uuid(), state: z.literal("receiving"), received: z.int().min(1).max(MAX_RESUMABLE_BYTES) }),
    file.extend({ uploadId: z.uuid(), state: z.literal("written") }),
    z.strictObject({ uploadId: z.uuid(), state: z.literal("restart") }),
  ]),
  "git.stage": indexPaths,
  "git.unstage": indexPaths,
  "git.commit": z.strictObject({ sha: oid, branch: ref }),
} satisfies Record<keyof typeof checkoutWrites, z.ZodType>;

type Command<T extends Record<string, z.ZodType>> = {
  [K in keyof T]: { operation: K; params: z.infer<T[K]> }
}[keyof T];
export type CheckoutRead = Command<typeof checkoutReads>;
export type CheckoutRefChange = Command<typeof checkoutRefChanges>;
export type CheckoutFileChange = Command<typeof checkoutFileChanges>;
export type CheckoutWrite = Command<typeof checkoutWrites>;

export class CheckoutUncertain extends Error {}

/** Why the host refused a write before changing anything, when the person can fix it on the host. Recorded as its failure. */
export const CHECKOUT_REFUSALS = {
  "branch-missing": "That branch isn't here.",
  "private-files-staged": "Unstage private files on the host before saving a stash.",
  "untracked-files-not-granted": "This device doesn't have access to new files on the host.",
  "git-identity-missing": "Git has no name and email on that computer. Set them there, then try again.",
} as const;

export class CheckoutRefused extends Error {
  constructor(readonly code: keyof typeof CHECKOUT_REFUSALS) {
    super(CHECKOUT_REFUSALS[code]);
  }
}
