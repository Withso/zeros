/**
 * Real provider sessions on a remote host: the agents a host reports, what a
 * session needs of its owner, and the shapes of the agent activity, permission
 * options and outcomes a host may offer to a session that negotiated agent
 * sessions (`session.capabilities`, below). Schemas are strict and bounded so
 * either side can refuse anything else.
 */
import { z } from 'zod';
import { messageSearchInput } from './message-search';
import { RemoteSenderSchema } from './remote-people';
import type { PermissionOptionKind, ToolCallStatus, ToolKind } from './agent-events';
import {
  authorizeRemote,
  remoteGrantStanding,
  type RemoteCapability,
  type RemoteDecision,
  type RemoteGrant,
  type RemotePrincipal,
} from './remote-host';

// ── Session capabilities ────────────────────────────────

/**
 * Agent sessions are negotiated per connection, never implied by a version:
 * a Relay session's version 4 is the Relay protocol's. Right after admission,
 * before it resumes or asks for a snapshot, a controller may send one read,
 * `session.capabilities`, announcing what it speaks. The host accepts what it
 * also implements and records that on the session alone, for that connection
 * only. A host from before this answers `unknown-operation` and keeps the
 * session, and a controller that announces nothing sends nothing, so either
 * side of any age works with the other.
 */
export const REMOTE_SESSION_CAPABILITIES_READ = 'session.capabilities';
/**
 * The read a session that negotiated `relay-recovery` sends for its
 * controller's Relay recovery pass (`RelayRecoveryPassResultSchema` in
 * relay/passes.ts), naming the pass it holds, if any, in `held`. The host
 * answers `current` while `held` is the controller's live pass and lasts
 * beyond `REMOTE_RELAY_RECOVERY_RENEW_MS` (or as long as the grant), with no
 * Relay write. Otherwise it answers a new pass, which replaces every earlier
 * one. So a controller asks at each session start: an answer it lost leaves
 * it holding a revoked pass, which the next session replaces.
 */
export const REMOTE_RELAY_RECOVERY_PASS_READ = 'relay.recoveryPass';
export const RemoteRelayRecoveryPassParamsSchema = z.object({
  held: z.string().regex(/^[A-Za-z0-9_-]{22}$/).optional(),
}).strict();
/** A recovery pass this close to its end is replaced at the next session start. */
export const REMOTE_RELAY_RECOVERY_RENEW_MS = 30 * 24 * 60 * 60_000;
/**
 * `agent-sessions`: provider activity (`update`), every stop reason, sign-ins (terminal and link) and `lastSignIn`.
 * `transcript-binding`: a transcript page can name its repository and generation for a final host confirmation.
 * `relay-recovery`: the session may read its controller's Relay recovery pass (`REMOTE_RELAY_RECOVERY_PASS_READ`), on a
 * host whose Relay room keeps them.
 * `repository-preparation`: `repository.prepare` and `repository.cancelPrepare` (remote-repositories.ts), only for a
 * controller that holds the permission on a host whose owner chose a clone folder.
 * `grant-updates`: the host sends the grant as it stands (`RemoteGrantUpdateSchema` in remote-pairing.ts) once at the
 * start and after each change that keeps its epoch. A change of epoch still ends the session.
 * `authority`: people, sharing, senders and the durable queue (remote-authority.ts). On a host someone enrolled, a session
 * without it is refused with `update-required`.
 * `operation-catalog`: the session may read which operations the host supports (remote-operation-catalog.ts).
 * `publish-requests`: a permission request may carry the pull request it is about (`RemotePublishRequestSchema` in
 * remote-github.ts), and Allow then carries what the device signed for it.
 * `questions`: a question may carry its choices, and several may be asked at once (remote-questions.ts).
 * `agent-modes`: an agent's row names every mode this person may choose, and the one their next chat with it starts in.
 * Every other session knows only the ones that ask.
 * `question-notes`: a single choice can travel with the person’s own text.
 * `permission-options`: a permission request may carry the choices it takes, and an answer then names one of them.
 * `chat-rewinds`: pages of a chat come without what somebody took back, and say so (remote-rewinds.ts).
 *
 * `interruptions`: an interrupted reply can carry a short reason on its done event and history entry.
 * One announcement names at most eight. A session may send a second one before it resumes; a host from before
 * `questions` refuses that one alone, so what such a host needs stands in the first.
 */
