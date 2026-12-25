import { z } from 'zod';
import { RemoteAgentChoiceSchema, RemoteTranscriptTextSchema } from './remote-agents';
import { RemoteGithubProjectSchema } from './remote-github';
import { RemoteCapabilitySchema } from './remote-host';
import { RemotePersonSchema, RemoteSenderSchema, type RemotePerson, type RemoteSender } from './remote-people';

/**
 * People on a host: who owns, may see and sent what. Sent only to a session
 * that negotiated `authority` (remote-agents.ts), since every earlier schema
 * is strict. A host nobody enrolled knows no accounts: `accountId` is null
 * and a sender is its device.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const revision = z.int().positive();
const people = z.array(uuid).max(200).refine(ids => new Set(ids).size === ids.length, 'A person is named twice');

export { RemotePersonSchema, RemoteSenderSchema, type RemotePerson, type RemoteSender };

// ── Workspaces ──────────────────────────────────────────

export const RemoteVisibilitySchema = z.enum(['private', 'shared', 'project']);
/** Opaque. The same value means this person's access to this workspace has not changed; other people's changes never move it. */
export const RemoteAccessRevisionSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);

/** `candidates` (revision 2): also who its owner could share it with. Anyone else is refused `owner-required`. */
export const RemoteWorkspaceAccessParamsSchema = z.strictObject({ candidates: z.literal(true).optional() });
/** People who may see this project on this computer now, without the owner. `workspace.share` checks every name again. */
export const RemoteShareCandidatesSchema = z.strictObject({
  project: z.string().max(200), people: z.array(RemotePersonSchema).max(200), cut: z.boolean(),
});
export type RemoteShareCandidates = z.infer<typeof RemoteShareCandidatesSchema>;

/** `workspace.access`: only for a workspace this person may see. */
export const RemoteWorkspaceAccessSchema = z.strictObject({
  workspaceId: uuid, accessRevision: RemoteAccessRevisionSchema,
  /** The GitHub repository the host's owner named for it. Null: they named none, or nobody enrolled this host. */
  github: RemoteGithubProjectSchema.nullable(),
  /** Null on a host nobody enrolled. */
  sharing: z.strictObject({
    /** Null on a personal machine: project rules don't apply there, and the device's own grant decides. */
    projectId: uuid.nullable(), creator: RemotePersonSchema, owner: RemotePersonSchema, ownerRevision: revision,
    visibility: RemoteVisibilitySchema, sharedWith: z.array(RemotePersonSchema).max(200), revision,
  }).nullable(),
  /** What this person may do here now. */
  may: z.strictObject({
    capabilities: z.array(RemoteCapabilitySchema).max(7),
    share: z.boolean(), agents: z.boolean(), terminal: z.enum(['none', 'isolated', 'full']), untrackedFiles: z.boolean(),
  }),
  /** Only when asked for. */
  candidates: RemoteShareCandidatesSchema.optional(),
});
export type RemoteWorkspaceAccess = z.infer<typeof RemoteWorkspaceAccessSchema>;
/** On `workspace.list` rows and snapshot workspaces. */
export const RemoteWorkspaceAccessSummarySchema = z.strictObject({
  accessRevision: RemoteAccessRevisionSchema, owner: RemotePersonSchema.nullable(), visibility: RemoteVisibilitySchema.nullable(),
});

/** Both need Read there and, checked by the host, ownership. A machine's administrator is no exception remotely. */
export const RemoteWorkspaceShareParamsSchema = z.strictObject({
  visibility: RemoteVisibilitySchema, accounts: people, expectedRevision: revision,
}).refine(({ visibility, accounts }) => (visibility === 'shared') === accounts.length > 0, 'Only a shared workspace names people');
export const RemoteWorkspaceReassignParamsSchema = z.strictObject({
  toAccountId: uuid, expectedOwnerAccountId: uuid, expectedOwnerRevision: revision,
}).refine(({ toAccountId, expectedOwnerAccountId }) => toAccountId !== expectedOwnerAccountId, 'Name another person');

// ── Messages ────────────────────────────────────────────

