import { z } from 'zod';
import { RemoteCapabilitySchema } from './remote-host';

/**
 * Bringing a repository to a host: `repository.prepare` finds a checkout the
 * controller may already use there or clones one, and `workspace.create` then
 * starts in it. Both operations take a host destination and the host's
 * `prepare-repository` permission.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const repositoryId = z.string().min(1).max(256);

/** Userinfo in a URL is a credential, except the bare account name SSH addresses carry. */
const carriesCredential = (value: string) => {
  const authority = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/i.exec(value);
  return !!authority && (authority[1]!.toLowerCase() !== 'ssh' || authority[2]!.includes(':'));
};

/** A Git remote. The host decides which it accepts; none may carry a credential. */
export const RepositorySourceSchema = z.string().min(1).max(2048).regex(/^[^\p{Cc}\p{Cf}\s]+$/u)
  .refine(value => !carriesCredential(value), 'A source never carries a credential');

export const RepositoryPrepareParamsSchema = z.object({
  source: RepositorySourceSchema,
  /** The answer to an earlier `choose`: one of its choices. */
  repositoryId: repositoryId.optional(),
}).strict();

// Revision 1 must keep refusing cloneAgain until the host implements a second checkout.
export const RepositoryPrepareV2ParamsSchema = z.union([
  RepositoryPrepareParamsSchema,
  z.strictObject({ source: RepositorySourceSchema, cloneAgain: z.literal(true) }),
]);

export const RepositoryPrepareResultSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('ready'), repositoryId, origin: z.enum(['existing', 'cloned']),
    /** What this controller may do in it, under the grant epoch the operation ran with. */
    capabilities: z.array(RemoteCapabilitySchema).min(1).max(7),
  }).strict(),
  /** Several checkouts this controller may use match. The answer is a new operation, which the host remembers. */
  z.object({
    state: z.literal('choose'),
    choices: z.array(z.object({ repositoryId, name: z.string().min(1).max(256) }).strict()).min(2).max(64)
      .refine(rows => new Set(rows.map(row => row.repositoryId)).size === rows.length, 'A checkout is offered twice'),
  }).strict(),
]);
export type RepositoryPrepareResult = z.infer<typeof RepositoryPrepareResultSchema>;

export const RepositoryCancelPrepareParamsSchema = z.object({ operationId: uuid }).strict();
/** `cancelled` is false when that preparation is not this controller's or has already ended. */
export const RepositoryCancelPrepareResultSchema = z.object({ cancelled: z.boolean() }).strict();

/** Why a preparation ended without a repository, as a failed operation's error code. Nothing was kept. */
export const REPOSITORY_PREPARE_FAILURES = {
  'repository-source-not-allowed': "This host's owner has not allowed that repository address.",
  'repository-ssh-key-missing': "The owner of this personal machine hasn't selected a key for SSH clones.",
  'repository-ssh-host-unknown': "The host's owner needs to verify this Git server's SSH host key on the host.",
  'repository-ssh-not-supported': "This host can't clone over SSH. Use the repository's HTTPS address, or ask the host's owner to clone it there and approve the folder.",
  'repository-credentials-required': "That repository needs a sign-in this host doesn't have. The host's owner can add one to the host's own Git configuration.",
  'repository-not-available': "The host couldn't find that repository, or it moved to another address.",
  'repository-unreachable': "The host couldn't reach that repository's server.",
  'repository-folder-occupied': 'Something is already in the folder the host would use. Nothing was changed.',
  'repository-not-enough-space': "This host doesn't have enough free space for that repository. Nothing was kept.",
  'repository-incomplete': 'That repository is a shallow or partial copy, or has no commits. A host works offline and needs all of it.',
  'repository-prepare-busy': 'The host is already preparing a repository. Try again when it finishes.',
  'repository-prepare-cancelled': 'Preparing the repository was cancelled. Nothing was kept.',
} as const;
export type RepositoryPrepareFailure = keyof typeof REPOSITORY_PREPARE_FAILURES;