export const RemoteSessionCapabilitySchema = z.enum(['agent-sessions', 'relay-recovery', 'transcript-binding', 'repository-preparation', 'grant-updates', 'authority', 'operation-catalog', 'publish-requests', 'questions', 'agent-modes', 'permission-options', 'chat-rewinds', 'chat-focus', 'question-notes', 'interruptions']);
/** One connection's complete selection. Null restores unrestricted delivery, [] leaves only status and decisions live. */
const chatAddress = z.strictObject({ workspaceId: z.uuid(), chatId: z.uuid() });
export const RemoteChatFocusSchema = z.array(chatAddress).max(64).nullable();
export type RemoteChatFocus = z.infer<typeof RemoteChatFocusSchema>;
export const RemoteDeferredEventSchema = chatAddress.extend({ kind: z.literal('deferred'), turnId: z.uuid() });

export type RemoteSessionCapability = z.infer<typeof RemoteSessionCapabilitySchema>;
/** Names a later controller may announce: a host ignores any it doesn't implement. */
const capabilityName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const REMOTE_SESSION_CAPABILITIES_AT_ONCE = 8;
export const REMOTE_SESSION_CAPABILITY_ROUNDS = 2;
export const RemoteSessionCapabilitiesParamsSchema = z.object({ announce: z.array(capabilityName).min(1).max(REMOTE_SESSION_CAPABILITIES_AT_ONCE) }).strict();
export const RemoteSessionCapabilitiesResultSchema = z.object({ accepted: z.array(RemoteSessionCapabilitySchema).max(REMOTE_SESSION_CAPABILITIES_AT_ONCE) }).strict();
export type RemoteSessionCapabilitiesResult = z.infer<typeof RemoteSessionCapabilitiesResultSchema>;

/** What a host accepts: each name both announced and implemented, once, in the host's order. */
export function acceptedSessionCapabilities(announced: readonly string[], implemented: readonly RemoteSessionCapability[]): RemoteSessionCapability[] {
  return implemented.filter(name => announced.includes(name));
}

export const REMOTE_AGENT_PROVIDERS = ['claude', 'codex', 'cursor', 'opencode', 'antigravity'] as const;
export const RemoteAgentProviderSchema = z.enum(REMOTE_AGENT_PROVIDERS);
export type RemoteAgentProvider = z.infer<typeof RemoteAgentProviderSchema>;

/**
 * What a real provider session, or a provider sign-in, needs of its owner in
 * one repository. A provider's own tools run as the host account, and files a
 * controller can edit (hooks, rules, plugins) can run at session start, so
 * Run agent alone would let Edit reach unsandboxed execution.
 */
export const REMOTE_AGENT_CAPABILITIES = Object.freeze(
  ['run-agent', 'read', 'edit', 'terminal'] as const satisfies readonly RemoteCapability[],
);

/** Whether the principal holds every capability a real provider session needs in this repository. */
export function authorizeRemoteAgent(
  grant: RemoteGrant | undefined,
  principal: RemotePrincipal,
  repositoryId: string,
  now: number,
): RemoteDecision {
  for (const capability of REMOTE_AGENT_CAPABILITIES) {
    const decision = authorizeRemote(grant, principal, repositoryId, capability, now);
    if (!decision.ok) return decision;
  }
  return { ok: true };
}

/** The granted repositories in which the principal holds every listed capability; none for a grant that no longer stands. */
export function remoteRepositoriesWith(
  grant: RemoteGrant | undefined,
  principal: RemotePrincipal,
  capabilities: readonly RemoteCapability[],
  now: number,
): string[] {
  if (!grant || !remoteGrantStanding(grant, principal, now).ok) return [];
  return Object.keys(grant.repositories).filter(repositoryId =>
    capabilities.every(capability => authorizeRemote(grant, principal, repositoryId, capability, now).ok));
}