/** `AGENT_PROMPT`, answered once it is saved. `ahead`: messages that go first. */
export const RemotePromptResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('started'), turnId: uuid }),
  z.strictObject({ state: z.literal('queued'), ahead: z.int().nonnegative().max(32) }),
  /** Only with `replaces`: that message no longer waits. Or with `rewinds`: the chat isn't as the app knew it. Nothing was sent. */
  z.strictObject({ state: z.literal('gone') }),
  /** Only with `rewinds`: the agent has to be stopped first. Nothing was sent. */
  z.strictObject({ state: z.literal('working') }),
]);
/** Another person's steer joins the queue. `turn-ended`: nothing was sent. `interrupted`: it may have been read. */
export const RemoteSteerResultSchema = z.discriminatedUnion('state', [
  ...RemotePromptResultSchema.options,
  z.strictObject({ state: z.enum(['steered', 'interrupted', 'turn-ended']) }),
]);
/** `status` of a saved prompt. `running` stays once it was given to an agent, however that turn ended. */
export const RemotePromptStatusSchema = z.strictObject({ state: z.enum(['queued', 'running', 'dropped']), turnId: uuid.nullable() })
  .refine(({ state, turnId }) => (state === 'running') === (turnId !== null), 'Only a message given to an agent has a turn');
/** `operationId` is the waiting prompt's own. With `hold` it stays, and nothing starts from it on while its sender changes it; false lets go. */
export const RemoteUnqueueParamsSchema = z.strictObject({ chatId: uuid, operationId: uuid, hold: z.boolean().optional() });
/** `held`: only with `hold`. False: it no longer waits, or it was let go. */
export const RemoteUnqueueResultSchema = z.strictObject({ removed: z.boolean(), held: z.boolean().optional() });

/** Stop pauses what waits in a chat. Anyone with Run agent there may resume it; sending does too. */
export const RemoteResumeQueueParamsSchema = z.strictObject({ chatId: uuid });
export const RemoteResumeQueueResultSchema = z.strictObject({ resumed: z.boolean() });

/**
 * Why nothing waiting in a chat starts. `stopped`: someone stopped it. `away`:
 * the host could not run for a day, and starts no old message by itself.
 */
export const RemoteQueuePauseSchema = z.discriminatedUnion('reason', [
  z.strictObject({ reason: z.literal('stopped'), by: RemoteSenderSchema.omit({ operationId: true }) }),
  z.strictObject({ reason: z.literal('away') }),
]);
export const REMOTE_QUEUE_TEXT_LENGTH = 2048;
/** `chats.queue`: what an app that was not there needs, since events are only sent live. */
export const RemoteChatQueueSchema = z.strictObject({
  chatId: uuid, paused: RemoteQueuePauseSchema.nullable(),
  /** In order. `cut`: the text is longer than what is shown here. */
  waiting: z.array(z.strictObject({ sender: RemoteSenderSchema, text: z.string().max(REMOTE_QUEUE_TEXT_LENGTH), cut: z.boolean() })).max(32),
  /** One's own waiting message in full, only when asked for (`whole`). Null: it no longer waits, or is somebody else's. */
  whole: z.strictObject({ operationId: uuid, text: RemoteTranscriptTextSchema }).nullable().optional(),
  /** What the chat's next turn runs with, only when asked for (`includeChoice`). Left out where its agent offers no choice. */
  choice: RemoteAgentChoiceSchema.optional(),
  /** What waits starts once other agents on the host are done. Only when asked for (`includeReason`). */
  waitsForOthers: z.literal(true).optional(),
});
export type RemoteChatQueue = z.infer<typeof RemoteChatQueueSchema>;
/** The queue was paused, or goes on (`null`). Also sent, with the pause as it is, when the chat's choice changed, or what it waits for. */
export const RemoteQueueEventSchema = z.strictObject({
  kind: z.literal('queue'), workspaceId: uuid, chatId: uuid, paused: RemoteQueuePauseSchema.nullable(),
});

/** A person's message, to everyone who may read the chat. */
export const RemoteMessageEventSchema = z.strictObject({
  kind: z.literal('message'), workspaceId: uuid, chatId: uuid, operationId: uuid, turnId: uuid.nullable(),
  sender: RemoteSenderSchema, text: RemoteTranscriptTextSchema, state: z.enum(['queued', 'running', 'dropped']),
});

