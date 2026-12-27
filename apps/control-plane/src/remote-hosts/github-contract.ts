import { z } from 'zod';
import { GithubIssueNumberSchema, GithubIssueSearchSchema } from '../cloud/github-issues.js';
// Standalone control-plane mirror checked against packages/protocol by github-contract.test.ts.
const RemoteDeviceKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/**
 * GitHub access for one push, fetch or pull request on an enrolled host. The
 * device signs what its person asked for and the host adds its own signature.
 * For a push or fetch the control plane answers with a token for that one
 * repository; it opens a pull request itself, so the host never gets that
 * right. A host can therefore never reach GitHub as someone who did not ask.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
const b64url = (bytes: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((bytes * 4) / 3)}}$`));

export const REMOTE_GITHUB_CONTEXTS = Object.freeze({
  intent: 'zeros.remote.github.v1/intent',
  request: 'zeros.remote.github.v1/request',
  standing: 'zeros.remote.github.v1/standing',
  use: 'zeros.remote.github.v1/use',
});
/** How far a device's clock may be off, and so how long a host can hold an unused intent. */
export const REMOTE_GITHUB_INTENT_AGE_MS = 5 * 60_000;
/** The control plane revokes the token by then, whether or not the host used it. */
export const REMOTE_GITHUB_TOKEN_MS = 10 * 60_000;
/** How long a standing permission counts from when it was signed. An app that is open signs the next one before that. */
export const REMOTE_GITHUB_STANDING_MS = 30 * 24 * 60 * 60_000;

/** `owner/name` as GitHub writes it. `owner/.github` is one. */
export const RemoteGithubProjectSchema = z.string().max(140)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/).refine(value => !/\.(?:git)?$/i.test(value));

/** Characters nobody can see, or that show text in another order than it is written. Whoever signs reads every one. */
const unseen = /(?![\n\r\t\u200c\u200d])[\p{Cc}\p{Cf}]|[\u2028\u2029]/u;
const branch = z.string().min(1).max(255).regex(/^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\.lock$|[/.]$))[^\s~^:?*[\\\p{Cc}]+$/u);
/** A branch of GitHub's: on a person's own computer a workspace is published under its branch's own name. */
export const RemoteGithubBranchSchema = branch.refine(value => !unseen.test(value));
/** What a pull request says on GitHub, in that person's name. */
export const RemotePullRequestSchema = z.strictObject({
  head: RemoteGithubBranchSchema,
  base: branch,
  title: z.string().max(256).refine(value => value.trim() === value && value.length > 0 && !/\p{Cc}/u.test(value) && !unseen.test(value), 'Use one line of text'),
  body: z.string().max(8_000).refine(value => !unseen.test(value)), draft: z.boolean(),
});
export type RemotePullRequest = z.infer<typeof RemotePullRequestSchema>;
/** The text whose SHA-256 the device signs, so that a host can't change a word after the press. */
export const remotePullRequestText = ({ base, body, draft, head, title }: RemotePullRequest) => JSON.stringify({ base, body, draft, head, title });

/**
 * `project` is the one the host names in `workspace.access`, and only after
 * this device's person agreed to it for that repository on that host: a host
 * could otherwise name any repository they can reach. A new name asks again.
 */
export const RemoteGithubIntentSchema = z.strictObject({
  format: z.literal(1), hostId: uuid, profileId: uuid,
  /** The operation it travels with. The control plane answers each one once. */
  operationId: uuid,
  use: z.enum(['push', 'fetch', 'pull-request']), project: RemoteGithubProjectSchema,
  at: z.int().nonnegative(),
  /** For a pull request: the SHA-256 of `remotePullRequestText`. */
  pullRequest: b64url(32).optional(),
}).refine(intent => (intent.use === 'pull-request') === (intent.pullRequest !== undefined));
export type RemoteGithubIntent = z.infer<typeof RemoteGithubIntentSchema>;

/** The intent's exact text, and the pairing's device key over `<context>\0<text>`. */
export const RemoteSignedIntentSchema = z.strictObject({
  payload: z.string().min(2).max(1024), deviceKey: RemoteDeviceKeySchema, signature: b64url(64),
});
export type RemoteSignedIntent = z.infer<typeof RemoteSignedIntentSchema>;