const time = z.number().int().nonnegative().safe();
const label = z.string().min(1).max(256);
/**
 * A version as a provider CLI reports it (the Local probe's match): two or
 * three numeric parts and an optional suffix, such as `0.176.0-alpha.2` or
 * Cursor's `2025.11.06-8fe8a63`.
 */
export const RemoteAgentVersionSchema = z.string().max(96).regex(/^\d{1,6}\.\d{1,6}(?:\.\d{1,6})?(?:[-+][0-9A-Za-z._-]{1,64})?$/);
const semver = RemoteAgentVersionSchema;
/** Provider-chosen identifiers (models, option ids): printable, no whitespace or control characters. */
const nativeId = z.string().min(1).max(128).regex(/^[\x21-\x7e]+$/);

/** A provider permission mode as its Local adapter names it (for example default, acceptEdits, plan). */
export const RemoteAgentModeIdSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);

/**
 * Where the runtime a host would start comes from, in the Local adapters'
 * resolution order: `packaged` ships with the host, `managed` is a pinned
 * download in the host profile, `bundled` comes from a source checkout's
 * dependencies, `installed` is the CLI in the host account.
 */
export const RemoteAgentRuntimeSourceSchema = z.enum(['override', 'packaged', 'managed', 'bundled', 'installed']);

export const RemoteAgentSignInSchema = z.enum(['signed-in', 'signed-out', 'configured', 'not-configured', 'unverified', 'unavailable']);
export type RemoteAgentSignIn = z.infer<typeof RemoteAgentSignInSchema>;

/**
 * Why a provider can't start a session now. An empty list means it can.
 * `untrusted-location`: the CLI is in a folder, or is a file, that someone
 * other than the host account or root could change.
 */
export const RemoteAgentUnavailableSchema = z.enum([
  'not-installed', 'unsupported-version', 'unsupported-platform', 'signed-out', 'unverified', 'not-allowed', 'changed',
  'needs-opt-in', 'untrusted-location',
]);

const distinct = (values: readonly string[]) => new Set(values).size === values.length;

/**
 * How the last sign-in from a controller ended, as the host's check after it
 * found the login, never by the provider's exit code. `keychain-locked`:
 * Claude Code on macOS finished but saved no login, which happens when the
 * login Keychain is locked, as it is for a host started over SSH.
 * `device-code-unavailable`: Codex refused its device-code sign-in, which a
 * ChatGPT workspace can turn off.
 */
export const RemoteAgentSignInOutcomeSchema = z.enum(['signed-in', 'signed-out', 'keychain-locked', 'device-code-unavailable']);
export type RemoteAgentSignInOutcome = z.infer<typeof RemoteAgentSignInOutcomeSchema>;

/** What a controller tells the person about a sign-in outcome. */
export const REMOTE_AGENT_SIGN_IN_OUTCOME_TEXT: Readonly<Record<RemoteAgentSignInOutcome, string>> = Object.freeze({
  'signed-in': 'Signed in on this host.',
  'signed-out': "The host still isn't signed in. Try again.",
  'keychain-locked': "Claude Code finished, but the host's login Keychain is locked, so no login was saved. "
    + 'Unlock it on the host, or start the host from a logged-in session, then sign in again.',
  'device-code-unavailable': "Codex couldn't use device-code sign-in. A ChatGPT workspace admin may have turned it off. "
    + 'Ask them to allow it, or sign in with an API key on the host.',
});

// ── Sign-in links ───────────────────────────────────────