// ── What a session is told of its own access ────────────

/** Once at the start, then whenever something in it changes. The grant frame still says what the owner granted. */
export const RemoteAccessFrameSchema = z.strictObject({
  type: z.literal('access'),
  account: RemotePersonSchema.nullable(),
  machine: z.strictObject({ kind: z.enum(['personal', 'organization']), offlineHistory: z.enum(['allowed', 'prohibited']) }).nullable(),
  /** How long this host may still work without another answer, counted from when it sent this. Null: no limit. */
  expiresInMs: z.int().nonnegative().nullable(),
  /** Workspaces this session was shown whose access moved: content kept under the earlier revision is no longer valid. */
  changed: z.array(z.strictObject({ workspaceId: uuid, accessRevision: RemoteAccessRevisionSchema })).max(1000),
  /** Workspaces this session was shown and may no longer see. */
  removed: z.array(uuid).max(1000),
});
export type RemoteAccessFrame = z.infer<typeof RemoteAccessFrameSchema>;

/** Why a host refused, with what a person can do about it. None names anything the caller could not already see. */
export const REMOTE_AUTHORITY_REFUSALS = {
  'update-required': 'This computer now checks who is using it. Update Zeros on this device, then connect again.',
  // The app keeps what it has and tries again: the next directory names the device.
  'device-not-listed': 'This device was just added. Its access arrives in a moment.',
  'not-a-member': 'Your account no longer has access to this computer. Ask its administrator.',
  'directory-required': 'This computer has not received its list of people yet. Try again when it is online.',
  'directory-expired': 'This computer has been offline too long to check who may use it. Connect it to the internet, then try again.',
  // For everyone at once, and it takes nothing away. An app from before it says only that it couldn't connect, and tries again.
  'remote-access-paused': 'Zeros has paused connections between computers. Nothing was removed.',
  'isolation-unavailable': 'Only people this computer’s administrator trusts can use that, and only in a workspace that only trusted people could change.',
  'full-terminal-required': 'This needs a full terminal, which the owner of this computer has not allowed for this device.',
  'owner-required': 'Only the owner of this workspace can change who sees it.',
  'access-changed': 'Who can see this workspace changed. Check it, then try again.',
  'workspace-limit': 'You have reached the number of workspaces you can have in this project on this computer.',
  'queue-full': 'This chat already has 32 waiting messages.',
  'payer-unavailable': 'The sign-in this chat uses is not available on this computer. Nothing was sent.',
  'git-actor-missing': 'Connect your GitHub account to Zeros so your commits here carry your name.',
  'github-app-required': 'Connect the Zeros GitHub App to use GitHub from this computer.',
  'publish-refused': 'GitHub did not allow this push with your account. Nothing was pushed.',
  // For a workspace that goes on with a branch of GitHub's.
  'default-branch': 'This is the repository’s default branch now, so nothing was pushed. Put your commits on a new branch first.',
  'branch-gone': 'That branch isn’t on GitHub any more. Nothing was created.',
  'fetch-refused': 'GitHub did not let your account read this repository. Nothing was fetched.',
  'github-unavailable': 'Zeros could not check your GitHub access. Nothing was pushed or fetched. Try again.',
  // Why a push or fetch stopped on that computer, before anything left it. An app from before them says only that it was refused.
  'git-folder-refused': 'This repository shares its Git data with another folder, so Zeros can’t push or fetch here. Nothing was pushed or fetched. Use a full clone instead.',
  'github-denied': 'GitHub didn’t accept the access for this repository. Nothing was pushed or fetched. Check that the Zeros GitHub App may use it, then try again.',
  'github-unreachable': 'This computer couldn’t reach GitHub. Nothing was pushed or fetched. Check its internet connection, then try again.',
  'git-stopped': 'Git stopped with an error on this computer. Nothing was pushed or fetched. Its log says where.',
  'device-clock-wrong': 'This took too long, or the clock on this device is wrong. Try again.',
  'github-not-set': 'The owner of this computer has not said which GitHub repository this is.',
} as const;
export type RemoteAuthorityRefusal = keyof typeof REMOTE_AUTHORITY_REFUSALS;
