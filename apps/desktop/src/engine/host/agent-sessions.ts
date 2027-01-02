import { ChatSlots, type ChatShare } from "./chat-slots";
import { RELAY_ALLOWANCE } from "@zeros/protocol/relay/allowance";
import { HOST_NOTICE_PREFIX } from "../../../shared/remote-turn-notice";
import { modelFallbackText } from "@zeros/protocol/agent-messages";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { AgentFailureError } from "../agents/types";
import { JsonRpcClosedError, JsonRpcRequestError } from "../agents/adapters/shared/jsonrpc";
import { FULL_ACCESS_STAYS_MS, STDERR_TAIL } from "../agents/adapters/shared/constants";
import { CLAUDE_HOST_ENV } from "../agents/adapters/claude-sdk/host-sandbox";
import { automaticModel } from "../agents/adapters/shared/exact-model-selection";
import { gitActorEnvironment } from "../git/host-git-environment";
import { withoutOwnGitLogin } from "../agents/git-login";
import { sameGitActor, type HostGitActor } from "./git-actor";
import type { GitAuthor } from "./git-author";
import type { HostGithubCommands } from "./github-commands";
import { createHash, randomUUID, type Hash } from "node:crypto";
import { claudeLibrary, ClaudeLibraryError } from "./claude-library";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HOST_TOOL_NAMES, PUBLISH_SERVER, type PublishAsk, type PublishOutcome } from "./publish-tool";
import { catalogModelName, catalogModels, listedModel, needsNewerProgram } from "./catalog-models";
import { askedSettings, fittingSettings, type HostModelAsk, type HostModelSettings, sameSettings, settingsEnv } from "./model-settings";
import { BODY, wireSize } from "@zeros/protocol/relay/records";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentSessionConfigOption, AvailableCommandsUpdate, ContentBlock, InitializeResponse, LoadSessionResponse, PermissionOption, QuestionRequest, QuestionResponse, RequestPermissionRequest,
  RequestPermissionResponse, SessionModeState, SessionNotification, StopReason, UsageUpdateNotification,
} from "@zeros/protocol/agent-events";
import type { ProviderBinding } from "@zeros/protocol/identities";
import {
  remoteDecisionOption, RemoteAgentModelSchema, RemoteAgentUpdateSchema, type RemoteAgentModel, type RemoteAgentUpdate,
} from "@zeros/protocol/remote-agents";
import type { HostSender } from "./prompt-queue";
import type { HostAgentEvent, HostAnswerResponse } from "./adapter";
import type { HostAgentRuntime } from "./agent-inventory";
import { remoteToolUpdate } from "./agent-updates";
import { HOST_TRIPWIRE_TEXT, type TripwireStream } from "./credential-tripwire";
import { zerosDataDir } from "../db/paths";
import { verifiedRuntime, type HostAgentFiles } from "./installed-files";
import { inspectWindowsManagedFile } from "./windows-managed-runtime";
import { bounded, hostPathProjector, permissionText } from "./permission-text";
import { SessionCommands } from "./session-commands";
import type { SessionMarks } from "./session-marks";
import { type SessionCommand, type HOST_SESSION_PROVIDERS, REMOTE_PROMPT_LIMITS } from "./operation-params";
import { HOST_ASK_MODES, hostMode, nativeMode, type HostMode } from "./session-modes";
import { choicesFor, covered, keepable, onlyReads, type Keepable, type TurnApprovals } from "./kept-approvals";
import { questionResponse, questionTexts, shownQuestion } from "./remote-questions";
import { agentCommands, agentContext } from "./chat-agent";
import type { RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";
import { synthesizeReplayPrompt } from "@zeros/protocol/conversation-replay";
import type { HostTranscript } from "./transcript";
import { savedCursorLogin } from "./host-cli-login";
import { CURSOR_HOST_QUESTIONS_ENV } from "../agents/adapters/cursor-sdk/host-calls";
import { CODEX_REVIEW_NOTICES } from "../agents/adapters/codex/safety-review";
import { ANTIGRAVITY_HOST_DIR_ENV } from "../agents/adapters/antigravity/host";
import { antigravityHostFolder } from "./agent-settings";
import { OPENCODE_CHECKOUT_INSTRUCTIONS_ENV } from "../agents/adapters/opencode/checkout-instructions";
import { OPENCODE_HOST_QUESTIONS_ENV } from "../agents/adapters/opencode/permission-defaults";
import type { PublishOffer } from "./publish-tool";

export type HostSessionProvider = (typeof HOST_SESSION_PROVIDERS)[number];

/**
 * A session never starts in a mode the host account's provider settings
 * picked, because a person on another device answers for this one.
 */
const askMode = (provider: HostSessionProvider): HostMode => hostMode(provider, HOST_ASK_MODES[provider])!;
/** Claude refuses to act without asking for a root account, unless its sandbox stays: the host then answers what it asks. */
const runsOpen = (provider: HostSessionProvider, mode: HostMode): boolean => !!mode.open && !(provider === "claude" && process.getuid?.() === 0);

/**
 * OpenCode 2.4.4 on a host loads no project files from the checkout: a
 * checkout's opencode.json and .opencode/ could run a plugin in OpenCode's
 * own process or allow every tool without asking. It reads the first set of
 * OPENCODE_CONFIG_PROJECT_DISABLE and OPENCODE_DISABLE_PROJECT_CONFIG, so both
 * are set, over any value in the account's environment. The checkout's
 * AGENTS.md, which then doesn't load, is read by the host and given to
 * OpenCode as instructions. Every tool asks but reading and searching inside
 * the checkout. Updates stay off: the host runs its pinned copy.
 */
const OPENCODE_HOST_ENV = {
  OPENCODE_CONFIG_PROJECT_DISABLE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1",
  [OPENCODE_CHECKOUT_INSTRUCTIONS_ENV]: "1", [OPENCODE_HOST_QUESTIONS_ENV]: "1",
} as const;

/**
 * What else differs by provider. `model`: how a session is given the chat's
 * model. `env`, the variable its Local adapter reads it from when the session
 * opens, listed by the adapter's account-level metadata; `option`, the
 * session's own ACP model option, listed by the sessions it opens.
 * `catalog`: a chat also chooses from the catalog's models, as in Local's
 * picker: `until-listed`, where the provider's own list says what the account
 * may use, or `always`, where it names only the newest of each kind.
 * `planExit`: its prompt to leave planning. `errorsEnd`: what it notes as an
 * error ends the turn, and nothing else says why. `notices`: which of its
 * other notes the chat shows, at once or as the reason of a turn it ended by
 * itself. `swaps`: it takes another model by itself for one it doesn't have.
 * `shells`: it starts the person's shell for each command outside of any
 * sandbox, and lets go of what that leaves running.
 */
const PROVIDER_SESSIONS: Record<HostSessionProvider, {
  model: { env: string } | "option"; catalog?: "always" | "until-listed"; planExit?: (request: RequestPermissionRequest) => boolean; errorsEnd?: true; notices?: Readonly<Record<string, "now" | "refusal">>; swaps?: true; shells?: true;
  env?: Readonly<Record<string, string>>;
}> = {
  claude: { model: { env: "ANTHROPIC_MODEL" }, env: CLAUDE_HOST_ENV, catalog: "always", shells: true, planExit: request => request.toolCall?.title === "ExitPlanMode" },
  codex: { model: { env: "OPENAI_MODEL" }, catalog: "until-listed", notices: CODEX_REVIEW_NOTICES },
  opencode: { model: "option", env: OPENCODE_HOST_ENV, shells: true },
  antigravity: { model: "option", errorsEnd: true },
  cursor: { model: { env: "CURSOR_MODEL" }, catalog: "until-listed", swaps: true, env: { [CURSOR_HOST_QUESTIONS_ENV]: "1" } },
};

/** The model option a session reports, flattened by its adapter: its choices and the one it runs on. */
function sessionModelOption(options: AgentSessionConfigOption[] | undefined): { listed: { value: string; label: string }[]; current: string } | null {
  const option = options?.find(entry => entry.category === "model");
  return option?.type === "select" ? { listed: option.options.map(choice => ({ value: choice.value, label: choice.name })), current: option.currentValue } : null;
}

/** How a host opens a provider session, new or resumed: under the host's own policy and in a mode it checked. */
export type HostSessionOpen = {
  /** Without the agent's own sandbox and what closes it off here, as in Local. */
  open?: true;
  cwd: string; workspaceId: string; cliBinary: string; env: Record<string, string>;
  /** Names the session before the provider can report anything about it. */
  onExecutionCreated?: (executionId: string) => void;
  admissionSignal?: AbortSignal;
};

/** The parts of the Local agent gateway a host's sessions use. */
export interface HostSessionGateway {
  compactContext?(agentId: string, sessionId: string): Promise<void>;
  stopBackgroundTask?(agentId: string, sessionId: string, taskId: string): Promise<void>;
  readBackgroundTaskOutput?(agentId: string, sessionId: string, taskId: string): Promise<import("@zeros/protocol/messages").BackgroundTaskOutput>;
  newSession(agentId: string, opts: HostSessionOpen):
    Promise<{ sessionId: string; providerBinding?: ProviderBinding; modes?: SessionModeState; configOptions?: AgentSessionConfigOption[] }>;
  /** Resumes the provider's own session a binding names, as a new execution. */
  loadSession(agentId: string, binding: ProviderBinding, opts: HostSessionOpen): Promise<LoadSessionResponse>;
  setMode(agentId: string, sessionId: string, modeId: string): Promise<void>;
  setModel(agentId: string, sessionId: string, model: string): Promise<void>;
  /** The session's model, mode, effort and speed together: one of them left out is turned off. */
  updateConfig(agentId: string, sessionId: string, env: Record<string, string>): Promise<void>;
  /** The provider's account-level metadata, its model list included, read without starting it. */
  currentAgentInitialize(agentId: string): Promise<InitializeResponse | null>;
  prompt(agentId: string, sessionId: string, prompt: ContentBlock[], turnId?: string): Promise<{ stopReason: StopReason }>;
  steer?(agentId: string, sessionId: string, prompt: ContentBlock[], current: () => boolean):
    Promise<import("@zeros/protocol/messages").SteerOutcome | void>;
  cancel(agentId: string, sessionId: string): Promise<void>;
  endSession(agentId: string, sessionId: string, opts?: { failClosed?: boolean }): Promise<void>;
  answerPermission(permissionId: string, response: RequestPermissionResponse): boolean;
  answerQuestion(questionId: string, response: QuestionResponse, nativeRequestId?: string): boolean;
  dispose(): Promise<void>;
}

/**
 * Where each chat's provider binding is kept between sessions, so a chat
 * resumes its provider's own session after its session ended or the host
 * restarted: the host profile's chats, as Local keeps them.
 */
export interface HostSessionBindings {
  /**
   * The chat's binding, when it is its provider's and was made in this
   * checkout. A binding of anything else is foreign: it is cleared, and null.
   */
  get(chatId: string, provider: HostSessionProvider, cwd: string): ProviderBinding | null;
  set(chatId: string, provider: HostSessionProvider, binding: ProviderBinding): void;
  /** Clears the chat's binding only while it is still `binding`. */
  clear(chatId: string, provider: HostSessionProvider, binding: ProviderBinding): void;
}

/**
 * Each chat's chosen permission mode and model, kept with the chat. Null is
 * no choice: the provider's ask mode and its own default model. A model is
 * kept with its effort and speed: `set` with one replaces all three.
 */
export interface HostChatChoices {
  get(chatId: string): { modeId: string | null; modelId: string | null } & HostModelSettings;
  set(chatId: string, choice: { modeId: string | null } | ({ modelId: string | null } & HostModelSettings)): void;
  /**
   * For a provider whose sessions list their own models: the model the chat's
   * provider session, named by its binding's resume id, started on. `get` is
   * null when none is kept for that session, and throws when it can't read.
   */
  sessionDefault?: {
    get(chatId: string, session: string): string | null;
    set(chatId: string, session: string, modelId: string | null): void;
  };
  /** The mode a chat was in before it planned, to go back to once somebody approved its plan. */
  beforePlan?: { get(chatId: string): string | null; set(chatId: string, modeId: string | null): void };
}

/** What the gateway reports, for the host to route here when it creates the gateway. */
export interface HostSessionEvents {
  onSessionUpdate(agentId: string, notification: SessionNotification): void;
  onPermissionRequest(agentId: string, permissionId: string, request: RequestPermissionRequest): void;
  onQuestionRequest(agentId: string, questionId: string, request: QuestionRequest): void;
  /** A session's process ended without being asked to. */
  onAgentExit(agentId: string, code: number | null, signal: string | null, sessionId?: string | null): void;
  /** Whether Claude's own rules decide what this session asks about where the host has no sandbox for it. */
  ownRules(sessionId: string): boolean;
  /** Whether an agent here may ask for a pull request, and its call, which waits until that ended. */
  publishing(nativeWorkspaceId?: string): PublishOffer;
  onPublishRequest(sessionId: string, ask: PublishAsk, signal: AbortSignal): Promise<PublishOutcome>;
  /** Whether an agent here may hand work to its person's other computers, and its call. */
  handing(): boolean;
  onHandingTool(sessionId: string, name: string, raw: unknown, signal: AbortSignal): Promise<CallToolResult>;
}

/** How long an agent may say nothing before its turn ends, while none of its steps runs and nobody is asked. */
const HOST_SILENCE_S = 60 * 60;
/** Provider sessions kept open between turns; opening one more ends the least recently used idle one. */
export const HOST_IDLE_SESSIONS = 8;
/** The most models a host lists for one provider, as `agents.list` carries them. */
const HOST_MODELS_MAX = 128;
/** A provider session with no turn for this long is ended; the chat's next turn resumes it from its binding. */
export const HOST_IDLE_SESSION_MS = 15 * 60_000;
/** After a chat's last message, how long an update by itself waits for what its agent left running. */
const HOST_LEFT_RUNNING_MS = 12 * 60 * 60_000;
/** And how long in all, for somebody who writes every day and always leaves something running: it goes on the fourth night. */
const HOST_HELD_BACK_MS = 71 * 60 * 60_000;
/**
 * What a turn says first when its chat had a provider session the host could
 * not resume, so it runs in a new one without the chat's earlier context.
 * The host writes it; nothing of the provider's is in it.
 */
export const HOST_RESUME_FAILED_TEXT = "The agent couldn't resume this chat's earlier session on the host, so it started a new one.";
/** What a turn says first when the chat's chosen mode or model can't be used for it. Fixed host text. */
export const HOST_MODE_RESET_TEXT = "This chat's permission mode isn't available on the host, so the agent asks before acting.";
/** Said once to somebody without the full terminal here, in a chat whose mode needs it. The chat keeps its mode. */
export const HOST_MODE_ASKS_TEXT = "This chat's mode acts without asking, which needs full access to this computer. For you the agent asks.";
export const HOST_MODEL_RESET_TEXT = "This chat's model isn't available on the host now, so the agent uses its default model.";
export const HOST_SETTINGS_RESET_TEXT = "This chat's model no longer has the chosen effort or speed on the host, so it runs without it.";

/** Work that named its model runs on that one or not at all. */
class ModelMissingError extends Error {
  readonly inChat: string;
  constructor(modelId: string) {
    super("The model isn't available.");
    this.name = "ModelMissingError";
    this.inChat = `The model "${modelId}" isn't available on the host now, so this work didn't start.`;
  }
}
/** How long a cancelled provider has to stop before its session is ended; the chat then opens a new one. */
export const HOST_CANCEL_GRACE_MS = 10_000;
/** How long a session has to take the mode that asks once a turn that acted freely is over. */
const HOST_REST_MS = 2_000;
/**
 * Reply text goes out in pieces of at most this many UTF-16 units. A piece
 * fits one update and one transcript entry even when every unit is escaped in JSON.
 */
const TEXT_PIECE = 8_192;
/** Activity is gathered this long before it goes out: a tool's changes within it go out as one update. */
export const HOST_UPDATE_FLUSH_MS = 100;
const STEADY_MS = 250;
const UNSEEN_MS = 1_000;
const PAUSE_MS = 1_000;
export type StreamView = "standard" | "visible" | "hidden";
/**
 * What every turn on the host sends together, at most: per second and in one
 * burst, as Relay records and as JSON bytes. The turns share it in turn, one
 * update each. Updates are events, which go on the Relay's bulk lane; one
 * larger than a bulk record's body is several records. The Relay lets one
 * host socket send 50 bulk records and 2 MiB a second, and each end of a
 * stream keeps under 45% of that (22.5 records, 0.9 MiB): this stays at
 * two thirds of the records and half the bytes, leaving the rest to
 * terminals, files and replies. Prompts and the turn's end aren't held back
 * by it; what waits before them goes out first, and its cost is paid back
 * before other turns send again.
 */
export const HOST_UPDATE_RATE = Object.freeze({ perSecond: 15, burst: 10, bytesPerSecond: 448 * 1024, byteBurst: 1024 * 1024 });
/**
 * What a turn may have waiting, as bytes (each update counted with
 * `OUTGOING_OVERHEAD`) and as the updates it would be sent as; a provider
 * that outruns either fails its turn. A connection may queue 32 MiB in 2048
 * frames: when more than five turns flush all of this at once, it ends, and
 * an app that comes back reads what it missed.
 */
export const HOST_OUTBOX_MAX = Object.freeze({ bytes: 4 * 1024 * 1024, updates: 384 });
/** What a waiting update costs beyond its text or JSON: its objects and their fields. */
const OUTGOING_OVERHEAD = 256;
/** Tools whose last status a turn remembers. */
const TOOL_STATUSES_MAX = 1024;
export const HOST_FAILED_TURN_TEXT = "The agent could not complete this request.";
export const HOST_SILENT_TEXT = "Nothing came from the agent for an hour, so this turn was stopped.";
/** An end that the agent chose itself, which nobody could tell from a stop or a finished answer. */
const ENDED_EARLY_TEXT: Partial<Record<StopReason, string>> = {
  max_tokens: "The answer reached the model's length limit and was cut off.",
  blocking_limit: "The account's usage limit ended this turn.",
  prompt_too_long: "This chat no longer fits into the model's context.",
};
/** The most of an agent's own error a turn says. */
const FAILURE_TEXT = 2_000;
export const HOST_OVERFLOW_TEXT = "The agent sent activity faster than the host could deliver it, so the turn was stopped.";

/** Claude loads nothing of a checkout on a host, so what it says is the same in every workspace. */
const commandsKey = (provider: HostSessionProvider, nativeWorkspaceId: string) => provider === "claude" ? provider : `${provider} ${nativeWorkspaceId}`;
/** The most chats whose agent's last word on itself is kept. */
const HOST_KNOWN_CHATS = 256;

/** What the sessions need of the credential tripwire (safeguard 3). */
export interface HostSessionTripwire {
  /** Reads the provider logins again: `force` at a turn start, otherwise only when one may have changed. */
  refresh(force?: boolean): void;
  /** Settles once logins being read off the event loop have been. */
  settled?(): Promise<void>;
  stream(): TripwireStream;
  scan(text: string): string | null;
  matched(name: string, turnId: string): void;
  zero(): void;
  /** The host profile's private runtime folder: scratch for reading login files, and where the admin token is. */
  useRuntime?(folder: string): void;
  /** Replaces what is watched for under this name. */
  setSource?(name: string, values: Buffer[]): void;
}

/** Whether a provider asks for one of the host's own tools. A host's sessions have no other server that could use the names. */
const isHostTool = ({ mcpTool, toolCall }: RequestPermissionRequest) => mcpTool
  ? mcpTool.server === PUBLISH_SERVER && HOST_TOOL_NAMES.has(mcpTool.tool)
  : [...HOST_TOOL_NAMES].some(name => toolCall.title === `mcp__${PUBLISH_SERVER}__${name}` || toolCall.title === `${PUBLISH_SERVER}_${name}`);

type TextKind = "agent_message_chunk" | "agent_thought_chunk";
/** Reply or thinking text not yet published, kept with the message it belongs to. */
type TextPiece = { kind: TextKind; messageId?: string; parentToolId?: string; text: string };
type ActivityUpdate = Exclude<RemoteAgentUpdate, { sessionUpdate: TextKind }>;
/** What a turn has yet to publish, in order: text, and each tool's or the mode's latest state. */
type Outgoing = { size: number; updates: number } & ({ kind: "text"; piece: TextPiece } | { kind: "activity"; key: string; update: ActivityUpdate });

function authorized(check: () => boolean): boolean {
  try {
    return check();
  } catch {
    return false;
  }
}

type PublishedUpdate = Extract<HostAgentEvent, { kind: "update" }>;

interface Turn {
  chatId: string;
  turnId: string;
  provider: HostSessionProvider;
  /** The checkout the session runs in, shown as `.` in its prompts. */
  cwd: string;
  sender?: HostSender;
  choice?: HostPromptChoice;
  exactModel?: boolean;
  controllerId?: string;
  authorize: () => boolean;
  /** Whether the person it runs for has the full terminal in this workspace now. */
  mayActFreely: () => boolean;
  approvals?: TurnApprovals;
  /** It runs in a mode that needs that, so it ends when that ends. */
  free: boolean;
  /** It did at some time. What it leaves running then ends with that right too. */
  wasFree: boolean;
  /** The host answers what the agent asks, but for what needs a person's own look. */
  answersItself: boolean;
  /** Until it does, after its person chose so in the middle of it. */
  answersSoon?: ReturnType<typeof setTimeout>;
  abort: AbortController;
  ended: Promise<void>;
  sessionId?: string;
  /** Set once the turn ends, so ending it is never taken for a cancel. */
  finished: boolean;
  grace?: ReturnType<typeof setTimeout>;
  /**
   * What is not yet published, its size, and when the first of it may go
   * out; the bytes the turn replied, and each provider message's text so far.
   */
  outbox: Outgoing[];
  slowTail?: PublishedUpdate;
  slowBatch?: { remaining: number; next: number };
  waiting: { bytes: number; updates: number };
  readyAt?: number;
  streamView?: (count?: (copies: number) => void) => StreamView;
  lastSentAt?: number;
  gathering?: StreamView;
  unattendedSince?: number;
  lastPiece?: Pick<TextPiece, "kind" | "messageId" | "parentToolId">;
  /** When it last sent something, as a number that only grows. The one that waited longest is next. */
  served?: number;
  /** A digest of the output last published for each tool, so an unchanged one isn't sent and kept again, and each tool's last status. */
  shown: Map<string, string>;
  statuses: Map<string, string>;
  /** Seconds since the agent's last sign, and its steps that run now. */
  silent: number;
  steps: Set<string>;
  messages: Map<string, { length: number; hash: Hash }>;
  /** The tripwire's scan of reply and of thinking text, and the message each last held text belongs to. */
  scans: Record<TextKind, { stream: TripwireStream; key: Omit<TextPiece, "text"> } | undefined>;
  /** Set when the output matched a credential: nothing more of the turn is published, and its session ends. */
  tripped: boolean;
  /** Set when more updates waited than the host may hold: the turn ends as failed, after what waited. */
  overflowed: boolean;
  /** Why the provider ended the turn, in its adapter's words. */
  notice?: string;
  /** The same for a turn it may yet end as a refusal. */
  refusal?: string;
  /** Whether the agent has done or asked anything, whether it has replied, and how its process ended when it did so during the turn. */
  heard?: boolean;
  replied?: boolean;
  exit?: { sessionId?: string; code: number | null };
}

function sameRuntime(pinned: HostAgentRuntime, current: HostAgentRuntime | undefined): boolean {
  return !!current && pinned.executable === current.executable && pinned.sha256 === current.sha256 &&
    pinned.interpreter?.executable === current.interpreter?.executable && pinned.interpreter?.sha256 === current.interpreter?.sha256 &&
    pinned.files?.sha256 === current.files?.sha256;
}

type OpenSession = {
  commands: SessionCommands;
  gitActor?: HostGitActor | null;
  gitAuthor?: GitAuthor;
  runtime: HostAgentRuntime;
  provider: HostSessionProvider; sessionId: string; nativeWorkspaceId: string;
  /** Ends the session once it has had no turn for `HOST_IDLE_SESSION_MS`. */
  idle?: ReturnType<typeof setTimeout>;
  /** Opened without what closes it off here. */
  open: boolean;
  /** The mode it goes into once the provider has left its approved plan. */
  back?: HostMode;
  /** The mode it runs in, as last known; the modes its provider offered when it opened; the model it runs on. */
  modeId?: string;
  modes?: string[];
  modelId: string | null;
  settings: HostModelSettings;
  /** For a provider whose sessions list their own models: the ids this session offers; null, it offers no model option. */
  models?: string[] | null;
  /** Opened so that its provider takes no other model by itself. */
  exact?: boolean;
  /** Its binding's resume id, which its kept default is for. */
  resumeId?: string;
};

type SessionToEnd = Pick<OpenSession, "provider" | "sessionId" | "idle">;

/** What a session's commands leave running is known by its mark, also long after its program has ended. */
type Marked = {
  mark: string; chatId: string; nativeWorkspaceId: string; sessionId?: string;
  /** When the chat's last message came. */
  askedAt: number;
  /** Whether whoever ran its last turn may still run it. */
  allowed: () => boolean;
  /** Its program has ended. */
  over?: true;
  ending?: Promise<void>;
};

/**
 * A chat's mode and model for one turn, checked, and what the turn says about
 * a choice it couldn't use. A provider whose sessions list their own models
 * has its model checked against its session's list once that is open.
 */
type Choice = { mode: HostMode; modelId: string | null; settings: HostModelSettings; notices: string[] };

type Pending =
  | { turnId: string; chatId: string; kind: "permission"; options: PermissionOption[]; planExit: boolean; keepable: Keepable[] }
  | { turnId: string; kind: "question"; request: QuestionRequest };

/** `full-terminal`: this person may not. */
export type HostModeChoice = "saved" | "invalid" | "not-available" | "full-terminal";
export type HostPromptChoice = ReturnType<HostChatChoices["get"]>;
export type HostSteerOutcome = "steered" | "queued" | "interrupted" | "turn-ended";

export type HostSessionStart = {
  streamView?: (count?: (copies: number) => void) => StreamView;
  gitActor?: HostGitActor | null;
  /** Whose name commits get where Git there has none. Unlike `gitActor`, it leaves the account's own Git login to the agent. */
  gitAuthor?: GitAuthor;
  chatId: string; turnId: string; provider: HostSessionProvider; cwd: string; nativeWorkspaceId: string; prompt: string;
  sender?: HostSender;
  choice?: HostPromptChoice;
  /** It fails rather than run on another model than `choice` names. */
  exactModel?: boolean;
  /** What was said in the chat before, for a new session of its agent. */
  said?: () => ReturnType<HostTranscript["said"]>;
  controllerId?: string; authorize: () => boolean; dispatch?: () => boolean;
  /** Whether one more turn may start on this host, asked right before it does. */
  room?: () => boolean;
  /** Whether the person this turn runs for has the full terminal in this workspace, asked again while it runs. */
  mayActFreely?: () => boolean;
  /** What this person said yes to for longer than once. Absent for work handed over. */
  approvals?: TurnApprovals;
};

/**
 * Real provider sessions for a remote host: one native session per chat,
 * through the Local agent gateway under its host policy, with the host
 * account's own provider logins. A turn starts only on the runtime the
 * inventory pinned, checked again before a session opens, and only while
 * `authorize` holds. Losing it, an hour of silence or the host stopping cancels
 * the turn, also while it waits on a prompt. Reply and thinking text, tool
 * calls with their plans and to-do lists, mode changes, permission prompts and
 * questions reach the adapter as host agent events. Every field is checked by
 * the credential tripwire before it is published: a match ends the turn as
 * failed, with a fixed text, and ends its session.
 */
export class HostAgentSessions {
  private readonly turns = new Map<string, Turn>();
  private readonly bySession = new Map<string, Turn>();
  private readonly sessions = new Map<string, OpenSession>();
  private readonly retiring = new Map<string, { provider: HostSessionProvider; sessionId: string; done?: Promise<void> }>();
  /** Each open session's chat, from before the provider can report anything, for the bindings it reports. */
  private readonly routes = new Map<string, {
    chatId: string; provider: HostSessionProvider; nativeWorkspaceId: string;
    /** A replacement thread is safe to resume only after it has received the earlier conversation. */
    pendingReplay?: ProviderBinding;
  }>();
  private readonly pending = new Map<string, Pending>();
  /** Every session since this host started whose commands may still run. A new start ends them all, so memory is enough. */
  private readonly marked = new Set<Marked>();
  /**
   * What each chat's agent last said of its commands and its context, the latest chat last. For a new chat, what the agent
   * said in this workspace: an agent can take commands from the checkout, which others may not see.
   */
  private readonly said = new Map<string, Pick<RemoteChatAgent, "commands" | "context">>();
  private readonly commandsOf = new Map<string, RemoteChatAgent["commands"]>();
  /**
   * The list the last session of each provider whose sessions list their
   * own models reported, this host run: what a chat without an open session
   * may choose from. Each session's own list decides once it opens.
   */
  private readonly sessionModels = new Map<HostSessionProvider, unknown[]>();
  private stopped = false;
  private gateway: HostSessionGateway | null = null;
  /** The host-wide update budget left, when it was last worked out, its timer, and how many updates went out. */
  private readonly pace: { messages: number; bytes: number; at: number } = { messages: HOST_UPDATE_RATE.burst, bytes: HOST_UPDATE_RATE.byteBurst, at: performance.now() };
  private paceTimer?: ReturnType<typeof setTimeout>;
  private scheduledAt = Infinity;
  private slow = false;

  private slots?: ChatSlots;

  relaySlow(slow: boolean, share?: ChatShare): void {
    if (this.slow === slow && !this.slots && !share) return;
    if (!share) this.slots = undefined;
    else if (this.slots) this.slots.set(share);
    else this.slots = new ChatSlots(share);
    this.refill();
    this.slow = slow;
    if (slow) this.pace.messages = Math.min(1, this.pace.messages);
    clearTimeout(this.paceTimer);
    this.paceTimer = undefined;
    this.viewsChanged(!slow);
  }

  private get updateRate() {
    return this.slow ? RELAY_ALLOWANCE.slowUpdatesPerSecond : HOST_UPDATE_RATE.perSecond;
  }
  private served = 0;

  /** The gateway's events, for the host to pass when it creates the gateway. */
  readonly events: HostSessionEvents = {
    onSessionUpdate: (agentId, notification) => this.onUpdate(agentId, notification),
    onPermissionRequest: (_agentId, permissionId, request) => this.onPermission(permissionId, request),
    onQuestionRequest: (_agentId, questionId, request) => this.onQuestion(questionId, request),
    onAgentExit: (_agentId, code, _signal, sessionId) => { if (sessionId) this.onExit(sessionId, code); },
    ownRules: sessionId => this.keeps(this.activeTurn(sessionId)),
    publishing: native => this.publishing(native ?? ""),
    onPublishRequest: (sessionId, ask, signal) => this.onPublish(sessionId, ask, signal),
    handing: () => !!this.handing?.offered(),
    onHandingTool: (sessionId, name, raw, signal) => this.onHandingTool(sessionId, name, raw, signal),
  };
  /** Set by the host that serves this port, once it can publish for a person. */
  publishing: (nativeWorkspaceId: string) => PublishOffer = () => false;
  /** Set by the host that serves this port, once its agents can hand work on: a call of the turn with this id. */
  handing?: { offered(): boolean; call(turnId: string, name: string, raw: unknown, signal: AbortSignal): Promise<CallToolResult> };
  private readonly publishes = new Map<string, { turnId: string; end(outcome: PublishOutcome): void }>();

  /** The gateway is created with the first turn, so a host whose controllers never run an agent starts none. */
  constructor(
    private readonly createGateway: (events: HostSessionEvents) => HostSessionGateway,
    private readonly runtime: (provider: HostSessionProvider) => HostAgentRuntime | undefined,
    private readonly emit: (event: HostAgentEvent) => void,
    private readonly verify: (file: { executable: string; sha256: string; files?: HostAgentFiles }) => void = verifiedRuntime,
    private readonly home: string = homedir(),
    private readonly tripwire?: HostSessionTripwire,
    private readonly bindings?: HostSessionBindings,
    private readonly log: (line: string) => void = line => console.error(line),
    private readonly choices?: HostChatChoices,
    private readonly windowsStorage: (base: string, file: string) => Promise<void> = inspectWindowsManagedFile,
    private readonly marks?: SessionMarks,
  ) {}

  /** `git` and `gh` for the agents of a personal computer's own person. */
  github: Pick<HostGithubCommands, "environment"> | null = null;

  /**
   * Starts the turn when every check here passes and `authorize`, which must
   * not run Git, holds after them. The session opens in the background: a
   * failure there ends the turn with a fixed message.
   */
  start(input: HostSessionStart): boolean {
    const { chatId, turnId, provider } = input;
    const controllerId = input.sender?.controllerId ?? input.controllerId;
    if (input.controllerId && input.controllerId !== controllerId) return false;
    if (this.stopped || this.turns.has(chatId) || this.sessions.get(chatId)?.commands.compacting || input.room?.() === false) return false;
    const selected = this.runtime(provider);
    if (!selected || !authorized(input.authorize) || input.dispatch?.() === false) return false;
    const runtime = { ...selected, interpreter: selected.interpreter && { ...selected.interpreter } };
    const turn: Turn = {
      chatId, turnId, provider, cwd: input.cwd, controllerId, streamView: input.streamView,
      approvals: input.approvals, sender: input.sender && { ...input.sender }, choice: input.choice && { ...input.choice }, exactModel: input.exactModel,
      // Runtime changes cancel preparation only. Access checks continue through the running turn.
      authorize: () => input.authorize() && (!turn.free || turn.mayActFreely()) && (!!turn.sessionId || sameRuntime(runtime, this.runtime(provider))),
      mayActFreely: () => !!input.mayActFreely && authorized(input.mayActFreely), free: false, wasFree: false, answersItself: false,
      abort: new AbortController(), ended: Promise.resolve(), finished: false,
      outbox: [], waiting: { bytes: 0, updates: 0 }, shown: new Map(), statuses: new Map(), silent: 0, steps: new Set(), messages: new Map(), scans: { agent_message_chunk: undefined, agent_thought_chunk: undefined }, tripped: false, overflowed: false,
    };
    this.turns.set(chatId, turn);
    for (const marked of this.marked) if (marked.chatId === chatId) marked.askedAt = Date.now();
    turn.ended = this.run(turn, input, runtime).finally(() => {
      if (this.turns.get(chatId) === turn) this.turns.delete(chatId);
      if (turn.sessionId && this.bySession.get(turn.sessionId) === turn) this.bySession.delete(turn.sessionId);
      for (const [id, pending] of this.pending) if (pending.turnId === turnId) this.pending.delete(id);
      for (const [id, asked] of this.publishes) if (asked.turnId === turnId) this.endPublish(id, { state: "cancelled" });
    });
    return true;
  }

  async steer(chatId: string, turnId: string, prompt: string, authorize: () => boolean): Promise<HostSteerOutcome> {
    const turn = this.turns.get(chatId);
    if (!turn || turn.turnId !== turnId) return "turn-ended";
    const current = () => this.turns.get(chatId) === turn && !turn.finished && this.allowed(turn) && authorized(authorize);
    if (!current()) return "turn-ended";
    if (!turn.sessionId || !this.gateway?.steer) return "queued";
    try {
      const outcome = await this.gateway.steer(turn.provider, turn.sessionId, [{ type: "text", text: prompt }], current);
      if (outcome === "queued") return current() ? "queued" : "turn-ended";
      return outcome === "interrupted" ? "interrupted" : "steered";
    } catch {
      // The provider may have consumed the text before losing its reply.
      return "interrupted";
    }
  }

  /** Cancels exactly this turn of the chat. False when it isn't running or is already ending. */
  cancel(chatId: string, turnId: string): boolean {
    const turn = this.turns.get(chatId);
    if (!turn || turn.turnId !== turnId || turn.abort.signal.aborted) return false;
    turn.abort.abort();
    return true;
  }

  /**
   * The models a chat may choose from now: those the provider lists, and the
   * catalog's its program here knows (`PROVIDER_SESSIONS`). While it can't
   * start, those of `version` instead, null being one that has no number.
   * Nothing is started to read them.
   */
  async models(provider: HostSessionProvider, version?: string | null): Promise<RemoteAgentModel[] | null> {
    const listed = await this.listed(provider), { catalog } = PROVIDER_SESSIONS[provider];
    if (!catalog || (listed && catalog === "until-listed")) return listed;
    const runtime = this.runtime(provider), known = runtime ? catalogModels(provider, runtime.version) : version !== undefined ? catalogModels(provider, version) : [];
    // In the catalog's order, with what the provider says about each, then what only the provider has.
    const models = [...known.map(model => listed?.find(({ id }) => id === model.id) ?? model), ...(listed ?? []).filter(({ id }) => !known.some(model => model.id === id))];
    return models.length ? models.slice(0, HOST_MODELS_MAX) : null;
  }

  /**
   * The models a provider lists now, by the ids its own list names them, as
   * its adapter or its last session opened learned them, under the catalog's
   * names where it knows them. Null until a session of it has listed them
   * since the host started.
   */
  private async listed(provider: HostSessionProvider): Promise<RemoteAgentModel[] | null> {
    if (!this.gateway) return null;
    let advertised: unknown;
    if (PROVIDER_SESSIONS[provider].model === "option") advertised = this.sessionModels.get(provider);
    else try {
      advertised = (await this.gateway.currentAgentInitialize(provider))?._meta?.models;
    } catch {
      return null;
    }
    if (!Array.isArray(advertised)) return null;
    const models: RemoteAgentModel[] = [];
    for (const entry of advertised as Array<{ value?: unknown; label?: unknown; selectable?: unknown }>) {
      if (models.length >= HOST_MODELS_MAX) break;
      if (entry?.selectable === false || typeof entry?.value !== "string" || models.some(model => model.id === entry.value)) continue;
      const model = RemoteAgentModelSchema.safeParse(listedModel(provider, { ...entry, value: entry.value }));
      if (model.success) models.push(model.data);
    }
    // Cursor publishes an array only after discovery. Even an empty one supersedes the catalog.
    return models.length || provider === "cursor" ? models : null;
  }

  /**
   * Saves the chat's mode for its next turn. A turn of this same person that
   * runs now (`turnId`) goes into it as well, as far as its session can, and
   * keeps the one it started with otherwise. `invalid`: not one of the
   * provider's host modes, or one its open session doesn't offer.
   */
  async chooseMode(chatId: string, provider: HostSessionProvider, modeId: string,
    { authorize, mayActFreely, turnId }: { authorize?: () => boolean; mayActFreely?: () => boolean; turnId?: string } = {}): Promise<HostModeChoice> {
    if (!this.choices || (authorize && !authorized(authorize))) return "not-available";
    const mode = hostMode(provider, modeId);
    if (!mode) return "invalid";
    if (mode.free && !(mayActFreely && authorized(mayActFreely))) return "full-terminal";
    const open = this.sessions.get(chatId), session = open?.provider === provider ? open : undefined;
    if (session?.modes && session.open === runsOpen(provider, mode) && !session.modes.includes(nativeMode(mode))) return "invalid";
    const before = this.choices.get(chatId).modeId ?? HOST_ASK_MODES[provider];
    this.choices.set(chatId, { modeId });
    if (mode.id === "plan" && before !== "plan") this.keepBeforePlan(chatId, before);
    this.told.delete(chatId);
    const turn = this.turns.get(chatId);
    if (!session || !turn || turn.turnId !== turnId || turn.sessionId !== session.sessionId || (mode.free && !turn.mayActFreely()) || !this.allowed(turn)) return "saved";
    await this.goInto(turn, session, mode, undefined, true);
    return "saved";
  }

  private keepBeforePlan(chatId: string, modeId: string | null): void {
    // Without it, the chat asks once its plan is approved.
    try { this.choices?.beforePlan?.set(chatId, modeId); } catch { /* As above. */ }
  }

  /**
   * Puts a running turn into another mode. A session keeps what it was opened
   * with: one that is closed off stays so until its chat's next turn, and the
   * host answers for a person who chose to be asked nothing. `passing`: they
   * may be on the way to another mode, so it does once they have stayed in it.
   */
  private async goInto(turn: Turn, session: OpenSession, mode: HostMode, reported?: string, passing = false): Promise<void> {
    turn.free = !!mode.free;
    turn.wasFree ||= turn.free;
    clearTimeout(turn.answersSoon);
    const answers = this.answersFor(session, mode);
    turn.answersItself = answers && (turn.answersItself || !passing);
    if (answers && !turn.answersItself) {
      turn.answersSoon = setTimeout(() => {
        if (turn.finished || !this.allowed(turn)) return;
        turn.answersItself = true;
        this.publish(turn, { kind: "freed", turnId: turn.turnId });
      }, FULL_ACCESS_STAYS_MS);
      turn.answersSoon.unref?.();
    }
    session.modeId = mode.id;
    session.back = undefined;
    const native = this.runsIn(turn.provider, session, mode);
    try {
      if (native !== reported) await this.gateway?.setMode(turn.provider, session.sessionId, native);
    } catch {
      // It could be in either: nothing more runs in it.
      turn.abort.abort();
    }
  }

  /**
   * Claude can go on by itself between two turns, as when a command it left
   * running ends. Nobody's rights stand behind that, so it asks then, which is
   * refused. A session that can't be put there is ended.
   */
  private async rest(turn: Turn): Promise<void> {
    const session = this.sessions.get(turn.chatId), { gateway } = this, ask = askMode(turn.provider);
    if (turn.provider !== "claude" || !gateway || !session || session.sessionId !== turn.sessionId) return;
    session.modeId = ask.id;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), HOST_REST_MS); });
    const rested = await Promise.race([gateway.setMode(turn.provider, session.sessionId, nativeMode(ask)).then(() => true, () => false), late]);
    clearTimeout(timer);
    if (!rested) void this.letGo(gateway, turn.chatId, session);
  }

  private answersFor(session: Pick<OpenSession, "open">, mode: HostMode): boolean {
    return !!mode.runs || (!!mode.open && !session.open);
  }

  /** What the agent itself runs in for this mode, in such a session. */
  private runsIn(provider: HostSessionProvider, session: Pick<OpenSession, "open">, mode: HostMode): string {
    return nativeMode(mode.open && !session.open ? askMode(provider) : mode);
  }

  /**
   * Saves the chat's model for its next turn: one of `models`, or null for
   * the provider's default. `not-available` while it offers none. An effort
   * or a speed has to be one of that model's. One nobody names here stays
   * the chat's own if that model has it too. `version`: as for `models`,
   * from which it was chosen. Its turn checks it again.
   */
  async chooseModel(chatId: string, provider: HostSessionProvider, modelId: string | null,
    { effort, speed, authorize, version }: HostModelAsk & { authorize?: () => boolean; version?: string | null } = {}): Promise<"saved" | "invalid" | "not-available"> {
    if (!this.choices || (authorize && !authorized(authorize))) return "not-available";
    const open = this.sessions.get(chatId);
    let model: RemoteAgentModel | undefined;
    if (modelId !== null && PROVIDER_SESSIONS[provider].model === "option" && open?.provider === provider) {
      if (!open.models) return "not-available";
      if (!open.models.includes(modelId)) return "invalid";
    } else if (modelId !== null) {
      const listed = await this.models(provider, version);
      if (!listed || (authorize && !authorized(authorize))) return "not-available";
      model = listed.find(entry => entry.id === modelId);
      if (!model) return "invalid";
    }
    if ((effort && !model?.efforts?.includes(effort)) || (speed && speed !== "off" && !model?.speeds?.includes(speed))) return "invalid";
    const { modelId: _, modeId: __, ...had } = this.choices.get(chatId);
    this.choices.set(chatId, { modelId, ...fittingSettings(provider, model, askedSettings(had, { effort, speed })) });
    return "saved";
  }

  /** Whether a prompt from these sessions waits on this provider request id. */
  owns(providerRequestId: string): boolean {
    return this.pending.has(providerRequestId);
  }

  private keeps(turn: Turn | undefined): boolean {
    return !!turn?.approvals && authorized(turn.approvals.allowed);
  }

  /** Delivers the turn owner's answer to the provider, from the device `controllerId`. False when nothing waits for it. */
  answer(providerRequestId: string, kind: "permission" | "question", response: HostAnswerResponse, controllerId?: string): boolean {
    const pending = this.pending.get(providerRequestId);
    if (!pending || pending.kind !== kind || !this.gateway) return false;
    if (pending.kind === "permission") {
      if (!("decision" in response || "optionId" in response)) return false;
      this.pending.delete(providerRequestId);
      const kept = "optionId" in response ? pending.keepable.find(offer => offer.scope === response.optionId) : undefined;
      const decision = "decision" in response ? response.decision : kept || response.optionId === "once" ? "allow" : "deny";
      const turn = this.turns.get(pending.chatId);
      if (kept && controllerId && turn?.turnId === pending.turnId && this.keeps(turn)) {
        // Not kept, it counts for once.
        try { turn.approvals!.keep(kept, controllerId); } catch (error) { this.log(`Host approval not kept: ${error instanceof Error ? error.name : "unknown"}`); }
      }
      // Only a once-only choice is ever selected: never one that allows more
      // later, for the session or in a rule a provider would write into the
      // checkout. A provider that offered none for this answer is told no.
      const optionId = remoteDecisionOption(pending.options, decision);
      const answered = this.gateway.answerPermission(providerRequestId,
        optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
      // Never in a mode the provider offered for after it, and the chat's next turn doesn't plan again.
      if (answered && optionId && decision === "allow" && pending.planExit && turn) this.leavePlan(turn);
      return answered;
    }
    if ("decision" in response || "optionId" in response) return false;
    this.pending.delete(providerRequestId);
    return this.gateway.answerQuestion(providerRequestId, questionResponse(pending.request, response), pending.request.nativeRequestId);
  }

  async command(native: string, provider: HostSessionProvider, controllerId: string, command: SessionCommand, authorize: () => boolean) {
    const { chatId } = command.params;
    const session = this.sessions.get(chatId);
    if (!session || session.nativeWorkspaceId !== native || session.provider !== provider || provider === "opencode" || !this.gateway) return null;
    const current = () => !this.stopped && this.sessions.get(chatId) === session && sameRuntime(session.runtime, this.runtime(provider)) && authorized(authorize);
    return session.commands.run(this.gateway, provider, session.sessionId, controllerId, command, !this.turns.has(chatId), current, this.tripwire);
  }

  /** Whether a turn of this agent runs. */
  runs(provider: HostSessionProvider): boolean {
    return [...this.turns.values()].some(turn => turn.provider === provider);
  }

  /** Whether a turn of this agent is being prepared, or a command that a change of its program would end. */
  opens(provider: string): boolean {
    return [...this.turns.values()].some(turn => turn.provider === provider && !turn.sessionId) ||
      [...this.sessions.values()].some(session => session.provider === provider && session.commands.compacting);
  }

  get activeForUpdate(): boolean { return this.updateCount > 0; }

  get updateCount(): number {
    let count = this.turns.size;
    for (const [chatId, session] of this.sessions)
      if (session.commands.compacting && !this.turns.has(chatId)) count++;
    return count;
  }

  /** Since when an update by itself waits, each time anew once nothing is left. */
  private heldBack: number | null = null;

  /** Whether an update by itself still waits for an agent's commands. */
  async leftRunning(): Promise<boolean> {
    if (!await this.leftSomething()) {
      this.heldBack = null;
      return false;
    }
    return Math.abs(Date.now() - (this.heldBack ??= Date.now())) < HOST_HELD_BACK_MS;
  }

  /** Whether an agent left commands running, now. An open session's can't be told from the agent's own programs. */
  async leftSomething(): Promise<boolean> {
    const recent = [...this.marked].filter(marked => Math.abs(Date.now() - marked.askedAt) < HOST_LEFT_RUNNING_MS);
    // A look that fails holds no update back.
    return recent.some(marked => !marked.over) || !!recent.length && !!await this.marks?.runs(...recent.map(({ mark }) => mark)).catch(() => false);
  }

  /** Cancels every turn and ends every session; nothing starts afterwards. */
  async stop(): Promise<void> {
    this.stopped = true;
    const turns = [...this.turns.values()];
    for (const turn of turns) turn.abort.abort();
    await Promise.allSettled(turns.map(turn => turn.ended));
    if (this.paceTimer) clearTimeout(this.paceTimer);
    this.paceTimer = undefined;
    const gateway = this.gateway;
    if (!gateway) {
      this.tripwire?.zero();
      return;
    }
    const open = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled([
      ...open.map(session => this.endSession(gateway, session)),
      ...Array.from(this.retiring, ([chatId, session]) => this.retireIdle(gateway, chatId, session)),
    ]);
    this.retiring.clear();
    this.routes.clear();
    await gateway.dispose();
    await this.marks?.end().catch(() => this.log("Not everything that agents left running could be ended."));
    this.tripwire?.zero();
  }

  /** Ends the open sessions of a workspace's chats, with whatever they and earlier ones left running. A running turn ends by its own check. */
  async endIn(native: string): Promise<void> {
    const gateway = this.gateway;
    if (!gateway) return;
    await Promise.all([...this.sessions].filter(([chatId, session]) => session.nativeWorkspaceId === native && !this.turns.has(chatId))
      .map(([chatId, session]) => { this.sessions.delete(chatId); return this.retireIdle(gateway, chatId, session); }));
    await Promise.all([...this.marked].filter(marked => marked.over && marked.nativeWorkspaceId === native).map(marked => this.endLeft(marked)));
  }

  /**
   * Ends each session between turns whose person may no longer run its last one, with whatever that turn left running:
   * nobody could see it or stop it. A running turn ends by its own check.
   */
  recheck(): void {
    const { gateway } = this;
    if (!gateway) return;
    for (const [chatId, session] of [...this.sessions])
      if (!this.turns.has(chatId) && !authorized(() => session.commands.allowed())) void this.letGo(gateway, chatId, session);
    for (const marked of this.marked) if (marked.over && !authorized(marked.allowed)) this.endLeft(marked).catch(() => undefined);
  }

  /** The session's program has ended, for whatever reason. What its commands left running goes on while its person may run it. */
  private async leave(marked: Marked): Promise<void> {
    marked.over = true;
    if (!authorized(marked.allowed)) return this.endLeft(marked);
    if (this.marks && !await this.marks.runs(marked.mark)) this.gone(marked);
  }

  private endLeft(marked: Marked): Promise<void> {
    return marked.ending ??= (this.marks?.end(marked.mark) ?? Promise.resolve()).then(() => { this.gone(marked); }).finally(() => { marked.ending = undefined; });
  }

  private gone(marked: Marked): void {
    this.marked.delete(marked);
    this.marks?.forget(marked.mark);
  }

  private allowed(turn: Turn): boolean {
    if (turn.abort.signal.aborted) return false;
    if (authorized(turn.authorize)) return true;
    turn.abort.abort();
    return false;
  }

  private requireAccess(turn: Turn): void {
    if (!this.allowed(turn)) throw new Error("Turn cancelled.");
  }

  private async run(turn: Turn, input: HostSessionStart, runtime: HostAgentRuntime): Promise<void> {
    const { signal } = turn.abort;
    const allowed = () => this.allowed(turn);
    const monitor = setInterval(() => {
      if (!allowed()) return;
      const waits = turn.steps.size > 0 || [...this.pending.values()].some(asked => asked.turnId === turn.turnId);
      turn.silent = waits ? 0 : turn.silent + 1;
      if (turn.silent < HOST_SILENCE_S) return;
      turn.notice ??= HOST_SILENT_TEXT;
      turn.abort.abort();
    }, 1_000);
    let complete = false;
    let failed = false;
    let reason = HOST_FAILED_TURN_TEXT;
    try {
      // The logins as they are now: a sign-in since the last turn counts from this one.
      this.tripwire?.refresh(true);
      await this.tripwire?.settled?.();
      if (!allowed()) return;
      const gateway = (this.gateway ??= this.createGateway(this.events));
      const told = new Set<string>();
      let response: { stopReason: StopReason } | undefined;
      for (let lost = 0; ; lost += 1) {
        const { sessionId, fresh, resumeFailed, notices } = await this.openSession(gateway, turn, input, runtime);
        if (resumeFailed || lost > 1) notices.unshift(HOST_RESUME_FAILED_TEXT);
        for (const text of notices) {
          if (!allowed()) break;
          if (told.has(text)) continue;
          told.add(text);
          this.publish(turn, { kind: "text", turnId: turn.turnId, text });
        }
        if (!allowed()) {
          const session = this.sessions.get(turn.chatId);
          if (session?.sessionId === sessionId) {
            this.sessions.delete(turn.chatId);
            await this.endSession(gateway, session);
          }
          return;
        }
        turn.sessionId = sessionId;
        // One of the session before, which this turn has replaced, says nothing about this one.
        if (turn.exit?.sessionId !== sessionId) turn.exit = undefined;
        this.bySession.set(sessionId, turn);
        this.sessions.get(turn.chatId)?.commands.begin({ controllerId: turn.controllerId, turnId: turn.turnId, authorize: () => input.authorize() && (!turn.wasFree || turn.mayActFreely()) });
        const route = this.routes.get(sessionId), replay = route?.pendingReplay;
        const before = fresh || replay ? this.chatSoFar(input, !!replay) : "";
        const prompt = gateway.prompt(turn.provider, sessionId, [...(before ? [{ type: "text" as const, text: before }] : []), { type: "text", text: input.prompt }], turn.turnId);
        // A provider that outlives its grace period settles after the turn has ended.
        prompt.catch(() => undefined);
        try {
          response = await Promise.race([prompt, this.cancelled(gateway, turn, sessionId)]);
          // A binding reported while this prompt was running belongs to the next send.
          if (replay && route?.pendingReplay === replay && this.routes.get(sessionId) === route &&
              response && response.stopReason !== "cancelled" && allowed()) {
            delete route.pendingReplay;
            // The provider has already answered. A failed save leaves the
            // previous binding in place for recovery after a host restart.
            try { this.rebind(sessionId, replay); }
            catch { this.log("Host could not save the replacement Codex binding."); }
          }
          break;
        } catch (error) {
          const gone = error instanceof AgentFailureError && error.failure.kind === "session-expired";
          if (!gone || turn.heard || lost > 1 || !allowed()) throw error;
          // The message never reached the agent, so it goes to the chat's session once more, opened again. Where that one is gone too,
          // the agent has it no longer, and a new one begins.
          this.bySession.delete(sessionId);
          // Between the two it has none, as before its first: what is sent into it now waits, and doesn't go to the one that is gone.
          turn.sessionId = undefined;
          const session = this.sessions.get(turn.chatId);
          if (session) await this.letGo(gateway, turn.chatId, session);
          if (lost) this.forgetBinding(turn);
          this.requireAccess(turn);
        }
      }
      complete = response?.stopReason === "end_turn" && allowed();
      if (response && !["end_turn", "cancelled"].includes(response.stopReason) && allowed())
        turn.notice ??= (response.stopReason === "refusal" ? turn.refusal : undefined) ?? ENDED_EARLY_TEXT[response.stopReason] ?? HOST_FAILED_TURN_TEXT;
    } catch (error) {
      failed = !signal.aborted;
      if (failed) reason = await this.failureText(turn, error);
    } finally {
      turn.finished = true;
      clearInterval(monitor);
      if (turn.grace) clearTimeout(turn.grace);
      turn.abort.abort();
      if (turn.free && !turn.tripped) await this.rest(turn);
      let notice = turn.notice ?? (failed ? reason : undefined);
      if (turn.tripped) {
        // The provider's context holds what matched: the chat's next turn opens a new session.
        this.endSessionOf(turn);
        notice = HOST_TRIPWIRE_TEXT;
      } else {
        this.releaseHeld(turn);
        if (turn.overflowed) notice = HOST_OVERFLOW_TEXT;
      }
      // Include the closing notice in the slow batch before deciding how to deliver it.
      const closing = notice && { messageId: HOST_NOTICE_PREFIX + turn.turnId, text: bounded(notice, TEXT_PIECE) };
      const gather = this.slow;
      if (closing && gather) this.buffer(turn, { kind: "agent_message_chunk", ...closing });
      this.flushAll(turn);
      if (closing && !gather) this.publish(turn, { kind: "update", turnId: turn.turnId,
        update: { sessionUpdate: "agent_message_chunk", ...closing } });
      const stopReason = notice || failed ? "failed" : complete ? "end_turn" : "cancelled";
      this.publish(turn, { kind: "done", turnId: turn.turnId, stopReason });
      const session = this.sessions.get(turn.chatId);
      if (turn.exit && session && this.gateway) void this.letGo(this.gateway, turn.chatId, session);
      else if (turn.sessionId && !turn.tripped) this.keepIdle(turn.chatId, turn.sessionId);
    }
  }

  /**
   * What the turn says about its failure: that the agent's process ended, or
   * the agent's own error, checked as its other text is. Anything else, a check
   * of the host's own included, has the fixed text. A session whose process
   * ended is let go first, so the chat's next turn resumes it in a new one.
   */
  private async failureText(turn: Turn, error: unknown): Promise<string> {
    if (error instanceof ClaudeLibraryError || error instanceof ModelMissingError) return error.inChat;
    const failure = error instanceof AgentFailureError ? error.failure : undefined;
    if (failure?.exit) turn.exit = { code: failure.exit.code };
    if (turn.exit || error instanceof JsonRpcClosedError) {
      const session = this.sessions.get(turn.chatId);
      // The process may still be ending: its exit is reported before the session's end is.
      if (session && this.gateway) await this.letGo(this.gateway, turn.chatId, session);
      const code = turn.exit?.code;
      return `${AGENT_PROVIDERS[turn.provider].name} stopped before it ${turn.replied ? "finished" : "answered"}${typeof code === "number" ? ` (code ${code})` : ""}.`;
    }
    // Without the name of the request it answers, which means nothing to a person.
    const own = failure?.message ?? (error instanceof JsonRpcRequestError ? error.message.slice(error.method.length + 2) : "");
    const said = own.split(STDERR_TAIL)[0]!;
    const shown = bounded(hostPathProjector({ checkout: turn.cwd, home: this.home })(sanitizeProviderDisplayText(said)), FAILURE_TEXT);
    const match = this.matches([said, shown]);
    if (match) this.trip(turn, match);
    return shown || HOST_FAILED_TURN_TEXT;
  }

  private letGo(gateway: HostSessionGateway, chatId: string, session: OpenSession): Promise<void> {
    this.sessions.delete(chatId);
    return this.retireIdle(gateway, chatId, session).catch(() => undefined);
  }

  private onExit(sessionId: string, code: number | null): void {
    const running = this.bySession.get(sessionId), chatId = running?.chatId ?? this.routes.get(sessionId)?.chatId;
    if (!chatId) return;
    const turn = running ?? this.turns.get(chatId), session = this.sessions.get(chatId);
    if (turn && !turn.finished) turn.exit = { sessionId, code };
    else if (session?.sessionId === sessionId && this.gateway) {
      session.commands.compactionOver("failed");
      void this.letGo(this.gateway, chatId, session);
    }
  }

  /**
   * Ends the chat's session once the turn that tripped the wire has ended,
   * and forgets its binding, as the trip already did: the provider's context
   * holds what matched, so it is never resumed, after a restart either.
   */
  private endSessionOf(turn: Turn): void {
    this.forgetBinding(turn);
    const session = this.sessions.get(turn.chatId);
    if (!session || session.sessionId !== turn.sessionId) return;
    this.sessions.delete(turn.chatId);
    if (this.gateway) void this.endSession(this.gateway, session);
  }

  /**
   * What was said before, for a session that knows nothing of it. A credential that the host holds, which a person may have
   * written there, isn't given to the agent again.
   */
  private chatSoFar({ said }: HostSessionStart, required: boolean): string {
    try {
      const { messages, older } = said?.() ?? { messages: [], older: false };
      return synthesizeReplayPrompt(messages.filter(message => !this.matches([message.text])), older).text;
    } catch (error) {
      if (required) throw error;
      this.log(`Host chat not given to its new session: ${error instanceof Error ? error.name : "unknown"}`);
      return "";
    }
  }

  /**
   * The chat goes on from an earlier point: no session of its agent that knows what came after is taken up again. False while
   * one works. Throws when that can't be saved.
   */
  forget(chatId: string, provider: HostSessionProvider, cwd: string): boolean {
    const session = this.sessions.get(chatId);
    if (this.turns.has(chatId) || session?.commands.compacting) return false;
    const binding = this.bindings?.get(chatId, provider, cwd);
    if (binding) this.bindings!.clear(chatId, provider, binding);
    const said = this.said.get(chatId);
    if (said) said.context = null;
    if (session && this.gateway) void this.letGo(this.gateway, chatId, session);
    return true;
  }

  /** Forgets the chat's binding, so neither this host nor a restarted one resumes its session. */
  private forgetBinding(turn: Turn): void {
    try {
      const binding = this.bindings?.get(turn.chatId, turn.provider, turn.cwd);
      if (binding) this.bindings!.clear(turn.chatId, turn.provider, binding);
    } catch {
      // A store that fails doesn't keep the turn from ending.
    }
  }

  private endSession(gateway: HostSessionGateway, session: SessionToEnd, failClosed = false): Promise<void> {
    if (session.idle) clearTimeout(session.idle);
    this.routes.delete(session.sessionId);
    const marked = [...this.marked].find(entry => entry.sessionId === session.sessionId);
    const ended = failClosed ? gateway.endSession(session.provider, session.sessionId, { failClosed: true })
      : gateway.endSession(session.provider, session.sessionId).catch(() => undefined);
    const left = async () => { if (marked && !this.stopped) await this.leave(marked).catch(() => undefined); };
    return ended.then(left, async error => { await left(); throw error; });
  }

  // Expiry and eviction can race a new turn. A native binding cannot be resumed until shutdown
  // is confirmed, even if that takes another attempt on the next turn.
  private retireIdle(gateway: HostSessionGateway, chatId: string, session: SessionToEnd): Promise<void> {
    const pending = this.retiring.get(chatId)?.done;
    if (pending) return pending;
    const { provider, sessionId } = session;
    const done = this.endSession(gateway, session, true).then(
      () => { this.retiring.delete(chatId); },
      error => { this.retiring.set(chatId, { provider, sessionId }); throw error; },
    );
    this.retiring.set(chatId, { provider, sessionId, done });
    return done;
  }

  /** Keeps the session open for the chat's next turn, until it has been idle too long. */
  private keepIdle(chatId: string, sessionId: string): void {
    const session = this.sessions.get(chatId);
    if (!session || session.sessionId !== sessionId || this.stopped) return;
    if (session.idle) clearTimeout(session.idle);
    session.idle = setTimeout(() => {
      // A turn that started meanwhile, and any prompt it has open, keeps its session.
      if (this.turns.has(chatId) || this.sessions.get(chatId) !== session || !this.gateway) return;
      if (session.commands.compacting) return this.keepIdle(chatId, sessionId);
      this.sessions.delete(chatId);
      void this.retireIdle(this.gateway, chatId, session).catch(() => undefined);
    }, HOST_IDLE_SESSION_MS);
    session.idle.unref?.();
  }

  /**
   * The output matched a credential the host holds. Nothing held or given is
   * published, prompts waiting on the turn are withdrawn, and the turn ends.
   * The log names only the source.
   */
  private trip(turn: Turn, source: string): void {
    if (turn.tripped) return;
    turn.tripped = true;
    turn.outbox = [];
    turn.slowTail = undefined;
    turn.waiting = { bytes: 0, updates: 0 };
    turn.readyAt = undefined;
    this.tripwire?.matched(source, turn.turnId);
    // At once, not only as the turn ends: that can wait out the cancel grace,
    // and a host that stops meanwhile would resume the session next time.
    this.forgetBinding(turn);
    for (const [id, pending] of this.pending) {
      if (pending.turnId !== turn.turnId) continue;
      this.pending.delete(id);
      if (pending.kind === "permission") this.gateway?.answerPermission(id, { outcome: { outcome: "cancelled" } });
      else this.gateway?.answerQuestion(id, { outcome: { outcome: "dismissed" } }, pending.request.nativeRequestId);
    }
    turn.abort.abort();
  }

  /** The source a field the turn would publish matches, checking each string on its own. */
  private matches(values: unknown[]): string | null {
    const tripwire = this.tripwire;
    if (!tripwire) return null;
    tripwire.refresh();
    const strings: string[] = [];
    const walk = (value: unknown, depth: number) => {
      if (typeof value === "string") strings.push(value);
      else if (depth < 8 && value && typeof value === "object") for (const child of Object.values(value)) walk(child, depth + 1);
    };
    for (const value of values) walk(value, 0);
    for (const text of strings) {
      const match = tripwire.scan(text);
      if (match) return match;
    }
    return null;
  }

  /** Publishes the text the tripwire still holds: shorter than any match, so it can go out before a prompt or at the end. */
  private releaseHeld(turn: Turn): void {
    for (const kind of ["agent_message_chunk", "agent_thought_chunk"] as const) {
      const scan = turn.scans[kind];
      if (scan) this.buffer(turn, { ...scan.key, text: scan.stream.release() });
    }
  }

  private buffer(turn: Turn, piece: TextPiece): void {
    if (!piece.text) return;
    const last = turn.outbox.at(-1);
    if (last?.kind === "text" && last.piece.kind === piece.kind && last.piece.messageId === piece.messageId
      && last.piece.parentToolId === piece.parentToolId) {
      last.piece.text += piece.text;
      // Counted by what was added: a piece can grow to megabytes in thousands of small chunks.
      this.measure(turn, last, last.size + Buffer.byteLength(piece.text));
    } else this.enqueue(turn, { kind: "text", piece: { ...piece }, size: 0, updates: 0 }, OUTGOING_OVERHEAD + Buffer.byteLength(piece.text));
  }

  /**
   * A tool's or the mode's new state. While an earlier one waits, the two
   * become one update with the later fields, so a burst of changes goes out
   * as the state they end in.
   */
  private queueActivity(turn: Turn, update: ActivityUpdate): void {
    const key = update.sessionUpdate === "current_mode_update" ? "\0mode" : update.toolCallId;
    for (let index = turn.outbox.length - 1; index >= 0; index--) {
      const entry = turn.outbox[index]!;
      if (entry.kind !== "activity" || entry.key !== key) continue;
      const merged = mergedActivity(entry.update, update);
      if (merged) {
        entry.update = merged;
        this.measure(turn, entry);
        return;
      }
      break;
    }
    this.enqueue(turn, { kind: "activity", key, update, size: 0, updates: 0 });
  }

  /** `size` is a text entry's, which its caller works out from what changed. */
  private enqueue(turn: Turn, entry: Outgoing, size?: number): void {
    turn.outbox.push(entry);
    if (turn.readyAt === undefined) {
      const now = performance.now(), view = turn.streamView?.() ?? "standard";
      turn.gathering = view;
      turn.unattendedSince = view === "hidden" ? now : undefined;
      const last = turn.lastPiece;
      const fresh = entry.kind === "text" && (!last || last.kind !== entry.piece.kind ||
        last.messageId !== entry.piece.messageId || last.parentToolId !== entry.piece.parentToolId);
      if (this.slow) turn.readyAt = now + RELAY_ALLOWANCE.slowTurnMs;
      else if (view === "hidden") turn.readyAt = now + UNSEEN_MS;
      else if (view === "visible" && !fresh && turn.lastSentAt !== undefined && now - turn.lastSentAt < PAUSE_MS)
        turn.readyAt = Math.max(now + HOST_UPDATE_FLUSH_MS, turn.lastSentAt + STEADY_MS);
      else turn.readyAt = now + HOST_UPDATE_FLUSH_MS;
    }
    this.measure(turn, entry, size);
    this.schedule();
  }

  /**
   * Records what a waiting entry now comes to: a text entry's size as its
   * caller gives it, an activity's measured again (it is bounded). Past the
   * turn's bound the turn fails, and what waits still goes out first.
   */
  private measure(turn: Turn, entry: Outgoing, given?: number, draining = false): void {
    const size = entry.kind === "text" ? given ?? entry.size : activitySize(entry.update);
    const updates = entry.kind === "text" ? Math.ceil(entry.piece.text.length / TEXT_PIECE) : 1;
    turn.waiting.bytes += size - entry.size;
    turn.waiting.updates += updates - entry.updates;
    entry.size = size;
    entry.updates = updates;
    if (draining) return;
    const pressure = turn.waiting.bytes >= HOST_OUTBOX_MAX.bytes / 4 || turn.waiting.updates >= HOST_OUTBOX_MAX.updates / 4;
    if (this.slow && pressure) {
      this.recordBatch(turn, true);
      return;
    }
    // Release the gathering delay while there is still room for a burst. The shared
    // message and byte buckets still decide when this turn can actually send.
    if (pressure && turn.readyAt !== undefined && turn.readyAt > performance.now()) {
      turn.readyAt = performance.now();
      this.schedule();
    }
    if ((turn.waiting.bytes <= HOST_OUTBOX_MAX.bytes && turn.waiting.updates <= HOST_OUTBOX_MAX.updates) || turn.overflowed) return;
    console.error(`Host agent turn stopped: ${turn.waiting.bytes} bytes in ${turn.waiting.updates} updates were waiting to be delivered`);
    turn.overflowed = true;
    turn.abort.abort();
  }

  /** Works out the host-wide budget left now. */
  private refill(): void {
    const now = performance.now();
    const seconds = Math.max(0, now - this.pace.at) / 1000;
    this.pace.at = now;
    this.pace.messages = Math.min(this.slow ? 1 : HOST_UPDATE_RATE.burst, this.pace.messages + seconds * this.updateRate);
    this.pace.bytes = Math.min(HOST_UPDATE_RATE.byteBurst, this.pace.bytes + seconds * HOST_UPDATE_RATE.bytesPerSecond);
  }

  /** Pays for one update, as the bulk records it takes. What a turn sends ahead of a prompt or its end can leave up to one burst owed. */
  private spend(bytes: number): void {
    this.pace.messages = Math.max(-HOST_UPDATE_RATE.burst, this.pace.messages - Math.max(1, Math.ceil(bytes / BODY.bulk)));
    this.pace.bytes = Math.max(-HOST_UPDATE_RATE.byteBurst, this.pace.bytes - bytes);
  }

  /** A new viewer should not have to wait for a hidden chat's full gathering window. */
  viewsChanged(resuming = false): void {
    const ready = performance.now() + HOST_UPDATE_FLUSH_MS;
    for (const turn of this.turns.values()) {
      if (turn.readyAt === undefined || turn.readyAt <= ready) continue;
      const view = turn.streamView?.();
      if (!this.slow && (view === "standard" || (view === "visible" && (resuming || turn.gathering === "hidden")))) turn.readyAt = ready;
    }
    this.schedule();
  }

  /** Sends what waits once a turn's gathering window has passed and the host may send again. */
  private schedule(): void {
    let ready = Infinity, hidden = Infinity;
    for (const turn of this.turns.values()) {
      if (turn.tripped || turn.readyAt === undefined) continue;
      if (this.slots && turn.streamView?.() === "hidden") hidden = Math.min(hidden, turn.readyAt);
      else ready = Math.min(ready, turn.readyAt);
    }
    // A new foreground turn may be due before an unseen turn that set the shared timer.
    if (Math.min(ready, hidden) === Infinity || (this.paceTimer && this.scheduledAt <= Math.min(ready, hidden))) return;
    this.refill();
    const messages = this.pace.messages >= 1 ? 0 : (1 - this.pace.messages) * 1000 / this.updateRate;
    const bytes = this.pace.bytes > 0 ? 0 : (1 - this.pace.bytes) * 1000 / HOST_UPDATE_RATE.bytesPerSecond;
    const now = performance.now();
    const earliest = Math.max(ready, now + messages, now + bytes);
    const due = Math.min(hidden, this.slots && ready !== Infinity ? this.slots.next(earliest) : earliest);
    const wait = Math.max(0, due - now);
    if (this.paceTimer && this.scheduledAt <= due) return;
    clearTimeout(this.paceTimer);
    this.scheduledAt = due;
    this.paceTimer = setTimeout(() => this.drain(), Math.ceil(wait));
  }

  /**
   * Publishes as much as the host's budget allows, one update per waiting
   * turn at a time, starting with the one that waited longest since its last.
   * A chat that writes has nothing waiting right after it was served, so it
   * keeps its place while it isn't among those that wait. Each turn's own
   * updates stay in order; the rest waits for the next window.
   */
  private drain(): void {
    this.paceTimer = undefined;
    this.refill();
    const now = performance.now();
    const order = [...this.turns.values()].filter(turn => !turn.tripped && turn.readyAt !== undefined && turn.readyAt <= now)
      .sort((a, b) => (a.served ?? 0) - (b.served ?? 0));
    // Check again at delivery: the viewer may have moved while we gathered.
    // Recording for absent readers must not compete with a visible chat.
    for (const turn of order) if (turn.streamView?.() === "hidden") this.flushAll(turn, true);
    while (order.length && this.pace.messages >= 1 && this.pace.bytes > 0 && (!this.slots || this.slots.next(now, now) <= now)) {
      const turn = order.shift()!;
      if (turn.readyAt === undefined) continue;
      let copies = 1;
      if (this.slots) turn.streamView?.(n => { copies = n; });
      const bytes = this.sendNext(turn);
      if (bytes) {
        this.spend(bytes);
        this.slots?.sent(copies);
      }
      turn.served = ++this.served;
      if (turn.outbox.length && turn.readyAt <= now) order.push(turn);
    }
    this.schedule();
  }

  /** Publishes everything the turn has waiting, before a prompt or the turn's end, which must follow it. */
  private flushAll(turn: Turn, hidden = turn.streamView?.() === "hidden"): void {
    this.refill();
    while (turn.outbox.length || turn.slowTail) {
      const bytes = this.sendNext(turn);
      if (bytes && !hidden) this.spend(bytes);
    }
  }

  private sendNext(turn: Turn): number {
    if (turn.slowTail || this.slots || (this.slow && cheaperFromHistory(turn))) return this.recordBatch(turn, false);
    if (this.slow) turn.slowBatch ??= { remaining: turn.waiting.updates, next: performance.now() + RELAY_ALLOWANCE.slowTurnMs };
    const event = this.takeNext(turn);
    if (turn.slowBatch && (!this.slow || --turn.slowBatch.remaining <= 0 || !turn.outbox.length)) {
      if (this.slow && turn.outbox.length) turn.readyAt = turn.slowBatch.next;
      turn.slowBatch = undefined;
    }
    if (!event) return 0;
    this.publish(turn, event);
    return activitySize(event.update);
  }

  /**
   * Keep the transcript current even when the line cannot keep up. A single
   * update still goes live as usual. For several, reserve the last entry's
   * cursor for one marker after the entire batch is readable. Under pressure
   * hold just that one piece until the existing timer or a control event.
   */
  private recordBatch(turn: Turn, early: boolean): number {
    const ready = turn.readyAt;
    turn.slowBatch = undefined;
    let last = turn.slowTail;
    while (turn.outbox.length) {
      const event = this.takeNext(turn);
      if (!event) continue;
      if (last) {
        this.publish(turn, { ...last, delivery: "history" });
        event.delivery = "deferred";
      }
      last = event;
    }
    if (early && last) {
      turn.slowTail = last;
      turn.readyAt = ready;
      return 0;
    }
    turn.slowTail = undefined;
    turn.readyAt = undefined;
    if (!last) return 0;
    this.publish(turn, last);
    return activitySize(last.update);
  }

  /** Take one transcript entry, omitting tool output that was already shown. */
  private takeNext(turn: Turn): PublishedUpdate | undefined {
    const entry = turn.outbox[0]!;
    turn.lastSentAt = performance.now();
    // Count the gathering window once, even when the batch splits into several
    // entries. Waiting for the host's rate budget is not part of that window.
    const gathered = turn.unattendedSince === undefined ? 0 :
      Math.min(turn.lastSentAt, turn.readyAt ?? turn.lastSentAt) - turn.unattendedSince;
    turn.unattendedSince = undefined;
    const replayUnits = Math.ceil(gathered / HOST_UPDATE_FLUSH_MS);
    if (entry.kind === "text") {
      const { kind, messageId, parentToolId, text } = entry.piece;
      turn.lastPiece = { kind, messageId, parentToolId };
      let piece = text.slice(0, TEXT_PIECE);
      // A piece never ends in half a surrogate pair.
      if (piece.length < text.length && /[\uD800-\uDBFF]$/.test(piece)) piece = piece.slice(0, -1);
      entry.piece.text = text.slice(piece.length);
      if (entry.piece.text) this.measure(turn, entry, entry.size - Buffer.byteLength(piece), true);
      else this.shift(turn);
      const update = {
        sessionUpdate: kind, ...(messageId ? { messageId } : {}), ...(parentToolId ? { parentToolId } : {}), text: piece,
      } as RemoteAgentUpdate;
      return { kind: "update", turnId: turn.turnId, update, ...(replayUnits > 1 && { replayUnits }) };
    }
    this.shift(turn);
    let update: ActivityUpdate = entry.update;
    if (update.sessionUpdate !== "current_mode_update" && update.content) {
      const content = createHash("sha256").update(JSON.stringify(update.content)).digest("base64url");
      if (turn.shown.get(update.toolCallId) === content) {
        const { content: _same, ...rest } = update;
        update = rest;
        if (update.sessionUpdate === "tool_call_update" && Object.keys(update).length === 2) return;
      } else turn.shown.set(update.toolCallId, content);
    }
    return { kind: "update", turnId: turn.turnId, update, ...(replayUnits > 1 && { replayUnits }) };
  }

  /** Tests only: a turn's running totals, and the same worked out again over what waits. */
  outboxAccountingForTests(chatId: string): { running: { bytes: number; updates: number }; recounted: { bytes: number; updates: number } } | null {
    const turn = this.turns.get(chatId);
    if (!turn) return null;
    const recounted = { bytes: 0, updates: 0 };
    for (const entry of turn.outbox) {
      recounted.bytes += entry.kind === "text" ? OUTGOING_OVERHEAD + Buffer.byteLength(entry.piece.text) : activitySize(entry.update);
      recounted.updates += entry.kind === "text" ? Math.ceil(entry.piece.text.length / TEXT_PIECE) : 1;
    }
    return { running: { ...turn.waiting }, recounted };
  }

  /** Removes the first waiting update. */
  private shift(turn: Turn): void {
    const entry = turn.outbox.shift()!;
    turn.waiting.bytes -= entry.size;
    turn.waiting.updates -= entry.updates;
    if (!turn.outbox.length) turn.readyAt = undefined;
  }

  /**
   * The chat's session: the one still open, or its provider's own session
   * resumed from the chat's binding, or a new one, on the pinned runtime once
   * the file is proven to still be the one pinned. A resumed session opens as
   * a new one does, under the host's policy and the chat's checked mode and
   * model now, never what it ran under before. What the provider replays
   * while it loads, a prompt left open at a crash included, belongs to no
   * turn: it is never shown, and a prompt is declined. A binding that fails
   * to load leaves the turn to a new session, which says so (`resumeFailed`).
   */
  private async openSession(gateway: HostSessionGateway, turn: Turn, input: HostSessionStart, runtime: HostAgentRuntime):
    Promise<{ sessionId: string; fresh: boolean; resumeFailed: boolean; notices: string[] }> {
    const choice = await this.chosen(turn);
    this.requireAccess(turn);
    const exact = !!turn.exactModel && !!PROVIDER_SESSIONS[turn.provider].swaps && choice.modelId !== null && !automaticModel(choice.modelId);
    const existing = this.sessions.get(turn.chatId);
    if (existing) {
      this.sessions.delete(turn.chatId);
      // A provider process inherits Git identity on launch and can outlive the sender's turn.
      if (sameGitActor(existing.gitActor, input.gitActor) && existing.gitAuthor?.name === input.gitAuthor?.name &&
          existing.gitAuthor?.email === input.gitAuthor?.email && existing.provider === turn.provider && !!existing.exact === exact &&
          existing.nativeWorkspaceId === input.nativeWorkspaceId && sameRuntime(existing.runtime, runtime) && existing.open === runsOpen(turn.provider, choice.mode)) {
        if (existing.idle) clearTimeout(existing.idle);
        existing.idle = undefined;
        this.sessions.set(turn.chatId, existing);
        await this.checkModel(gateway, turn, choice, existing);
        if (await this.applyChoice(gateway, turn, existing, choice) && this.allowed(turn))
          return { sessionId: existing.sessionId, fresh: false, resumeFailed: false, notices: choice.notices };
        if (this.sessions.get(turn.chatId) === existing) this.sessions.delete(turn.chatId);
      }
    }
    const previous = existing ?? this.retiring.get(turn.chatId);
    if (previous) {
      await this.retireIdle(gateway, turn.chatId, previous);
      this.requireAccess(turn);
    }
    // May load for a while, so before the program is checked for its start.
    if (turn.provider === "claude") {
      await claudeLibrary({ home: this.home, signal: turn.abort.signal });
      this.requireAccess(turn);
    }
    this.endIdleBeyond(gateway, HOST_IDLE_SESSIONS - 1);
    if (runtime.windowsStore) {
      await this.windowsStorage(runtime.windowsStore, runtime.executable);
      this.requireAccess(turn);
    }
    this.verify(runtime);
    // A script runs under the interpreter it was pinned with: that file must be unchanged too.
    if (runtime.interpreter) this.verify(runtime.interpreter);
    const model = PROVIDER_SESSIONS[turn.provider].model, unbound = runsOpen(turn.provider, choice.mode);
    const native = this.runsIn(turn.provider, { open: unbound }, choice.mode);
    const created: string[] = [];
    const marked: Marked | undefined = this.marks && { mark: this.marks.create(), chatId: turn.chatId, nativeWorkspaceId: input.nativeWorkspaceId, askedAt: Date.now(), allowed: input.authorize };
    // The turn's own signal ends with it. The session, and what it was opened with, stays for the chat's next turns.
    const opening = new AbortController(), stopOpening = () => opening.abort();
    const own: Record<string, string> = {
      // Cursor asks before everything only with this one.
      ...(!(unbound && turn.provider === "cursor") && PROVIDER_SESSIONS[turn.provider].env),
      // Empty when nobody is signed in, so that no key of the account's environment is used instead.
      // Its transcripts of the chat stay in Zeros' own data; its sign-in is found without this.
      ...(turn.provider === "cursor" && { CURSOR_API_KEY: savedCursorLogin(this.home).apiKey ?? "", CURSOR_DATA_DIR: join(zerosDataDir(), "provider-state", "cursor-data") }),
      ...(turn.provider === "antigravity" && { [ANTIGRAVITY_HOST_DIR_ENV]: antigravityHostFolder(this.home) }),
      // Zeros' own Claude Code would otherwise put a newer one into the owner's home.
      ...(turn.provider === "claude" && runtime.source === "managed" && { DISABLE_UPDATES: "1" }),
      ...gitActorEnvironment(input.gitActor === undefined ? input.gitAuthor : input.gitActor),
      ...(input.gitActor !== undefined && withoutOwnGitLogin()),
      ZEROS_PERMISSION_MODE: native,
      ...(model !== "option" && choice.modelId ? { [model.env]: choice.modelId, ...settingsEnv(choice.settings) } : {}),
      ...(exact ? { ZEROS_REQUIRE_EXACT_MODEL: "1" } : {}),
    };
    // Nobody else's agent gets the login of the computer's own person.
    const env = input.gitActor === undefined && this.github ? this.github.environment(own, process.env) : own;
    const open: HostSessionOpen = {
      ...(unbound && { open: true as const }), cwd: input.cwd, workspaceId: input.nativeWorkspaceId, cliBinary: runtime.executable,
      env: { ...env, ...(marked && this.marks!.variables(marked.mark, !!PROVIDER_SESSIONS[turn.provider].shells, env)) },
      admissionSignal: opening.signal,
      onExecutionCreated: executionId => {
        // The gateway checks admission again here, after its own async preparation.
        if (!this.allowed(turn)) return;
        created.push(executionId);
        this.routes.set(executionId, { chatId: turn.chatId, provider: turn.provider, nativeWorkspaceId: input.nativeWorkspaceId });
      },
    };
    this.requireAccess(turn);
    const binding = this.bindings?.get(turn.chatId, turn.provider, input.cwd) ?? null;
    let sessionId: string | undefined;
    let bound: ProviderBinding | undefined;
    let modes: SessionModeState | undefined;
    let options: AgentSessionConfigOption[] | undefined;
    let fresh = false;
    let resumeFailed = false;
    let resumedFresh = false;
    if (turn.abort.signal.aborted) opening.abort();
    turn.abort.signal.addEventListener("abort", stopOpening, { once: true });
    if (marked) this.marked.add(marked);
    try {
      if (binding) {
        this.requireAccess(turn);
        try {
          const loaded = await gateway.loadSession(turn.provider, binding, open);
          if (!loaded.executionId) throw new Error("The provider resumed no session.");
          sessionId = loaded.executionId;
          bound = loaded.providerBinding ?? binding;
          resumedFresh = loaded.resumedFresh === true;
          modes = loaded.modes;
          options = loaded.configOptions;
        } catch (error) {
          if (!this.allowed(turn)) throw error;
          resumeFailed = true;
          this.log(`Host session not resumed: ${turn.provider}, ${error instanceof Error ? error.name : "unknown"}`);
        }
      }
      if (!sessionId) {
        this.requireAccess(turn);
        const started = await gateway.newSession(turn.provider, open);
        sessionId = started.sessionId;
        bound = started.providerBinding;
        modes = started.modes;
        options = started.configOptions;
        fresh = true;
      }
    } catch (error) {
      for (const id of created) this.routes.delete(id);
      if (marked) void this.leave(marked).catch(() => undefined);
      throw error;
    } finally { turn.abort.signal.removeEventListener("abort", stopOpening); }
    for (const id of created) if (id !== sessionId) this.routes.delete(id);
    // Named before the provider could report activity, which is now this chat's.
    if (!created.includes(sessionId)) this.routes.set(sessionId, { chatId: turn.chatId, provider: turn.provider, nativeWorkspaceId: input.nativeWorkspaceId });
    const offered = modes?.availableModes.map(mode => mode.id);
    const reported = model === "option" ? sessionModelOption(options) : null;
    if (reported) this.sessionModels.set(turn.provider, reported.listed);
    // Only a new session reports its default: a resumed one reports the model it was given.
    if (model === "option" && fresh && bound) this.keepSessionDefault(turn.chatId, bound.resumeId, reported?.current ?? null);
    const current = modes?.currentModeId ?? native;
    const session: OpenSession = {
      commands: new SessionCommands(lastTurnId => this.emit({ kind: "compaction", turnId: lastTurnId, chatId: turn.chatId })), open: unbound,
      provider: turn.provider, runtime, sessionId, nativeWorkspaceId: input.nativeWorkspaceId, gitActor: input.gitActor, gitAuthor: input.gitAuthor,
      // What the provider reports it runs on and in; else what it was opened with.
      modelId: reported?.current ?? choice.modelId, settings: choice.settings, exact,
      ...(model === "option" ? { models: reported?.listed.map(entry => entry.value) ?? null, resumeId: bound?.resumeId } : {}),
      ...(offered ? { modes: offered } : {}), modeId: current === native ? choice.mode.id : current,
    };
    if (marked) Object.assign(marked, { sessionId, allowed: () => session.commands.allowed(input.authorize) });
    if (!this.allowed(turn)) {
      await this.endSession(gateway, session);
      throw new Error("Turn cancelled.");
    }
    // A binding that failed to load is the chat's no longer, whether or not the new session reports one.
    if (resumeFailed && binding) this.bindings?.clear(turn.chatId, turn.provider, binding);
    if (bound) this.rebind(sessionId, bound, resumedFresh);
    this.sessions.set(turn.chatId, session);
    // The provider's own list decides too: a mode it doesn't offer this session ends in its ask mode.
    if (offered && !offered.includes(native)) {
      this.resetChoice(turn, choice, "mode");
      choice.mode = askMode(turn.provider);
    }
    await this.checkModel(gateway, turn, choice, session);
    if (!await this.applyChoice(gateway, turn, session, choice)) {
      if (this.sessions.get(turn.chatId) === session) this.sessions.delete(turn.chatId);
      await this.endSession(gateway, session);
      throw new Error("The session could not take the chat's mode.");
    }
    return { sessionId, fresh, resumeFailed, notices: choice.notices };
  }

  /**
   * The chat's mode and model for this turn, as saved, checked again now:
   * a mode only from the provider's host table, a model only from what a
   * chat may choose, once the provider has listed its own. A choice it can't
   * use is replaced by the ask mode or the provider's default model, and the
   * turn says so once. A mode that acts without asking counts for a turn
   * whose person may, and stays the chat's own for everybody else's. Only work that
   * named its model fails instead.
   */
  private async chosen(turn: Turn): Promise<Choice> {
    const choice: Choice = { mode: askMode(turn.provider), modelId: null, settings: {}, notices: [] };
    let saved: HostPromptChoice = { modeId: null, modelId: null };
    try {
      saved = turn.choice ?? this.choices?.get(turn.chatId) ?? saved;
    } catch {
      // Unreadable: the ask mode and the provider's default model.
    }
    this.requireAccess(turn);
    if (saved.modeId !== null) {
      const mode = hostMode(turn.provider, saved.modeId);
      if (!mode) this.resetChoice(turn, choice, "mode");
      else if (!mode.free || turn.mayActFreely()) choice.mode = mode;
      else if (this.sayAsks(turn)) choice.notices.push(HOST_MODE_ASKS_TEXT);
    }
    if (saved.modelId !== null) {
      const offered = await this.listed(turn.provider) && await this.models(turn.provider);
      this.requireAccess(turn);
      // Offered when it was chosen. Until the provider lists its models again after a start of this host, that still counts, unless
      // the program that is there by now is too old for it.
      const { modelId, modeId: _, ...settings } = saved, model = offered?.find(entry => entry.id === modelId);
      if (offered ? !model : needsNewerProgram(turn.provider, modelId!, this.runtime(turn.provider)?.version ?? null)) {
        if (turn.exactModel) throw new ModelMissingError(saved.modelId);
        this.resetChoice(turn, choice, "model");
      } else {
        choice.modelId = modelId;
        choice.settings = offered ? fittingSettings(turn.provider, model, settings) : settings;
        if ((settings.effort && !choice.settings.effort) || (settings.speed && !choice.settings.speed)) this.resetChoice(turn, choice, "settings");
      }
    }
    return choice;
  }

  /** Who was told that a chat asks for them, until its mode changes. */
  private readonly told = new Map<string, string>();
  private sayAsks({ chatId, sender, controllerId }: Turn): boolean {
    const who = sender?.accountId ?? controllerId ?? "", known = this.told.get(chatId) === who;
    this.told.set(chatId, who);
    return !known;
  }

  /** Drops a chosen model the chat's own session doesn't offer, for a provider whose sessions list their own models. */
  private async checkModel(gateway: HostSessionGateway, turn: Turn, choice: Choice, session: OpenSession): Promise<void> {
    if (session.models === undefined || choice.modelId === null || session.models?.includes(choice.modelId)) return;
    if (turn.exactModel) {
      await this.letGo(gateway, turn.chatId, session);
      throw new ModelMissingError(choice.modelId);
    }
    this.resetChoice(turn, choice, "model");
    choice.modelId = null;
    choice.settings = {};
  }

  /** The mode the chat's open session is in now. Null: none is open, or it is being put back to the one that asks. */
  runningMode(chatId: string): string | null {
    return this.sessions.get(chatId)?.modeId ?? null;
  }

  /** Whether the session's default is now kept and reads back as `modelId`. */
  private keepSessionDefault(chatId: string, session: string, modelId: string | null): boolean {
    const store = this.choices?.sessionDefault;
    try {
      store?.set(chatId, session, modelId);
      return !!store && store.get(chatId, session) === modelId;
    } catch {
      return false;
    }
  }

  /** Forgets a choice the chat can't use, so its turns say so once. */
  private resetChoice(turn: Turn, choice: Choice, kind: "mode" | "model" | "settings"): void {
    choice.notices.push({ mode: HOST_MODE_RESET_TEXT, model: HOST_MODEL_RESET_TEXT, settings: HOST_SETTINGS_RESET_TEXT }[kind]);
    try {
      const saved = this.choices?.get(turn.chatId), own = turn.choice ?? saved;
      // A message brings its own, which is the chat's unless somebody chose another one since. That one stays.
      if (!this.choices || !saved || !own || (kind === "mode" ? own.modeId !== saved.modeId : own.modelId !== saved.modelId ||
        (kind === "settings" && ((own.effort ?? null) !== (saved.effort ?? null) || (own.speed ?? null) !== (saved.speed ?? null))))) return;
      this.choices.set(turn.chatId, kind === "mode" ? { modeId: null } : kind === "model" ? { modelId: null } : { modelId: choice.modelId, ...choice.settings });
      this.publish(turn, { kind: "choice", turnId: turn.turnId });
    } catch {
      // Checked again, and replaced again, next turn.
    }
  }

  /**
   * Puts an open session in the chat's mode and model before its prompt.
   * False when it can't take them live, such as a model given back to the
   * provider's default: the session is then ended and opened again. A
   * session with its own model list returns to the model it started on; one
   * that offers no model option is given none. The host moves such a session
   * only once its start reads back as kept, so one without a kept start was
   * never moved and keeps its model. A start it can't read refuses the turn.
   */
  private async applyChoice(gateway: HostSessionGateway, turn: Turn, session: OpenSession, choice: Choice): Promise<boolean> {
    try {
      session.back = undefined;
      const { mode } = choice, native = this.runsIn(turn.provider, session, mode), now = hostMode(turn.provider, session.modeId ?? null);
      // Before the provider hears of it: it reports the mode it goes into, which has to be the one that was chosen.
      session.modeId = mode.id;
      turn.free = !!mode.free;
      turn.wasFree ||= turn.free;
      turn.answersItself = this.answersFor(session, mode);
      if (!now || this.runsIn(turn.provider, session, now) !== native) {
        await gateway.setMode(turn.provider, session.sessionId, native);
        if (!this.allowed(turn)) return false;
      }
      if (session.models === null) return true;
      const store = this.choices?.sessionDefault;
      const kept = session.models && session.resumeId && store ? store.get(turn.chatId, session.resumeId) : null;
      const modelId = session.models ? choice.modelId ?? kept ?? session.modelId : choice.modelId;
      if (session.models && modelId !== null && !session.models.includes(modelId)) return false;
      if (session.modelId !== modelId) {
        if (modelId === null) return false;
        if (session.models && kept === null &&
            (!session.resumeId || !session.modelId || !this.keepSessionDefault(turn.chatId, session.resumeId, session.modelId))) return false;
        await gateway.setModel(turn.provider, session.sessionId, modelId);
        if (!this.allowed(turn)) return false;
        session.modelId = modelId;
      }
      const { settings } = choice, { model } = PROVIDER_SESSIONS[turn.provider];
      if (!sameSettings(session.settings, settings)) {
        await gateway.updateConfig(turn.provider, session.sessionId,
          { ZEROS_PERMISSION_MODE: native, ...(model !== "option" && modelId ? { [model.env]: modelId } : {}), ...settingsEnv(settings) });
        if (!this.allowed(turn)) return false;
        session.settings = settings;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The mode a session reports it runs in, as the chat shows it. Null: not
   * shown. One that nobody chose, such as one the provider moved to on its own
   * after a plan, is put back to the one that asks; a session that can't be
   * put back is ended, with its turn.
   */
  private keepMode(sessionId: string, reported: string): string | null {
    const session = [...this.sessions.values()].find(open => open.sessionId === sessionId);
    const route = this.routes.get(sessionId), provider = session?.provider ?? route?.provider;
    if (!provider) return reported;
    const turn = this.bySession.get(sessionId), known = hostMode(provider, session?.modeId ?? null);
    if (session?.back && turn && reported !== "plan") {
      const { back } = session;
      void this.goInto(turn, session, back, reported);
      return back.id;
    }
    // What the agent runs in stands for the chosen mode, also where the host answers for the person.
    if (known && this.runsIn(provider, session!, known) === reported) return known.id;
    const mode = hostMode(provider, reported);
    // From one mode that acts freely to another, as from Auto with a model that has none.
    if (mode && (!mode.open || session?.open) && (!mode.free || (known?.free && turn?.mayActFreely()))) {
      if (session) session.modeId = mode.id;
      return mode.id;
    }
    if (session) session.modeId = undefined;
    const ask = askMode(provider);
    const gateway = this.gateway;
    const giveUp = () => {
      this.bySession.get(sessionId)?.abort.abort();
      const open = [...this.sessions.entries()].find(([, entry]) => entry.sessionId === sessionId);
      if (open) this.sessions.delete(open[0]);
      if (gateway) void this.endSession(gateway, open?.[1] ?? { provider, sessionId });
    };
    if (!gateway) giveUp();
    else gateway.setMode(provider, sessionId, nativeMode(ask)).then(() => {
      if (session && session.modeId === undefined) session.modeId = ask.id;
    }, giveUp);
    return null;
  }

  /**
   * An approved plan is carried out in the mode the chat was in before it
   * planned, once the provider has left the plan. For somebody who may not use
   * that one now, it asks and says so.
   */
  private leavePlan(turn: Turn): void {
    const session = this.sessions.get(turn.chatId), ask = askMode(turn.provider);
    let before: HostMode | undefined;
    try {
      const chosen = this.choices?.get(turn.chatId).modeId ?? null;
      before = hostMode(turn.provider, chosen === "plan" ? this.choices?.beforePlan?.get(turn.chatId) ?? null : chosen);
      // Otherwise somebody has chosen another mode while the plan waited, or the agent began to plan by itself: the chat keeps its own.
      if (chosen === "plan") {
        this.choices?.set(turn.chatId, { modeId: before && before.id !== ask.id ? before.id : null });
        this.keepBeforePlan(turn.chatId, null);
        this.publish(turn, { kind: "choice", turnId: turn.turnId });
      }
    } catch {
      // Its next turn finds Plan saved, and plans again.
    }
    const may = !before?.free || turn.mayActFreely();
    if (!may && this.sayAsks(turn)) this.publish(turn, { kind: "text", turnId: turn.turnId, text: HOST_MODE_ASKS_TEXT });
    if (session) session.back = (may ? before : undefined) ?? ask;
  }

  /** Keeps the binding a session reported for its chat, unless the session's turn tripped the wire. */
  private rebind(sessionId: string, binding: ProviderBinding, resumedFresh = false): void {
    const route = this.routes.get(sessionId);
    if (!route || binding.providerId !== route.provider || this.bySession.get(sessionId)?.tripped) return;
    if (route.provider === "codex" && (resumedFresh || route.pendingReplay)) {
      route.pendingReplay = binding;
      return;
    }
    this.bindings?.set(route.chatId, route.provider, binding);
    const open = this.sessions.get(route.chatId);
    if (open?.sessionId === sessionId && open.models !== undefined) open.resumeId = binding.resumeId;
  }

  /** Ends the least recently used sessions with no running turn, and so no open prompt, until at most `keep` remain. */
  private endIdleBeyond(gateway: HostSessionGateway, keep: number): void {
    for (const [chatId, session] of this.sessions) {
      if (this.sessions.size <= keep) return;
      if (this.turns.has(chatId) || session.commands.compacting) continue;
      this.sessions.delete(chatId);
      void this.retireIdle(gateway, chatId, session).catch(() => undefined);
    }
  }

  /**
   * Settles once the turn is cancelled and its provider has not stopped within
   * the grace period. The session is then ended, and the chat's next turn opens a new one.
   */
  private cancelled(gateway: HostSessionGateway, turn: Turn, sessionId: string): Promise<undefined> {
    return new Promise(resolve => {
      const onAbort = () => {
        if (turn.finished || turn.sessionId !== sessionId) return;
        void gateway.cancel(turn.provider, sessionId).catch(() => undefined);
        turn.grace = setTimeout(() => {
          const session = this.sessions.get(turn.chatId);
          if (session?.sessionId === sessionId) this.sessions.delete(turn.chatId);
          void this.endSession(gateway, session?.sessionId === sessionId ? session : { provider: turn.provider, sessionId });
          resolve(undefined);
        }, HOST_CANCEL_GRACE_MS);
      };
      if (turn.abort.signal.aborted) onAbort();
      else turn.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private publish(turn: Turn, event: HostAgentEvent): void {
    try {
      this.emit(event);
    } catch {
      // Delivery may already have recorded the event: stop the provider without retrying it.
      turn.abort.abort();
    }
  }

  /** The running turn this session's activity belongs to. Late activity of an earlier or cancelled turn belongs to none. */
  private activeTurn(sessionId: string, turnId?: string): Turn | undefined {
    const turn = this.bySession.get(sessionId);
    return turn && !turn.abort.signal.aborted && (!turnId || turnId === turn.turnId) ? turn : undefined;
  }

  private onUpdate(agentId: string, { sessionId, turnId, update }: SessionNotification): void {
    // A provider can emit binding and mode updates before load or create returns.
    if (update.sessionUpdate === "provider_binding_update" || update.sessionUpdate === "provider_binding_detached" ||
        update.sessionUpdate === "current_mode_update") {
      const route = this.routes.get(sessionId);
      const preparing = route && this.turns.get(route.chatId);
      if (preparing && !preparing.sessionId && !this.allowed(preparing)) return;
    }
    if (update.sessionUpdate === "provider_binding_update") {
      this.rebind(sessionId, update.providerBinding, update.resumedFresh);
      return;
    }
    if (update.sessionUpdate === "provider_binding_detached") {
      const route = this.routes.get(sessionId);
      if (route) this.bindings?.clear(route.chatId, route.provider, update.providerBinding);
      return;
    }
    // The mode a session runs in, whichever turn is running: one a person may not choose is undone.
    if (update.sessionUpdate === "current_mode_update") {
      const currentModeId = this.keepMode(sessionId, update.currentModeId);
      if (currentModeId === null) return;
      update = { ...update, currentModeId };
    }
    const turn = this.activeTurn(sessionId, turnId);
    if (turn) turn.silent = 0;
    if (update.sessionUpdate === "background_tasks_update") {
      const route = this.routes.get(sessionId);
      const session = route && this.sessions.get(route.chatId);
      if (session?.sessionId === sessionId && agentId === session.provider) session.commands.observe(update.tasks, turn?.turnId, turnId);
      return;
    }
    if (update.sessionUpdate === "available_commands_update" || update.sessionUpdate === "usage_update") return this.noteAgent(sessionId, update);
    if (!turn) {
      const route = this.routes.get(sessionId), session = route && this.sessions.get(route.chatId);
      if (session?.sessionId === sessionId) session.commands.reported(update);
      return;
    }
    if (update.sessionUpdate !== "error_notice" && update.sessionUpdate !== "current_mode_update") turn.heard = true;
    if (update.sessionUpdate === "model_fallback") {
      // Cursor reports the substitute only once it actually runs. Keep the chat's next choice in sync unless someone changed it meanwhile.
      const { fromModel, toModel } = update, session = this.sessions.get(turn.chatId);
      if (turn.provider !== "cursor" || agentId !== turn.provider || update.provider !== turn.provider || update.reason !== "unavailable" ||
          update.parentToolId || !fromModel || session?.sessionId !== sessionId || session.modelId !== fromModel || session.exact ||
          !RemoteAgentModelSchema.shape.id.safeParse(toModel).success || !this.allowed(turn)) return;
      const match = this.matches([fromModel, toModel]);
      if (match) return this.trip(turn, match);
      const text = modelFallbackText(update, catalogModelName(turn.provider, toModel), catalogModelName(turn.provider, fromModel) ?? fromModel);
      this.releaseHeld(turn);
      this.flushAll(turn);
      this.publish(turn, { kind: "text", turnId: turn.turnId, text });
      try {
        const saved = this.choices?.get(turn.chatId);
        if (this.choices && saved?.modelId === fromModel && sameSettings(saved, session.settings) && this.allowed(turn)) {
          this.choices.set(turn.chatId, { modelId: toModel });
          this.publish(turn, { kind: "choice", turnId: turn.turnId });
        }
      } catch { /* The transcript still says what ran. */ }
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
      if (update.content.type !== "text" || (update.sessionUpdate === "agent_thought_chunk" && update.redacted)) return;
      this.onText(turn, update.sessionUpdate, update.content.text, update.messageId ?? undefined, update.textMode,
        update.parentToolId ?? undefined);
      return;
    }
    if (update.sessionUpdate === "error_notice") {
      const { errorsEnd, notices } = PROVIDER_SESSIONS[turn.provider];
      const ends = errorsEnd && update.severity === "error", shown = notices?.[update.code ?? ""];
      if (!ends && !shown) return;
      const match = this.matches([update.message]);
      if (match) this.trip(turn, match);
      else if (ends) turn.notice ??= update.message;
      else if (shown === "refusal") turn.refusal = update.message;
      else {
        this.releaseHeld(turn);
        this.flushAll(turn);
        this.publish(turn, { kind: "text", turnId: turn.turnId, text: update.message });
      }
      return;
    }
    // A tool still running shows less of its output: its completion shows it all.
    let running = false;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const status = typeof update.status === "string" ? update.status : turn.statuses.get(update.toolCallId);
      if (status && (turn.statuses.has(update.toolCallId) || turn.statuses.size < TOOL_STATUSES_MAX)) turn.statuses.set(update.toolCallId, status);
      running = status === "pending" || status === "in_progress";
      if (status === "completed" || status === "failed") turn.steps.delete(update.toolCallId);
      else if (turn.steps.size < TOOL_STATUSES_MAX) turn.steps.add(update.toolCallId);
    }
    const projected = remoteToolUpdate(update, { checkout: turn.cwd, home: this.home }, { running, plans: turn.provider === "claude" || turn.provider === "cursor" });
    if (!projected) return;
    const match = this.matches([projected]);
    if (match) {
      this.trip(turn, match);
      return;
    }
    // Text the provider sent before this update goes out first.
    this.releaseHeld(turn);
    this.queueActivity(turn, projected as ActivityUpdate);
  }

  /** Kept for the chat's message box, for as long as this host runs. What matches a credential is left out. */
  private noteAgent(sessionId: string, update: AvailableCommandsUpdate | UsageUpdateNotification): void {
    const route = this.routes.get(sessionId);
    if (!route) return;
    const said = this.said.get(route.chatId) ?? { commands: null, context: null };
    if (update.sessionUpdate === "available_commands_update") {
      said.commands = agentCommands(update.availableCommands).filter(command => !this.matches([command]));
      const key = commandsKey(route.provider, route.nativeWorkspaceId);
      this.commandsOf.delete(key);
      this.commandsOf.set(key, said.commands);
    } else said.context = agentContext(said.context, update);
    this.said.delete(route.chatId);
    this.said.set(route.chatId, said);
    // After a compaction no turn begins or ends by which anybody would ask again.
    if (update.sessionUpdate === "usage_update" && !this.turns.has(route.chatId)) this.sessions.get(route.chatId)?.commands.filled();
    if (this.said.size > HOST_KNOWN_CHATS) this.said.delete(this.said.keys().next().value!);
    if (this.commandsOf.size > HOST_KNOWN_CHATS) this.commandsOf.delete(this.commandsOf.keys().next().value!);
  }

  /** What the chat's agent last said of itself, and what this device may do with it now. */
  agentState(chatId: string, provider: HostSessionProvider, controllerId: string, nativeWorkspaceId: string): RemoteChatAgent {
    const said = this.said.get(chatId), open = this.sessions.get(chatId), session = open?.provider === provider ? open : undefined;
    const turnId = session && this.gateway?.compactContext && !this.turns.has(chatId) ? session.commands.compactable(controllerId) : null;
    return { commands: said?.commands ?? this.commandsOf.get(commandsKey(provider, nativeWorkspaceId)) ?? null, context: said?.context ?? null,
      compact: turnId ? { turnId } : null, compacting: session?.commands.compacting === true, compaction: !this.turns.has(chatId) && session?.commands.compaction || null };
  }

  private onText(turn: Turn, kind: TextKind, chunk: string, messageId: string | undefined, mode: "replace" | undefined, parentToolId: string | undefined): void {
    let text = chunk;
    if (messageId?.startsWith(HOST_NOTICE_PREFIX)) messageId = createHash("sha256").update(messageId).digest("hex");
    if (messageId) {
      const key = `${kind}\0${messageId}`;
      // Published text cannot be taken back. Check a replacement's prefix
      // without retaining the reply. UTF-16 also preserves split surrogate pairs.
      const before = turn.messages.get(key);
      if (mode === "replace" && before) {
        if (text.length <= before.length) return;
        const prefix = createHash("sha256").update(text.slice(0, before.length), "utf16le");
        if (!prefix.digest().equals(before.hash.copy().digest())) return;
        // A substring could otherwise keep the entire replacement alive in the outbox.
        text = Buffer.from(text.slice(before.length), "utf16le").toString("utf16le");
      }
      if (text) turn.messages.set(key, { length: (before?.length ?? 0) + text.length,
        hash: (before?.hash ?? createHash("sha256")).update(text, "utf16le") });
    }
    if (!text) return;
    if (kind === "agent_message_chunk" && !parentToolId) turn.replied = true;
    const key = { kind, ...(messageId ? { messageId } : {}), ...(parentToolId ? { parentToolId } : {}) };
    if (!this.tripwire) this.buffer(turn, { ...key, text });
    else {
      this.tripwire.refresh();
      const scan = turn.scans[kind] ??= { stream: this.tripwire.stream(), key };
      // Held text belongs to the message before: it goes out under that message, and the scan carries on across it.
      if (scan.key.messageId !== key.messageId || scan.key.parentToolId !== key.parentToolId) {
        this.buffer(turn, { ...scan.key, text: scan.stream.release() });
        scan.key = key;
      }
      const result = scan.stream.push(text);
      if ("match" in result) {
        this.trip(turn, result.match);
        return;
      }
      this.buffer(turn, { ...key, text: result.release });
    }
  }

  /** One request at a time in a turn. It ends with the turn, or when the agent gives up its call. */
  private onPublish(sessionId: string, ask: PublishAsk, signal: AbortSignal): Promise<PublishOutcome> {
    const turn = this.activeTurn(sessionId);
    if (!turn || signal.aborted || [...this.publishes.values()].some(({ turnId }) => turnId === turn.turnId)) return Promise.resolve({ state: "cancelled" });
    const match = this.matches([ask.title, ask.body]);
    if (match) {
      this.trip(turn, match);
      return Promise.resolve({ state: "cancelled" });
    }
    this.releaseHeld(turn);
    this.flushAll(turn);
    const id = randomUUID(), over = AbortSignal.any([signal, turn.abort.signal]);
    return new Promise(resolve => {
      const give = () => this.endPublish(id, { state: "cancelled" });
      over.addEventListener("abort", give, { once: true });
      this.publishes.set(id, { turnId: turn.turnId, end: outcome => { over.removeEventListener("abort", give); resolve(outcome); } });
      this.publish(turn, { kind: "publish", turnId: turn.turnId, providerRequestId: id, ask });
    });
  }

  /** It ends with its turn too. What it says leaves this computer, as a reply does. */
  private async onHandingTool(sessionId: string, name: string, raw: unknown, signal: AbortSignal): Promise<CallToolResult> {
    const turn = this.activeTurn(sessionId);
    if (!turn || signal.aborted || !this.handing) return { isError: true, content: [{ type: "text", text: "This turn is over." }] };
    const match = this.matches([JSON.stringify(raw ?? {})]);
    if (match) {
      this.trip(turn, match);
      return { isError: true, content: [{ type: "text", text: "This turn is over." }] };
    }
    return this.handing.call(turn.turnId, name, raw, AbortSignal.any([signal, turn.abort.signal]));
  }

  /** False: nobody waits for it any more. */
  endPublish(id: string, outcome: PublishOutcome): boolean {
    const asked = this.publishes.get(id);
    this.publishes.delete(id);
    asked?.end(outcome);
    return !!asked;
  }

  publishWaits(id: string): boolean { return this.publishes.has(id); }

  private onPermission(permissionId: string, request: RequestPermissionRequest): void {
    // Already decided by the provider's own rules: nothing to ask.
    if (request.autoResolution) return;
    const turn = this.activeTurn(request.sessionId);
    if (turn && isHostTool(request)) {
      // The tool itself asks the person: with the words that will be on GitHub, or for another computer in their own app.
      const optionId = remoteDecisionOption(request.options, "allow");
      this.gateway?.answerPermission(permissionId, optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
      return;
    }
    if (!turn) {
      this.gateway?.answerPermission(permissionId, { outcome: { outcome: "cancelled" } });
      return;
    }
    turn.heard = true;
    const roots = { checkout: turn.cwd, home: this.home }, planExit = PROVIDER_SESSIONS[turn.provider].planExit?.(request) === true;
    const optionId = remoteDecisionOption(request.options, "allow");
    const allow = () => void this.gateway?.answerPermission(permissionId, { outcome: { outcome: "selected", optionId: optionId! } });
    if (optionId && turn.answersItself && !request.requiresExplicitApproval) return allow();
    // What the person approves is the action itself, not the model's account of it.
    const title = permissionText(request, roots, REMOTE_PROMPT_LIMITS.title, planExit);
    // Checked as the provider gave it, before escaping, and as shown.
    const match = this.matches([request.toolCall.title, request.toolCall.rawInput, request.contextItems, request.title, title]);
    if (match) {
      this.gateway?.answerPermission(permissionId, { outcome: { outcome: "cancelled" } });
      this.trip(turn, match);
      return;
    }
    if (optionId && !planExit && this.saidYes(turn, request, roots)) return allow();
    this.releaseHeld(turn);
    this.flushAll(turn);
    const offers = !planExit && this.keeps(turn) ? keepable(request, roots) : [];
    this.pending.set(permissionId, { turnId: turn.turnId, chatId: turn.chatId, kind: "permission", options: request.options, planExit, keepable: offers });
    this.publish(turn, {
      kind: "permission", turnId: turn.turnId, providerRequestId: permissionId, title, ...((request.requiresExplicitApproval || planExit) && { explicit: true as const }),
      ...(offers.length > 0 && { options: choicesFor(offers) }),
    });
  }

  /** Whether this turn's person needn't be asked: for what they said yes to before, or for a command that only shows files. */
  private saidYes(turn: Turn, request: RequestPermissionRequest, roots: { checkout: string; home: string }): boolean {
    if (!this.keeps(turn)) return false;
    try { return onlyReads(request) || covered(request, roots, turn.approvals!.rules()); } catch { return false; }
  }

  private onQuestion(questionId: string, request: QuestionRequest): void {
    // A question answered with the next prompt has nothing waiting for an answer here.
    if (!request.blocking) return;
    const turn = this.activeTurn(request.sessionId);
    if (!turn) {
      this.gateway?.answerQuestion(questionId, { outcome: { outcome: "dismissed" } }, request.nativeRequestId);
      return;
    }
    turn.heard = true;
    const shown = shownQuestion(request);
    const match = typeof shown === "string" ? null : this.matches([shown.prompt, ...questionTexts(request)]);
    if (match) {
      this.gateway?.answerQuestion(questionId, { outcome: { outcome: "dismissed" } }, request.nativeRequestId);
      this.trip(turn, match);
      return;
    }
    this.releaseHeld(turn);
    this.flushAll(turn);
    this.pending.set(questionId, { turnId: turn.turnId, kind: "question", request });
    this.publish(turn, {
      kind: "question", turnId: turn.turnId, providerRequestId: questionId, ...(typeof shown === "string" ? { prompt: "", unshown: shown } : shown),
      ...(request.expiresAt !== undefined ? { deadline: request.expiresAt } : {}),
    });
  }
}

/**
 * One marker plus two window round trips costs at least five records when
 * the tail doesn't cover the gap. Compare padded bytes too: a page can
 * round up to a larger record than all its entries would use separately.
 * The envelope estimates include the event cursor or the window row id.
 */
function cheaperFromHistory(turn: Turn): boolean {
  const tail = RELAY_ALLOWANCE.warmHistoryEntries;
  if (turn.waiting.updates < tail) return false;
  const packet = (size: number) => wireSize("bulk", Math.min(BODY.bulk, size));
  const request = packet(400);
  let live = 0, history = request, records = 1, page = 0, rows = 0;
  const finish = () => {
    if (!rows) return;
    history += request + packet(page + 256);
    records += 2;
    page = rows = 0;
  };
  for (let i = turn.outbox.length - 1; i >= 0; i--) {
    const entry = turn.outbox[i]!;
    const size = Math.ceil(entry.size / entry.updates);
    for (let n = 0; n < entry.updates; n++) {
      live += packet(size + 256);
      const row = Math.max(128, size - OUTGOING_OVERHEAD + 128);
      if (page + row + 256 > BODY.bulk) finish();
      page += row;
      rows++;
      if (records === 1 && rows === tail) finish();
    }
  }
  finish();
  return records < turn.waiting.updates && history < live;
}

/** An update's size as it waits and as it is sent: its JSON, plus `OUTGOING_OVERHEAD`. */
function activitySize(update: RemoteAgentUpdate): number {
  return OUTGOING_OVERHEAD + Buffer.byteLength(JSON.stringify(update));
}

/** Two states of one tool, or of the mode, as one update with the later fields; null when that wouldn't fit one update. */

function mergedActivity(earlier: ActivityUpdate, later: ActivityUpdate): ActivityUpdate | null {
  if (later.sessionUpdate === "current_mode_update" || earlier.sessionUpdate === "current_mode_update") return later;
  const announced = earlier.sessionUpdate === "tool_call" || later.sessionUpdate === "tool_call";
  const merged = RemoteAgentUpdateSchema.safeParse({ ...earlier, ...later, sessionUpdate: announced ? "tool_call" : "tool_call_update" });
  return merged.success ? merged.data as ActivityUpdate : null;
}
