import { z } from "zod";

export const MAX_TEXT_BYTES = 96 * 1024;
export const MAX_ENTRIES = 200;
const empty = z.strictObject({});
const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const utf8 = z.string().max(MAX_TEXT_BYTES).refine(value =>
  !value.includes("\0") && Buffer.byteLength(value) <= MAX_TEXT_BYTES && Buffer.from(value).toString() === value);

// One spelling for an index path on every host. No alternate streams,
// Windows device names, directory selectors, metadata or abbreviated aliases.
export const checkoutPath = z.string().min(1).max(2048).refine(value =>
  Buffer.from(value).toString() === value && !/[\\:]/.test(value) && !Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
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

export const checkoutReads = {
  "checkout.list": page,
  "checkout.read": z.strictObject({ path: checkoutPath }),
  "git.status": z.strictObject({ includeFirstPush: z.literal(false).optional() }),
  "git.hasChanges": empty,
  "git.log": page,
  "git.branches": empty,
  "git.tagList": empty,
};

export const checkoutWrites = {
  "checkout.write": z.strictObject({ path: checkoutPath, text: utf8, expectedDigest: digest }),
  "git.stage": indexPaths,
  "git.unstage": indexPaths,
  "git.commit": z.strictObject({
    message: z.string().min(1).max(4096).refine(s => !!s.trim() && !s.includes("\0")),
    expectedIndexFingerprint: digest,
  }),
};

export const checkoutReadResults = {
  "checkout.list": z.strictObject({ paths: z.array(checkoutPath).max(MAX_ENTRIES), truncated: z.boolean() }),
  "checkout.read": file.extend({ text: utf8 }),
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