/**
 * A sign-in with no terminal: the host runs the provider's own login, which
 * gives it an address and a one-time code, and a controller shows them so the
 * person finishes on any device. `AGENT_SIGN_IN_LINK` starts one and names
 * it; the `agents.signIn` read answers its link while it waits, then how it
 * ended; `AGENT_SIGN_IN_CANCEL` ends it early. Only that read carries the
 * link and code, so the host's receipt ledger never records them.
 *
 * Each provider's link is pinned here, one entry per provider, so neither side
 * shows an address its provider doesn't use. Codex 0.175.0's app-server
 * `account/login/start` (`chatgptDeviceCode`) answers this address and code.
 * The Cursor SDK 1.5.6 login (`Cursor.auth.login`) gives one address with no
 * code: its challenge and id are what sign the host in, so that address is as
 * secret as a code and is never logged or kept.
 *
 * A device code signs the host in to whichever account enters it, and hands
 * that host's login to whoever started the code. A controller that shows a
 * link must name the host and say "Only continue if you started this sign-in
 * on <host>".
 */
export const RemoteAgentSignInLinkSchema = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('codex'),
    url: z.literal('https://auth.openai.com/codex/device'),
    code: z.string().regex(/^[A-Z0-9-]{4,32}$/),
  }).strict(),
  z.object({
    provider: z.literal('cursor'),
    url: z.string().regex(
      /^https:\/\/cursor\.com\/loginDeepControl\?challenge=[A-Za-z0-9_-]{43}&uuid=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}&mode=login&redirectTarget=sdk$/,
    ),
  }).strict(),
]);
export type RemoteAgentSignInLink = z.infer<typeof RemoteAgentSignInLinkSchema>;
export const RemoteAgentLinkProviderSchema = z.enum(
  RemoteAgentSignInLinkSchema.options.map(option => option.shape.provider.value) as ['codex', 'cursor'],
);
export type RemoteAgentLinkProvider = z.infer<typeof RemoteAgentLinkProviderSchema>;

const canonicalId = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase form of this id');
export const RemoteAgentSignInLinkParamsSchema = z.object({ provider: RemoteAgentLinkProviderSchema }).strict();
export const RemoteAgentSignInLinkResultSchema = z.object({ signInId: canonicalId, expiresAt: time }).strict();
export const RemoteAgentSignInCancelParamsSchema = z.object({ signInId: canonicalId }).strict();
export const RemoteAgentSignInCancelResultSchema = z.object({ cancelled: z.boolean() }).strict();
export const RemoteAgentSignInReadParamsSchema = RemoteAgentSignInCancelParamsSchema;
/**
 * A link sign-in as its controller sees it: `starting` until the provider
 * gives its link, `waiting` for the person with it, `checking` once the login
 * ended while the host checks for an account, then `ended` with the outcome
 * of that check. A null outcome: the host stopped first, or it doesn't know
 * the sign-in (another controller's, from before a restart, or long gone).
 */
export const RemoteAgentSignInStateSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('starting'), expiresAt: time }).strict(),
  z.object({ state: z.literal('waiting'), expiresAt: time, link: RemoteAgentSignInLinkSchema }).strict(),
  z.object({ state: z.literal('checking') }).strict(),
  z.object({ state: z.literal('ended'), outcome: RemoteAgentSignInOutcomeSchema.nullable() }).strict(),
]);
export type RemoteAgentSignInState = z.infer<typeof RemoteAgentSignInStateSchema>;

/** How fast a model answers: `off` is as usual. Faster costs more on the login it runs with. */
export const RemoteAgentSpeedSchema = z.enum(['off', 'fast', 'ultrafast']);
export type RemoteAgentSpeed = z.infer<typeof RemoteAgentSpeedSchema>;
/** How hard a model thinks, by the provider's own name for it. */
export const RemoteAgentEffortSchema = nativeId;
/** A model a provider lists, by the id its own list names it, with what a chat may choose for it. `speeds`: only when asked for. */
export const RemoteAgentModelSchema = z.object({
  id: nativeId, name: label, efforts: z.array(RemoteAgentEffortSchema).max(16).optional(),
  speeds: z.array(RemoteAgentSpeedSchema.exclude(['off'])).min(1).max(2).optional(),
}).strict();
export type RemoteAgentModel = z.infer<typeof RemoteAgentModelSchema>;

/**
 * One provider as the host reports it. Never names a path, digest, account or
 * plan: those stay on the host. `installed` is the CLI found in the host
 * account; `runtime` is what a session would run, which can be a packaged
 * runtime with the same account's login.
 */
