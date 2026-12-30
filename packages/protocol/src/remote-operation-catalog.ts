import { z } from 'zod';

/**
 * What a host can do, for a session that negotiated `operation-catalog`
 * (remote-agents.ts). It is information, never permission: the host still
 * takes each operation's capability from its own table and checks the grant.
 * The list is the same for every caller, so it says nothing of what a
 * particular person may use or see. A host without the capability has
 * exactly `REMOTE_BASE_OPERATIONS`, each at revision 1.
 */
export const REMOTE_OPERATION_CATALOG_READ = 'session.operations';

const distinct = (values: readonly unknown[]) => new Set(values).size === values.length;
export const RemoteOperationNameSchema = z.string().max(64).regex(/^(?:[A-Za-z][A-Za-z_]*(?:\.[A-Za-z]+)?|mcp\.gateway\.status)$/);

/**
 * Why an operation can't run here, decided before a receipt or an effect.
 * `not-in-this-version`: the host doesn't know it, or not in the revision asked for.
 * `not-set-up`: the host's owner must install or turn on something, which `detail` names.
 * `not-on-this-placement`: deliberately never offered here.
 * What a person may do is refused separately, by the host's own checks.
 */
export const OperationUnavailableReasonSchema = z.enum(['not-in-this-version', 'not-set-up', 'not-on-this-placement']);
/** A fixed name such as `git-lfs`, never a path, a message or anything else read from the machine. */
const detail = z.string().max(64).regex(/^[a-z][a-z0-9-]*$/);
export const UnsupportedOperationSchema = z.strictObject({
  operation: RemoteOperationNameSchema, reason: OperationUnavailableReasonSchema, detail: detail.optional(),
});
export type UnsupportedOperation = z.infer<typeof UnsupportedOperationSchema>;

/** Counts the changes to one operation's params. A host keeps accepting every earlier revision. */
const revision = z.int().min(1).max(1000);
export const OperationCatalogSchema = z.strictObject({
  operations: z.array(z.discriminatedUnion('state', [
    z.strictObject({
      operation: RemoteOperationNameSchema, revision, state: z.literal('available'),
      /** Set where no receipt is kept, so a lost answer can't be looked up or the change sent again. */
      receipt: z.literal('none').optional(),
    }),
    UnsupportedOperationSchema.extend({ revision, state: z.literal('unavailable') }),
  ])).max(256).refine(rows => distinct(rows.map(row => row.operation)), 'Each operation once'),
});
export type OperationCatalog = z.infer<typeof OperationCatalogSchema>;