/** Some of the workspace's files, by their first names. */
const someFiles = z.strictObject({ count: z.int().nonnegative(), names: z.array(z.string().regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,200}$/u)).max(3) });
export type RemoteSomeFiles = z.infer<typeof someFiles>;
export const remoteSomeFilesText = ({ count, names }: RemoteSomeFiles) => names.join(', ') + (count > names.length ? ` and ${count - names.length} more` : '');
/** What a card about a pull request stands for. The device shows and signs `project` and `pullRequest`. `files` is only the host's word. */
export const RemotePublishRequestSchema = z.strictObject({
  project: RemoteGithubProjectSchema, pullRequest: RemotePullRequestSchema,
  /** `added`: new to Git. `leftOut`: new, but never shown in Changes, such as one named like a secret. */
  files: z.strictObject({ committed: z.int().nonnegative(), added: someFiles, leftOut: someFiles }),
});
export type RemotePublishRequest = z.infer<typeof RemotePublishRequestSchema>;
/** With Allow: one intent to push, one to open it. */
export const RemotePublishConsentSchema = z.strictObject({ push: RemoteSignedIntentSchema, pullRequest: RemoteSignedIntentSchema });
export type RemotePublishConsent = z.infer<typeof RemotePublishConsentSchema>;

/** Sent as `RemoteSignedText`, signed by the host's key, as a directory request is. */
export const RemoteGithubRequestSchema = z.strictObject({
  format: z.literal(1), hostId: uuid, profileId: uuid, intent: RemoteSignedIntentSchema,
  /** Beside an intent for one. The control plane compares it with the digest the device signed. */
  pullRequest: RemotePullRequestSchema.optional(),
  /** Beside one to push, from a workspace that goes on with a branch of GitHub's: that branch. Refused while it is the default one. */
  branch: RemoteGithubBranchSchema.optional(),
});
export type RemoteGithubRequest = z.infer<typeof RemoteGithubRequestSchema>;

/**
 * A refusal is the control plane's or GitHub's decision about this person.
 * `not-allowed`: a member without Push on this machine; the host answers
 * `capability-not-granted`, since `not-a-member` makes an app delete what it
 * saved. A personal machine has no projects, and its owner may always ask. An
 * outage, a rate limit or a repeated operation is an HTTP error instead, and
 * the host answers `github-unavailable`: it must never read as lost access.
 */
export const RemoteGithubReplySchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('token'), token: z.string().regex(/^[A-Za-z0-9_.-]{10,2048}$/),
    expiresInMs: z.int().positive().max(REMOTE_GITHUB_TOKEN_MS),
  }),
  /** `existing`: this branch already had an open one, which stays as it is. */
  z.strictObject({ state: z.literal('pull-request'), number: z.int().positive(), url: z.url({ protocol: /^https$/ }).max(512), existing: z.boolean() }),
  z.strictObject({ state: z.literal('refused'), reason: z.enum(['not-a-member', 'not-allowed', 'github-app-required', 'repository-refused', 'device-clock-wrong', 'default-branch',
    'pull-request-empty', 'pull-request-refused']) }),
]);
export type RemoteGithubReply = z.infer<typeof RemoteGithubReplySchema>;

/**
 * A person's word for one repository on one computer of their own: that computer may use GitHub there as them, for
 * `git` and `gh`, without a press each time. Their device signs it, and it counts while Zeros lists that device for the
 * computer, for REMOTE_GITHUB_STANDING_MS at most. Another repository needs another one.
 */
export const RemoteGithubStandingSchema = z.strictObject({
  format: z.literal(1), hostId: uuid, profileId: uuid, project: RemoteGithubProjectSchema, at: z.int().nonnegative(),
});
export type RemoteGithubStanding = z.infer<typeof RemoteGithubStandingSchema>;

/** Sent as `RemoteSignedText`, signed by the host's key: one access under such a permission. Each `operationId` is answered once. */
export const RemoteGithubUseSchema = z.strictObject({
  format: z.literal(1), hostId: uuid, profileId: uuid, operationId: uuid, at: z.int().nonnegative(), standing: RemoteSignedIntentSchema,
  /** For a push, as in RemoteGithubRequestSchema. */
  branch: RemoteGithubBranchSchema.optional(),
});
export type RemoteGithubUse = z.infer<typeof RemoteGithubUseSchema>;

/**
 * `ended`: the permission counts no longer, or that device isn't listed there any more; the person's app signs another.
 * `switched-off`: they switched GitHub off for all their computers. An outage is an HTTP error, as above.
 */
export const RemoteGithubUseReplySchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('token'), token: z.string().regex(/^[A-Za-z0-9_.-]{10,2048}$/),
    expiresInMs: z.int().positive().max(REMOTE_GITHUB_TOKEN_MS),
  }),
  z.strictObject({ state: z.literal('refused'), reason: z.enum(['ended', 'switched-off', 'github-app-required', 'repository-refused', 'device-clock-wrong', 'computer-clock-wrong', 'default-branch']) }),
]);
export type RemoteGithubUseReply = z.infer<typeof RemoteGithubUseReplySchema>;