/** Why the program of an agent couldn't be installed. `not-started`: it doesn't run there, or could no longer read the sign-in. */
export const RemoteAgentInstallFailureSchema = z.enum(['no-space', 'download-failed', 'not-started', 'failed']);

export const RemoteAgentRowSchema = z.object({
  provider: RemoteAgentProviderSchema,
  installed: z.object({ version: semver.nullable(), supported: z.boolean() }).strict().nullable(),
  runtime: z.object({ source: RemoteAgentRuntimeSourceSchema, version: semver.nullable(), supported: z.boolean() }).strict().nullable(),
  signIn: RemoteAgentSignInSchema,
  allowed: z.boolean(),
  /** Cursor only: the host owner accepted that it acts without asking before each action. */
  actsWithoutAsking: z.boolean().optional(),
  unavailable: z.array(RemoteAgentUnavailableSchema).max(8).refine(distinct, 'Each reason once'),
  /** When the host last pinned a changed runtime at the same path. */
  repinnedAt: time.optional(),
  models: z.array(RemoteAgentModelSchema)
    .max(128).refine(models => distinct(models.map(model => model.id)), 'Each model once').optional(),
  permissionModes: z.array(z.object({ id: RemoteAgentModeIdSchema, name: label }).strict())
    .max(16).refine(modes => distinct(modes.map(mode => mode.id)), 'Each mode once').optional(),
  /** The one a new chat of this person starts in, when that isn't the first. Only to a session that announced `agent-modes`. */
  startModeId: RemoteAgentModeIdSchema.optional(),
  /**
   * No program is there that can run, and Zeros brings its own as soon as a message needs it: the message waits for it. `failed`: how
   * the last try ended. After `cancelled` it takes another message, or a press. Only when asked for (`coming`).
   */
  coming: z.strictObject({ failed: z.enum([...RemoteAgentInstallFailureSchema.options, 'cancelled']).optional() }).optional(),
  /** The last sign-in to this provider from any controller since the host started. */
  lastSignIn: z.object({ outcome: RemoteAgentSignInOutcomeSchema, at: time }).strict().optional(),
}).strict().refine(row => row.actsWithoutAsking === undefined || row.provider === 'cursor', 'Only Cursor acts without asking');
export type RemoteAgentRow = z.infer<typeof RemoteAgentRowSchema>;

/**
 * A chat's permission mode or model, as the host saved it. The chat's next
 * turn runs with it; a turn already running keeps what it started with.
 * A null model is the provider's own default.
 */
export const RemoteAgentSetModeResultSchema = z.object({ modeId: RemoteAgentModeIdSchema, appliesTo: z.literal('next-turn') }).strict();
export const RemoteAgentSetModelResultSchema = z.object({ modelId: nativeId.nullable(), appliesTo: z.literal('next-turn') }).strict();
/**
 * A chat's saved mode and model. Null: the host's default, the first permission mode or the provider's own model.
 * `effort` and `speed`, only when asked for and chosen: without them the model runs as its provider starts it.
 */
export const RemoteAgentChoiceSchema = z.strictObject({
  modeId: RemoteAgentModeIdSchema.nullable(), modelId: nativeId.nullable(),
  effort: RemoteAgentEffortSchema.optional(), speed: RemoteAgentSpeedSchema.optional(),
});

/** `refresh` asks the host to check again rather than answer from its cache; `models` adds model lists, `speeds` how fast each can answer, `coming` which programs Zeros still brings. */
export const RemoteAgentsListParamsSchema = z.object({ refresh: z.boolean().optional(), models: z.boolean().optional(), speeds: z.literal(true).optional(), coming: z.literal(true).optional() }).strict();
export const RemoteAgentsListResultSchema = z.object({
  agents: z.array(RemoteAgentRowSchema).max(REMOTE_AGENT_PROVIDERS.length).refine(rows => distinct(rows.map(row => row.provider)), 'Each provider once'),
  checkedAt: time,
}).strict();
export type RemoteAgentsList = z.infer<typeof RemoteAgentsListResultSchema>;

