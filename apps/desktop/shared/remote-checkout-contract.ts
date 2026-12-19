import { z } from "zod";

export const MAX_TEXT_BYTES = 96 * 1024;
// Older controllers reject binary replies above 512 KiB. Larger reads require an explicit limit.
export const DEFAULT_BINARY_READ_BYTES = 512 * 1024;
export const MAX_TRANSFER_BYTES = 2 * 1024 * 1024;
const encoding = z.literal("base64");
// Reject ambiguous encodings, including nonzero unused bits, before claiming a receipt.
const base64 = z.string().refine(value => {
  if (value.length % 4 || value.length > Math.ceil(MAX_TRANSFER_BYTES / 3) * 4) return false;
  const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if (value.length * 3 / 4 - pad > MAX_TRANSFER_BYTES || /[^a-zA-Z0-9+/]/.test(value.slice(0, value.length - pad))) return false;
  if (pad === 2) return /[AQgw]==$/.test(value);
  return pad === 0 || /[AEIMQUYcgkosw048]=$/.test(value);
});
export const MAX_ENTRIES = 200;
const empty = z.strictObject({});
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const utf8 = z.string().max(MAX_TEXT_BYTES).refine(value =>
  !value.includes("\0") && new TextEncoder().encode(value).byteLength <= MAX_TEXT_BYTES && !/[\uD800-\uDFFF]/u.test(value));

// One spelling for an index path on every host. No alternate streams,
// Windows device names, directory selectors, metadata or abbreviated aliases.
export const checkoutPath = z.string().min(1).max(2048).refine(value =>
  !/[\uD800-\uDFFF]/u.test(value) && !/[\\:]/.test(value) && !Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
  value.split("/").every(part => part && !/[. ]$/.test(part) &&
    !/^(?:\.git|\.zeros|git~[0-9]+)$/i.test(part) &&
    !/^(?:aux|nul|con|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)));
const paths = z.array(checkoutPath).min(1).max(50).refine(list =>
  new Set(list).size === list.length && list.join("").length <= 8192);
const indexPaths = z.strictObject({ paths });
const page = z.strictObject({ offset: z.int().min(0).max(1_000_000).optional(), limit: z.int().min(1).max(MAX_ENTRIES).optional() });
const ref = z.string().min(1).max(2048);
const names = z.strictObject({ names: z.array(ref).max(MAX_ENTRIES), truncated: z.boolean() });
const file = z.strictObject({ path: checkoutPath, digest });

const revisionFile = z.strictObject({ sha: oid, path: checkoutPath });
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
  "git.show": revisionFile,
  "git.blame": revisionFile.extend({ start: positive.optional(), limit: z.int().min(1).max(MAX_ENTRIES).optional() }),
  "git.remoteBranches": empty,
  "git.listAllBranches": empty,
  "checkout.list": page,
  "checkout.read": z.strictObject({
    path: checkoutPath, encoding: encoding.optional(), maxBytes: z.int().positive().max(MAX_TRANSFER_BYTES).optional(),
  }).refine(params => params.maxBytes === undefined || params.encoding === "base64"),
  "git.status": z.strictObject({ includeFirstPush: z.literal(false).optional() }),
  "git.hasChanges": empty,
  "git.log": page,
  "git.branches": empty,
  "git.tagList": empty,
};

const publishProject = z.string().max(140).regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/);
const publishedBranch = z.string().regex(/^zeros\/[a-f0-9-]{36}$/);
const remoteBranch = { branch: publishedBranch, project: publishProject };

export const checkoutWrites = {
  "git.fetch": empty,
  "git.merge": z.strictObject({ mode: z.literal("ff-only"), expectedHead: oid, expectedTarget: oid }),
  "git.push": z.strictObject({ expectedHead: oid, expectedRemote: oid.nullable(), project: publishProject }),
  "git.checkoutBranch": createRef.extend({ expectedTarget: oid }),
  "git.createBranch": createRef,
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
  "git.stage": indexPaths,
  "git.unstage": indexPaths,
  "git.commit": z.strictObject({
    message: z.string().min(1).max(4096).refine(s => !!s.trim() && !s.includes("\0")),
    expectedIndexFingerprint: digest,
  }),
};

export const checkoutReadResults = {
  "git.changeCounts": z.strictObject({ all: count, uncommitted: count, staged: count, unstaged: count }),
  "git.changeLineCounts": z.strictObject({ additions: count, deletions: count }),
  "git.show": revisionFile.extend({ text: utf8, digest }),
  "git.blame": revisionFile.extend({
    lines: z.array(z.strictObject({ sha: oid, line: positive })).max(MAX_ENTRIES), truncated: z.boolean(),
  }),
  "git.remoteBranches": names,
  "git.listAllBranches": z.strictObject({ local: names, remote: names }),
  "checkout.list": z.strictObject({ paths: z.array(checkoutPath).max(MAX_ENTRIES), truncated: z.boolean() }),
  "checkout.read": z.union([file.extend({ text: utf8 }), file.extend({ encoding, base64 })]),
  "git.status": z.strictObject({
    indexFingerprint: digest, truncated: z.boolean(),
    files: z.array(z.strictObject({ path: checkoutPath, index: z.string().length(1), worktree: z.string().length(1) })).max(MAX_ENTRIES),
  }),
  "git.hasChanges": z.strictObject({ changed: z.boolean() }),
  "git.log": z.strictObject({
    commits: z.array(z.strictObject({ sha: oid, subject: z.string().max(1024) })).max(MAX_ENTRIES),
    truncated: z.boolean(),
  }),
  "git.branches": names,
  "git.tagList": names,
} satisfies Record<keyof typeof checkoutReads, z.ZodType>;

export const checkoutWriteResults = {
  "git.merge": z.strictObject({ state: z.enum(["merged", "dirty", "diverged"]), sha: oid }),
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
  "git.tagCreate": createdRef,
  "checkout.create": file,
  "checkout.rename": file,
  "checkout.delete": file,
  "checkout.write": file,
  "git.stage": indexPaths,
  "git.unstage": indexPaths,
  "git.commit": z.strictObject({ sha: oid, branch: ref }),
} satisfies Record<keyof typeof checkoutWrites, z.ZodType>;

type Command<T extends Record<string, z.ZodType>> = {
  [K in keyof T]: { operation: K; params: z.infer<T[K]> }
}[keyof T];
export type CheckoutRead = Command<typeof checkoutReads>;
export type CheckoutWrite = Command<typeof checkoutWrites>;

export class CheckoutUncertain extends Error {}