/** Whether the signed-in person lets their own computers use GitHub. */
export const RemoteGithubSwitchSchema = z.strictObject({ enabled: z.boolean() });
export type RemoteGithubSwitch = z.infer<typeof RemoteGithubSwitchSchema>;

/**
 * What a signed-in person asks Zeros about the pull request of one workspace's branch, on a computer they may use now.
 * Zeros looks on GitHub as them. The host takes no part and hears nothing.
 */
const which = { hostId: uuid, project: RemoteGithubProjectSchema, head: RemoteGithubBranchSchema };
export const RemotePullRequestLookSchema = z.strictObject(which);
export type RemotePullRequestLook = z.infer<typeof RemotePullRequestLookSchema>;
/** The open one, or else the newest. Never its title or text. */
export const RemotePullRequestStateSchema = z.strictObject({
  pullRequest: z.strictObject({ number: z.int().positive(), state: z.enum(['open', 'draft', 'merged', 'closed']) }).nullable(),
});
export type RemotePullRequestState = z.infer<typeof RemotePullRequestStateSchema>;

const commit = z.string().regex(/^[0-9a-f]{40}$/), prNumber = z.int().positive().max(2_147_483_647);
/** Both commits as the person saw them. Once GitHub has another one, nothing is changed. */
const seen = { prNumber, headSha: commit, baseSha: commit };
const mergeMethod = z.enum(['squash', 'merge', 'rebase']);
/**
 * The same person reads that pull request, or changes it, by the names and with the answers of `cloud-github-pr.ts`.
 * GitHub decides what they may do there. Zeros asks first for what a push asks for: that they may publish on this computer.
 */
export const RemotePullRequestActionSchema = z.discriminatedUnion('op', [
  z.strictObject({ ...which, op: z.literal('gh.prGet'), params: z.strictObject({ prNumber }) }),
  z.strictObject({ ...which, op: z.literal('gh.prChecks'), params: z.strictObject({ prNumber }) }),
  z.strictObject({ ...which, op: z.literal('gh.prMarkReady'), params: z.strictObject(seen) }),
  z.strictObject({ ...which, op: z.literal('gh.prMerge'), params: z.strictObject({ ...seen, method: mergeMethod, deleteBranch: z.boolean().optional() }) }),
  z.strictObject({ ...which, op: z.literal('gh.prAutoMerge'), params: z.strictObject({ ...seen, enable: z.boolean(), method: mergeMethod.optional() }) }),
]);
export type RemotePullRequestAction = z.infer<typeof RemotePullRequestActionSchema>;

/** The same for what a new workspace there can go on with. The answer is what Cloud's own menu gets. */
export const RemoteGithubSourcesLookSchema = z.discriminatedUnion('kind', [
  z.strictObject({ hostId: uuid, project: RemoteGithubProjectSchema, kind: z.enum(['branches', 'pulls']) }),
  z.strictObject({ hostId: uuid, project: RemoteGithubProjectSchema, kind: z.literal('issues'), search: GithubIssueSearchSchema.optional() }),
  z.strictObject({ hostId: uuid, project: RemoteGithubProjectSchema, kind: z.literal('issue'), number: GithubIssueNumberSchema }),
]);
export type RemoteGithubSourcesLook = z.infer<typeof RemoteGithubSourcesLookSchema>;

export const remoteGithubSigned = (context: keyof typeof REMOTE_GITHUB_CONTEXTS, payload: string) =>
  new TextEncoder().encode(`${REMOTE_GITHUB_CONTEXTS[context]}\0${payload}`);

/** The signed intent, only if it says exactly what this device asked this host for. The signature is checked separately. */
export function remoteGithubIntent(signed: RemoteSignedIntent, asked: Omit<RemoteGithubIntent, 'format' | 'at'> & { deviceKey: string }): RemoteGithubIntent | null {
  let value: unknown;
  try { value = JSON.parse(signed.payload); } catch { return null; }
  const parsed = RemoteGithubIntentSchema.safeParse(value);
  if (!parsed.success || signed.deviceKey !== asked.deviceKey) return null;
  const intent = parsed.data;
  return (['hostId', 'profileId', 'operationId', 'use', 'project', 'pullRequest'] as const).every(name => intent[name] === asked[name]) ? intent : null;
}