const OPTION_KINDS: Record<PermissionOptionKind, true> = {
  allow_once: true, allow_always: true, allow_always_project: true, reject_once: true, reject_always: true,
};
export const RemotePermissionOptionKindSchema = z.enum(Object.keys(OPTION_KINDS) as [PermissionOptionKind, ...PermissionOptionKind[]]);

/**
 * The options a host offers by default: an answer that applies to this request only.
 * A prompt whose action was shown cut must never be answered with an "always" option: the approver didn't see all of it.
 */
export const REMOTE_ONCE_OPTION_KINDS: readonly PermissionOptionKind[] = Object.freeze(['allow_once', 'reject_once']);

export const RemotePermissionOptionSchema = z.object({ optionId: nativeId, name: label, kind: RemotePermissionOptionKindSchema }).strict();
export const RemotePermissionOptionsSchema = z.array(RemotePermissionOptionSchema).min(1).max(8)
  .refine(options => distinct(options.map(option => option.optionId)), 'Each option once');
export type RemotePermissionOption = z.infer<typeof RemotePermissionOptionSchema>;

/** An agent-sessions permission answer: one of the options the prompt offered. */
export const RemoteOptionAnswerSchema = z.object({ optionId: nativeId }).strict();

/** The option an earlier controller's allow or deny selects: the first once-only option of that kind. */
export function remoteDecisionOption(options: readonly RemotePermissionOption[], decision: 'allow' | 'deny'): string | undefined {
  const kind: PermissionOptionKind = decision === 'allow' ? 'allow_once' : 'reject_once';
  return options.find(option => option.kind === kind)?.optionId;
}

/** Capabilities a host may refuse a provider's request for, without offering it. Version 3 knows only Edit. */
export const RemoteRefusedCapabilitySchema = z.enum(['edit', 'terminal']);
export type RemoteRefusedCapability = z.infer<typeof RemoteRefusedCapabilitySchema>;

/** Shown to a version 3 session in place of a Terminal refusal. Fixed: it never carries host detail. */
export const REMOTE_TERMINAL_REFUSAL_FALLBACK_TEXT = 'Terminal was not granted for this turn.';

/** `failed`: the provider could not complete the turn. `interrupted`: the host stopped or restarted during it. */
export const RemoteStopReasonSchema = z.enum(['end_turn', 'cancelled', 'failed', 'interrupted']);
/** A later host may know more reasons. The app supplies all display text. */
export const RemoteInterruptionSchema = z.string().min(1).max(32).optional();
export type RemoteStopReason = z.infer<typeof RemoteStopReasonSchema>;

/** A session without agent sessions knows only `end_turn` and `cancelled`: any other ending reads as cancelled. */
export function remoteStopReasonFor(reason: RemoteStopReason, agentSessions: boolean): RemoteStopReason {
  return agentSessions || reason === 'end_turn' ? reason : 'cancelled';
}

const TOOL_KINDS: Record<ToolKind, true> = {
  read: true, edit: true, delete: true, move: true, search: true, list: true, web_search: true, execute: true,
  think: true, fetch: true, switch_mode: true, subagent: true, task: true, mcp: true, question: true, skill: true,
  tool_search: true, task_create: true, task_update: true, background_task: true, compaction: true,
  model_switch: true, budget_stop: true, harness_switch: true, other: true,
};
export const RemoteToolKindSchema = z.enum(Object.keys(TOOL_KINDS) as [ToolKind, ...ToolKind[]]);
const TOOL_STATUSES: Record<ToolCallStatus, true> = { pending: true, in_progress: true, completed: true, failed: true };
export const RemoteToolStatusSchema = z.enum(Object.keys(TOOL_STATUSES) as [ToolCallStatus, ...ToolCallStatus[]]);

/**
 * A path in agent activity: relative to the workspace checkout, or to the host
 * account's home as `~/…`. Hosts rewrite or drop every other path before
 * publishing, so no host folder or user name reaches a controller this way.
 */
