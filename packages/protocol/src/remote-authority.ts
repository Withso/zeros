import { z } from 'zod';
import { RemoteTranscriptTextSchema } from './remote-agents';
import { RemoteCapabilitySchema } from './remote-host';

/**
 * People on a host: who owns, may see and sent what. Sent only to a session
 * that negotiated `authority` (remote-agents.ts), since every earlier schema
 * is strict. A host nobody enrolled knows no accounts: `accountId` is null
 * and a sender is its device.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const revision = z.int().positive();
const name = z.string().min(1).max(200);
const people = z.array(uuid).max(200).refine(ids => new Set(ids).size === ids.length, 'A person is named twice');

export const RemotePersonSchema = z.strictObject({ accountId: uuid, name });
export type RemotePerson = z.infer<typeof RemotePersonSchema>;

/** Taken by the host from the authenticated session. A request that names one is refused. */
export const RemoteSenderSchema = z.strictObject({
  accountId: uuid.nullable(), controllerId: uuid, operationId: uuid, name: name.optional(),
});
export type RemoteSender = z.infer<typeof RemoteSenderSchema>;

// ── Workspaces ──────────────────────────────────────────

export const RemoteVisibilitySchema = z.enum(['private', 'shared', 'project']);
/** Opaque. The same value means this person's access to this workspace has not changed; other people's changes never move it. */
export const RemoteAccessRevisionSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);

/** `workspace.access`: only for a workspace this person may see. */
export const RemoteWorkspaceAccessSchema = z.strictObject({
  workspaceId: uuid, accessRevision: RemoteAccessRevisionSchema,
  /** Null on a host nobody enrolled. */
  sharing: z.strictObject({
    projectId: uuid, creator: RemotePersonSchema, owner: RemotePersonSchema, ownerRevision: revision,
    visibility: RemoteVisibilitySchema, sharedWith: z.array(RemotePersonSchema).max(200), revision,
  }).nullable(),
  /** What this person may do here now. */
  may: z.strictObject({
    capabilities: z.array(RemoteCapabilitySchema).max(7),
    share: z.boolean(), agents: z.boolean(), terminal: z.enum(['none', 'isolated', 'full']), untrackedFiles: z.boolean(),
  }),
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
]);
/** Another person's steer joins the queue. `turn-ended`: nothing was sent. `interrupted`: it may have been read. */
export const RemoteSteerResultSchema = z.discriminatedUnion('state', [
  ...RemotePromptResultSchema.options,
  z.strictObject({ state: z.enum(['steered', 'interrupted', 'turn-ended']) }),
]);
/** `status` of a saved prompt. `running` stays once it was given to an agent, however that turn ended. */
export const RemotePromptStatusSchema = z.strictObject({ state: z.enum(['queued', 'running', 'dropped']), turnId: uuid.nullable() })
  .refine(({ state, turnId }) => (state === 'running') === (turnId !== null), 'Only a message given to an agent has a turn');
/** `operationId` is the waiting prompt's own. */
export const RemoteUnqueueParamsSchema = z.strictObject({ chatId: uuid, operationId: uuid });
export const RemoteUnqueueResultSchema = z.strictObject({ removed: z.boolean() });

/** Stop pauses what waits in a chat. Anyone with Run agent there may resume it; sending does too. */
export const RemoteResumeQueueParamsSchema = z.strictObject({ chatId: uuid });
export const RemoteResumeQueueResultSchema = z.strictObject({ resumed: z.boolean() });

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
  /** When this host stops without another answer, by its own count, as this device's clock would show it. Null: never. */
  expiresAt: z.int().nonnegative().nullable(),
  /** Workspaces this session was shown whose access moved: content kept under the earlier revision is no longer valid. */
  changed: z.array(z.strictObject({ workspaceId: uuid, accessRevision: RemoteAccessRevisionSchema })).max(1000),
  /** Workspaces this session was shown and may no longer see. */
  removed: z.array(uuid).max(1000),
});
export type RemoteAccessFrame = z.infer<typeof RemoteAccessFrameSchema>;

/** Why a host refused, with what a person can do about it. None names anything the caller could not already see. */
export const REMOTE_AUTHORITY_REFUSALS = {
  'update-required': 'This computer now checks who is using it. Update Zeros on this device, then connect again.',
  'not-a-member': 'Your account no longer has access to this computer. Ask its administrator.',
  'directory-required': 'This computer has not received its list of people yet. Try again when it is online.',
  'directory-expired': 'This computer has been offline too long to check who may use it. Connect it to the internet, then try again.',
  'isolation-unavailable': 'This computer can’t keep that separate from other people’s work, so only people its administrator trusts can use it.',
  'owner-required': 'Only the owner of this workspace can change who sees it.',
  'access-changed': 'Who can see this workspace changed. Check it, then try again.',
  'workspace-limit': 'You have reached the number of workspaces you can have in this project on this computer.',
  'queue-full': 'This chat already has 32 waiting messages.',
  'payer-unavailable': 'The sign-in this chat uses is not available on this computer. Nothing was sent.',
  'git-actor-missing': 'Connect your GitHub account to Zeros so your commits here carry your name.',
  'publish-refused': 'GitHub did not allow this push with your account. Nothing was pushed.',
} as const;
export type RemoteAuthorityRefusal = keyof typeof REMOTE_AUTHORITY_REFUSALS;