/** Revisions above 1. The revision goes no further than the check before sending: no request, and so no receipt digest, carries it. */
export const REMOTE_OPERATION_REVISIONS: Readonly<Record<string, number>> = Object.freeze({
  /** `cloneAgain` asks for a separate checkout even when the host has a match. */
  'repository.prepare': 2,
  /** `includeUntracked`. */
  'git.merge': 2,
  /** Rebase, cherry-pick and revert as well as merge. */
  'git.continue': 2,
  /** Rebase as well as merge, cherry-pick and revert. */
  'git.abort': 2,
  /** `modeId` and `modelId`, so a waiting message keeps the ones it was sent with. 3: `effort` and `speed` too.
   * 4: `replaces`, one's own waiting message, whose place it takes. 5: `rewinds`, where the chat goes on from.
   * 6: `attachments`, where `chats.attach` is offered. */
  AGENT_PROMPT: 6,
  /** `replaces`: the message was waiting, and leaves the queue once the turn has it. 3: `attachments`, as above. */
  AGENT_STEER: 3,
  /** `hold`: nothing starts from that message on while its sender changes it. */
  AGENT_UNQUEUE: 2,
  /** `effort` and `speed`. */
  AGENT_SET_MODEL: 2,
  /** `speeds`: how fast each model can answer, which an earlier app can't parse. 3: `coming`. */
  'agents.list': 3,
  /** `carried`: the app only carries it for another computer. 3: it finds a named model with or without the mark for a long context. */
  'agent.handover': 3,
  'agent.handoverApart': 3,
  /** 2: the app can say how that work stands, and stop it. 3: Cloud is a place for it too. 4: and which of it is over. 5: and whether agents may go on without the person. */
  'handout.open': 5,
  /** `ends`: when that work was over. */
  'agent.handoverState': 2,
  'hostUpdate.start': 2,
  /** `includeBlockers`: counts of work holding up an update. */
  'hostUpdate.show': 2,
  /** `before`: the messages this device sent the chat before Stop that may still be on their way. */
  AGENT_CANCEL: 2,
  /** `includeTargets`: without the commit it names, a branch or tag can't be deleted or renamed. */
  'git.branches': 2,
  'git.tagList': 2,
  /** `installs`: whether Zeros can install an agent there, how far it is and how the last one ended. 3: `command`. */
  'hostAgents.list': 3,
  /** `continues`: a branch of GitHub's that the workspace goes on with. `github`: this person's word for one fetch. */
  'workspace.create': 2,
  /** `intent`, on an enrolled host. */
  'git.fetch': 2,
  'git.push': 2,
  /** 2: `published`, the branch's own name on GitHub. From then on a fetch, a push and a merge take it as `branch`.
   * 3: `tracking`, how far it and the workspace are apart, and whether agents there can push it. */
  'git.target': 3,
  /** `path`: one file's change, so a large file never hides another. */
  'git.diff': 2,
  /** `offset` and `limit`; `includeUntracked`, only for a device its owner allowed them. */
  'git.status': 3,
  /** `staged` removes a reviewed addition from the index and the worktree together. */
  'git.clean': 2,
  /** `includeCompaction`: how long "Compact now" really takes there, and how it ended. */
  'chats.agent': 2,
  /** `includeChoice`: the chat's mode and model, which an earlier app can't parse. 3: `includeEffort`, its effort and speed with them. 4: `includeReason`. 5: `whole`. */
  'chats.queue': 5,
  /** `candidates`: who the workspace's owner could share it with. */
  'workspace.access': 2,
  /** `archived`: those as well, and which ones this person may archive or restore (remote-archive.ts). */
  'workspace.list': 2,
  // Checks separate repositories, including ignored folders. Counts only when requested.
  'workspace.archive': 2,
  'workspace.restore': 2,
  'workspace.setupInfo': 2,
  'workspace.rerunSetup': 2,
  /** `command` runs in a terminal that no list shows until a create names it. A host whose shells can't stays at 1. */
  PTY_CREATE: 2,
  /** `stop`: only that command. */
  PTY_KILL: 2,
  /** `command`: what that command printed, and how it ended. */
  PTY_LIST: 2,
});

/** What every host offers from before the catalogue. Closed: a later operation is only ever announced. */
export const REMOTE_BASE_OPERATIONS: readonly string[] = Object.freeze([
  'checkout.list', 'checkout.read', 'checkout.write', 'checkout.create', 'checkout.rename', 'checkout.delete', 'checkout.upload',
  'workspace.get', 'workspace.list', 'workspace.create',
  'chats.list', 'chats.titleSeeds', 'chats.summariesForFolder', 'chats.upsert', 'messages.window', 'messages.search',
  'git.status', 'git.changeCounts', 'git.changeLineCounts', 'git.hasChanges', 'git.diff', 'git.show', 'git.blame', 'git.log',
  'git.branches', 'git.remoteBranches', 'git.listAllBranches', 'git.stashList', 'git.tagList',
  'git.stage', 'git.unstage', 'git.commit', 'git.createBranch', 'git.checkoutBranch', 'git.merge', 'git.abort', 'git.continue',
  'git.tagCreate', 'git.fetch', 'git.push',
  'AGENT_PROMPT', 'AGENT_CANCEL', 'AGENT_SET_MODE', 'AGENT_SET_MODEL',
  'agents.list', 'agents.signIn', 'AGENT_SIGN_IN', 'AGENT_SIGN_IN_LINK', 'AGENT_SIGN_IN_CANCEL',
  'PTY_CREATE', 'PTY_WRITE', 'PTY_RESIZE', 'PTY_KILL', 'PTY_LIST',
  'repository.prepare', 'repository.cancelPrepare',
]);

/**
 * Registered names no host serves: a host opens and resumes provider sessions
 * itself, so a client never holds one; warming up a create is a Local
 * speed-up; and an older page is `messages.window` with a cursor.
 */
export const REMOTE_EXCLUDED_OPERATIONS: readonly string[] = Object.freeze([
  'AGENT_NEW_SESSION', 'AGENT_LOAD_SESSION', 'AGENT_CLOSE_SESSION', 'workspace.prepareCreate', 'messages.windowOlder',
]);

// ── What a destructive operation must match ─────────────

const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

