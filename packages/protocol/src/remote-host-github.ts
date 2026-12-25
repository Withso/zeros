/**
 * GitHub for `git` and `gh` on a connected computer, for a device that may push there. Each takes the destination
 * `{ kind: 'host' }`, and only a person's own computer has them, apart from `hostGithub.projects`. An older one doesn't list them.
 */
import { z } from 'zod';
import { RemoteGithubBranchSchema, RemoteGithubProjectSchema, RemoteGithubUseReplySchema, RemoteSignedIntentSchema } from './remote-github';

/** What a new workspace goes on with, on a person's own computer: it begins from what GitHub has of `branch` now, and pushes there.
 * `target`: what it merges into. `pullRequest`: the number of the one it was picked by. */
export const RemoteContinuedBranchSchema = z.strictObject({
  branch: RemoteGithubBranchSchema, target: RemoteGithubBranchSchema, pullRequest: z.int().positive().optional(),
}).refine(({ branch, target }) => branch !== target);
export type RemoteContinuedBranch = z.infer<typeof RemoteContinuedBranchSchema>;

export const HOST_GITHUB_CHANGES = {
  'hostGithub.allow': { params: z.strictObject({ standing: RemoteSignedIntentSchema }), result: z.strictObject({ until: z.int().positive() }) },
  /** The person switched GitHub off: that computer forgets every permission and every access it holds, and doesn't wait for GitHub's no. */
  'hostGithub.end': { params: z.strictObject({}), result: z.strictObject({ ended: z.literal(true) }) },
} as const;
export const HOST_GITHUB_READS = {
  /** The repositories there that have a name on GitHub, before any workspace. */
  'hostGithub.projects': { params: z.strictObject({}), result: z.strictObject({ repositories: z.array(z.strictObject({
    repositoryId: z.string().min(1).max(256), project: RemoteGithubProjectSchema,
  })).max(500) }) },
  'hostGithub.show': { params: z.strictObject({}), result: z.strictObject({ repositories: z.array(z.strictObject({
    repositoryId: z.string().min(1).max(256), project: RemoteGithubProjectSchema,
    /** When the permission there ends. Null: there is none that counts. */
    until: z.int().positive().nullable(),
    /** What Zeros said when that computer last used it. Null: not used yet, or a newer computer's word that this app doesn't know. */
    answer: z.enum(['works', ...RemoteGithubUseReplySchema.options[1].shape.reason.options]).nullable().catch(null),
  })).max(500) }) },
} as const;
export type HostGithubRepository = z.infer<(typeof HOST_GITHUB_READS)['hostGithub.show']['result']>['repositories'][number];