export const RemoteAgentPathSchema = z.string().min(1).max(4096).refine(path => {
  if (path === '~' || path.includes('\0') || path.includes('\\') || /^[A-Za-z]:/.test(path)) return false;
  const relative = path.startsWith('~/') ? path.slice(2) : path;
  if (!relative || relative.startsWith('/')) return false;
  const segments = relative.split('/');
  return !segments.includes('..') && segments.some(segment => segment !== '' && segment !== '.');
}, 'Use a workspace-relative or home-relative path');

/** The most text one update carries, in UTF-16 code units per field. */
export const REMOTE_AGENT_TEXT_LIMITS = Object.freeze({ message: 32_768, title: 4096, toolText: 16_384, diff: 65_536 });
// The host transcript stores prompt text and serialized agent updates under the same byte limit.
export const REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES = 100_000;
export const REMOTE_AGENT_UPDATE_MAX_BYTES = REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES;
const utf8Length = (text: string) => new TextEncoder().encode(text).length;
export const RemoteTranscriptTextSchema = z.string().max(REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES)
  .refine(text => utf8Length(text) <= REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES, 'too-large');

export const REMOTE_HISTORY_CHAT_LIMIT = 50;
export const REMOTE_HISTORY_REPLY_BYTES = 256 * 1024;
const historyScope = { workspaceId: canonicalId, bindingGeneration: z.int().positive() };
const titleSeed = z.strictObject({
  chatId: canonicalId, seq: z.int().positive(), prompt: RemoteTranscriptTextSchema, answered: z.boolean(),
});
const chatSummary = z.strictObject({
  chatId: canonicalId, title: z.string().max(4096), agentId: z.string().max(256).nullable(), summary: RemoteTranscriptTextSchema,
  userMessageCount: z.int().positive(), lastMessageAt: time,
});
const fitsHistory = (value: unknown) => utf8Length(JSON.stringify(value)) <= REMOTE_HISTORY_REPLY_BYTES;
export const remoteHistoryResults = {
  'chats.titleSeeds': z.strictObject({ ...historyScope, seeds: z.array(titleSeed).max(REMOTE_HISTORY_CHAT_LIMIT) }).refine(fitsHistory),
  'chats.summariesForFolder': z.strictObject({ ...historyScope, summaries: z.array(chatSummary).max(REMOTE_HISTORY_CHAT_LIMIT) }).refine(fitsHistory),
};
export type RemoteHistoryResult = z.infer<(typeof remoteHistoryResults)[keyof typeof remoteHistoryResults]>;

export function answersRemoteHistory(result: RemoteHistoryResult, workspaceId: string, params: { chatIds?: string[]; excludeChatId?: string }): boolean {
  const rows = 'seeds' in result ? result.seeds : result.summaries;
  return result.workspaceId === workspaceId && new Set(rows.map(row => row.chatId)).size === rows.length &&
    rows.every(row => params.chatIds ? params.chatIds.includes(row.chatId) : row.chatId !== params.excludeChatId);
}

export function remoteTranscriptPrefix(hostId: string, workspaceId: string, generation: number, chatId: string): string {
  return [hostId, workspaceId, generation, chatId, ''].join(':');
}

export const REMOTE_SEARCH_MAX_BYTES = 256 * 1024;
export const REMOTE_SEARCH_DEFAULT_LIMIT = 50;
const SEARCH_MAX_HITS = 100;
export const RemoteMessageSearchParamsSchema = z.strictObject({
  query: z.string().refine(value => {
    try { return messageSearchInput(value, undefined).match !== ''; }
    catch { return false; }
  }),
  limit: z.int().min(1).max(SEARCH_MAX_HITS).optional(),
});

const searchHit = z.strictObject({
  chatId: canonicalId, seq: z.int().positive(), recordedAt: time, text: z.string().min(1).max(REMOTE_SEARCH_MAX_BYTES),
  /** Who wrote it, only to a session with `authority`. Null: written before the host kept senders. */
  sender: RemoteSenderSchema.nullable().optional(),
});
export const RemoteMessageSearchResultSchema = z.strictObject({
  workspaceId: canonicalId, bindingGeneration: z.int().positive(),
  hits: z.array(searchHit).max(SEARCH_MAX_HITS), incomplete: z.boolean(), truncated: z.boolean(),
}).refine(value => utf8Length(JSON.stringify(value)) <= REMOTE_SEARCH_MAX_BYTES);
export type RemoteMessageSearchResult = z.infer<typeof RemoteMessageSearchResultSchema>;

