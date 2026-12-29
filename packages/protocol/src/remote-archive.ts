import { z } from 'zod';
import { RemotePersonSchema, RemoteWorkspaceAccessSummarySchema } from './remote-authority';

/**
 * Archiving a workspace on a host, and bringing it back. An archived one keeps its chats, its branch and what nobody
 * committed; only its folder goes. An app that doesn't ask for archived ones hears that the workspace is gone.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
export const ArchiveLossSchema = z.strictObject({
  files: z.int().nonnegative(), commits: z.int().nonnegative(),
  unreadable: z.int().nonnegative(), unchecked: z.int().nonnegative(),
});
export type ArchiveLoss = z.infer<typeof ArchiveLossSchema>;

const digest = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * What an archive would end or lose, asked before anything stops. Sending `confirm` back is the yes to what was shown:
 * whatever comes on top of it is asked about again.
 */
export const RemoteArchiveQuestionSchema = z.discriminatedUnion('kind', [
  /** Somebody else's work runs there now. `agent`: an agent of theirs, not only a terminal or a script. */
  z.strictObject({ kind: z.literal('people'), people: z.array(z.strictObject({ person: RemotePersonSchema, agent: z.boolean() })).min(1).max(20), confirm: digest }),
  /** Files or commits that only a submodule has. An archive doesn't keep them. */
  z.strictObject({ kind: z.literal('submodules'), names: z.array(z.string().min(1).max(1024)).min(1).max(5), more: z.int().nonnegative(), loss: ArchiveLossSchema.optional(), confirm: digest }),
  /** The repository's setting deletes the branch as well, and it has commits that were never pushed. */
  z.strictObject({ kind: z.literal('unpushed'), confirm: digest }),
]);
export type RemoteArchiveQuestion = z.infer<typeof RemoteArchiveQuestionSchema>;

export const RemoteWorkspaceArchiveParamsSchema = z.strictObject({
  /** Only a client requesting revision 2 can read counts in the strict question. */
  details: z.literal(true).optional(),
  checkOnly: z.literal(true).optional(),
  confirmed: z.array(digest).min(1).max(8).optional(),
  /** Keeps the branch where the repository's setting deletes it. */
  keepBranch: z.literal(true).optional(),
});
export const RemoteWorkspaceArchiveResultSchema = z.union([
  z.strictObject({
    workspaceId: uuid, archivedAt: z.int().nonnegative(),
    /** What became of the repository's archive script, unless it ran. `not-allowed`: this person may not run scripts there. */
    script: z.enum(['failed', 'not-allowed']).optional(),
  }),
  z.strictObject({ workspaceId: uuid, ask: RemoteArchiveQuestionSchema }),
  z.strictObject({ workspaceId: uuid, checked: z.literal(true) }),
]);
export type RemoteWorkspaceArchiveResult = z.infer<typeof RemoteWorkspaceArchiveResultSchema>;

export const RemoteWorkspaceRestoreParamsSchema = z.strictObject({ includeSetup: z.literal(true).optional() });
export const RemoteWorkspaceRestoreResultSchema = z.strictObject({
  setupRestoreId: z.uuid().optional(),
  workspaceId: uuid, branch: z.string().max(255),
  /** Files whose saved changes met others on the branch, with Git's marks in them. */
  conflicts: z.int().nonnegative(),
  /** `in-use`: another workspace has the old branch, so `branch` is a new one. `missing`: it was made again from its last commit. */
  branchWas: z.enum(['in-use', 'missing']).optional(),
});
export type RemoteWorkspaceRestoreResult = z.infer<typeof RemoteWorkspaceRestoreResultSchema>;

/** Revision 2 of `workspace.list`: also the archived ones, and which of all of them this person may archive or restore. */
export const RemoteWorkspaceListParamsSchema = z.strictObject({ archived: z.literal(true).optional() });
export const REMOTE_ARCHIVED_LIMIT = 200;
export const RemoteArchivedWorkspaceSchema = z.strictObject({
  workspaceId: uuid, branch: z.string().max(255), title: z.string().max(800).nullable(),
  repository: z.strictObject({ repositoryId: z.string().min(1).max(128), name: z.string().max(256) }),
  access: RemoteWorkspaceAccessSummarySchema.optional(),
  archivedAt: z.int().nonnegative(), mayRestore: z.boolean(),
});
export type RemoteArchivedWorkspace = z.infer<typeof RemoteArchivedWorkspaceSchema>;
/** What the list has on top when it was asked for. */
export const remoteArchivedList = {
  archived: z.array(RemoteArchivedWorkspaceSchema).max(REMOTE_ARCHIVED_LIMIT).optional(),
  archivedTruncated: z.literal(true).optional(),
};

export const REMOTE_ARCHIVE_FAILURES = {
  'archive-not-yours': 'Only the owner of this workspace or an administrator of this computer can archive or restore it.',
  'archive-busy': 'Something in this workspace didn’t stop, so it wasn’t archived. Try again in a moment.',
  'archive-checkout': 'This computer couldn’t make sure of this workspace’s files, so it wasn’t archived. If a rebase is under way there, finish or abort it first.',
  'archive-locked': 'Somebody locked this workspace’s folder there with “git worktree lock”, so it wasn’t archived. Unlock it on that computer, then archive it again.',
  'archive-script-required': 'This repository needs its archive script to run first, and you can’t run scripts in this workspace. Ask its owner.',
  'archive-script-invalid': 'The settings of this repository’s archive script can’t be read. Fix them, then archive the workspace again.',
  'archive-script-failed': 'The repository’s archive script failed, so the workspace wasn’t archived.',
  'archive-unfinished': 'This computer couldn’t finish that. It tries again when Zeros starts there the next time.',
  'restore-branch-taken': 'Somebody made another branch with this workspace’s name meanwhile. Rename or delete that branch, then restore again.',
  'restore-failed': 'This computer couldn’t bring the workspace back. Its chats and saved files are still there.',
} as const;