/** One spelling for an index path on every host. No alternate streams, Windows device names, directory selectors, metadata or abbreviated aliases. */
export const RemoteCheckoutPathSchema = z.string().min(1).max(2048).refine(value =>
  !/[\uD800-\uDFFF]/u.test(value) && !/[\\:]/.test(value) && !Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
  value.split('/').every(part => part && !/[. ]$/.test(part) &&
    !/^(?:\.git|\.zeros|git~[0-9]+)$/i.test(part) &&
    !/^(?:aux|nul|con|prn|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)));

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
const patch = z.string().min(1).max(96 * 1024).refine(value =>
  !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value) && utf8Bytes(value) <= 96 * 1024);
const refName = z.string().min(1).max(255).regex(/^(?!-)[A-Za-z0-9._/-]+$/).refine(value => !value.includes('..'));
const newRefName = z.string().min(1).max(160).regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/).refine(value =>
  value !== 'HEAD' && !value.includes('..') && value.split('/').every(part =>
    part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')));

const index = { expectedIndexFingerprint: digest };
/** Every path is named, and `expectedDigests[i]` is the file at `paths[i]` as the person saw it, or null for one that is absent. */
const files = <T extends z.ZodType>(seen: T) => ({ paths: z.array(RemoteCheckoutPathSchema).min(1).max(50)
  .refine(list => distinct(list) && list.join('').length <= 8192), expectedDigests: z.array(seen).min(1).max(50), ...index });
const paired = (input: { paths: string[]; expectedDigests: unknown[] }) => input.paths.length === input.expectedDigests.length;
const hunk = z.strictObject({ path: RemoteCheckoutPathSchema, patch, expectedDigest: digest.nullable(), ...index });
const history = z.strictObject({ expectedTarget: oid, expectedHead: oid, ...index });

/**
 * The params of the Git changes no host serves yet, for the host and its
 * clients to share. The host compares them inside its Git lock, right before
 * the effect: a mismatch refuses with nothing changed. A hard reset, a forced
 * branch deletion and a clean without paths have no form here.
 */
export const REMOTE_GIT_CHANGE_PARAMS = {
  'git.stageHunk': hunk,
  'git.unstageHunk': hunk,
  'git.discardHunk': hunk,
  'git.discard': z.strictObject(files(digest.nullable())).refine(paired),
  /** `expectedSource` is the commit the content comes from, never a name that can move. */
  'git.restore': z.strictObject({ ...files(digest.nullable()), expectedSource: oid, staged: z.boolean().optional() }).refine(paired),
  'git.clean': z.strictObject({ ...files(digest), staged: z.literal(true).optional() }).refine(paired).refine(input => !input.staged || input.paths.length === 1),
  'git.reset': z.strictObject({ mode: z.enum(['soft', 'mixed']), ...history.shape }),
  'git.rebase': history,
  'git.revert': history,
  'git.cherryPick': history,
  'git.stashSave': z.strictObject({ message: z.string().min(1).max(1024).refine(value => !/[\0\r\n]/.test(value)).optional(), ...index }),
  /** A stash is named by its commit: its position moves whenever anyone else stashes. */
  'git.stashPop': z.strictObject({ expectedStash: oid, expectedHead: oid, ...index }),
  'git.stashApply': z.strictObject({ expectedStash: oid, expectedHead: oid, ...index }),
  'git.stashDrop': z.strictObject({ expectedStash: oid }),
  'git.deleteBranch': z.strictObject({ name: refName, expectedTarget: oid }),
  'git.renameBranch': z.strictObject({ name: refName, to: newRefName, expectedTarget: oid }),
  /** `expectedTarget` is what the tag itself names: an annotated tag's own object, not its commit. */
  'git.tagDelete': z.strictObject({ name: refName, expectedTarget: oid }),
} as const;

/** Revision 2 of `git.continue` and `git.abort`. A rebase can stop with no commit to name; the others can't. */
export const RemoteGitInProgressParamsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('rebase'), expectedTarget: oid.nullable(), ...index }),
  z.strictObject({ kind: z.enum(['merge', 'cherry-pick', 'revert']), expectedTarget: oid, ...index }),
]);
/** Revision 2 of `git.branches` and `git.tagList`. When asked for, the reply's `targets[i]` is what `names[i]` names. */
export const RemoteRefListParamsSchema = z.strictObject({ includeTargets: z.literal(true).optional() });
export const RemoteRefTargetsSchema = z.array(oid).max(200);