export function answersRemoteSearch(result: RemoteMessageSearchResult, workspaceId: string, limit?: number): boolean {
  return result.workspaceId === workspaceId && result.hits.length <= (limit ?? REMOTE_SEARCH_DEFAULT_LIMIT) &&
    new Set(result.hits.map(hit => `${hit.chatId}:${hit.seq}`)).size === result.hits.length;
}

const toolCallId = z.string().min(1).max(128);
const location = z.object({ path: RemoteAgentPathSchema, line: z.number().int().positive().safe().optional() }).strict();
const toolContent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().max(REMOTE_AGENT_TEXT_LIMITS.toolText) }).strict(),
  z.object({
    type: z.literal('diff'), path: RemoteAgentPathSchema,
    oldText: z.string().max(REMOTE_AGENT_TEXT_LIMITS.diff).optional(), newText: z.string().max(REMOTE_AGENT_TEXT_LIMITS.diff),
  }).strict(),
]);
/** One item of a provider's plan or to-do list, as Local shows it on the tool call that set it. */
const todo = z.object({ content: z.string().max(1024), status: z.enum(['pending', 'in_progress', 'completed']) }).strict();
export { todo as RemoteTodoSchema, toolContent as RemoteToolContentSchema, location as RemoteToolLocationSchema };
export const REMOTE_AGENT_TODOS_MAX = 64;
const toolFields = {
  kind: RemoteToolKindSchema.optional(),
  status: RemoteToolStatusSchema.optional(),
  locations: z.array(location).max(32).optional(),
  content: z.array(toolContent).max(16).optional(),
  parentToolId: toolCallId.optional(),
  todos: z.array(todo).max(REMOTE_AGENT_TODOS_MAX).optional(),
};
const messageId = z.string().min(1).max(128).optional();
/** Set on a subagent's text: the tool call of the task it works for. */
const parentToolId = toolCallId.optional();

const updateKinds = z.discriminatedUnion('sessionUpdate', [
  z.object({ sessionUpdate: z.literal('agent_message_chunk'), messageId, parentToolId, text: z.string().max(REMOTE_AGENT_TEXT_LIMITS.message) }).strict(),
  z.object({ sessionUpdate: z.literal('agent_thought_chunk'), messageId, parentToolId, text: z.string().max(REMOTE_AGENT_TEXT_LIMITS.message) }).strict(),
  z.object({ sessionUpdate: z.literal('tool_call'), toolCallId, title: z.string().max(REMOTE_AGENT_TEXT_LIMITS.title), ...toolFields }).strict(),
  z.object({ sessionUpdate: z.literal('tool_call_update'), toolCallId, title: z.string().max(REMOTE_AGENT_TEXT_LIMITS.title).optional(), ...toolFields }).strict(),
  z.object({ sessionUpdate: z.literal('current_mode_update'), currentModeId: RemoteAgentModeIdSchema }).strict(),
]);

/**
 * The agent activity a host publishes to agent sessions: a bounded subset of the
 * Local session updates, so a controller can render it with the same
 * components. Anything a host can't fit is left out, never truncated mid-field.
 */
export const RemoteAgentUpdateSchema = updateKinds
  .refine(update => utf8Length(JSON.stringify(update)) <= REMOTE_AGENT_UPDATE_MAX_BYTES, 'Update too large');
export type RemoteAgentUpdate = z.infer<typeof RemoteAgentUpdateSchema>;

/** What an earlier session is shown of an update: the assistant's own text (not a subagent's), or nothing at all. */
export function remoteUpdateText(update: RemoteAgentUpdate): string | null {
  return update.sessionUpdate === 'agent_message_chunk' && !update.parentToolId && update.text ? update.text : null;
}
