import { visible } from "./permission-text";
import { someFiles, type PublishCommit, type PublishFacts } from "./publish-request";
import type { PublishAsk, PublishOffer, PublishOutcome } from "./publish-tool";
import { RemotePublishConsentSchema, RemotePullRequestSchema, remoteSomeFilesText, type RemotePublishConsent, type RemotePublishRequest } from "@zeros/protocol/remote-github";
import type { StoredChatHistory } from "./stored-history";
import { answersRemoteQuestions, RemoteQuestionAnswersSchema, type RemoteQuestion, type RemoteQuestionAnswers } from "@zeros/protocol/remote-questions";
import { UNSHOWN_QUESTIONS, type UnshownQuestion } from "./remote-questions";
import { RemoteChatAgentSchema, type RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";
import type { RemoteHistoryEvent, RemoteHistoryParams, RemoteHistoryChangesParams } from "@zeros/protocol/remote-history";
import { PREVIEW_READS, PREVIEW_SERVER_READS } from "@zeros/protocol/remote-previews";
import { REMOTE_SCRIPT_CHANGES, REMOTE_SCRIPT_FAILURES, REMOTE_SCRIPT_READS } from "@zeros/protocol/remote-scripts";
import { ScriptFailure, type HostScripts, type ScriptScope } from "./scripts";
import type { HostPreviews, PreviewChannel, PreviewLine, PreviewWord } from "./previews";
import type { HostGithubAccess, SignedFetch } from "./github-access";
import type { HostGithubCommands } from "./github-commands";
import type { HostGithubStanding } from "./github-standing";
import type { BaseAccess } from "./base-branch";
import type { PublishBinding } from "./publish-branch";
import { HOST_GITHUB_CHANGES, HOST_GITHUB_READS, type RemoteContinuedBranch } from "@zeros/protocol/remote-host-github";
import { writesCommit } from "./git-author";
import { hostGitActor, listedGitAuthor, sameGitActor, type HostGitActor } from "./git-actor";
import type { GitAuthor } from "./git-author";
import { REMOTE_AUTHORITY_REFUSALS, type RemoteAuthorityRefusal, type RemotePerson, type RemoteQueueEventSchema, type RemoteMessageEventSchema, type RemoteWorkspaceAccessSummarySchema } from "@zeros/protocol/remote-authority";
import { HostPromptQueue, sameSender, type HostPrompt, type HostPromptStore, type HostSender, type PromptChat, type RunningPrompt } from "./prompt-queue";
import type { HostAutomationChoices } from "./automation";
import type { HandoutApp, HostHandouts } from "./handouts";
import { HostElsewhere } from "./elsewhere";
import { HostWorkOver, type AskingChat } from "./work-over";
import { standingOnce } from "./handed-work";
import type { HostSentWork } from "./sent-work";
import { executeWorkspaceTool, workspaceToolReply } from "@zeros/protocol/workspace-tools";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { HANDED_WORK_READS, HANDOUT_READS, type HandoutFrame, type HandoutRead } from "../../../shared/agent-handout";
import { handoverDigest, handoverEnd, handoverLevel, handoverMode, sendingLevel, type AgentHandoverResult, type HandoverCutOff, type HandoverGoal, type HandoverStanding, type HostHandovers } from "./handovers";
import { TerminalLimitError, terminalChanges, terminalResults, terminalView, type TerminalQuery, type TerminalChange } from "../../../shared/remote-terminal-contract";
import type { HostModeChoice, HostPromptChoice, HostSessionProvider, HostSessionStart, HostSteerOutcome } from "./agent-sessions";
import { askedSettings, type HostModelAsk } from "./model-settings";
import type { RemoteRewindRequest, RemoteRewound, RemoteRewoundEventSchema, RemoteRewoundRange } from "@zeros/protocol/remote-rewinds";
import type { HostAgentCommand, HostAgentQuery, HostAgentRefusal, HostAgents } from "./host-agents";
import { decideLaunch, mayActFreely, type LaunchDecision, type LaunchFacts, type TerminalIsolation } from "./launch-decision";
import type { HostKeptApprovals, TurnApprovals } from "./kept-approvals";
import type { HostPersonModes } from "./person-modes";
import { hostMode, hostModes, publishesUnasked } from "./session-modes";
import type { HostTerminalScope } from "./terminals";
import type { HostArchives } from "./archives";
import type { HostAttachments } from "./attachments";
import { ArchiveFailure } from "./checkout-archive";
import { REMOTE_ARCHIVE_FAILURES, REMOTE_ARCHIVED_LIMIT, RemoteWorkspaceArchiveResultSchema, RemoteWorkspaceRestoreResultSchema, type RemoteArchivedWorkspace } from "@zeros/protocol/remote-archive";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  acceptRemoteOperation,
  authorizeRemote,
  authorizeRemoteAnswer,
  authorizeRemoteHost,
  lookupRemoteOperationStatus,
  remoteHostOperationPermission,
  remoteOperationCapability,
  RemoteDestinationSchema,
  RemoteOperationRequestSchema,
  RemotePrincipalSchema,
  RemoteWorkspaceBindingSchema,
  remoteGrantStanding,
  type RemoteCapability,
  type RemoteDenial,
  type RemoteEventScope,
  type RemoteGrant,
  type RemoteHostPermission,
  isRemoteHostPermission,
  type RemoteOperationLedger,
  type RemoteReceiptReader,
  type RemoteOperationOutcome,
  type RemoteOperationRequest,
  type RemotePendingAnswer,
  type RemotePrincipal,
  type RemoteResolvedTarget,
  type RemoteWorkspaceBinding,
  canonicalRemoteOperationInput,
} from "@zeros/protocol/remote-host";
import type { LocalWorkspaceStatus } from "@zeros/protocol/local-orchestration";
import { HOST_APPROVAL_CHANGES, HOST_APPROVAL_READS, type HostApproval } from "@zeros/protocol/remote-host-approvals";
import { HostSpacesSchema } from "@zeros/protocol/remote-host-spaces";
import { HostUpdateSchema, type HostUpdateBlockers } from "@zeros/protocol/remote-host-update";
import type { HostUpdate } from "./host-update";
import { HOST_AGENT_CHANGES, HOST_AGENT_READS, type HostAgentChange, type HostAgentRead } from "@zeros/protocol/remote-host-agents";
import { REPOSITORY_PREPARE_FAILURES, RepositoryPrepareResultSchema, type RepositoryPrepareResult } from "@zeros/protocol/remote-repositories";
import {
  REMOTE_AGENT_CAPABILITIES, REMOTE_HISTORY_CHAT_LIMIT, remoteHistoryResults,
  remoteRepositoriesWith, RemoteAgentSignInLinkResultSchema, RemoteAgentSignInStateSchema, RemoteAgentsListResultSchema,
  RemoteOptionAnswerSchema, type RemotePermissionOption, type RemoteAgentProvider, type RemoteAgentSignInState, type RemoteAgentsList, type RemoteAgentUpdate, type RemoteStopReason,
} from "@zeros/protocol/remote-agents";
import {
  checkoutReads, checkoutWrites, checkoutSwitches, checkoutReadResults, checkoutWriteResults, CHECKOUT_REFUSALS, CheckoutRefused, CheckoutUncertain, unsignedFetch,
  type CheckoutRead, type CheckoutWrite,
} from "../../../shared/remote-checkout-contract";
import { ATTACHMENT_CHANGES, ATTACHMENT_FAILURES, ATTACHMENT_READS, AttachmentRefused, type MessageFile } from "../../../shared/remote-attachment-contract";
import type { OperationCatalog } from "@zeros/protocol/remote-operation-catalog";
import { PERMISSION_RESPONSE_TIMEOUT_MS } from "../agents/adapters/shared/constants";
import { WorkspaceLimitReached } from "./host-directory";
import { agentChainId, agentHandoverPrompt, decideAgentHandover, type AgentHandover, type RemoteAutomation } from "@zeros/protocol/agent-handover";
import { HOST_AUTOMATION_CHANGES, HostAutomationSchema, type HostAutomation } from "@zeros/protocol/remote-host-automation";
import { hostAccess, type HostAccessDirectory } from "./workspace-access";
import { noSpaceLeft } from "./file-problem";
import { hasRoom, hostTurnLimits } from "./turn-limits";
import type { WorkspaceReservation } from "./bindings";
import {
  HOST_OPERATION_PARAMS, HOST_READ_PARAMS, sessionResponses, type SessionCommand, type HostLinkSignInProvider, type HostSignInProvider, REMOTE_PROMPT_LIMITS, boundRemoteText, type HostOperationName, type HostReadName, isHostSessionProvider,
  HOST_WIDE_READS, HostModelIdSchema,
} from "./operation-params";
import { hostOperationCatalog, type HostFeature } from "./operation-catalog";
import { RepositoryPrepareRefused, type PreparedRepository, type PrepareRepositoryRequest } from "./repository-preparation";
import type { MacActivityView } from "./mac-activity";
import type { HostRewinds } from "./rewinds";
import type { HostFixtureEdits, HostInterruption, HostTranscript, HostTranscriptEntryInput, HostTranscriptWindow } from "./transcript";

/**
 * The gate 1 host adapter: the only path from an authenticated controller to
 * the host engine. It implements a deliberately narrow slice of the protocol's
 * operation registry; the registry is the most a controller may ever ask for,
 * this table is what the host actually offers today. Native workspace ids come
 * only from the host's binding store, and nothing returned to a controller
 * carries a native id or a host path.
 */

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
/** Bounds of a `git.diff` read. */
export const HOST_DIFF_LIMITS = Object.freeze({ maxBytes: 256 * 1024, maxFiles: 200 });
/**
 * Bounds of a snapshot, whole response included: the encoded result never
 * exceeds `maxBytes`, each workspace lists at most `chatsPerWorkspace` of its
 * newest chats, and transcripts fill what room is left. Whatever is left out
 * is flagged and read with `workspace.list`, `chats.list` or `messages.window`.
 */
export const HOST_SNAPSHOT_LIMITS = Object.freeze({ maxBytes: 4 * 1024 * 1024, chatsPerWorkspace: 200, transcriptEntries: 50 });
/** How long a new workspace waits for GitHub. */
export const BASE_LIMIT_MS = 30_000;
/** The same for a branch that somebody picked, which nothing here can stand in for: what a Pull takes at most. The app stops waiting at 100 s. */
const PICKED_LIMIT_MS = 80_000;
/** Room kept for the transport's envelope (result id, boot id and cursor). */
const SNAPSHOT_ENVELOPE_BYTES = 4 * 1024;
/** How many times a snapshot is collected again when chat or workspace membership changed during collection. */
const SNAPSHOT_ATTEMPTS = 4;

export type { HostOperationName, HostReadName };

/** Every registered name this host serves. Anything else in the registry is refused as not available. */
export const HOST_IMPLEMENTED_OPERATIONS: readonly string[] = Object.freeze([
  ...Object.keys(HOST_OPERATION_PARAMS),
  ...Object.keys(HOST_READ_PARAMS),
].sort());

const isOperation = (name: string): name is HostOperationName => Object.hasOwn(HOST_OPERATION_PARAMS, name);
// Delivery signs the request afresh. Receipts identify the operation, including the project, without that proof.
function receiptParams(operation: string, params: unknown) {
  if ((operation === "git.push" || operation === "git.fetch") && params && typeof params === "object" && "intent" in params) {
    const { intent: _intent, ...input } = params;
    return input;
  }
  if (operation === "workspace.create" && params && typeof params === "object" && "github" in params) {
    const { github: _github, ...input } = params;
    return input;
  }
  return params;
}

type CreateParams = z.infer<(typeof HOST_OPERATION_PARAMS)["workspace.create"]>;
/** When this is done, or at `until`. */
const endsBy = (done: Promise<unknown>, until: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, until - Date.now());
  void done.finally(() => { clearTimeout(timer); resolve(); });
});

/** A branch of this GitHub project's that was just fetched: `remote` here has it. */
export type ContinuedHere = RemoteContinuedBranch & { project: string; remote: string };

const isRead = (name: string): name is HostReadName => Object.hasOwn(HOST_READ_PARAMS, name);

/** What the engine exposes to the adapter. Every id here is native and stays on the host. */
export interface HostEnginePort {
  /** Only the engine that owns a desktop profile supplies this. A grant never selects the placement. */
  readonly macOwner?: {
    accountId: string;
    current(repositoryId: string, binding?: RemoteWorkspaceBinding): boolean;
    busy(chatId: string): boolean;
    live?(turnId: string): boolean;
    observe(listener: (chatId: string, event: "stop" | "send" | "end") => void): () => void;
  };
  /** These came with a message to that chat, which may still wait. Where chats are deleted with all they have, their files go too. */
  filesCame?(native: string, chatId: string, ids: readonly string[]): void;
  openHistory?(notify: (event: RemoteHistoryEvent) => void): StoredChatHistory;
  /** From here on the agents and full terminals that start for the computer's own person have these `git` and `gh`. Absent: it starts none. */
  useGithub?(commands: HostGithubCommands | null): void;
  scriptCheckout?(native: string, repository: string, start: boolean): Promise<{ cwd: string; current(): boolean } | null>;
  /** Whom its workspace terminals may serve. Absent: it has none. */
  terminalIsolation?(forSpace: boolean): TerminalIsolation;
  /** Whether it keeps closed spaces: `ready`, or one fixed word for what is missing. */
  spaceState?(): Promise<string>;
  terminal?(native: string, repository: string, scope: HostTerminalScope, command: TerminalChange |
    { operation: "PTY_LIST"; params: TerminalQuery }, authorized: () => boolean): Promise<unknown>;
  /** `seen`: leaves out names that work in any other workspace gave the shared repository. */
  readCheckout?(native: string, repository: string, request: CheckoutRead, seen?: SeenWorkspaces, controllerId?: string, seesNewFiles?: () => boolean): Promise<unknown>;
  readonly publishingEnabled?: boolean;
  offerPublishing?(offered: (native: string) => PublishOffer): void;
  offerHanding?(handing: { offered(): boolean; call(turnId: string, name: string, raw: unknown, signal: AbortSignal): Promise<CallToolResult> }): void;
  /** Whether the agent's call still waits, and its end. False: nobody waits any more. */
  publishWaits?(id: string): boolean;
  endPublish?(id: string, outcome: PublishOutcome): boolean;
  /** The name on GitHub of the branch in this checkout. `project`: where a person's own computer publishes it, under its own name. */
  publishedBranch?(native: string, repository: string, workspaceId: string, project: string | null): Promise<string | null>;
  /** How far that branch and the checkout are apart, as Git here knows it. Null: nothing was pushed or fetched yet. */
  publishedTracking?(native: string, repository: string, workspaceId: string, project: string | null): Promise<{ ahead: number; behind: number } | null>;
  /** The branch of GitHub's that the one in this checkout goes on with. Null: it is its own. */
  continuedBranch?(native: string, repository: string): Promise<string | null>;
  publishFacts?(native: string, repository: string): Promise<PublishFacts | null>;
  commitEverything?(native: string, repository: string, message: string, seen: PublishFacts, authorize: () => boolean, actor?: HostGitActor, listed?: GitAuthor): Promise<PublishCommit | null>;
  /** False on a host without terminals, or without the providers' own logins. */
  readonly terminalsEnabled?: boolean;
  readonly fullTerminalsEnabled?: boolean;
  /** Whether a terminal can open with a command to run. */
  readonly terminalCommandsEnabled?: boolean;
  terminalConnection?(controllerId: string, connected: boolean): void;
  recheckTerminals?(): void;
  recheckAgents?(): void;
  readonly signInEnabled?: boolean;
  changeCheckout?(native: string, repository: string, request: CheckoutWrite, authorize: () => boolean,
    scope?: RemotePrincipal & { workspaceId: string; bindingGeneration: number; gitActor?: HostGitActor; gitAuthor?: GitAuthor; publishing?: PublishBinding; publishes?: string | null; continues?: string | null; enrolled?: boolean; seen?: SeenWorkspaces; seesNewFiles?: () => boolean }): Promise<unknown>;
  /** Fetches the branch that a workspace with this base would begin from, until `until`. */
  fetchBase?(repository: string, baseBranch: string | undefined, access: BaseAccess, authorized: () => boolean, until: number): Promise<void>;
  /** Fetches a branch that a new workspace goes on with. The remote here that has it then; null: GitHub has no such branch. */
  fetchContinued?(repository: string, continues: RemoteContinuedBranch, project: string, access: BaseAccess, authorized: () => boolean, until: number): Promise<string | null>;
  createFromBranch?(reservation: HostCreationReservation, input: { branch: string; expectedTarget: string }, authorize: () => boolean, seen?: () => SeenWorkspaces): Promise<{ nativeWorkspaceId: string }>;
  /** False: it isn't there any more, or the chat is in another workspace. `renameWorkspace` is absent where the workspaces are Local's own. */
  renameWorkspace?(native: string, title: string): boolean;
  setWorkspaceStatus?(native: string, status: LocalWorkspaceStatus): boolean;
  renameChat?(native: string, chatId: string, title: string): boolean;
  createChild?(native: string, input: { chatId: string; parentChatId: string; title?: string }, authorize: () => boolean): Promise<string | null>;
  /** A fresh native workspace id, chosen before anything exists so a reservation can name it. */
  allocateNativeWorkspaceId(prompt?: string): string;
  /** Creates exactly `nativeWorkspaceId` for one operation, or fails having created nothing it keeps. */
  createWorkspace(input: {
    operationId: string; workspaceId: string; nativeWorkspaceId: string; repositoryId: string;
    baseBranch?: string; prompt?: string; agentId?: string;
    /** On a machine several people share, what this person may see: a base names nothing else. */
    seen?: SeenWorkspaces;
    /** On a person's own computer, whose branches keep their names on GitHub. */
    uniqueBranch?: true;
    continues?: ContinuedHere;
  }): Promise<{ nativeWorkspaceId: string }>;
  /**
   * What a reservation's create left behind. `complete` only with evidence the
   * workspace is this reservation's own: the engine's create journal is closed,
   * the workspace row carries this reservation's operation and remote
   * workspace marker (written with the row), it came from the approved
   * repository's recorded checkout, and its checkout exists inside the host
   * profile with a verified Git identity. `absent` when no workspace has the
   * reserved id; `incomplete` while the journal is open; `unverified` when a
   * workspace has the id but the evidence doesn't match or can't be checked.
   */
  workspaceCreation(reservation: HostCreationReservation): Promise<HostCreationState>;
  /** The host administrator's approval is current and still names its recorded checkout. */
  repositoryApproved(repositoryId: string): boolean;
  /** As people know it: its folder's name. */
  repositoryName?(repositoryId: string): string | null;
  /** Whether the owner chose a usable folder for the repositories a controller brings. */
  preparationOffered?(): boolean;
  /** Finds a checkout the controller may use or clones one; a clone is kept only while `permission` allows its address. */
  prepareRepository?(request: PrepareRepositoryRequest): Promise<PreparedRepository>;
  cancelPreparation?(controllerId: string, operationId: string): boolean;
  /** Ends every clone, and starts no other: the host is stopping. */
  stopPreparations?(): void;
  /** Removes what clones an earlier run never finished left on disk. */
  recoverPreparations?(): void;
  getWorkspace(nativeWorkspaceId: string, repositoryId?: string): Promise<HostWorkspaceView | null>;
  /** The native workspace a chat belongs to, or null for an unknown or unbound chat. */
  chatWorkspace(chatId: string): Promise<string | null>;
  listChats(nativeWorkspaceId: string, order?: "updated" | "created"): Promise<HostChatView[]>;
  /** One atomic write: saves the chat only when it already lives in this workspace or never existed. `choice`: the mode and model of a new one. */
  upsertChatIfOwnedOrAbsent(nativeWorkspaceId: string, chat: { chatId: string; title?: string; agentId?: string; choice?: HostPromptChoice }): Promise<HostChatClaim>;
  /** Native provider sessions need the device's command grants even before the first prompt. */
  readonly requiresCommandAccess?: boolean;
  promptScopeAllowed?(scope: RemotePrincipal & { repositoryId: string }): boolean;
  /** Whether a message can be taken: its agent can start, or comes for it. `provider`: for a chat that isn't there yet. `now`: only one that can start. */
  agentAvailable?(chatId: string, provider?: string, now?: boolean): Promise<boolean>;
  /** Asked for a message that waits in the chat: its agent can't start now. Where only the program is missing, this has it brought. */
  agentLacking?(chatId: string): boolean;
  /** `changed`: called once somebody signed in, or a program or a rule changed. */
  watchAgents?(changed: () => void): void;
  /** The provider's own ID here for the model that an agent named. Null: it has none. The ID itself while it hasn't listed any. With an `effort`: only once that is known to be one of the model's. */
  modelThere?(provider: string, modelId: string, effort?: string): Promise<string | null>;
  chatProvider?(chatId: string): string | null;
  /** The mode the chat's open session is in now, whatever the chat has saved. */
  runningMode?(chatId: string): string | null;
  chatChoice?(chatId: string): HostPromptChoice;
  /** The chat's next turn starts a new session of its agent. False while one works. */
  forgetSession?(chatId: string): boolean;
  steerTurn?(chatId: string, turnId: string, prompt: string, authorize: () => boolean): Promise<HostSteerOutcome>;
  relaySlow?(slow: boolean, share?: import("./chat-slots").ChatShare): void;
  viewsChanged?(): void;
  /**
   * Starts the provider only when `authorize`, which must not run Git, still
   * holds after the chat's ownership lookup. False: refused, nothing started.
   */
  startTurn(input: { streamView?: HostSessionStart["streamView"]; /** What was said in the chat before this turn. */ said?: HostSessionStart["said"]; canReadWorkspace?: (workspaceId: string) => boolean; dispatch?: () => boolean; /** Whether one more turn may start here now. */ room?: () => boolean; gitActor?: HostGitActor | null; gitAuthor?: GitAuthor; sender?: HostSender; choice?: HostPromptChoice; /** It fails rather than run on another model than `choice` names. */ exactModel?: boolean; scope?: RemotePrincipal & { repositoryId: string }; nativeWorkspaceId: string; chatId: string; turnId: string; prompt: string; /** What the person sent, where `prompt` also says where its files lie. */ sent?: { text: string; files: readonly MessageFile[] }; authorize: () => boolean; mayRunCommand?: () => boolean; mayActFreely?: () => boolean; approvals?: TurnApprovals }): Promise<boolean>;
  stopTurns?(): Promise<void>;
  /** At the start: locks the workspaces' worktrees that aren't yet, so that Git keeps them. */
  keepCheckouts?(): Promise<void>;
  /** Ends the closed spaces, with everything in them. */
  stopSpaces?(): Promise<void>;
  /** Ends what agents of this workspace's chats keep open between turns. */
  endAgentsIn?(nativeWorkspaceId: string): Promise<void>;
  /** The devices whose terminals are open in this workspace. */
  terminalControllers?(nativeWorkspaceId: string): string[];
  busyForUpdate?(): boolean;
  updateBlockers?(): HostUpdateBlockers;
  /** Whether agents left something running that an update by itself waits for. */
  leftRunning?(): Promise<boolean>;
  /** The same now, without the days after which an update at night goes ahead. */
  leftSomething?(): Promise<boolean>;
  /**
   * Opens a terminal running the provider's own login, while `authorized`
   * holds. "busy" while another controller signs in to that provider;
   * "unsupported" for a version whose login the host doesn't know; null when
   * the provider can't be signed in to here now. Absent on a host that runs
   * none of the providers' own agents.
   */
  signIn?(native: string, repository: string, scope: HostTerminalScope, request: { provider: HostSignInProvider; cols: number; rows: number },
    authorized: () => boolean): Promise<{ terminalId: string } | "busy" | "unsupported" | null>;
  /** For a sign-in terminal this host issued, settles once it has ended; otherwise null. */
  signInEnded?(terminalId: string): Promise<void> | null;
  /**
   * Starts the provider's own login for a link and code, with no terminal,
   * while `authorized` holds. "busy" while another sign-in to that provider
   * runs; null when it can't be signed in to this way here now.
   */
  signInLink?(native: string, repository: string, scope: HostTerminalScope, provider: HostLinkSignInProvider,
    authorized: () => boolean): Promise<{ signInId: string; expiresAt: number } | "busy" | null>;
  /** A link sign-in as the controller that started it from this workspace sees it. */
  signInLinkState?(scope: HostTerminalScope, signInId: string): RemoteAgentSignInState;
  /** Ends a link sign-in that controller started and that still waits. */
  cancelSignInLink?(scope: HostTerminalScope, signInId: string): boolean;
  /**
   * Saves a chat's permission mode or model for its next turn. `invalid`:
   * one its provider doesn't offer on a host now; `not-available`: none is
   * chosen for that chat's agent here. Absent on a host that runs none of
   * the providers' own agents.
   */
  /** `turnId`: the running turn of this same person in that chat, which goes into the mode as well. */
  setChatMode?(nativeWorkspaceId: string, chatId: string, modeId: string, rights?: { authorize?: () => boolean; mayActFreely?: () => boolean; turnId?: string }): Promise<HostModeChoice>;
  setChatModel?(nativeWorkspaceId: string, chatId: string, modelId: string | null, ask?: HostModelAsk & { authorize?: () => boolean }): Promise<"saved" | "invalid" | "not-available">;
  /** The agents this host can run. Absent on a host that runs none: the read is then not available. */
  /** `free`: with the modes that act without asking. `last`: the mode that this person chose last for an agent. */
  listAgents?(params: z.infer<(typeof HOST_READ_PARAMS)["agents.list"]>, person?: { free: boolean; last(provider: HostSessionProvider): string | null }): Promise<RemoteAgentsList>;
  /** The same agents for a device that may manage them, on a host with sign-ins. */
  readonly hostAgents?: HostAgents;
  /** Null: not a chat of an agent whose sessions this host runs. */
  chatAgent?(chatId: string, controllerId: string, nativeWorkspaceId: string): RemoteChatAgent | null;
  sessionCommand?(native: string, controllerId: string, command: SessionCommand, authorize: () => boolean): Promise<unknown>;
  cancelTurn(input: { owner?: true; nativeWorkspaceId: string; chatId: string; turnId: string }): Promise<{ cancelled: boolean }>;
  /** `controllerId`: the device it came from. */
  answer(input: { providerRequestId: string; kind: "permission" | "question"; response: HostAnswerResponse; controllerId?: string }): Promise<boolean>;
  /**
   * Uncommitted changes against HEAD, with repository-relative paths only.
   * Null for an unknown workspace, or one whose checkout is not proven, before
   * Git runs and again before delivery, to be the managed checkout of
   * `repositoryId` (the binding's trusted repository).
   */
  diff(nativeWorkspaceId: string, repositoryId: string, limits: { maxBytes: number; maxFiles: number }, file?: string): Promise<HostDiffView | null>;
  /**
   * The turn's one controlled edit: a tracked file in the proven managed
   * checkout of `repositoryId`, with no link on its path, written only if
   * `verify` (which may run Git) and then `authorize` (which must not, and is
   * called immediately before the write, after every slower check) say yes.
   * `settle` records the outcome before the provider hears it. Always answers
   * the provider. `refused` means nothing was written; `uncertain` that the
   * write started and failed.
   */
  writeFixtureFile(input: {
    nativeWorkspaceId: string; repositoryId: string; providerRequestId: string;
    verify?: () => boolean; authorize: () => boolean; settle?: (outcome: "written" | "refused" | "uncertain") => void;
  }): Promise<"written" | "refused" | "uncertain">;
  /** Answers an edit request as refused without touching any checkout: the host is stopping. */
  declineFixtureEdit(providerRequestId: string): void;
  /**
   * Answers a permission the host never offered, because the turn's owner
   * lacks the capability it `needs`: denied, and the work it guards skipped
   * without being reported as agent text.
   */
  refuseForCapability(providerRequestId: string): void;
}

export interface HostDiffView {
  files: Array<{ path: string; additions: number | null; deletions: number | null }>;
  patch: string;
  /** More files or bytes changed than the read returns. */
  truncated: boolean;
}

export type HostCreationState = "complete" | "incomplete" | "absent" | "unverified";
export type HostCreationReservation = { operationId: string; workspaceId: string; nativeWorkspaceId: string; repositoryId: string; reservedAt: number };

/** `foreign`: another workspace's chat. `unbound`: a chat with no workspace. `tombstoned`: a deleted id. */
export type HostChatClaim =
  | { status: "saved"; chat: HostChatView }
  | { status: "foreign" | "unbound" | "tombstoned" };

export interface HostWorkspaceView {
  branch: string;
  /** The repository's name, on a computer whose repository ids say nothing. */
  repository?: string;
  title: string | null;
  status: string;
}

export interface HostChatView {
  chatId: string;
  title: string | null;
  agentId: string | null;
  updatedAt: number;
}

export type HostAnswerResponse = { decision: "allow" | "deny"; publish?: RemotePublishConsent }
  /** One of the request's own choices. */
  | { optionId: string }
  | { text: string } | { answers: RemoteQuestionAnswers }
  /** Never from an app: nobody could be shown the question. */
  | { unanswerable: true };

/** What the person was asked to publish, and the workspace as it was then. */
interface PendingPublish { request: RemotePublishRequest; facts: PublishFacts }

/** Agent activity the engine reports for a turn the adapter started. A
 * prompt's `deadline` is the provider's own, when it has one. A permission's
 * `needs` is the capability it asks for, stated by the provider and never
 * inferred from its title. */
export type HostAgentEvent =
  | { kind: "text"; turnId: string; text: string }
  | { kind: "permission"; turnId: string; providerRequestId: string; title: string; options?: RemotePermissionOption[]; needs?: "edit"; explicit?: true; deadline?: number; publish?: PendingPublish }
  /** The agent asks for a pull request, and its call waits. The host looks what would be in it, then asks the person. */
  | { kind: "publish"; turnId: string; providerRequestId: string; ask: PublishAsk }
  | { kind: "question"; turnId: string; providerRequestId: string; prompt: string; questions?: RemoteQuestion[]; unshown?: UnshownQuestion; deadline?: number }
  /** The provider asks for its one controlled edit; the adapter decides through writeFixtureFile. */
  | { kind: "edit"; turnId: string; providerRequestId: string; path: string }
  /** A provider session's activity, as a version 4 controller sees it. */
  | { kind: "update"; turnId: string; update: RemoteAgentUpdate; replayUnits?: number; delivery?: HostEventRouting["delivery"] }
  /** Its person lets it act without asking from here on, so what it asked before is allowed. */
  | { kind: "freed"; turnId: string }
  /** The host itself saved another mode, model or setting for the turn's chat. */
  | { kind: "choice"; turnId: string }
  /** What the chat's agent makes of "Compact now", or how full its context is after it. Between two turns: this was the last. */
  | { kind: "compaction"; turnId: string; chatId: string }
  | { kind: "done"; turnId: string; stopReason: RemoteStopReason };

/** What a controller may see of agent activity: remote ids only. */
export type RemoteHostEvent =
  | z.infer<typeof RemoteMessageEventSchema>
  | (z.infer<typeof RemoteQueueEventSchema> & { turnId?: never })
  | (z.infer<typeof RemoteRewoundEventSchema> & { turnId?: never })
  | { kind: "text"; workspaceId: string; chatId: string; turnId: string; text: string }
  | { kind: "permission"; workspaceId: string; chatId: string; turnId: string; requestId: string; resolverEpoch: number; expiresAt: number; title: string; options?: RemotePermissionOption[]; publish?: RemotePublishRequest }
  | { kind: "question"; workspaceId: string; chatId: string; turnId: string; requestId: string; resolverEpoch: number; expiresAt: number; prompt: string; questions?: RemoteQuestion[] }
  /** A provider session's activity. Recorded in full; a session that doesn't speak agent sessions sees its reply text or nothing. */
  | { kind: "update"; workspaceId: string; chatId: string; turnId: string; update: RemoteAgentUpdate }
  /** `failed` and `interrupted` reach a session that doesn't speak agent sessions as `cancelled`. */
  | { kind: "done"; workspaceId: string; chatId: string; turnId: string; stopReason: RemoteStopReason; interruption?: HostInterruption }
  /** The agent asked for something the turn's owner isn't granted, so the host never offered it. Visible like text. */
  | { kind: "refused"; workspaceId: string; chatId: string; turnId: string; capability: "edit"; reason: "capability-not-granted" };

/**
 * What routing needs beyond the scope to decide, at every delivery and replay,
 * whether an event still applies: the binding generation the turn ran under and
 * the grant epoch of the request that started it.
 */
export interface HostEventRouting {
  /** Failed starts had no live ending before interruption reasons. */
  interruptionOnly?: boolean;
  /** Host-only replay accounting. Never part of the transcript or the wire event. */
  replayUnits?: number;
  /** A slow batch is recorded in full. Its last entry tells a live viewer to read the batch. */
  delivery?: "history" | "deferred";
  workspaceId: string;
  bindingGeneration: number;
  turnGrantEpoch: number;
}

export type SeenWorkspaces = readonly Pick<RemoteWorkspaceBinding, "workspaceId" | "nativeWorkspaceId">[];

export type HostRefusal =
  | RemoteDenial | RemoteAuthorityRefusal | "full-terminal-required" | "not-available" | "invalid-params" | "outcome-unknown" | "failed" | "repository-unavailable";

export type HostResult =
  | { ok: true; result: unknown; replayed?: true }
  | { ok: false; reason: HostRefusal; started?: false; error?: { code: string; message: string } };

/**
 * Why a host operation failed, for the host's own log only: never sent to a
 * controller. Fixed fields: an error code, never the error's text, which can
 * hold paths, repository details or Git's own output.
 */
export interface HostDiagnostic {
  operationId: string;
  operation: "workspace.create";
  stage: "reserve" | "engine-create" | "bind";
  /** The failing error's code when it is one of DIAGNOSTIC_CATEGORIES, else UNEXPECTED. */
  category: string;
  /** What the controller was told: failed (nothing kept) or unknown (reconciled at the next start). */
  outcome: "failed" | "unknown";
}

/** The only error codes a diagnostic may name: a code is data the error's maker chose, so anything else is UNEXPECTED. */
const DIAGNOSTIC_CATEGORIES: ReadonlySet<string> = new Set([
  // The engine's Git errors a create can raise.
  "NOT_A_REPO", "VALIDATION_FAILED", "WORKSPACE_ALREADY_EXISTS", "GIT_COMMAND_FAILED", "WORKTREE_NOT_FOUND", "WORKTREE_MISSING",
  "BRANCH_IN_USE", "MERGE_IN_PROGRESS", "REBASE_IN_PROGRESS", "CONTAINMENT_TEARDOWN_FAILED",
  // The host's own refusals.
  "HOST_ENGINE_PORT", "HOST_REPOSITORY_REFUSED",
  // File system.
  "ENOENT", "EACCES", "EPERM", "EEXIST", "ENOTDIR", "EISDIR", "ENOTEMPTY", "EROFS", "ENOSPC", "EDQUOT", "EMFILE", "ENFILE",
  "ENAMETOOLONG", "ELOOP", "EIO", "EBUSY", "ETIMEDOUT",
  // SQLite (extended codes count as their primary code).
  "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_FULL", "SQLITE_IOERR", "SQLITE_CONSTRAINT", "SQLITE_CORRUPT", "SQLITE_READONLY", "SQLITE_CANTOPEN",
]);

export function hostDiagnosticCategory(error: unknown): string {
  const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  if (typeof code !== "string") return "UNEXPECTED";
  const primary = /^SQLITE_[A-Z]+/.exec(code)?.[0] ?? code;
  return DIAGNOSTIC_CATEGORIES.has(primary) ? primary : "UNEXPECTED";
}

export interface HostAdapterDeps {
  hostId: string;
  profileId: string;
  /** `redactDigests`: the host's own ledger (`HostReceiptLedger`) can redact a sign-in terminal's write receipts. */
  ledger: RemoteOperationLedger & RemoteReceiptReader & { redactDigests?(operationIds: readonly string[]): boolean };
  access?: HostAccessDirectory;
  scripts?: HostScripts;
  previews?: HostPreviews;
  github?: HostGithubAccess;
  /** For `git` and `gh` on a person's own computer. */
  standing?: HostGithubStanding;
  promptStore?: HostPromptStore;
  handovers?: HostHandovers;
  /** What agents here ask of their person's open apps, to hand work to another computer. */
  handouts?: HostHandouts;
  /** Where that work went. */
  sentWork?: HostSentWork;
  /** What each person lets agents from elsewhere start here. */
  automation?: HostAutomationChoices;
  personModes?: HostPersonModes;
  /** What people allowed their agents for longer than once. Absent: each request is answered for once. */
  keptApprovals?: HostKeptApprovals;
  /** Whether this host asks Zeros' server for work that agents hand to it. */
  fromServer?: boolean;
  /** Whether Zeros' server last took such a question: only then may people let work from Cloud in. True without it. */
  heardFromServer?: () => boolean;
  workspaceScope?: (controllerId: string) => import("./controllers").WorkspaceScope | undefined;
  /** Absent: no workspace of this host can be archived. */
  archives?: HostArchives;
  /** Absent: a message here brings no files. */
  attachments?: HostAttachments;
  bindings: {
    creator?(binding: RemoteWorkspaceBinding): string | undefined;
    get(workspaceId: string): RemoteWorkspaceBinding | undefined;
    list(hostId: string, profileId: string): RemoteWorkspaceBinding[];
    reserve(reservation: Omit<WorkspaceReservation, "reservedAt">): WorkspaceReservation;
    bindReservation(operationId: string): RemoteWorkspaceBinding;
    unboundReservations(hostId: string, profileId: string): WorkspaceReservation[];
    abandonReservation(operationId: string): boolean;
  };
  port: HostEnginePort;
  /** The current grant of one controller on this host profile. */
  grant: (controllerId: string) => RemoteGrant | undefined;
  noteMissing?: (controllerId: string, consent: "full-terminal" | "untracked-files") => void;
  /** Receives every event before any grant filtering; the transport filters with remoteEventVisible. */
  publish?: (scope: RemoteEventScope, event: RemoteHostEvent, routing: HostEventRouting) => void;
  streamView?: (scope: RemoteEventScope, workspaceId: string, chatId: string, count?: (copies: number) => void) => import("./agent-sessions").StreamView;
  /** Whether an open app of somebody who `may` answer shows several questions at once; null while none is open. */
  showsQuestions?: (may: (session: RemotePrincipal) => boolean) => boolean | null;
  /** Zeros' own updates, where an updater manages this installation. */
  update?: Pick<HostUpdate, "show" | "start" | "cancel" | "follow">;
  digest?: (canonical: string) => string;
  now?: () => number;
  newId?: () => string;
  recordPayer?(turnId: string, provider: string): void;
  /** A paired Mac serves Local rows instead of a second transcript. */
  macInterruptions?: {
    record(turnId: string, reason: HostInterruption): void;
    read(operationId: string): HostInterruption | undefined;
  };
  transcript?: Pick<HostTranscript, "append" | "previews" | "search" | "window" | "openTurn" | "closeTurn" | "noteUnrecorded"> & Partial<Pick<HostTranscript, "ended" | "said">>;
  /** Where chats went on from an earlier point. Without it nobody goes back. */
  rewinds?: Pick<HostRewinds, "reach" | "take" | "undo" | "undoable" | "ranges" | "messageAt">;
  /** Receipt-backed fixture edit records (host.db). Without them no edit is ever written. */
  fixtureEdits?: Pick<HostFixtureEdits, "claim" | "settle">;
  /** The host's own log; see HostDiagnostic. */
  diagnostic?: (entry: HostDiagnostic) => void;
  /** Whether nothing more can be written on this host now. */
  diskFull?: () => boolean;
  /** Tests only: smaller snapshot bounds. */
  snapshotLimits?: { maxBytes: number; chatsPerWorkspace: number; transcriptEntries: number };
}

/** Fixed, path-free error text for stored outcomes. */
const FAILURES = {
  ...REMOTE_AUTHORITY_REFUSALS,
  "chat-not-in-workspace": "That chat belongs to another workspace.",
  "chat-unavailable": "That chat id can't be used in this workspace.",
  "turn-not-owned": "That turn belongs to another controller or workspace.",
  "access-changed": "Access to this workspace changed before the host could run it.",
  "binding-failed": "The host created the workspace but could not record it.",
  "host-operation-failed": "The host could not complete this operation.",
  "sign-in-unavailable": "That agent can't be signed in to on this host now.",
  "sign-in-administrators-only": "Everyone here uses the same agent sign-ins, so only an administrator of this organization can change them.",
  "sign-in-busy": "Another sign-in to that agent is running on this host. Try again when it finishes.",
  "sign-in-unsupported": "The host can't sign in to this version of that agent. Update it on the host.",
  "capability-not-granted": "This device does not have the permissions needed to run this agent.",
  "agent-unavailable": "This chat’s agent is not available on this computer. Check its installation and permissions.",
  "agent-choice-invalid": "That agent doesn't offer this mode or model on the host now.",
  "agent-choice-unavailable": "This chat's agent has no mode or model to choose on the host now.",
  "no-space": "There is no space left on this computer.",
  ...REMOTE_SCRIPT_FAILURES,
  ...REMOTE_ARCHIVE_FAILURES,
  ...CHECKOUT_REFUSALS,
  ...ATTACHMENT_FAILURES,
  ...REPOSITORY_PREPARE_FAILURES,
} as const;
type FailureCode = keyof typeof FAILURES;

class HostFailure extends Error {
  constructor(readonly failure: FailureCode) {
    super(FAILURES[failure]);
  }
}

/** Access was revoked or the workspace remapped while the host awaited the engine. */
class AccessChanged extends HostFailure {
  constructor(readonly reason: HostRefusal) {
    super("access-changed");
  }
}

/** What nobody foresaw. A full disk can be behind any of it, and somebody can do something about that. */
const unnamed = (error: unknown, look?: () => boolean): "no-space" | "host-operation-failed" => noSpaceLeft(error, look) ? "no-space" : "host-operation-failed";

const failureOutcome = (error: unknown, look?: () => boolean): RemoteOperationOutcome => {
  if (error instanceof TerminalLimitError) return { error: { code: error.code, message: error.message } };
  const code: FailureCode = error instanceof HostFailure ? error.failure 
    : error instanceof ScriptFailure || error instanceof ArchiveFailure || error instanceof CheckoutRefused || error instanceof AttachmentRefused || error instanceof RepositoryPrepareRefused ? error.code : unnamed(error, look);
  return { error: { code, message: FAILURES[code] } };
};

const fixedError = (code: FailureCode) => ({ code, message: FAILURES[code] });
const hostFailed = (error?: unknown, look?: () => boolean): HostResult => ({ ok: false, reason: "failed", error: fixedError(unnamed(error, look)) });

type Allowed = { ok: true } | { ok: false; reason: HostRefusal };

type Turn = {
  local?: true;
  macStartedAt?: number;
  turnId: string;
  workspaceId: string;
  chatId: string;
  repositoryId: string;
  nativeWorkspaceId: string;
  bindingGeneration: number;
  sender: HostSender;
  queued?: RunningPrompt;
  interrupted?: boolean;
  missingOutput?: boolean;
  grantEpoch: number;
  /** The receipt of the operation that started the turn. */
  operationId: string;
  /** Edit was granted when the turn started; the write checks it again. */
  editAtStart: boolean;
  approvals?: TurnApprovals;
};

/** How long nothing may have run before an update that nobody pressed for. */
const UPDATE_QUIET_MS = 5 * 60_000;

/** `expiresAt` is fixed when the prompt is raised and nothing extends it, a reconnect included. */
type Pending = RemotePendingAnswer & {
  publish?: PendingPublish;
  /** It needs this person's own look, whatever mode the chat is in, as a finished plan does. */
  explicit?: true;
  providerRequestId: string; chatId: string; expiresAt: number;
  /** Exactly what the owner was shown, for the pending snapshot. */
  event: Extract<RemoteHostEvent, { kind: "permission" | "question" }>;
};

/** How long an app waits for a stop is 20 seconds. */
const STOP_TRIES = 10, STOP_AGAIN_MS = 1_000;

/** Why a question about work from an agent elsewhere ends before its person answers. */
export type HandoversEnd = "disabled" | "administrator" | "no-access";

/** What a chat says of a request nobody answered before it ran out. */
const UNANSWERED = "Nobody answered in time, so the agent stopped";
/** Not "failed": an app shows such a row only as "Error", without its words. */
const unansweredRow = (requestId: string, title: string): RemoteAgentUpdate =>
  ({ sessionUpdate: "tool_call", toolCallId: `unanswered-${requestId}`, title, kind: "other", status: "completed" });

const ReadEnvelopeSchema = z.object({
  principal: RemotePrincipalSchema,
  operation: z.string().min(1).max(128),
  destination: RemoteDestinationSchema.optional(),
  params: z.unknown().optional(),
}).strict();

const AnswerEnvelopeSchema = z.object({
  principal: RemotePrincipalSchema,
  answer: z.object({
    destination: z.object({ hostId: uuid, workspaceId: uuid }).strict(),
    requestId: uuid,
    resolverEpoch: z.number().int().positive().safe(),
    turnId: uuid,
    kind: z.enum(["permission", "question"]),
  }).strict(),
  response: z.union([
    z.object({ decision: z.enum(["allow", "deny"]), publish: RemotePublishConsentSchema.optional() }).strict(),
    RemoteOptionAnswerSchema,
    z.object({ text: z.string().max(4096) }).strict(),
    z.object({ answers: RemoteQuestionAnswersSchema }).strict(),
  ]),
}).strict();

const samePrincipal = (a: RemotePrincipal, b: RemotePrincipal) =>
  a.hostId === b.hostId && a.profileId === b.profileId && a.controllerId === b.controllerId && a.grantEpoch === b.grantEpoch;

const refuse = (reason: HostRefusal): HostResult => ({ ok: false, reason });

const MAC_OPERATIONS = new Set<string>([
  "workspace.list", "workspace.get", "workspace.access", "chats.list", "chats.queue", "chats.history", "chats.historyChanges",
  "chats.upsert", "AGENT_PROMPT", "AGENT_CANCEL", "AGENT_UNQUEUE", "AGENT_RESUME_QUEUE",
  "chats.attach", "chats.detach", "chats.attachment", "chats.attachments",
  "chats.rename", "checkout.list", "checkout.read", "git.diff", "git.status", "git.hasChanges", "git.changeCounts", "git.changeLineCounts",
]);

/** They reach a workspace that is archived. To every other operation it is gone. */
const reachesArchived = (operation: string) => operation === "workspace.archive" || operation === "workspace.restore";

/** The engine may or may not have kept what it started; only the host administrator can tell. */
class OutcomeUnknown extends Error {}

type WorkspaceTarget = Extract<RemoteResolvedTarget, { kind: "workspace" }>;
type RewoundWindow = HostTranscriptWindow & { rewound?: RemoteRewound };
/** The most messages of a chat that a new session of its agent is given. */
const SAID_BEFORE = 60;
const isHandover = (operation: string) => operation === "agent.handover" || operation === "agent.handoverApart";
/** The workspace here that a document's work goes to, or null for one that this host makes for it. */
const handoverWorkspace = ({ to }: AgentHandover) => to.kind === "chat" ? to.chat.workspaceId : to.workspace.kind === "existing" ? to.workspace.workspaceId : null;
type HandoverParams = z.infer<(typeof HOST_OPERATION_PARAMS)["agent.handover"]>;
/** Only where the host knows whose work it is, and keeps what waits. */
const offersHandovers = ({ handovers, access, promptStore }: Pick<HostAdapterDeps, "handovers" | "access" | "promptStore">) => !!handovers && !!access && !!promptStore;

const workspaceTarget = (binding: RemoteWorkspaceBinding): WorkspaceTarget => ({
  kind: "workspace", repositoryId: binding.repositoryId,
  nativeWorkspaceId: binding.nativeWorkspaceId, bindingGeneration: binding.generation,
});

export class HostAdapter {
  private readonly prompts?: HostPromptQueue;
  private readonly slots = new Map<string, string>();
  private readonly waiting = new Map<string, Array<(start: boolean) => void>>();
  private queueClosed = false;
  private readonly turnLimits = hostTurnLimits();
  /** Tells a chat here that work its agent sent elsewhere is over. */
  private readonly workOver?: HostWorkOver;
  /** Messages of that, by their operation, and what is saved together with each. */
  private readonly tellingOver = new Map<string, () => void>();
  private detachOwner?: () => void;
  private readonly localPriority = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly turns = new Map<string, Turn>();
  private turnEndedAt = -Infinity;
  /** Chats whose agent was asked to compact, for what it says of it without a turn. */
  private readonly compacted = new Map<string, PromptChat>();
  private readonly pending = new Map<string, Pending>();
  private readonly starting = new Map<string, Array<() => void>>();
  /** Creates this run started and has not finished; reconciliation leaves them alone. */
  private readonly creating = new Set<string>();
  /** Controlled edits decided and not yet settled; stopping waits for them. */
  private readonly editing = new Set<Promise<void>>();
  /** Once stopping, a new edit request is declined without touching any checkout. */
  private stopping = false;
  /**
   * Transcript entries published live that the host could not record, by
   * chat, until the next entry that is recorded writes them down as a gap.
   * Reads report them, so a controller never takes a short transcript as whole.
   */
  private readonly unrecorded = new Map<string, number>();
  /**
   * Turns whose `done` entry could not be recorded, by chat: their durable
   * open-turn record stays until the gap that accounts for them is written.
   */
  private readonly endedUnrecorded = new Map<string, Set<string>>();
  /**
   * Moves on whenever a chat or workspace may have joined or left a
   * workspace's membership. A snapshot whose collection saw it move collects
   * again, so a chat created in a workspace it already read can't be missed.
   */
  private membershipRevision = 0;
  /** Write receipts of each provider sign-in terminal, until it ends and they are redacted. */
  private readonly signInWrites = new Map<string, Set<string>>();
  private readonly redactions = new Set<Promise<void>>();
  private readonly digest: (canonical: string) => string;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly deps: HostAdapterDeps) {
    deps.port.offerPublishing?.(native => {
      const repository = [...this.turns.values()].find(turn => turn.nativeWorkspaceId === native)?.repositoryId;
      return !!deps.access && !!deps.github && (repository !== undefined && this.standingFor(repository) ? "beside-git" : true);
    });
    if (deps.handouts && deps.sentWork && deps.handovers) {
      const { handouts, sentWork: sent, handovers } = deps, now = deps.now ?? Date.now;
      this.workOver = new HostWorkOver({ handouts, sent, handovers, now, newId: () => this.newId(), ready: chat => this.goesOnFor(chat),
        start: (chat, text, operationId, record) => this.goOn(chat, text, operationId, record), changed: ids => { for (const id of ids) this.messageChanged(id); } });
      const elsewhere = new HostElsewhere({ handouts, sent, over: this.workOver, now });
      deps.port.offerHanding?.({ offered: () => offersHandovers(deps), call: (turnId, name, raw, signal) => this.handOn(elsewhere, turnId, name, raw, signal) });
    }
    this.digest = deps.digest ?? (input => createHash("sha256").update(input).digest("hex"));
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    if (deps.promptStore) this.prompts = new HostPromptQueue(deps.promptStore, {
      newId: this.newId, now: this.now,
      pauseChanged: ({ workspaceId, chatId, target }, paused) => this.deps.publish?.({
        hostId: deps.hostId, profileId: deps.profileId, repositoryId: target.repositoryId, kind: "transcript",
      }, { kind: "queue", workspaceId, chatId, paused }, { workspaceId, bindingGeneration: target.bindingGeneration, turnGrantEpoch: 0 }),
      allowed: message => this.directoryPending(message.sender.controllerId) ? "waiting" : this.promptAllowed(message),
      denied: ({ sender: { operationId, accountId }, workspaceId, target: { repositoryId } }) => {
        if (this.lostAccess(accountId, { repositoryId, workspaceId })) this.cutOff(operationId, "no-access");
      },
      available: ({ chatId, sender }) => !this.localPriority.has(chatId) && !deps.port.macOwner?.busy(chatId) &&
        ![...this.turns.values()].some(turn => turn.chatId === chatId) && !deps.port.agentLacking?.(chatId) && (this.room(sender) || "others"),
      start: async (message, dispatch) => {
        await this.execute(message.sender.operationId, "AGENT_PROMPT", message, message.target,
          this.originalPrincipal(message), message.workspaceId, "run-agent", message, dispatch);
        return true;
      },
      publish: ({ message, state, turnId }) => this.publishMessage(message, state, turnId),
      interrupted: (message, interruption) => {
        const { workspaceId, chatId, turnId, target, sender } = message;
        const end = interruption === "cancelled" ? { kind: "done", stopReason: "cancelled" } as const
          : { kind: "done", stopReason: "interrupted", interruption } as const;
        this.recordTranscript({ workspaceId, chatId, turnId, bindingGeneration: target.bindingGeneration }, end);
        if (interruption === "unknown") this.deps.publish?.({
          hostId: deps.hostId, profileId: deps.profileId, repositoryId: target.repositoryId, kind: "transcript", turnOwnerId: sender.controllerId,
        }, { kind: "done", workspaceId, chatId, turnId, stopReason: "interrupted", interruption },
        { interruptionOnly: true, workspaceId, bindingGeneration: target.bindingGeneration, turnGrantEpoch: message.grantEpoch });
      },
    });
    deps.port.watchAgents?.(() => { queueMicrotask(() => this.prompts?.recheck()); });
  }

  get supportsAuthority(): boolean { return !!this.prompts; }

  /**
   * Whether one more turn may start for this person. The queue asks before it takes a message out, and the provider's
   * sessions right before `starting` begins: one count for both, or a message would be taken out again and again.
   */
  private room({ accountId, controllerId }: Omit<HostSender, "operationId">, starting?: string): boolean {
    const { handouts } = this.deps, asked = new Set([...this.pending.values()].map(({ turnId }) => turnId));
    const open = (this.prompts?.open() ?? [...this.turns.values()].filter(turn => !turn.local)).filter(({ turnId }) => turnId !== starting);
    return hasRoom(open.map(({ turnId, chatId, sender }) => ({ who: sender.accountId ?? sender.controllerId, waits: asked.has(turnId) || handouts?.asks(chatId) === true })),
      accountId ?? controllerId, this.turnLimits);
  }

  /** Finishes what the last run left half archived, before anybody is let in. */
  async recoverArchives(): Promise<void> { await this.deps.archives?.recover(); }

  recoverPrompts(afterRestart = true): void {
    const mac = this.deps.port.macOwner;
    if (mac && this.prompts && !this.detachOwner) this.detachOwner = mac.observe((chatId, event) => {
      if (this.queueClosed) return;
      if (event !== "end") {
        this.prompts?.ownerAction(chatId, event, { accountId: mac.accountId, controllerId: this.deps.hostId });
        return;
      }
      // The window owns attachments and automatic actions. Give it first
      // claim after either side finishes, even if it never answers.
      clearTimeout(this.localPriority.get(chatId));
      this.localPriority.set(chatId, setTimeout(() => {
        this.localPriority.delete(chatId);
        this.prompts?.recheck();
      }, 2000).unref());
    });
    this.prompts?.recover(afterRestart);
    this.workOver?.start();
  }

  private sender(session: RemotePrincipal, repositoryId: string, operationId: string): HostSender {
    const { controllerId } = session;
    const accountId = this.deps.access?.member(controllerId, repositoryId)?.accountId ?? null;
    if (this.deps.access && !accountId) throw new AccessChanged("unknown-workspace");
    return { controllerId, accountId, operationId };
  }

  private originalPrincipal(message: HostPrompt): RemotePrincipal {
    return { hostId: this.deps.hostId, profileId: this.deps.profileId,
      controllerId: message.sender.controllerId, grantEpoch: message.grantEpoch };
  }

  private accountCurrent(sender: Pick<HostSender, "controllerId" | "accountId">, repositoryId: string) {
    if (!this.deps.access) return sender.accountId === null;
    try {
      return sender.accountId !== null && this.deps.access.member(sender.controllerId, repositoryId)?.accountId === sender.accountId;
    } catch {
      return false;
    }
  }

  private directoryPending(controllerId: string) {
    const reason = this.deps.access?.refusal(controllerId);
    return reason === "remote-access-paused" || reason === "directory-required" || reason === "directory-expired" || reason === "device-not-listed";
  }

  private senderCanPrompt(session: RemotePrincipal, target: WorkspaceTarget, workspaceId: string): boolean {
    if (this.deps.port.promptScopeAllowed?.({ ...session, repositoryId: target.repositoryId }) === false) return false;
    return !this.deps.port.requiresCommandAccess || this.agentAllowed(session, target, workspaceId);
  }

  private promptAllowed(message: HostPrompt): boolean {
    const session = this.originalPrincipal(message);
    const { target, workspaceId } = message;
    if (!this.accountCurrent(message.sender, target.repositoryId)) return false;
    if (!this.senderCanPrompt(session, target, workspaceId)) return false;
    if (this.deps.port.requiresCommandAccess) return true;
    return this.finalCheck(session, "run-agent", target, workspaceId).ok &&
      this.finalCheck(session, "read", target, workspaceId).ok;
  }

  private publishMessage(message: HostPrompt, state: "queued" | "running" | "dropped", turnId: string | null) {
    const { workspaceId, chatId, sender, target } = message;
    this.deps.publish?.({
      hostId: this.deps.hostId, profileId: this.deps.profileId, repositoryId: target.repositoryId, kind: "transcript",
    }, { kind: "message", workspaceId, chatId, turnId, operationId: sender.operationId, sender: this.prompts!.named(sender), text: message.prompt, state },
    { workspaceId, bindingGeneration: target.bindingGeneration, turnGrantEpoch: message.grantEpoch });
    this.messageChanged(sender.operationId);
  }

  /**
   * A state-changing operation. `session` is the authenticated controller,
   * never read from the request. Unsupported operations and malformed params
   * are refused before a receipt is claimed, so they never reach the engine.
   * Access is checked again after every engine call: work the host already
   * started is kept, but its result is never delivered to a session whose
   * grant, binding or repository approval changed meanwhile.
   */
  async operate(session: RemotePrincipal, input: unknown, params: unknown, expectedBindingGeneration?: number, authority = true): Promise<HostResult> {
    const sent = input as { operation?: unknown; operationId?: unknown } | null, { chatId } = (params ?? {}) as { chatId?: unknown };
    const message = authority && sent?.operation === "AGENT_PROMPT" && typeof sent.operationId === "string" && typeof chatId === "string" ? sent.operationId : null;
    if (message !== null) this.prompts?.arrives(chatId as string, message, session.controllerId);
    try {
      const result = await this.operateOnce(session, input, params, expectedBindingGeneration, authority);
      if (!result.ok) {
        const code = result.error?.code ?? result.reason;
        if (code === "full-terminal-required") this.deps.noteMissing?.(session.controllerId, "full-terminal");
        if (code === "untracked-files-not-granted") this.deps.noteMissing?.(session.controllerId, "untracked-files");
      }
      if (!authority || !this.prompts || result.ok || result.reason === "outcome-unknown" || result.error) return result;
      const parsed = RemoteOperationRequestSchema.safeParse(input);
      if (!parsed.success || !samePrincipal(parsed.data.principal, session)) return result;
      // A replay after revocation can be refused before reaching its existing receipt.
      const receipt = await this.deps.ledger.get(parsed.data.operationId);
      return receipt?.controllerId === session.controllerId ? result : { ...result, started: false };
    } finally {
      if (message !== null) this.prompts?.arrived(message);
      this.recordSignInWrite(input, params);
    }
  }

  /**
   * A write to a provider sign-in terminal carries what a person typed there.
   * Once that terminal ends, the digests of its write receipts are redacted
   * from host.db and its log (`HostReceiptLedger.redactDigests`).
   */
  private recordSignInWrite(input: unknown, params: unknown): void {
    const request = RemoteOperationRequestSchema.safeParse(input);
    if (!request.success || !["PTY_WRITE", "hostAgents.write"].includes(request.data.operation) || !this.deps.ledger.redactDigests) return;
    const write = terminalChanges.PTY_WRITE.safeParse(params);
    const ended = write.success ? this.deps.port.signInEnded?.(write.data.terminalId) : null;
    if (!write.success || !ended) return;
    const { terminalId } = write.data;
    let writes = this.signInWrites.get(terminalId);
    if (!writes) {
      this.signInWrites.set(terminalId, writes = new Set());
      // Shutdown stops the sign-in first, then waits for this (`drainEdits`) before host.db closes.
      const redaction = ended.then(() => this.redactSignInWrites(terminalId));
      this.redactions.add(redaction);
      void redaction.finally(() => this.redactions.delete(redaction));
    }
    writes.add(request.data.operationId);
  }

  /** Another connection using host.db can hold up the redaction or the checkpoint for a moment: each is tried again. */
  private async redactSignInWrites(terminalId: string): Promise<void> {
    let pending = [...this.signInWrites.get(terminalId) ?? []];
    this.signInWrites.delete(terminalId);
    for (let attempt = 1; ; attempt++) {
      try {
        if (this.deps.ledger.redactDigests!(pending)) return;
        // Redacted; only the log's checkpoint is left.
        pending = [];
      } catch { /* tried again below */ }
      if (attempt === 5) return console.error("Host sign-in receipts could not be redacted");
      await new Promise(resolve => setTimeout(resolve, 200 * attempt));
    }
  }

  /** Why an enrolled host answers this device nothing now, whatever its grant says. */
  private refusedDevice(session: RemotePrincipal): HostRefusal | null {
    return this.deps.access?.refusal(session.controllerId) ?? null;
  }

  /** The grant stands and, on an enrolled host, its person does too. */
  private answers(session: RemotePrincipal): Allowed {
    const standing = remoteGrantStanding(this.deps.grant(session.controllerId), session, this.now());
    if (!standing.ok) return standing;
    const refused = this.refusedDevice(session);
    return refused ? { ok: false, reason: refused } : { ok: true };
  }

  /** Account policy can only narrow the existing paired grant. */
  private permits(session: RemotePrincipal, repository: string, capability: RemoteCapability, binding?: RemoteWorkspaceBinding): boolean {
    return this.access(session, repository, capability, binding).ok;
  }

  private access(session: RemotePrincipal, repository: string, capability: RemoteCapability, binding?: RemoteWorkspaceBinding): Allowed {
    const denied = { ok: false, reason: "capability-not-granted" } as const;
    try {
      let creator: string | undefined;
      if (binding) {
        const scope = this.deps.workspaceScope ? this.deps.workspaceScope(session.controllerId) : "repository";
        if (scope !== "created" && scope !== "repository") return denied;
        if (scope === "created") creator = this.deps.bindings.creator?.(binding);
        if (scope === "created" && creator !== session.controllerId) return denied;
      }
      const mac = this.deps.port.macOwner;
      if (mac) {
        const directory = this.deps.access;
        if (directory?.machine?.kind !== "personal" || directory.machine.id !== mac.accountId ||
            directory.member(session.controllerId, repository)?.accountId !== mac.accountId ||
            !mac.current(repository, binding) || (capability !== "read" && capability !== "run-agent")) return denied;
      }
      if (!this.deps.access) return { ok: true };
      if (capability === "run-agent") {
        const grant = this.deps.grant(session.controllerId);
        const required: RemoteCapability[] = mac ? ["read", "run-agent"] : ["read", "edit", "terminal", "run-agent"];
        for (const needed of required)
          if (!authorizeRemote(grant, session, repository, needed, this.now()).ok) return denied;
      }
      return hostAccess(this.deps.access, session, repository, capability, binding);
    } catch {
      return denied;
    }
  }

  /** Whose a listed workspace is, on an enrolled host only: every session there reads it. */
  private accessOf(session: RemotePrincipal, workspaceId: string): { access?: z.infer<typeof RemoteWorkspaceAccessSummarySchema> } {
    const binding = this.deps.access?.summary && this.trustedBinding(workspaceId);
    return binding ? { access: this.deps.access!.summary!(session.controllerId, binding) } : {};
  }

  /** On an organization machine, the repository's workspaces this person may see. Elsewhere its one owner sees every name in it. */
  private seenIn(session: RemotePrincipal, repositoryId: string): SeenWorkspaces | undefined {
    return this.deps.access?.machine?.kind !== "organization" ? undefined
      : this.deps.bindings.list(this.deps.hostId, this.deps.profileId).filter(row => row.repositoryId === repositoryId && this.visibleBinding(session, row.workspaceId));
  }

  /** Asked again at each step, since the workspace can change hands meanwhile. Undefined on a host nobody enrolled. */
  private seesNewFiles(session: RemotePrincipal, binding: RemoteWorkspaceBinding | undefined): (() => boolean) | undefined {
    const { access } = this.deps;
    return binding && access?.seesNewFiles && (() => access.seesNewFiles!(session.controllerId, binding));
  }

  /** What a device's saved copy of this workspace is kept under. Null once this session may not read it. */
  workspaceRevision(session: RemotePrincipal, workspaceId: string): string | null {
    const binding = this.visibleBinding(session, workspaceId);
    return binding && this.deps.access?.accessRevision && authorizeRemote(this.deps.grant(session.controllerId), session, binding.repositoryId, "read", this.now()).ok
      ? this.deps.access.accessRevision(session.controllerId, binding) : null;
  }

  private visibleBinding(session: RemotePrincipal, id: string, archived = false): RemoteWorkspaceBinding | undefined {
    const binding = this.trustedBinding(id, archived);
    return binding && this.permits(session, binding.repositoryId, "read", binding) ? binding : undefined;
  }

  relaySlow(slow: boolean, share?: import("./chat-slots").ChatShare): void {
    this.deps.port.relaySlow?.(slow, share);
    this.deps.previews?.share?.slow(slow, !!share);
    this.deps.previews?.pause();
  }

  relayed(bytes: number): void { this.deps.previews?.share?.everything(bytes); }

  viewsChanged(): void {
    this.deps.port.viewsChanged?.();
  }

  eventAllowed(session: RemotePrincipal, scope: RemoteEventScope, workspaceId: string): boolean {
    if (!this.deps.access && !this.deps.workspaceScope) return true;
    const binding = this.visibleBinding(session, workspaceId);
    if (!binding || binding.repositoryId !== scope.repositoryId) return false;
    if (scope.kind === "permission" || scope.kind === "question")
      return this.permits(session, scope.repositoryId, "run-agent", binding);
    return scope.kind !== "terminal" || this.permits(session, scope.repositoryId, "terminal", binding);
  }

  private loginTerminal(operation: string, params: unknown): boolean {
    if (!this.deps.access || !["PTY_LIST", "PTY_WRITE", "PTY_RESIZE", "PTY_KILL"].includes(operation)) return false;
    const id = (params as { terminalId?: unknown } | null)?.terminalId;
    return typeof id === "string" && !!this.deps.port.signInEnded?.(id);
  }

  private operationGrant(session: RemotePrincipal, request: RemoteOperationRequest, login: boolean): RemoteGrant | undefined {
    const grant = this.hostGrant(session);
    const { destination } = request;
    if (!this.deps.access || !grant || destination.kind === "host") return grant;
    const binding = destination.kind === "workspace" ? this.visibleBinding(session, destination.workspaceId, reachesArchived(request.operation)) : undefined;
    const repository = destination.kind === "repository" ? destination.repositoryId : binding?.repositoryId;
    if (login && !this.administersSignIns(session)) return undefined;
    const capability = login ? "run-agent" : remoteOperationCapability(request.operation);
    return repository && capability && this.permits(session, repository, capability, binding) ? grant : undefined;
  }

  /** Why an enrolled host's directory takes the grant away from this request. Null when it does not, or when the workspace is not theirs to see. */
  private deniedByDirectory(session: RemotePrincipal, { operation, destination }: RemoteOperationRequest): HostRefusal | null {
    if (!this.deps.access || destination.kind === "host") return null;
    const binding = destination.kind === "workspace" ? this.visibleBinding(session, destination.workspaceId, reachesArchived(operation)) : undefined;
    const repository = destination.kind === "repository" ? destination.repositoryId : binding?.repositoryId;
    const capability = remoteOperationCapability(operation);
    const access = repository && capability ? this.access(session, repository, capability, binding) : null;
    return access && !access.ok ? access.reason : null;
  }

  private async operateOnce(session: RemotePrincipal, input: unknown, params: unknown, expectedBindingGeneration?: number, authority = true): Promise<HostResult> {
    const parsed = RemoteOperationRequestSchema.safeParse(input);
    if (!parsed.success) return refuse("invalid-request");
    const request = parsed.data;
    if (!isOperation(request.operation))
      return refuse(remoteOperationCapability(request.operation) ? "not-available" : "unknown-operation");
    if (this.deps.port.macOwner && (!authority || !MAC_OPERATIONS.has(request.operation))) return refuse("not-available");
    const checked = HOST_OPERATION_PARAMS[request.operation].safeParse(params ?? {});
    if (!checked.success) return refuse("invalid-params");
    if (session.hostId !== this.deps.hostId || session.profileId !== this.deps.profileId) return refuse("wrong-host");
    const refused = this.refusedDevice(session);
    if (refused) return refuse(refused);

    if ((!this.prompts || !authority) && (request.operation === "AGENT_UNQUEUE" || request.operation === "AGENT_RESUME_QUEUE" ||
        request.operation === "AGENT_STEER" || (request.operation === "AGENT_PROMPT" &&
        ["modeId", "modelId", "effort", "speed", "attachments"].some(name => name in checked.data)))) return refuse("not-available");
    if (!this.deps.attachments && (Object.hasOwn(ATTACHMENT_CHANGES, request.operation) || "attachments" in checked.data)) return refuse("not-available");
    const transfer = request.operation === "git.fetch" || request.operation === "git.push";
    if (transfer && !this.deps.access && "intent" in checked.data) return refuse("invalid-params");
    if (!this.deps.access && (transfer || request.operation === "git.merge") &&
        !this.deps.port.publishingEnabled) return refuse("not-available");
    if ((request.operation === "workspace.createFromBranch" && !this.deps.port.createFromBranch) ||
        (request.operation === "chats.createChild" && !this.deps.port.createChild)) return refuse("not-available");
    if (Object.hasOwn(sessionResponses, request.operation) && !this.deps.port.sessionCommand) return refuse("not-available");
    if ((request.operation === "AGENT_SET_MODE" && !this.deps.port.setChatMode) ||
        (request.operation === "AGENT_SET_MODEL" && !this.deps.port.setChatModel)) return refuse("not-available");
    if (Object.hasOwn(REMOTE_SCRIPT_CHANGES, request.operation) && !this.deps.scripts) return refuse("not-available");
    const archived = reachesArchived(request.operation);
    if (archived && !this.deps.archives) return refuse("not-available");
    if (request.operation === "repository.prepare" && !this.offersPreparation()) return refuse("not-available");

    if (Object.hasOwn(HOST_GITHUB_CHANGES, request.operation) && !this.offersGithub()) return refuse("not-available");
    if (request.operation === "hostApprovals.remove" && !this.deps.keptApprovals) return refuse("not-available");
    if (request.operation === "hostAutomation.set" && (!offersHandovers(this.deps) || !this.deps.automation)) return refuse("not-available");
    if (isHandover(request.operation)) {
      if (!offersHandovers(this.deps) || !authority) return refuse("not-available");
      const { destination } = request, binding = destination.kind === "workspace" ? this.visibleBinding(session, destination.workspaceId) : undefined;
      const target = binding ? workspaceTarget(binding) : destination.kind === "repository" ? { kind: "repository" as const, repositoryId: destination.repositoryId } : undefined;
      // Someone who may not start work here hears that, as for any operation, and nothing of the document or of the number.
      if (target && this.finalCheck(session, "run-agent", target, binding?.workspaceId ?? null).ok) {
        const { handover: { handoverId, startedBy, to }, handover } = checked.data as HandoverParams, known = this.deps.handovers!.find(handoverId);
        const goal = to.kind === "chat" ? to.chat.workspaceId : to.workspace.kind === "existing" ? to.workspace.workspaceId : undefined;
        if (goal !== binding?.workspaceId || (known?.account_id === startedBy.accountId && known.digest !== handoverDigest(handover))) return refuse("invalid-params");
      }
    }
    if (expectedBindingGeneration !== undefined && request.operation !== "AGENT_PROMPT") return refuse("invalid-request");
    if (!this.deps.access && (this.deps.port.requiresCommandAccess || this.deps.port.promptScopeAllowed) &&
        (request.operation === "AGENT_PROMPT" || request.operation === "AGENT_STEER") &&
        request.destination.kind === "workspace" && request.destination.hostId === session.hostId && samePrincipal(request.principal, session)) {
      const binding = this.visibleBinding(session, request.destination.workspaceId);
      if (binding && this.finalCheck(session, "run-agent", workspaceTarget(binding), binding.workspaceId).ok &&
          !this.senderCanPrompt(session, workspaceTarget(binding), binding.workspaceId) && !await this.deps.ledger.get(request.operationId)) {
        // Earlier apps recognize definitive refusals only in a failed result with an error.
        return authority ? refuse("capability-not-granted") :
          { ok: false, reason: "failed", error: fixedError("capability-not-granted") };
      }
    }
    const login = this.loginTerminal(request.operation, checked.data);
    if ((request.operation === "workspace.startRun" || request.operation === "workspace.rerunSetup") && request.destination.kind === "workspace") {
      const binding = this.visibleBinding(session, request.destination.workspaceId);
      if (binding) {
        const decision = this.launchDecision(session, binding, REMOTE_SCRIPT_CHANGES[request.operation].launch);
        if (!decision.ok) return refuse(decision.reason);
      }
    }
    if (request.operation === "AGENT_SET_MODE" && request.destination.kind === "workspace") {
      const { chatId, modeId } = checked.data as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_SET_MODE"]>, { workspaceId } = request.destination;
      const binding = this.visibleBinding(session, workspaceId);
      if (binding && hostMode(this.deps.port.chatProvider?.(chatId) ?? null, modeId)?.free && !this.actsFreely(session, workspaceId)) {
        const run = this.launchDecision(session, binding, "run");
        return refuse(run.ok ? "capability-not-granted" : run.reason);
      }
    }
    const decision = await acceptRemoteOperation({
      ledger: this.deps.ledger,
      input,
      params: receiptParams(request.operation, params),
      authenticated: session,
      grant: () => this.operationGrant(session, request, login),
      binding: workspaceId => {
        const binding = this.visibleBinding(session, workspaceId, archived);
        return expectedBindingGeneration === undefined || binding?.generation === expectedBindingGeneration ? binding : undefined;
      },
      digest: this.digest,
      now: this.now,
    }).catch((error: unknown) => {
      if (noSpaceLeft(error, this.deps.diskFull)) return null;
      throw error;
    });
    // Nothing begins that can't be written down first.
    if (!decision) return { ok: false, reason: "failed", error: fixedError("no-space") };
    const workspaceId = request.destination.kind === "workspace" ? request.destination.workspaceId : null;
    switch (decision.action) {
      case "reject":
        return refuse(this.deniedByDirectory(session, request) ?? decision.reason);
      case "report-unknown":
        return refuse("outcome-unknown");
      case "replay": {
        if (login && !this.administersSignIns(session)) return refuse("capability-not-granted");
        // The stored state decides, never the shape of the stored outcome.
        // Verifying the repository can run Git for seconds, so the grant is
        // read again after it: a settled outcome is kept, never re-executed,
        // and never returned to a grant that expired meanwhile.
        const { receipt } = decision;
        const authority = login ? "run-agent" : remoteOperationCapability(request.operation) ?? remoteHostOperationPermission(request.operation);
        if (!authority) return refuse("unknown-operation");
        const current = this.standing(session, authority, receipt.target, workspaceId, archived);
        if (!current.ok) return refuse(current.reason);
        if (receipt.target.kind === "workspace" && this.deps.promptStore) {
          const saved = this.deps.promptStore.status(receipt.operationId);
          if (saved && !this.accountCurrent(saved.sender, receipt.target.repositoryId)) return refuse("identity-changed");
        }
        if (receipt.state !== "succeeded")
          return { ok: false, reason: "failed", error: receipt.outcome?.error ?? fixedError("host-operation-failed") };
        return { ok: true, result: receipt.outcome?.result ?? null, replayed: true };
      }
      case "execute":
        break;
    }

    const { target } = decision;
    const capability = login ? "run-agent" : decision.capability;
    const queued = !this.prompts && this.deps.access && request.operation === "AGENT_PROMPT" && !isRemoteHostPermission(capability);
    let outcome: RemoteOperationOutcome;
    let changed: HostRefusal | undefined;
    try {
      if (queued && !isRemoteHostPermission(capability)) {
        this.assertAccess(session, capability, target, workspaceId);
        const { chatId } = checked.data as { chatId: string };
        if (target.kind !== "workspace") throw new HostFailure("chat-not-in-workspace");
        await this.takeSlot(JSON.stringify([target.nativeWorkspaceId, chatId]), request.operationId);
        if (this.queueClosed) throw new HostFailure("host-operation-failed");
      }
      outcome = {
        result: await this.execute(request.operationId, request.operation, checked.data, target, session, workspaceId, capability, undefined, undefined, authority) as RemoteOperationOutcome["result"],
      };
    } catch (error) {
      if (queued) this.releaseSlot(request.operationId);
      if (error instanceof OutcomeUnknown || error instanceof CheckoutUncertain) {
        await this.settle(request.operationId, "unknown");
        return refuse("outcome-unknown");
      }
      if (error instanceof AccessChanged) changed = error.reason;
      outcome = failureOutcome(error, this.deps.diskFull);
    }
    await this.settle(request.operationId, outcome.error ? "failed" : "succeeded", outcome);
    if (changed) return refuse(changed);
    if (login && !this.administersSignIns(session)) return refuse("capability-not-granted");
    // Giving a workspace away can end the giver's own sight of it. They still hear that it worked.
    const after = request.operation === "workspace.reassign" && !outcome.error ? this.answers(session) : this.standing(session, capability, target, workspaceId, archived);
    if (!after.ok) return refuse(after.reason);
    return outcome.error ? { ok: false, reason: "failed", error: outcome.error } : { ok: true, result: outcome.result ?? null };
  }

  /** Without room for how it ended the answer still says so. Its receipt stays open, so the same id never runs again. */
  private async settle(operationId: string, state: "succeeded" | "failed" | "unknown", outcome?: RemoteOperationOutcome): Promise<void> {
    try { await this.deps.ledger.settle(operationId, state, this.now(), outcome); }
    catch (error) { if (!noSpaceLeft(error, this.deps.diskFull)) throw error; }
  }

  /**
   * What the host knows about an operation the controller already sent, by its
   * original request and params. It only reads the receipt: with none, the
   * answer is `unconfirmed` (acceptance cannot be confirmed; an earlier send may
   * still arrive) and nothing is started. The stored outcome
   * is returned only while the controller may still see it, under the same
   * checks a replay gets.
   */
  async status(session: RemotePrincipal, input: unknown, params: unknown, authority = true): Promise<HostResult> {
    const parsed = RemoteOperationRequestSchema.safeParse(input);
    if (!parsed.success) return refuse("invalid-request");
    const request = parsed.data;
    if (!isOperation(request.operation))
      return refuse(remoteOperationCapability(request.operation) ? "not-available" : "unknown-operation");
    if (!HOST_OPERATION_PARAMS[request.operation].safeParse(params ?? {}).success &&
        !(request.operation === "git.fetch" && this.deps.access && unsignedFetch.safeParse(params).success))
      return refuse("invalid-params");
    if (session.hostId !== this.deps.hostId || session.profileId !== this.deps.profileId) return refuse("wrong-host");
    const refused = this.refusedDevice(session);
    if (refused) return refuse(refused);

    const login = this.loginTerminal(request.operation, params);
    const found = await lookupRemoteOperationStatus({
      receipts: this.deps.ledger,
      input,
      params: receiptParams(request.operation, params),
      authenticated: session,
      grant: () => this.operationGrant(session, request, login),
      binding: workspaceId => this.visibleBinding(session, workspaceId, reachesArchived(request.operation)),
      digest: this.digest,
      now: this.now,
    });
    if (!found.ok) return refuse(this.deniedByDirectory(session, request) ?? found.reason);
    if (login && !this.administersSignIns(session)) return refuse("capability-not-granted");
    const workspaceId = request.destination.kind === "workspace" ? request.destination.workspaceId : null;
    // Repository verification can run Git; recheck reads the grant again after it.
    const current = this.standing(session, login ? "run-agent" : found.capability, found.target, workspaceId, reachesArchived(request.operation));
    if (!current.ok) return refuse(current.reason);
    const { status } = found;
    if (authority && status.state !== "unconfirmed" && found.target.kind === "workspace" &&
        (request.operation === "AGENT_PROMPT" || request.operation === "AGENT_STEER")) {
      const saved = this.deps.promptStore?.status(request.operationId);
      if (saved) {
        if (!this.accountCurrent(saved.sender, found.target.repositoryId)) return refuse("identity-changed");
        return { ok: true, result: { state: saved.state, turnId: saved.turnId } };
      }
    }
    if (status.state === "succeeded") return { ok: true, result: { state: "succeeded", result: status.outcome.result ?? null } };
    if (status.state === "failed")
      return { ok: true, result: { state: "failed", error: status.outcome.error ?? fixedError("host-operation-failed") } };
    // Kept so the controller retries under the same id, which is claimed at most once.
    if (status.state === "unconfirmed") return { ok: true, result: { state: "unconfirmed", operationId: status.operationId } };
    return { ok: true, result: { state: status.state } };
  }

  /** A read. Reads claim no receipt; each is authorized against the current grant and binding. */
  openHistory(notify: (event: RemoteHistoryEvent) => void, interruptions = false) {
    const history = this.deps.port.openHistory?.(notify);
    if (history && interruptions) history.interruption = this.deps.macInterruptions?.read;
    return history;
  }

  async read(session: RemotePrincipal, input: unknown, includeTranscriptBinding = false, history?: StoredChatHistory, rewinds = false, answer?: Promise<void>): Promise<HostResult> {
    const parsed = ReadEnvelopeSchema.safeParse(input);
    if (!parsed.success) return refuse("invalid-request");
    const { principal, operation, destination, params } = parsed.data;
    if (!samePrincipal(principal, session)) return refuse("identity-changed");
    if (!isRead(operation)) return refuse(remoteOperationCapability(operation) ? "not-available" : "unknown-operation");
    if (this.deps.port.macOwner && !MAC_OPERATIONS.has(operation)) return refuse("not-available");
    if (includeTranscriptBinding && operation !== "messages.window") return refuse("invalid-params");
    const checked = HOST_READ_PARAMS[operation].safeParse(params === undefined ? {} : params);
    if (!checked.success) return refuse("invalid-params");
    if (session.hostId !== this.deps.hostId || session.profileId !== this.deps.profileId) return refuse("wrong-host");
    const refused = this.refusedDevice(session);
    if (refused) return refuse(refused);
    try {
      return await this.readChecked(session, operation, destination, checked.data, includeTranscriptBinding, history, rewinds, answer);
    } catch (error) {
      return hostFailed(error, this.deps.diskFull);
    }
  }

  /** A permission or question answer: only the turn's owner, for the exact pending request and binding. */
  async answer(session: RemotePrincipal, input: unknown): Promise<HostResult> {
    const parsed = AnswerEnvelopeSchema.safeParse(input);
    if (!parsed.success) return refuse("invalid-request");
    const { principal, answer, response } = parsed.data;
    if (!samePrincipal(principal, session)) return refuse("identity-changed");
    const refused = this.refusedDevice(session);
    if (refused) return refuse(refused);
    const pending = this.pending.get(answer.requestId);
    if (!pending) return refuse("wrong-request");
    if (("decision" in response || "optionId" in response) !== (pending.kind === "permission")) return refuse("wrong-kind");
    const pendingForSession = () => this.deps.access ? { ...pending, turnOwnerId: session.controllerId, grantEpoch: session.grantEpoch } : pending;
    if (this.deps.access && !this.mayAnswer(session, pending)) return refuse("not-turn-owner");
    const decision = authorizeRemoteAnswer(
      this.deps.grant(session.controllerId), session, pendingForSession(), answer,
      this.visibleBinding(session, answer.destination.workspaceId), this.now(),
    );
    if (!decision.ok) return refuse(decision.reason);
    if (pending.expiresAt <= this.now()) {
      await this.expire(pending);
      return refuse("expired");
    }
    if (!this.deps.port.repositoryApproved(pending.repositoryId)) return refuse("repository-unavailable");
    // Verification can take seconds: the grant and the deadline are read again, last, before anything is forwarded.
    const last = authorizeRemoteAnswer(
      this.deps.grant(session.controllerId), session, pendingForSession(), answer,
      this.visibleBinding(session, answer.destination.workspaceId), this.now(),
    );
    if (!last.ok) return refuse(last.reason);
    if (pending.expiresAt <= this.now()) {
      await this.expire(pending);
      return refuse("expired");
    }
    if (this.deps.access && !this.promptOffered(session, pending, () => true)) return refuse("unknown-workspace");
    if (pending.publish) return this.answerPublish(session, pending, pending.publish, response as Extract<HostAnswerResponse, { decision: unknown }>);
    if ("publish" in response) return refuse("invalid-request");
    if ("optionId" in response) {
      const option = pending.event.kind === "permission" ? pending.event.options?.find(({ optionId }) => optionId === response.optionId) : undefined;
      if (!option) return refuse("invalid-request");
      if (option.kind.startsWith("allow_always") && !this.actsFreely(session, pending.workspaceId)) return refuse("full-terminal-required");
    }
    const questions = pending.event.kind === "question" ? pending.event.questions : undefined;
    if ("answers" in response ? !questions || !answersRemoteQuestions(questions, response.answers) : "text" in response && !!response.text.trim() && (questions?.length ?? 0) > 1)
      return refuse("invalid-request");
    this.pending.delete(answer.requestId);
    this.turnChanged(this.turns.get(pending.turnId));
    let delivered: boolean;
    try {
      delivered = await this.deps.port.answer({ providerRequestId: pending.providerRequestId, kind: pending.kind, response, controllerId: session.controllerId });
    } catch {
      // The request is gone, so the turn could never be answered again: end
      // it, so the chat can answer, cancel or start the next turn.
      await this.endTurnQuietly(pending.turnId, pending.chatId, pending.nativeWorkspaceId);
      if (!this.deps.access && !this.prompts) this.forgetTurn(pending.turnId);
      return hostFailed();
    }
    const target: RemoteResolvedTarget = {
      kind: "workspace", repositoryId: pending.repositoryId,
      nativeWorkspaceId: pending.nativeWorkspaceId, bindingGeneration: pending.bindingGeneration,
    };
    const after = this.recheck(session, "run-agent", target, pending.workspaceId);
    if (!after.ok) return refuse(after.reason);
    return delivered ? { ok: true, result: { answered: true } } : refuse("wrong-request");
  }

  private endPublish(id: string, reason: string, more: Pick<Extract<PublishOutcome, { state: "stopped" }>, "done" | "why"> = {}): void {
    this.deps.port.endPublish?.(id, { state: "stopped", reason, ...more });
  }

  /** The GitHub repository whose branches keep their own names from here: one of a person's own computer. */
  private publishes(repositoryId: string): string | null {
    return this.deps.access?.machine?.kind === "personal" ? this.deps.github?.project(repositoryId) ?? null : null;
  }

  /** The branch of GitHub's that this workspace goes on with, where branches keep their own names. */
  private async continued(native: string, repositoryId: string): Promise<string | null> {
    return this.publishes(repositoryId) ? await this.deps.port.continuedBranch?.(native, repositoryId) ?? null : null;
  }

  private mayPublish(session: RemotePrincipal, target: RemoteResolvedTarget, workspaceId: string): boolean {
    return (["commit-local", "push-publish", "read"] as const).every(capability => this.finalCheck(session, capability, target, workspaceId).ok);
  }

  /** New files leave with a pull request only for someone who may see them. */
  private maySend(session: RemotePrincipal, workspaceId: string, { added }: PublishFacts): boolean {
    return !added.length || !!this.seesNewFiles(session, this.visibleBinding(session, workspaceId))?.();
  }

  private turnOwner({ sender, grantEpoch }: Turn): RemotePrincipal {
    return { hostId: this.deps.hostId, profileId: this.deps.profileId, controllerId: sender.controllerId, grantEpoch };
  }

  /** A turn's agent hands work to its person's other computers, or follows it there. Only for that person, and only while the turn runs. */
  private async handOn(elsewhere: HostElsewhere, turnId: string, name: string, raw: unknown, signal: AbortSignal): Promise<CallToolResult> {
    const turn = this.turns.get(turnId), { port, handovers } = this.deps, accountId = turn?.sender.accountId;
    if (!turn || !accountId || !handovers) return { isError: true, content: [{ type: "text", text: "This turn is over." }] };
    const { chatId, workspaceId, repositoryId, nativeWorkspaceId, bindingGeneration, operationId } = turn, target = { kind: "workspace", repositoryId, nativeWorkspaceId, bindingGeneration } as const;
    const provider = port.chatProvider?.(chatId) ?? null;
    const mode = sendingLevel(provider, port.runningMode?.(chatId) ?? null);
    const result = await executeWorkspaceTool(elsewhere.backend({
      chatId, workspaceId, accountId, mode: mode ?? "plan",
      title: async () => (await port.listChats(nativeWorkspaceId)).find(chat => chat.chatId === chatId)?.title ?? null,
      operationId, handOns: () => handovers.handOns(chatId, operationId, accountId, this.now()),
      runs: () => this.turns.get(turnId) === turn && this.finalCheck(this.turnOwner(turn), "run-agent", target, workspaceId).ok,
    }), name === "ListWorkspaceTools" ? { operation: "catalog", input: raw ?? {} } : raw, signal);
    if (!mode && !result.ok && result.error.code === "MODE_FORBIDS") {
      const valid = isHostSessionProvider(provider) ? hostModes(provider, true).map(m => m.id) : [];
      result.error.message = valid.length ? `This chat's permission mode is unknown. Valid modes: ${valid.join(", ")}.` : "This agent has no known permission modes.";
    }
    return workspaceToolReply(result);
  }

  /** Shows the turn's person what would be on GitHub, in the words that would be there. */
  private async askToPublish(turn: Turn, { providerRequestId, ask }: Extract<HostAgentEvent, { kind: "publish" }>): Promise<void> {
    const { port, access, github } = this.deps, { workspaceId, repositoryId, nativeWorkspaceId, bindingGeneration } = turn;
    const stop = (reason: string) => this.endPublish(providerRequestId, reason);
    if (!access || !github || !port.publishFacts || !port.commitEverything || turn.local) return stop("not-available");
    const owner = this.turnOwner(turn);
    if (!this.mayPublish(owner, { kind: "workspace", repositoryId, nativeWorkspaceId, bindingGeneration }, workspaceId)) return stop("capability-not-granted");
    const project = github.project(repositoryId);
    if (!project) return stop("github-not-set");
    const facts = await port.publishFacts(nativeWorkspaceId, repositoryId);
    if (facts?.blocked) return stop(facts.blocked);
    if (facts && !this.maySend(owner, workspaceId, facts)) {
      this.deps.noteMissing?.(owner.controllerId, "untracked-files");
      return stop("untracked-files-not-granted");
    }
    const head = await port.publishedBranch?.(nativeWorkspaceId, repositoryId, workspaceId, this.publishes(repositoryId));
    if (facts && head === (ask.base ?? facts.base)) return stop("on-target");
    const pull = facts && RemotePullRequestSchema.safeParse({ head, base: ask.base ?? facts.base, title: ask.title, body: ask.body, draft: ask.draft });
    if (!facts || !pull?.success) return stop("host-operation-failed");
    if (this.turns.get(turn.turnId) !== turn || !port.publishWaits?.(providerRequestId)) return;
    const { base, title, body, draft } = pull.data, files = facts.files, request = { project, pullRequest: pull.data,
      files: { committed: files, added: someFiles(facts.added), leftOut: someFiles(facts.leftOut) } };
    // An app reads `publish`. The title is for one that doesn't know it.
    if (await this.opensUnasked(turn)) {
      const target: RemoteResolvedTarget = { kind: "workspace", repositoryId, nativeWorkspaceId, bindingGeneration };
      return this.startPublishing(owner, { ...owner, repositoryId, workspaceId, bindingGeneration }, target, request, facts, null, providerRequestId);
    }
    if (this.turns.get(turn.turnId) !== turn || !port.publishWaits(providerRequestId)) return;
    this.onAgentEvent({ kind: "permission", turnId: turn.turnId, providerRequestId, publish: { request, facts },
      title: [`Open ${draft ? "draft " : ""}pull request: ${title}`,
        `${files ? `Commit ${files} ${files === 1 ? "file" : "files"} and push` : "Push"} to ${project}`, `Into ${base}`, ...body.split(/\r?\n/).filter(line => line.trim())].map(visible).join("\n") });
  }

  /** Its access to GitHub, where a repository of a person's own computer has one. */
  private standingFor(repositoryId: string): HostGithubStanding | null {
    const { standing, github } = this.deps, project = this.offersGithub() && github?.project(repositoryId);
    return project && standing!.projects().includes(project) ? standing! : null;
  }

  /** Whether this turn's agent opens a pull request as it would with `git` and `gh`. Work that another place handed over always
   * asks, also in a chat that doesn't. */
  private async opensUnasked({ chatId, operationId, repositoryId }: Turn): Promise<boolean> {
    const { port, github, handovers } = this.deps;
    if (!publishesUnasked(port.chatProvider?.(chatId) ?? null, port.runningMode?.(chatId) ?? null) || handovers?.byOperation(operationId)) return false;
    return (await this.standingFor(repositoryId)?.access(github!.project(repositoryId)!))?.state === "token";
  }

  private startPublishing(...[session, scope, target, request, facts, consent, id]: Parameters<HostAdapter["publishNow"]>): void {
    const work = this.publishNow(session, scope, target, request, facts, consent, id).catch(() => { this.endPublish(id, "host-failed"); })
      .finally(() => this.editing.delete(work));
    this.editing.add(work);
  }

  private answerPublish(session: RemotePrincipal, pending: Pending, { request, facts }: PendingPublish, response: Extract<HostAnswerResponse, { decision: unknown }>): HostResult {
    const { github, port } = this.deps, id = pending.providerRequestId, { workspaceId, repositoryId, nativeWorkspaceId, bindingGeneration } = pending;
    const target: RemoteResolvedTarget = { kind: "workspace", repositoryId, nativeWorkspaceId, bindingGeneration };
    const scope = { ...session, repositoryId, workspaceId, bindingGeneration };
    const { publish: consent, decision } = response;
    if (decision === "allow") {
      if (!this.mayPublish(session, target, workspaceId)) return refuse("capability-not-granted");
      // Without what the device signed nothing would come of it, so the request stays for one that can.
      if (!consent || github?.project(repositoryId) !== request.project || !github.signed(scope, consent.push, "push", request.pullRequest) ||
          !github.signed(scope, consent.pullRequest, "pull-request", request.pullRequest)) return refuse("publish-refused");
    }
    this.pending.delete(pending.requestId);
    if (!port.publishWaits?.(id)) return refuse("wrong-request");
    if (decision === "deny") port.endPublish?.(id, { state: "declined" });
    else this.startPublishing(session, scope, target, request, facts, consent!, id);
    return { ok: true, result: { answered: true } };
  }

  /** Commit, push, open: each only while the person who pressed may still do it, and no further once one didn't work.
   * Without `consent` nobody pressed, so it also ends with the agent's call. */
  private async publishNow(session: RemotePrincipal, scope: PublishBinding["scope"], target: RemoteResolvedTarget, { project, pullRequest }: RemotePublishRequest,
    facts: PublishFacts, consent: RemotePublishConsent | null, id: string): Promise<void> {
    const { port, access, github, standing } = this.deps, { repositoryId, workspaceId } = scope, native = (target as { nativeWorkspaceId: string }).nativeWorkspaceId;
    const account = access!.member(session.controllerId, repositoryId)?.accountId;
    const allowed = () => (!!consent || !!port.publishWaits?.(id)) && !!account && account === access!.member(session.controllerId, repositoryId)?.accountId && this.mayPublish(session, target, workspaceId);
    const actor = hostGitActor(access, session.controllerId, repositoryId);
    if (actor === null) return this.endPublish(id, "git-identity-missing");
    const committed = await port.commitEverything!(native, repositoryId, pullRequest.title, facts,
      () => allowed() && this.maySend(session, workspaceId, facts) && (!actor || sameGitActor(actor, hostGitActor(access, session.controllerId, repositoryId))), actor, listedGitAuthor(access, session.controllerId, repositoryId)).catch(() => null);
    if (!committed) return this.endPublish(id, !allowed() ? "capability-not-granted" : this.maySend(session, workspaceId, facts) ? "host-operation-failed" : "untracked-files-not-granted");
    if (committed.state !== "committed") return this.endPublish(id, committed.state, "why" in committed ? { why: committed.why } : {});
    const here = facts.files ? { done: "committed" as const } : {};
    const continues = await this.continued(native, repositoryId);
    const push = (expectedRemote: string | null) => ({ operation: "git.push" as const, params: { project, branch: pullRequest.head, expectedHead: committed.head, expectedRemote, ...(consent && { intent: consent.push }) } });
    const transfer = async (github: Extract<PublishBinding["target"], { kind: "github" }>, current: () => boolean) => {
      const send = async (expectedRemote: string | null) => checkoutWriteResults["git.push"].safeParse(await port.changeCheckout?.(native, repositoryId, push(expectedRemote), current,
        { ...session, workspaceId, bindingGeneration: scope.bindingGeneration, enrolled: true, publishes: this.publishes(repositoryId), continues, publishing: { scope, target: github } })).data;
      const first = await send(null);
      // It was published before. The host itself proves that this branch contains the commit it names.
      return first?.state === "conflict" && first.sha ? send(first.sha) : first;
    };
    const sent = await (consent ? github!.transfer(scope, github!.signed(scope, consent.push, "push", pullRequest) ?? "", push(null), allowed, transfer, continues)
      : github!.pushStanding(repositoryId, standing!, allowed, transfer, continues)).catch((error: unknown) => {
      // The push began and its end never came back. Asked again, the host first looks at what GitHub has.
      if (error instanceof CheckoutUncertain) return null;
      throw error;
    });
    if (!sent) return this.endPublish(id, "push-unfinished");
    if ("refusal" in sent) return this.endPublish(id, sent.refusal === "host-operation-failed" ? "host-failed" : sent.refusal, here);
    if (sent.result?.state !== "published") return this.endPublish(id, sent.result?.state ?? "changed", here);
    const opened = await (consent ? github!.openPullRequest(scope, consent.pullRequest, pullRequest, allowed) : github!.openStanding(repositoryId, standing!, pullRequest, allowed));
    if (opened?.state !== "pull-request")
      return this.endPublish(id, !opened ? "pull-request-unavailable" : opened.reason === "not-allowed" ? "capability-not-granted" : opened.reason, { done: "pushed" });
    port.endPublish?.(id, { state: "opened", number: opened.number, url: opened.url, existing: opened.existing, ...(facts.leftOut.length && { leftOut: remoteSomeFilesText(someFiles(facts.leftOut)) }) });
  }

  /** Only the profile writer observes these turns. The wire carries their
   * activity, while chats.history remains the sole source of message content. */
  syncMacActivity(view: MacActivityView): void {
    const mac = this.deps.port.macOwner;
    if (!mac || this.queueClosed) return;
    const live = new Set(view.turns.map(item => item.turnId));
    for (const turn of this.turns.values()) {
      if (turn.local && !live.has(turn.turnId)) this.onAgentEvent({ kind: "done", turnId: turn.turnId, stopReason: "end_turn" });
    }
    for (const { turnId, workspaceId, chatId, fromMac, startedAt } of view.turns) {
      const binding = this.trustedBinding(workspaceId);
      if (!binding || !mac.current(binding.repositoryId, binding)) continue;
      if (fromMac && !this.turns.has(turnId)) {
        this.turns.set(turnId, {
          local: true, turnId, chatId, workspaceId, nativeWorkspaceId: binding.nativeWorkspaceId,
          repositoryId: binding.repositoryId, bindingGeneration: binding.generation,
          sender: { accountId: mac.accountId, controllerId: this.deps.hostId, operationId: turnId },
          grantEpoch: 0, operationId: turnId, editAtStart: false,
        });
      }
      const turn = this.turns.get(turnId);
      if (turn && turn.macStartedAt === undefined && turn.chatId === chatId && turn.workspaceId === workspaceId) {
        turn.macStartedAt = startedAt;
        this.onAgentEvent({ kind: "text", turnId, text: "" });
      }
    }
    const asks = new Map(view.asks.map(ask => [ask.providerRequestId, ask]));
    for (const [id, pending] of this.pending) {
      if (!asks.delete(pending.providerRequestId)) this.pending.delete(id);
    }
    for (const ask of asks.values()) if ((ask.deadline ?? Infinity) > this.now()) this.onAgentEvent(ask);
  }

  /**
   * The engine reports agent activity here; it is mapped to remote ids before
   * anyone sees it. A turn whose workspace was remapped since it started keeps
   * running on the host, but nothing it reports is published under the new mapping.
   */
  onAgentEvent(event: HostAgentEvent): void {
    if (event.kind === "compaction") {
      const at = this.compacted.get(event.chatId);
      if (!at) return;
      this.prompts?.announce(at);
      // What waits begins once it is over.
      return this.prompts?.recheck();
    }
    const turn = this.turns.get(event.turnId);
    if (!turn) return;
    let interruption: HostInterruption | undefined;
    if (event.kind === "done" && !turn.local && !this.prompts?.stopped(turn.turnId)) {
      if (turn.interrupted || this.directoryPending(turn.sender.controllerId))
        event = { ...event, stopReason: "interrupted" };
      else if (this.queueClosed && event.stopReason === "cancelled") {
        interruption = "restart";
        event = { ...event, stopReason: "interrupted" };
      }
    }
    // Whoever handed this work over must not take that for a stop, or for an ordinary end.
    if (event.kind === "done" && event.stopReason === "cancelled" && !turn.local) {
      this.turnCutOff(turn);
      // Its person lost the right to it, which nobody chose to stop. An agent that ends by itself after a "No" was stopped by a person.
      if (this.nobodyStopped(turn) && !this.turnAuthorized(turn)) event = { ...event, stopReason: "interrupted" };
    }
    // Completion can arrive during start. Drop any pending asks now, but
    // release the chat only after the buffered transcript has been flushed.
    if (event.kind === "done") this.forgetTurn(turn.turnId, !this.starting.has(turn.turnId));
    // What an agent still said and how it ended belongs in the chat, also when its workspace is on its way into the archive.
    if (!this.turnBindingCurrent(turn, event.kind === "text" || event.kind === "update" || event.kind === "done")) return;
    const base = { workspaceId: turn.workspaceId, chatId: turn.chatId, turnId: turn.turnId };
    const scope = (kind: RemoteEventScope["kind"]): RemoteEventScope => ({
      hostId: this.deps.hostId, profileId: this.deps.profileId, repositoryId: turn.repositoryId, kind, turnOwnerId: turn.sender.controllerId,
    });
    const routing: HostEventRouting = {
      ...(event.kind === "update" && event.delivery && { delivery: event.delivery }),
      ...(event.kind === "update" && event.replayUnits && { replayUnits: event.replayUnits }),
      workspaceId: turn.workspaceId, bindingGeneration: turn.bindingGeneration, turnGrantEpoch: turn.grantEpoch,
    };
    // Held while the turn's start is in flight: a failed start publishes nothing.
    // The host-owned transcript records each entry in the same synchronous
    // step that publishes it, so a snapshot and its cursor always agree.
    // Recorded and published in full; each session is shown the form its version takes (transport/remote-refusals.ts).
    const record = (eventScope: RemoteEventScope, payload: RemoteHostEvent) => {
      if (payload.kind === "text") this.recordTranscript(turn, { kind: "text", text: payload.text });
      else if (payload.kind === "update") this.recordTranscript(turn, { kind: "update", update: payload.update });
      else if (payload.kind === "done") {
        const reason = payload.interruption === "restart" && turn.missingOutput ? "recovered" : payload.interruption;
        const recorded = this.recordTranscript(turn, { kind: "done", stopReason: payload.stopReason, ...(reason && { interruption: reason }) });
        if (recorded !== payload.interruption) payload = { ...payload, interruption: recorded };
        this.turnChanged(turn);
      }
      else if (payload.kind === "refused")
        this.recordTranscript(turn, { kind: "refused", capability: payload.capability, reason: payload.reason });
      this.deps.publish?.(eventScope, payload, routing);
    };
    const publish = (eventScope: RemoteEventScope, payload: RemoteHostEvent) => {
      const held = this.starting.get(turn.turnId);
      if (held) held.push(() => record(eventScope, payload));
      else record(eventScope, payload);
    };
    switch (event.kind) {
      case "text":
        publish(scope("transcript"), { kind: "text", ...base, text: event.text });
        return;
      case "update":
        publish(scope("transcript"), { kind: "update", ...base, update: event.update });
        return;
      case "permission":
      case "question": {
        const requestId = this.newId();
        const expiresAt = this.promptExpiry(turn, event.deadline);
        const shown: Pending["event"] = event.kind === "permission"
          ? { kind: "permission", ...base, requestId, resolverEpoch: 1, expiresAt, title: boundRemoteText(event.title, REMOTE_PROMPT_LIMITS.title), ...(event.options && { options: event.options }), ...(event.publish && { publish: event.publish.request }) }
          : { kind: "question", ...base, requestId, resolverEpoch: 1, expiresAt, prompt: boundRemoteText(event.prompt, REMOTE_PROMPT_LIMITS.prompt), ...(event.questions && { questions: event.questions }) };
        const pending: Pending = {
          requestId, kind: event.kind, workspaceId: turn.workspaceId, repositoryId: turn.repositoryId,
          nativeWorkspaceId: turn.nativeWorkspaceId, bindingGeneration: turn.bindingGeneration,
          turnId: turn.turnId, turnOwnerId: turn.sender.controllerId, grantEpoch: turn.grantEpoch, resolverEpoch: 1,
          providerRequestId: event.providerRequestId, chatId: turn.chatId, expiresAt, event: shown,
          ...(event.kind === "permission" && event.publish && { publish: event.publish }), ...(event.kind === "permission" && event.explicit && { explicit: true as const }),
        };
        const offer = () => {
          // A turn that ended while its start was in flight leaves no prompt behind.
          if (this.turns.get(turn.turnId) !== turn) return;
          const standing = event.kind === "permission" && event.needs === "edit" ? this.editStanding(turn) : "granted";
          if (standing === "missing") {
            // Never offered: no prompt, nothing pending, no write. The refusal
            // is recorded first, because the provider may finish the turn
            // synchronously once it hears it.
            record(scope("transcript"), { kind: "refused", ...base, capability: "edit", reason: "capability-not-granted" });
            try {
              this.deps.port.refuseForCapability(event.providerRequestId);
            } catch {
              // The provider can't hear the refusal, so nothing could ever answer it: end the turn.
              this.abandonTurn(turn);
            }
            return;
          }
          // The owner's authority can't be established, so Edit can't be
          // either: never offered, and not a refusal. The turn ends as one
          // whose prompt expired does; a later successful check can't revive it.
          if (standing === "unestablished") {
            this.abandonTurn(turn);
            return;
          }
          const unshown = event.kind === "question" ? event.unshown ?? (!turn.local && (event.questions?.length ?? 0) > 1 &&
            this.deps.showsQuestions?.(app => this.mayAnswer(app, pending)) === false ? "older" as const : undefined) : undefined;
          if (unshown) {
            record(scope("transcript"), { kind: "update", ...base, update: unansweredRow(requestId, UNSHOWN_QUESTIONS[unshown]) });
            void this.deps.port.answer({ providerRequestId: event.providerRequestId, kind: "question", response: { unanswerable: true } }).catch(() => this.abandonTurn(turn));
            return;
          }
          this.pending.set(requestId, pending);
          // While it waits, another agent can use its place.
          if (this.prompts) queueMicrotask(() => this.prompts?.recheck());
          this.deps.publish?.(scope(event.kind), shown, routing);
          this.turnChanged(turn);
        };
        // Until the start succeeds the prompt does not exist for anyone: not in
        // pending snapshots, not answerable. A failed start discards it unseen.
        const held = this.starting.get(turn.turnId);
        if (held) held.push(offer);
        else offer();
        return;
      }
      case "publish": {
        const ask = () => {
          const work = this.askToPublish(turn, event).catch(() => { this.endPublish(event.providerRequestId, "host-operation-failed"); })
            .finally(() => this.editing.delete(work));
          this.editing.add(work);
        };
        const held = this.starting.get(turn.turnId);
        if (held) held.push(ask);
        else ask();
        return;
      }
      case "edit": {
        const decide = () => {
          if (this.stopping) {
            this.deps.port.declineFixtureEdit(event.providerRequestId);
            return;
          }
          const work = this.fixtureEdit(turn, event).catch(() => undefined).finally(() => this.editing.delete(work));
          this.editing.add(work);
        };
        const held = this.starting.get(turn.turnId);
        if (held) held.push(decide);
        else decide();
        return;
      }
      case "freed":
        void this.allowWaiting(turn.turnId);
        return;
      case "choice":
        this.prompts?.announce({ workspaceId: turn.workspaceId, chatId: turn.chatId, target: { kind: "workspace", repositoryId: turn.repositoryId, nativeWorkspaceId: turn.nativeWorkspaceId, bindingGeneration: turn.bindingGeneration } });
        return;
      case "done":
        publish(scope("transcript"), { kind: "done", ...base, stopReason: event.stopReason,
          ...(event.stopReason === "interrupted" && { interruption: interruption ?? "unknown" }) });
    }
  }

  /**
   * `missing` only when the owner's authority otherwise stands (grant, epoch,
   * binding and repository, for Run agent) and Edit alone is absent, now or at
   * the turn's start. Any other failure, a repository that can't be verified
   * included, is `unestablished`: not a refusal, and never a prompt.
   */
  private editStanding(turn: Turn): "granted" | "missing" | "unestablished" {
    const owner: RemotePrincipal = {
      hostId: this.deps.hostId, profileId: this.deps.profileId, controllerId: turn.sender.controllerId, grantEpoch: turn.grantEpoch,
    };
    const target: RemoteResolvedTarget = {
      kind: "workspace", repositoryId: turn.repositoryId, nativeWorkspaceId: turn.nativeWorkspaceId, bindingGeneration: turn.bindingGeneration,
    };
    if (!this.accountCurrent(turn.sender, turn.repositoryId) || !this.recheck(owner, "run-agent", target, turn.workspaceId).ok) return "unestablished";
    if (!turn.editAtStart) return "missing";
    // Repository approval was just verified; the grant and clock are read again last.
    const edit = this.finalCheck(owner, "edit", target, turn.workspaceId);
    if (edit.ok) return "granted";
    return edit.reason === "capability-not-granted" ? "missing" : "unestablished";
  }

  /**
   * The turn's one controlled edit. It needs Edit granted when the turn
   * started and again immediately before the write, under the turn's own
   * grant epoch and binding, and a claim on the receipt of the operation that
   * started the turn, so it happens at most once. The engine checks the path.
   */
  private async fixtureEdit(turn: Turn, event: Extract<HostAgentEvent, { kind: "edit" }>): Promise<void> {
    const owner: RemotePrincipal = {
      hostId: this.deps.hostId, profileId: this.deps.profileId, controllerId: turn.sender.controllerId, grantEpoch: turn.grantEpoch,
    };
    const target: RemoteResolvedTarget = {
      kind: "workspace", repositoryId: turn.repositoryId, nativeWorkspaceId: turn.nativeWorkspaceId, bindingGeneration: turn.bindingGeneration,
    };
    const current = () => turn.editAtStart && this.turns.get(turn.turnId) === turn && this.turnBindingCurrent(turn) && this.turnAuthorized(turn);
    const allowed = () => current() && this.recheck(owner, "edit", target, turn.workspaceId).ok;
    let claimed = false;
    try {
      claimed = allowed() && this.deps.fixtureEdits?.claim({
        operationId: turn.operationId, turnId: turn.turnId, workspaceId: turn.workspaceId, path: event.path,
      }) === true;
    } catch {
      claimed = false;
    }
    // The record settles inside the port, before the provider reports the
    // outcome: completion is never shown for an edit the host has not recorded.
    // A failure the port could not classify leaves the claim, which nothing
    // ever retries.
    await this.deps.port.writeFixtureFile({
      nativeWorkspaceId: turn.nativeWorkspaceId, repositoryId: turn.repositoryId, providerRequestId: event.providerRequestId,
      verify: () => claimed && allowed(),
      // Repository approval can run Git for seconds; this runs none.
      authorize: () => claimed && current() && this.finalCheck(owner, "edit", target, turn.workspaceId).ok,
      settle: outcome => {
        if (claimed) this.deps.fixtureEdits?.settle(turn.operationId, outcome);
      },
    });
  }

  /**
   * Stopping: no new controlled edit starts, and every one already decided
   * settles (written, refused or uncertain, and recorded) before this
   * returns. The host releases nothing the edits use until then.
   */
  async drainEdits(): Promise<void> {
    this.stopping = true;
    while (this.editing.size || this.redactions.size) await Promise.allSettled([...this.editing, ...this.redactions]);
    await this.deps.archives?.settled();
  }

  idleForUpdate(): boolean {
    return !this.stopping && !this.turns.size && !this.starting.size && !this.creating.size && !this.bases.size &&
      !this.deps.scripts?.busy && !this.deps.archives?.busy && !this.editing.size && !this.redactions.size && !this.deps.port.busyForUpdate?.();
  }

  async leftRunning(): Promise<boolean> { return await this.deps.port.leftRunning?.() ?? false; }

  /** A moment in the middle of a day for an update that nobody pressed for. Right after an answer the next message often comes. */
  async quietForUpdate(): Promise<boolean> {
    const quiet = () => this.idleForUpdate() && Math.abs(this.now() - this.turnEndedAt) >= UPDATE_QUIET_MS;
    return quiet() && !await this.deps.port.leftSomething?.() && quiet();
  }

  get outstandingEdits(): number {
    return this.editing.size;
  }

  /** A turn in this native workspace has not finished, whatever became of its binding. */
  hasTurnIn(nativeWorkspaceId: string): boolean {
    return !!this.deps.scripts?.inWorkspace(nativeWorkspaceId) || this.runsAgentIn(nativeWorkspaceId);
  }

  runsAgentIn(nativeWorkspaceId: string): boolean {
    return [...this.turns.values()].some(turn => turn.nativeWorkspaceId === nativeWorkspaceId);
  }

  /** Ends what runs in a workspace that nobody has access to any more: it is archived, or on its way there. */
  async endIn(nativeWorkspaceId: string): Promise<void> {
    this.membershipRevision += 1;
    await this.endTurnsWithoutAccess();
    this.deps.port.recheckTerminals?.();
    await this.deps.port.endAgentsIn?.(nativeWorkspaceId);
  }

  /** An attachment stays in use until its originating turn ends. */
  hasTurnFor(controllerId: string): boolean {
    return [...this.turns.values()].some(turn => turn.sender.controllerId === controllerId);
  }

  /**
   * Records one transcript entry in the same synchronous step that publishes
   * it. An entry that can't be written never stops the turn or its live
   * events: it is counted, reads report the count, and the next entry that is
   * written records it as a gap first.
   */
  private recordTranscript(
    turn: Pick<Turn, "workspaceId" | "bindingGeneration" | "chatId" | "turnId" | "missingOutput">,
    entry: HostTranscriptEntryInput,
  ): HostInterruption | undefined {
    const reason = entry.kind === "done" ? entry.interruption : undefined;
    if (!this.deps.transcript) {
      try { if (reason) this.deps.macInterruptions?.record(turn.turnId, reason); }
      catch { return "unknown"; }
      return reason;
    }
    const key = transcriptKey(turn.workspaceId, turn.bindingGeneration, turn.chatId);
    const missing = this.unrecorded.get(key) ?? 0;
    const ended = this.endedUnrecorded.get(key);
    try {
      this.deps.transcript.append(
        { workspaceId: turn.workspaceId, bindingGeneration: turn.bindingGeneration, chatId: turn.chatId, turnId: turn.turnId, ...entry },
        missing ? { missingBefore: missing, closeTurns: [...(ended ?? [])] } : {},
      );
      this.unrecorded.delete(key);
      this.endedUnrecorded.delete(key);
      return reason;
    } catch {
      // The append rolled back. A failure of the optional reason must not
      // retire the recovered prompt with only a gap and no ending.
      if (entry.kind === "done" && entry.interruption) {
        this.recordTranscript(turn, { kind: "done", stopReason: entry.stopReason });
        return "unknown";
      }
      turn.missingOutput = true;
      this.unrecorded.set(key, missing + 1);
      // The turn's open record stays, so a restart before the next recorded
      // entry still shows this chat's history as incomplete.
      if (entry.kind === "done") this.endedUnrecorded.set(key, (ended ?? new Set()).add(turn.turnId));
      try {
        this.deps.transcript.noteUnrecorded(turn.turnId);
      } catch {
        // The open record alone still marks the turn incomplete.
      }
    }
  }

  /** Entries of one chat published but not yet recorded, if any. */
  private unrecordedOf(workspaceId: string, bindingGeneration: number, chatId: string): { unrecorded: number } | Record<string, never> {
    const missing = this.unrecorded.get(transcriptKey(workspaceId, bindingGeneration, chatId));
    return missing ? { unrecorded: missing } : {};
  }

  /**
   * The authoritative list of this controller's own unanswered prompts, as the
   * host holds them now and with their original deadlines: what a reconnecting
   * controller uses when its replay buffer can't cover the gap. Only the turn's
   * sender sees a prompt here, on devices with their own current grant,
   * and only while its binding, repository approval and deadline still stand.
   */
  async pendingRequests(session: RemotePrincipal): Promise<HostResult> {
    if (session.hostId !== this.deps.hostId || session.profileId !== this.deps.profileId) return refuse("wrong-host");
    const standing = this.answers(session);
    if (!standing.ok) return refuse(standing.reason);
    const approved = this.approvalOnce();
    const offered = [...this.pending.values()].filter(pending => this.promptOffered(session, pending, approved));
    // Verification can take seconds: the grant and every deadline are read again, last, for the snapshot as returned.
    const now = this.now();
    const last = this.answers(session);
    if (!last.ok) return refuse(last.reason);
    const requests = offered
      .filter(pending => pending.expiresAt > now && this.pending.get(pending.requestId) === pending && this.mayAnswer(session, pending))
      .sort((a, b) => a.expiresAt - b.expiresAt || a.requestId.localeCompare(b.requestId))
      .map(pending => ({ ...pending.event }));
    return { ok: true, result: { requests } };
  }

  /** Whether the host still holds this prompt, unanswered and unexpired, at this resolver epoch. */
  promptLive(requestId: string, resolverEpoch: number): boolean {
    const pending = this.pending.get(requestId);
    return !!pending && pending.resolverEpoch === resolverEpoch && pending.expiresAt > this.now();
  }

  promptRecipient(session: RemotePrincipal, requestId: string): boolean {
    const pending = this.pending.get(requestId);
    return !!pending && this.mayAnswer(session, pending);
  }

  private mayAnswer(session: RemotePrincipal, pending: Pending): boolean {
    if (!this.deps.access) return pending.turnOwnerId === session.controllerId && pending.grantEpoch === session.grantEpoch;
    const turn = this.turns.get(pending.turnId);
    if (!turn || !this.accountCurrent({ ...turn.sender, controllerId: session.controllerId }, turn.repositoryId)) return false;
    return this.turnAuthorized(turn);
  }

  /** Only where Stop is kept with the chat's messages can a host tell. */
  private nobodyStopped({ turnId }: Turn): boolean {
    return this.prompts?.stopped(turnId) === false;
  }

  private turnAuthorized(turn: Turn) {
    if (turn.local) return this.turnBindingCurrent(turn) && !!this.deps.port.macOwner?.live?.(turn.turnId);
    const origin = { hostId: this.deps.hostId, profileId: this.deps.profileId,
      controllerId: turn.sender.controllerId, grantEpoch: turn.grantEpoch };
    const target: WorkspaceTarget = { kind: "workspace", repositoryId: turn.repositoryId,
      nativeWorkspaceId: turn.nativeWorkspaceId, bindingGeneration: turn.bindingGeneration };
    return !this.directoryPending(turn.sender.controllerId) && this.accountCurrent(turn.sender, turn.repositoryId) &&
      this.finalCheck(origin, "run-agent", target, turn.workspaceId).ok && this.finalCheck(origin, "read", target, turn.workspaceId).ok;
  }

  private promptOffered(session: RemotePrincipal, pending: Pending, approved: (repositoryId: string) => boolean): boolean {
    if (!this.mayAnswer(session, pending)) return false;
    if (pending.expiresAt <= this.now()) return false;
    const target: RemoteResolvedTarget = {
      kind: "workspace", repositoryId: pending.repositoryId,
      nativeWorkspaceId: pending.nativeWorkspaceId, bindingGeneration: pending.bindingGeneration,
    };
    return this.recheck(session, "run-agent", target, pending.workspaceId, approved).ok;
  }

  /**
   * Ends every turn whose prompt went unanswered past its expiry. Nobody else
   * answers in the owner's place: the turn is cancelled, and its `done`
   * reaches controllers like any other. Run periodically while serving.
   */
  async expirePending(): Promise<number> {
    const now = this.now();
    if (this.deps.access || this.prompts) await this.endTurnsWithoutAccess();
    const expired = [...this.pending.values()].filter(pending => pending.expiresAt <= now);
    for (const pending of expired) await this.expire(pending);
    await this.deps.attachments?.prune().catch(() => undefined);
    return expired.length;
  }

  /** A workspace was made, archived or removed: what waits in its chats and may no longer start leaves its queue. */
  workspaceChanged(): void {
    if (this.deps.previews) queueMicrotask(() => this.deps.previews?.recheck());
    if (this.prompts) queueMicrotask(() => this.prompts?.recheck());
  }

  /**
   * Ends every turn whose owner may no longer run it, of one controller or of
   * all: nobody could approve, answer or stop it. Run when a grant changes,
   * and by {@link expirePending} where an account directory can change access
   * with no grant change.
   */
  async endTurnsWithoutAccess(controllerId?: string): Promise<void> {
    if (controllerId) this.deps.port.recheckTerminals?.();
    this.deps.scripts?.recheck();
    this.deps.previews?.recheck();
    this.prompts?.recheck();
    this.deps.port.recheckAgents?.();
    for (const turn of [...this.turns.values()]) {
      if (turn.local) continue;
      if (controllerId !== undefined && turn.sender.controllerId !== controllerId) continue;
      if (!this.turnAuthorized(turn)) {
        if (this.directoryPending(turn.sender.controllerId)) turn.interrupted = true;
        else {
          this.turnCutOff(turn);
          turn.interrupted ||= this.nobodyStopped(turn);
        }
        await this.endTurnQuietly(turn.turnId, turn.chatId, turn.nativeWorkspaceId);
      }
    }
    this.endLostQuestions();
  }

  /** Whether this person may no longer run agents there, by the list of people and not by the app that sent it. */
  private lostAccess(accountId: string | null, { repositoryId, workspaceId }: HandoverGoal): boolean {
    const binding = workspaceId === null ? null : this.trustedBinding(workspaceId);
    // A workspace that is gone took nothing from anybody.
    return !!accountId && binding !== undefined && this.deps.access?.mayRunAgents?.(accountId, repositoryId, binding) === false;
  }

  /** Nobody stopped this turn: its person lost access, or something else ended it early. */
  private turnCutOff(turn: Turn, why?: "unanswered"): void {
    if (!this.prompts?.stopped(turn.turnId)) this.cutOff(turn.queued?.sender.operationId ?? turn.operationId, why ?? (this.lostAccess(turn.sender.accountId, turn) ? "no-access" : "other"));
  }

  private cutOff(operationId: string, why: HandoverCutOff): void {
    try { this.deps.handovers?.cutOff(operationId, why); this.deps.sentWork?.cutOff(operationId, why); }
    catch { /* Only for whoever handed it over. The chat ends the same way. */ }
  }

  /** The default response window, never longer than the owner's grant or the provider's own deadline. */
  private promptExpiry(turn: Turn, deadline: number | undefined): number {
    const limits = [this.now() + PERMISSION_RESPONSE_TIMEOUT_MS];
    const grantExpiry = turn.local ? undefined : this.deps.grant(turn.sender.controllerId)?.expiresAt;
    if (grantExpiry !== undefined) limits.push(grantExpiry);
    if (deadline !== undefined && Number.isFinite(deadline)) limits.push(deadline);
    return Math.min(...limits);
  }

  private async expire(pending: Pending): Promise<void> {
    if (this.pending.get(pending.requestId) !== pending) return;
    this.pending.delete(pending.requestId);
    this.turnChanged(this.turns.get(pending.turnId));
    const turn = this.turns.get(pending.turnId);
    if (turn?.local) return;
    // Kept in the chat, for whoever asks for it later: a device that was away never saw the request.
    this.onAgentEvent({ kind: "update", turnId: pending.turnId, update: unansweredRow(pending.requestId, UNANSWERED) });
    // The agent hears it and goes on. The work stays where it is.
    if (pending.publish) {
      this.deps.port.endPublish?.(pending.providerRequestId, { state: "no-answer" });
      return;
    }
    if (turn) {
      this.turnCutOff(turn, "unanswered");
      turn.interrupted ||= this.nobodyStopped(turn);
    }
    await this.endTurnQuietly(pending.turnId, pending.chatId, pending.nativeWorkspaceId);
    // Acceptance of cancellation only starts the provider's abort. A queued
    // successor must wait for its predecessor's actual completion.
    if (!this.deps.access && !this.prompts) this.forgetTurn(pending.turnId);
  }

  /**
   * Run once at startup, before serving. A reservation with no binding is a
   * create that an earlier run interrupted: it is bound when the engine proves
   * the workspace complete, abandoned when nothing exists, and otherwise left
   * for the host administrator. Its receipt stays `unknown` either way, because
   * the run that claimed it is gone.
   */
  async reconcileReservations(): Promise<{ bound: number; abandoned: number; unresolved: number }> {
    this.deps.port.recoverPreparations?.();
    const counts = { bound: 0, abandoned: 0, unresolved: 0 };
    for (const reservation of this.deps.bindings.unboundReservations(this.deps.hostId, this.deps.profileId)) {
      if (this.creating.has(reservation.operationId)) continue;
      // One reservation's repository can be unavailable without holding up
      // the others: anything that can't be proven stays unresolved.
      const state = await this.deps.port.workspaceCreation(reservation).catch(() => "unverified" as const);
      if (state === "complete") {
        this.deps.bindings.bindReservation(reservation.operationId);
        this.membershipRevision += 1;
        counts.bound += 1;
      } else if (state === "absent") {
        this.deps.bindings.abandonReservation(reservation.operationId);
        counts.abandoned += 1;
      } else {
        counts.unresolved += 1;
      }
    }
    return counts;
  }

  /** Whether this person may archive this workspace or bring it back: its owner, or whoever administers this host. */
  private mayArchive(session: RemotePrincipal, binding: RemoteWorkspaceBinding): boolean {
    const { access, archives } = this.deps;
    if (!archives || !this.recheck(session, "edit", workspaceTarget(binding), binding.workspaceId, () => true, true).ok) return false;
    if (!access) return true;
    const accountId = access.member(session.controllerId, binding.repositoryId)?.accountId;
    return (!!accountId && access.sharing(binding)?.owner === accountId) || access.administers?.(session.controllerId) === true;
  }

  /** The newest of those this person may see. */
  private archivedFor(session: RemotePrincipal): { archived: RemoteArchivedWorkspace[]; archivedTruncated?: true } {
    const { archives, access, port } = this.deps, approved = this.approvalOnce();
    const rows = (archives?.list() ?? []).flatMap(binding => {
      const view = this.recheck(session, "read", workspaceTarget(binding), binding.workspaceId, approved, true).ok ? archives!.view(binding.nativeWorkspaceId) : null;
      return view ? [{ binding, view }] : [];
    }).sort((a, b) => b.view.archivedAt - a.view.archivedAt);
    return {
      archived: rows.slice(0, REMOTE_ARCHIVED_LIMIT).map(({ binding, view }) => ({
        workspaceId: binding.workspaceId, ...view, repository: { repositoryId: binding.repositoryId, name: port.repositoryName?.(binding.repositoryId) || binding.repositoryId },
        ...(access?.summary && { access: access.summary(session.controllerId, binding) }), mayRestore: this.mayArchive(session, binding),
      })),
      ...(rows.length > REMOTE_ARCHIVED_LIMIT && { archivedTruncated: true as const }),
    };
  }

  /**
   * Every workspace this controller may read, with each engine view. Verifying
   * a repository runs synchronous Git probes, so collection verifies each
   * repository once, not once per workspace; grants and bindings are still
   * read for every row. Callers check each row again at delivery.
   */
  private async collectWorkspaces(
    session: RemotePrincipal, withChats: boolean,
  ): Promise<Array<{ workspaceId: string; target: WorkspaceTarget; view: HostWorkspaceView; chats: HostChatView[] }>> {
    const collected: Array<{ workspaceId: string; target: WorkspaceTarget; view: HostWorkspaceView; chats: HostChatView[] }> = [];
    const collecting = this.approvalOnce();
    for (const binding of this.deps.bindings.list(this.deps.hostId, this.deps.profileId)) {
      const target = workspaceTarget(binding);
      if (!this.recheck(session, "read", target, binding.workspaceId, collecting).ok) continue;
      const view = await this.deps.port.getWorkspace(binding.nativeWorkspaceId, binding.repositoryId);
      if (!view) continue;
      const chats = withChats ? await this.deps.port.listChats(binding.nativeWorkspaceId) : [];
      collected.push({ workspaceId: binding.workspaceId, target, view, chats });
    }
    return collected;
  }

  /**
   * The first half of a snapshot: everything that needs the engine. The
   * returned `capture` is synchronous and reads only what the host holds
   * (grants, bindings, prompts, the host.db transcript), so the transport can
   * take the stream cursor in the same step: an event is either reflected in
   * the snapshot or arrives after its cursor, never both and never neither.
   * Chat and workspace membership is collected under one revision: when it
   * moved during collection, collection runs again; when it moved after,
   * `capture` returns null and the transport prepares again.
   */
  async prepareSnapshot(session: RemotePrincipal, rewinds = false): Promise<{ ok: false; reason: HostRefusal } | { ok: true; capture: () => HostResult | null }> {
    if (session.hostId !== this.deps.hostId || session.profileId !== this.deps.profileId) return { ok: false, reason: "wrong-host" };
    const standing = this.answers(session);
    if (!standing.ok) return { ok: false, reason: standing.reason };
    let collected: Awaited<ReturnType<HostAdapter["collectWorkspaces"]>> | undefined;
    let revision = -1;
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS && revision !== this.membershipRevision; attempt += 1) {
      revision = this.membershipRevision;
      try {
        collected = await this.collectWorkspaces(session, true);
      } catch {
        return { ok: false, reason: "failed" };
      }
    }
    if (!collected || revision !== this.membershipRevision) return { ok: false, reason: "failed" };
    const rowsCollected = collected;
    return {
      ok: true,
      capture: () => (revision === this.membershipRevision ? this.captureSnapshot(session, rowsCollected, rewinds) : null),
    };
  }

  /** The synchronous half of a snapshot, bounded as a whole (`HOST_SNAPSHOT_LIMITS`). */
  private captureSnapshot(
    session: RemotePrincipal, collected: Awaited<ReturnType<HostAdapter["collectWorkspaces"]>>, rewinds: boolean,
  ): HostResult {
    const limits = this.deps.snapshotLimits ?? HOST_SNAPSHOT_LIMITS;
    const now = this.now();
    const still = this.answers(session);
    if (!still.ok) return refuse(still.reason);
    const approved = this.approvalOnce();
    const rows = collected.filter(row => this.recheck(session, "read", row.target, row.workspaceId, approved).ok);
    const offered = [...this.pending.values()]
      .filter(pending => this.promptOffered(session, pending, approved) && pending.expiresAt > now)
      .sort((a, b) => a.expiresAt - b.expiresAt || a.requestId.localeCompare(b.requestId));
    const requests = offered.map(pending => ({ ...pending.event }));
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8") + 1;
    // Fixed parts first: the flags, then the prompts, which are few and the owner's alone.
    let budget = limits.maxBytes - SNAPSHOT_ENVELOPE_BYTES
      - size({ workspaces: [], requests: [], transcripts: [], transcriptsTruncated: true, workspacesTruncated: true });
    budget -= size(requests);
    if (budget < 0) return hostFailed();
    const workspaces: Array<ReturnType<typeof workspaceResult> & { chats: Array<ReturnType<typeof chatResult>>; chatsTruncated?: true }> = [];
    let workspacesTruncated = false;
    for (const row of rows) {
      const newest = [...row.chats].sort((a, b) => b.updatedAt - a.updatedAt || a.chatId.localeCompare(b.chatId));
      const chats = newest.slice(0, limits.chatsPerWorkspace).map(chatResult);
      const entry = {
        ...workspaceResult(row.workspaceId, row.view, row.target.repositoryId), ...this.accessOf(session, row.workspaceId), chats,
        ...(newest.length > chats.length ? { chatsTruncated: true as const } : {}),
      };
      const cost = size(entry);
      if (cost > budget) {
        workspacesTruncated = true;
        continue;
      }
      budget -= cost;
      workspaces.push(entry);
    }
    const transcripts: Array<{ workspaceId: string; chatId: string; unrecorded?: number } & RewoundWindow> = [];
    let transcriptsTruncated = false;
    const activity = new Map<string, HostTranscriptWindow>();
    if (this.deps.port.macOwner) for (const turn of this.turns.values()) {
      if (turn.macStartedAt !== undefined && this.turnBindingCurrent(turn) && this.deps.port.macOwner.live?.(turn.turnId))
        activity.set(turn.chatId, { entries: [{ kind: "text", text: "", seq: 1, recordedAt: turn.macStartedAt, turnId: turn.turnId }], hasOlder: false });
    }
    const listed = new Map(rows.map(row => [row.workspaceId, row]));
    for (const workspace of workspaces) {
      const row = listed.get(workspace.workspaceId)!;
      const generation = row.target.kind === "workspace" ? row.target.bindingGeneration : 0;
      for (const chat of workspace.chats) {
        const window: RewoundWindow | undefined = this.chatPage({
          workspaceId: row.workspaceId, bindingGeneration: generation, chatId: chat.chatId, limit: limits.transcriptEntries,
        }, rewinds) ?? activity.get(chat.chatId);
        const gap = this.unrecordedOf(row.workspaceId, generation, chat.chatId);
        if (!window?.entries.length && !window?.rewound && !("unrecorded" in gap)) continue;
        const entry = { workspaceId: row.workspaceId, chatId: chat.chatId, ...(window ?? { entries: [], hasOlder: false }), ...gap };
        const cost = size(entry);
        if (cost > budget) {
          transcriptsTruncated = true;
          continue;
        }
        budget -= cost;
        transcripts.push(entry);
      }
    }
    const deliveredAt = this.now();
    const last = this.answers(session);
    if (!last.ok) return refuse(last.reason);
    // The same final check as pendingRequests(): a prompt that expired or was
    // answered while the transcripts were read is not delivered. Leaving one
    // out only shrinks what the budget already allowed for.
    const delivered = offered
      .filter(pending => pending.expiresAt > deliveredAt && this.pending.get(pending.requestId) === pending && this.mayAnswer(session, pending))
      .map(pending => ({ ...pending.event }));
    return {
      ok: true,
      result: {
        workspaces, requests: delivered, transcripts, transcriptsTruncated, ...(workspacesTruncated ? { workspacesTruncated } : {}),
      },
    };
  }

  /** A page of a chat's record. `rewinds`: its app knows of going back, and hears what is left out here. Any other one gets it whole. */
  private chatPage(input: Parameters<HostTranscript["window"]>[0], rewinds: boolean): RewoundWindow | undefined {
    const { transcript, rewinds: store } = this.deps, { before } = input;
    const window = transcript?.window({ ...input, whole: !rewinds });
    if (!window || !rewinds || !store) return window;
    const ranges = store.ranges(input, window.hasOlder ? window.entries[0]!.seq : 0, before ?? Number.MAX_SAFE_INTEGER);
    const undo = before === undefined ? store.undoable(input) : null;
    if (!ranges.length) return window;
    const named = ranges.map(({ by, ...range }) => ({ ...range, ...(by && { by: { ...by, name: this.prompts?.named({ ...by, operationId: "" }).name ?? null } }) }));
    return { ...window, rewound: { ranges: named, ...(undo && { undo }) } };
  }

  /** Agents are listed to a controller with Run agent in at least one granted repository. */
  private agentListRefusal(session: RemotePrincipal): HostRefusal | null {
    const grant = this.deps.grant(session.controllerId);
    const standing = this.answers(session);
    if (!standing.ok) return standing.reason;
    return remoteRepositoriesWith(grant, session, ["run-agent"], this.now()).some(id => this.permits(session, id, "run-agent")) ? null : "capability-not-granted";
  }

  private async readChecked(session: RemotePrincipal, operation: HostReadName, destination: z.infer<typeof ReadEnvelopeSchema>["destination"], params: unknown, includeTranscriptBinding: boolean, history?: StoredChatHistory, rewinds = false, answer?: Promise<void>): Promise<HostResult> {
    if (operation === "workspace.list") {
      if (destination) return refuse("invalid-request");
      const standing = this.answers(session);
      if (!standing.ok) return refuse(standing.reason);
      const { archived: both } = params as z.infer<(typeof HOST_READ_PARAMS)["workspace.list"]>;
      const collected = await this.collectWorkspaces(session, false);
      // Every row is checked again once the last engine call returns: a row
      // collected early whose repository was retired, grant narrowed or binding
      // remapped while later rows loaded is left out.
      const still = this.answers(session);
      if (!still.ok) return refuse(still.reason);
      const delivering = this.approvalOnce();
      const workspaces = collected
        .filter(row => this.recheck(session, "read", row.target, row.workspaceId, delivering).ok)
        .map(row => ({ ...workspaceResult(row.workspaceId, row.view, row.target.repositoryId), ...this.accessOf(session, row.workspaceId),
          ...(both && { mayArchive: this.mayArchive(session, this.trustedBinding(row.workspaceId)!) }) }));
      const away = both && this.archivedFor(session);
      // Delivery verification runs Git too: a grant that lapsed during it
      // refuses the whole list rather than returning the rows checked earlier.
      const delivered = this.answers(session);
      if (!delivered.ok) return refuse(delivered.reason);
      return { ok: true, result: { workspaces, ...away } };
    }

    if (operation === "agents.list") {
      if (destination) return refuse("invalid-request");
      const refusal = this.agentListRefusal(session);
      if (refusal) return refuse(refusal);
      if (!this.deps.port.listAgents) return refuse("not-available");
      const list = RemoteAgentsListResultSchema.parse(await this.deps.port.listAgents(params as z.infer<(typeof HOST_READ_PARAMS)["agents.list"]>, this.modesFor(session)));
      // Detection runs provider CLIs; the grant may have changed meanwhile.
      const still = this.agentListRefusal(session);
      if (still) return refuse(still);
      // Their programs can't even say who is signed in on a full disk.
      if ((params as { refresh?: boolean }).refresh && list.agents.some(row => row.allowed && row.unavailable.includes("unverified")) && this.deps.diskFull?.())
        return { ok: false, reason: "failed", error: fixedError("no-space") };
      return { ok: true, result: this.administersSignIns(session) ? list : { ...list, agents: list.agents.map(({ lastSignIn: _, ...agent }) => agent) } };
    }

    if (HOST_WIDE_READS.has(operation)) {
      if (destination?.kind !== "host") return refuse("invalid-request");
      if (destination.hostId !== session.hostId) return refuse("wrong-host");
      if (operation === "hostSpaces.show") {
        if (!this.managesAgents(session)) return refuse("capability-not-granted");
        return this.deps.port.spaceState ? { ok: true, result: HostSpacesSchema.parse({ state: await this.deps.port.spaceState() }) } : refuse("not-available");
      }
      // Its answer opens a line, which only the connection it came over has (`openPreviews`).
      if (operation === "previews.open") return refuse("not-available");
      if (operation === "agent.handoverState" || operation === "agent.handoverStop") return this.readHandedWork(session, operation, params);
      if (operation === "hostAutomation.show") {
        if (!offersHandovers(this.deps) || !this.deps.automation) return refuse("not-available");
        const shown = this.automationOf(session), { repositoryId } = params as z.infer<(typeof HOST_READ_PARAMS)["hostAutomation.show"]>;
        if (!shown) return refuse("capability-not-granted");
        // Only a project that is theirs to choose. A repository they can't use there looks like one that isn't there.
        const place = repositoryId === undefined ? undefined : this.automationPlace(session.controllerId, repositoryId);
        const repository = shown.automation.projects.find(row => row.projectId === place?.projectId && row.revision === place.revision) ?? null;
        return { ok: true, result: HostAutomationSchema.parse({ ...shown.automation, ...(repositoryId !== undefined && { repository }) }) };
      }
      if (operation === "hostGithub.projects") {
        if (!this.deps.access || !this.deps.github) return refuse("not-available");
        return { ok: true, result: HOST_GITHUB_READS[operation].result.parse({ repositories: this.published(session).slice(0, 500) }) };
      }
      if (operation === "hostGithub.show") {
        if (!this.offersGithub()) return refuse("not-available");
        const own = this.pushable(session), listed = this.deps.standing!.list();
        if (!own.length) return refuse("capability-not-granted");
        return { ok: true, result: HOST_GITHUB_READS[operation].result.parse({ repositories: own.slice(0, 500).map(({ repositoryId, project }) => {
          const { until = null, answer = null } = listed.find(row => row.project.toLowerCase() === project.toLowerCase()) ?? {};
          return { repositoryId, project, until, answer };
        }) }) };
      }
      if (operation === "hostApprovals.list") {
        if (!this.deps.keptApprovals) return refuse("not-available");
        const accountId = this.automationOf(session)?.accountId;
        return accountId ? { ok: true, result: HOST_APPROVAL_READS[operation].result.parse({ approvals: await this.approvalsOf(session, accountId) }) } : refuse("capability-not-granted");
      }
      if (operation === "hostUpdate.show") {
        if (!this.managesAgents(session)) return refuse("capability-not-granted");
        if (!this.deps.update) return refuse("not-available");
        const update = this.deps.update.show();
        const blockers = update.state === "waiting" && (params as { includeBlockers?: true }).includeBlockers
          ? this.deps.port.updateBlockers?.() : undefined;
        return { ok: true, result: HostUpdateSchema.parse(blockers ? { ...update, blockers } : update) };
      }
      return this.readAgents(session, operation as HostAgentRead, params);
    }

    if (destination?.kind !== "workspace") return refuse("invalid-request");
    if (destination.hostId !== session.hostId) return refuse("wrong-host");
    const binding = this.visibleBinding(session, destination.workspaceId);
    if (!binding) return refuse("unknown-workspace");
    const target = workspaceTarget(binding);
    const before = this.recheck(session, "read", target, binding.workspaceId);
    if (!before.ok) return refuse(before.reason);

    if (Object.hasOwn(REMOTE_SCRIPT_READS, operation)) {
      if (!this.deps.scripts) return refuse("not-available");
      const name = operation as keyof typeof REMOTE_SCRIPT_READS;
      const { launch, result } = REMOTE_SCRIPT_READS[name];
      const required = launch === "mcp" || name === "workspace.runLog" || Object.hasOwn(params as object, "operationId");
      const scope = await this.scriptScope(session, target, binding.workspaceId, launch, false);
      if (!scope || !scope.current()) return refuse("not-available");
      if (required && !scope.launch()) return refuse(launch === "mcp" ? "capability-not-granted" : "full-terminal-required");
      const value = await this.deps.scripts.read(scope, name, params as z.infer<(typeof HOST_READ_PARAMS)[typeof name]>);
      if (!scope.current() || ((required || (value && "output" in value)) && !scope.launch())) return refuse("not-available");
      const parsed = result.safeParse(value);
      return parsed.success ? { ok: true, result: parsed.data } : refuse("not-available");
    }

    if (operation === "previews.servers") {
      const { previews } = this.deps;
      if (!previews) return refuse("not-available");
      const reason = this.keepsPages(session, binding);
      if (reason) return refuse(reason);
      const scope = await this.scriptScope(session, target, binding.workspaceId, "run", true);
      if (!scope) return refuse(this.keepsPages(session, binding) ?? "not-available");
      const servers = await previews.servers(scope.cwd, scope.space && { native: scope.native, account: scope.account });
      if (!scope.current() || !scope.launch()) return refuse(this.keepsPages(session, binding) ?? "not-available");
      return { ok: true, result: PREVIEW_SERVER_READS[operation].result.parse({ servers }) };
    }

    if (operation === "AGENT_BACKGROUND_TASK_OUTPUT") {
      const port = this.deps.port;
      if (!port.sessionCommand) return refuse("not-available");
      const asked = params as z.infer<(typeof HOST_READ_PARAMS)[typeof operation]>;
      const allowed = () => this.agentAllowed(session, target, binding.workspaceId);
      if (!allowed()) return refuse("capability-not-granted");
      await this.requireChatIn(asked.chatId, binding.nativeWorkspaceId);
      if (!allowed()) return refuse("capability-not-granted");
      const value = await port.sessionCommand(binding.nativeWorkspaceId, session.controllerId, { operation, params: asked }, allowed);
      const result = sessionResponses[operation].safeParse(value);
      if (!result.success || result.data.chatId !== asked.chatId || result.data.turnId !== asked.turnId ||
          result.data.taskId !== asked.taskId || !allowed()) return refuse("not-available");
      return { ok: true, result: result.data };
    }
    if (operation === "PTY_LIST") {
      if (!this.deps.port.terminal || target.kind !== "workspace") return refuse("not-available");
      const login = this.loginTerminal(operation, params);
      const allowed = () => login ? this.signInAllowed(session, target, binding.workspaceId)
        : this.terminalAllowed(session, target, binding.workspaceId);
      if (!allowed()) return refuse("capability-not-granted");
      const result = await this.deps.port.terminal(binding.nativeWorkspaceId, binding.repositoryId, {
        controllerId: session.controllerId, grantEpoch: session.grantEpoch,
        workspaceId: binding.workspaceId, bindingGeneration: binding.generation,
        answer,
      }, { operation, params: params as TerminalQuery }, allowed);
      const after = this.recheck(session, login ? "run-agent" : "terminal", target, binding.workspaceId);
      if (!after.ok) return refuse(after.reason);
      if (!allowed()) return refuse("capability-not-granted");
      return { ok: true, result: terminalView.parse(result) };
    }
    if (operation === "agents.signIn") {
      // Answered only under every grant its sign-in took: the link and code are a way into the host's provider account.
      const required: RemoteCapability[] = this.deps.access ? ["run-agent"] : ["edit", "terminal", "run-agent"];
      for (const capability of required) {
        const held = this.recheck(session, capability, target, binding.workspaceId);
        if (!held.ok) return refuse(held.reason);
      }
      if (!this.administersSignIns(session)) return refuse("capability-not-granted");
      if (!this.deps.port.signInLinkState || target.kind !== "workspace") return refuse("not-available");
      const { signInId } = params as z.infer<(typeof HOST_READ_PARAMS)["agents.signIn"]>;
      const state = RemoteAgentSignInStateSchema.safeParse(this.deps.port.signInLinkState({
        controllerId: session.controllerId, grantEpoch: session.grantEpoch,
        workspaceId: binding.workspaceId, bindingGeneration: binding.generation,
      }, signInId));
      return state.success ? { ok: true, result: state.data } : hostFailed();
    }
    if (operation === "workspace.access") {
      if (!this.deps.access?.view) return refuse("not-available");
      const granted = this.deps.grant(session.controllerId)?.repositories[binding.repositoryId] ?? [];
      // Terminal is also a grant for agent commands. The interactive shell
      // decision is separate and belongs in may.terminal.
      const member = this.deps.access.member(session.controllerId, binding.repositoryId);
      const capabilities = granted.filter(capability => capability === "terminal" ? member?.capabilities.includes(capability)
        : this.permits(session, binding.repositoryId, capability, binding));
      const result = this.deps.access.view(session.controllerId, binding, capabilities);
      if (this.deps.port.macOwner) {
        const allowed = capabilities.filter(cap => cap === "read" || cap === "run-agent");
        return { ok: true, result: { ...result, github: null, may: {
          capabilities: allowed, share: false, terminal: "none", agents: allowed.includes("run-agent"), untrackedFiles: false,
        } } };
      }
      if (!(params as z.infer<(typeof HOST_READ_PARAMS)["workspace.access"]>).candidates) return { ok: true, result };
      const candidates = this.deps.access.candidates?.(session.controllerId, binding);
      return candidates ? { ok: true, result: { ...result, candidates } } : refuse("owner-required");
    }
    if (operation === "workspace.get") {
      const { promptTarget, historyTarget } = params as z.infer<(typeof HOST_READ_PARAMS)["workspace.get"]>;
      if (historyTarget && binding.generation !== historyTarget.bindingGeneration) return refuse("binding-changed");
      if (promptTarget?.bindingGeneration !== undefined && binding.generation !== promptTarget.bindingGeneration)
        return refuse("binding-changed");
      const view = await this.deps.port.getWorkspace(binding.nativeWorkspaceId, binding.repositoryId);
      const after = this.recheck(session, "read", target, binding.workspaceId);
      if (!after.ok) return refuse(after.reason);
      if (historyTarget) {
        const ids = new Set((await this.deps.port.listChats(binding.nativeWorkspaceId)).map(chat => chat.chatId));
        const current = this.recheck(session, "read", target, binding.workspaceId);
        if (!current.ok) return refuse(current.reason);
        if (!historyTarget.chatIds.every(id => ids.has(id))) return refuse("invalid-request");
      }
      if (promptTarget) {
        if (await this.deps.port.chatWorkspace(promptTarget.chatId) !== binding.nativeWorkspaceId) return refuse("invalid-request");
        const current = this.recheck(session, "read", target, binding.workspaceId);
        if (!current.ok) return refuse(current.reason);
      }
      if (!view) return refuse("unknown-workspace");
      const result = workspaceResult(binding.workspaceId, view, binding.repositoryId);
      if (promptTarget && promptTarget.bindingGeneration === undefined) {
        return { ok: true, result: { ...result, promptTarget: { chatId: promptTarget.chatId, bindingGeneration: binding.generation } } };
      }
      return { ok: true, result };
    }
    if (Object.hasOwn(checkoutReads, operation)) {
      if (!this.deps.port.readCheckout) return refuse("not-available");
      const request = { operation, params } as CheckoutRead;
      let value = await this.deps.port.readCheckout(binding.nativeWorkspaceId, binding.repositoryId, request, this.seenIn(session, binding.repositoryId), session.controllerId, this.seesNewFiles(session, binding));
      if (value && request.operation === "git.target") {
        const { published, tracking } = request.params, project = this.publishes(binding.repositoryId);
        const at = [binding.nativeWorkspaceId, binding.repositoryId, binding.workspaceId, project] as const;
        value = {
          ...value, ...(published && { published: await this.deps.port.publishedBranch?.(...at) ?? undefined }),
          ...(tracking && { tracking: await this.deps.port.publishedTracking?.(...at) ?? null, agentsPush: !!project && !!this.deps.standing?.projects().includes(project) }),
        };
      }
      const after = this.recheck(session, "read", target, binding.workspaceId);
      if (!after.ok) return refuse(after.reason);
      const result = checkoutReadResults[request.operation].safeParse(value);
      return result.success ? { ok: true, result: result.data } : hostFailed();
    }
    if (operation === "git.diff") {
      const { path } = params as z.infer<(typeof HOST_READ_PARAMS)["git.diff"]>;
      const diff = await this.deps.port.diff(binding.nativeWorkspaceId, binding.repositoryId, HOST_DIFF_LIMITS, path);
      const after = this.recheck(session, "read", target, binding.workspaceId);
      if (!after.ok) return refuse(after.reason);
      if (!diff) return refuse("unknown-workspace");
      if (path !== undefined && diff.files.some(file => file.path !== path)) return hostFailed();
      return {
        ok: true,
        result: {
          files: diff.files.slice(0, HOST_DIFF_LIMITS.maxFiles).map(file => ({ path: file.path, additions: file.additions, deletions: file.deletions })),
          patch: diff.patch, truncated: diff.truncated,
        },
      };
    }
    if (operation === "chats.titleSeeds" || operation === "chats.summariesForFolder") {
      if (!this.deps.transcript) return refuse("not-available");
      const chats = await this.deps.port.listChats(binding.nativeWorkspaceId, operation === "chats.summariesForFolder" ? "created" : "updated");
      const current = this.recheck(session, "read", target, binding.workspaceId);
      if (!current.ok) return refuse(current.reason);
      const byId = new Map(chats.map(chat => [chat.chatId, chat]));
      const { chatIds, excludeChatId } = params as { chatIds?: string[]; excludeChatId?: string };
      const ids = chatIds ?? chats.filter(chat => chat.chatId !== excludeChatId).map(chat => chat.chatId);
      if (ids.length > REMOTE_HISTORY_CHAT_LIMIT) return refuse("not-available");
      if (ids.some(id => !byId.has(id))) return refuse("invalid-request");
      if (ids.some(id => this.unrecordedOf(binding.workspaceId, binding.generation, id).unrecorded)) return refuse("not-available");
      const previews = this.deps.transcript.previews(binding.workspaceId, binding.generation, ids);
      if (!previews) return refuse("not-available");
      const scope = { workspaceId: binding.workspaceId, bindingGeneration: binding.generation };
      const result = remoteHistoryResults[operation].safeParse(operation === "chats.titleSeeds" ? {
        ...scope, seeds: previews.filter(row => row.prompt.trim()).map(({ chatId, seq, prompt, answered }) => ({ chatId, seq, prompt, answered })),
      } : {
        ...scope, summaries: previews.map(({ chatId, prompt, userMessageCount, lastMessageAt }) => {
          const chat = byId.get(chatId)!;
          return { chatId, title: chat.title ?? "", agentId: chat.agentId, summary: prompt, userMessageCount, lastMessageAt };
        }),
      });
      if (!result.success) return refuse("not-available");
      const delivering = this.finalCheck(session, "read", target, binding.workspaceId);
      return delivering.ok ? { ok: true, result: result.data } : refuse(delivering.reason);
    }
    if (operation === "messages.search") {
      if (!this.deps.transcript) return refuse("not-available");
      const { query, limit } = params as z.infer<(typeof HOST_READ_PARAMS)["messages.search"]>;
      const list = () => this.deps.port.listChats(binding.nativeWorkspaceId);
      const chats = await list();
      const chatIds = new Set(chats.map(chat => chat.chatId));
      const current = this.finalCheck(session, "read", target, binding.workspaceId);
      if (!current.ok) return refuse(current.reason);
      const result = this.deps.transcript.search({
        workspaceId: binding.workspaceId, bindingGeneration: binding.generation, chatIds, query, limit,
      });
      if (!result) return refuse("not-available");
      // The next append can move a gap from memory to disk during the next await.
      result.incomplete ||= chats.some(chat => !!this.unrecordedOf(binding.workspaceId, binding.generation, chat.chatId).unrecorded);
      const approved = this.recheck(session, "read", target, binding.workspaceId);
      if (!approved.ok) return refuse(approved.reason);
      // A deleted chat can affect the ranking even when none of its hits were returned.
      const remaining = await list();
      const unchanged = remaining.length === chatIds.size && remaining.every(chat => chatIds.has(chat.chatId));
      const delivering = this.finalCheck(session, "read", target, binding.workspaceId);
      if (!delivering.ok) return refuse(delivering.reason);
      return unchanged ? { ok: true, result } : refuse("invalid-request");
    }
    if (operation === "chats.history" || operation === "chats.historyChanges") {
      if (!history || !this.deps.port.openHistory) return refuse("not-available");
      const scope = { workspaceId: binding.workspaceId, nativeWorkspaceId: binding.nativeWorkspaceId, bindingGeneration: binding.generation };
      const current = () => this.recheck(session, "read", target, binding.workspaceId).ok;
      const result = operation === "chats.history" ? history.page(scope, params as RemoteHistoryParams, current)
        : history.changes(scope, params as RemoteHistoryChangesParams, current);
      const after = this.finalCheck(session, "read", target, binding.workspaceId);
      if (!after.ok) return refuse(after.reason);
      return result ? { ok: true, result } : refuse("invalid-request");
    }
    if (operation === "chats.agent") {
      const { chatId, includeCompaction } = params as z.infer<(typeof HOST_READ_PARAMS)["chats.agent"]>;
      if (!this.deps.port.chatAgent) return refuse("not-available");
      if (await this.deps.port.chatWorkspace(chatId) !== binding.nativeWorkspaceId) return refuse("invalid-request");
      if (!this.agentAllowed(session, target, binding.workspaceId)) return refuse("capability-not-granted");
      const state = this.deps.port.chatAgent(chatId, session.controllerId, binding.nativeWorkspaceId);
      if (!state) return refuse("not-available");
      const { compaction, ...before } = state;
      return { ok: true, result: RemoteChatAgentSchema.parse(includeCompaction ? { ...before, compaction: compaction ?? null } : before) };
    }
    if (operation === "chats.queue") {
      if (!this.prompts) return refuse("not-available");
      const { chatId, includeChoice, includeEffort, includeReason, whole } = params as z.infer<(typeof HOST_READ_PARAMS)["chats.queue"]>;
      if (await this.deps.port.chatWorkspace(chatId) !== binding.nativeWorkspaceId) return refuse("invalid-request");
      const current = this.finalCheck(session, "read", target, binding.workspaceId);
      if (!current.ok) return refuse(current.reason);
      const chat = { chatId, workspaceId: binding.workspaceId, target };
      const queue = { ...this.prompts.view(chat), ...(includeReason && this.prompts.waitsForOthers(chat) && { waitsForOthers: true }) };
      const after = this.finalCheck(session, "read", target, binding.workspaceId);
      const choice = includeChoice && this.deps.port.setChatMode && isHostSessionProvider(this.deps.port.chatProvider?.(chatId)) && this.deps.port.chatChoice?.(chatId);
      const own = whole && !this.byAgents(whole) && this.prompts.waiting(chat, whole, this.sender(session, target.repositoryId, whole));
      return after.ok ? { ok: true, result: { ...queue, ...(whole && { whole: own ? { operationId: whole, text: own.prompt } : null }), ...(choice && { choice: includeEffort ? choice : { modeId: choice.modeId, modelId: choice.modelId } }) } } : refuse(after.reason);
    }
    if (Object.hasOwn(ATTACHMENT_READS, operation)) {
      const { attachments } = this.deps, at = { workspaceId: binding.workspaceId, ...target };
      if (!attachments) return refuse("not-available");
      const result = operation === "chats.attachment" ? await attachments.read(at, params as z.infer<(typeof HOST_READ_PARAMS)["chats.attachment"]>)
        : attachments.of(at, (params as z.infer<(typeof HOST_READ_PARAMS)["chats.attachments"]>).operationIds);
      const after = this.finalCheck(session, "read", target, binding.workspaceId);
      if (!after.ok) return refuse(after.reason);
      return result ? { ok: true, result } : { ok: false, reason: "failed", error: fixedError("attachment-missing") };
    }
    if (operation === "messages.window") {
      const { chatId, before, limit } = params as z.infer<(typeof HOST_READ_PARAMS)["messages.window"]>;
      if (!this.deps.transcript) return refuse("not-available");
      // Only a chat that lives in this workspace now; the transcript itself is the host's own record.
      if (await this.deps.port.chatWorkspace(chatId) !== binding.nativeWorkspaceId) return refuse("invalid-request");
      const after = this.recheck(session, "read", target, binding.workspaceId);
      if (!after.ok) return refuse(after.reason);
      const window = this.chatPage({
        workspaceId: binding.workspaceId, bindingGeneration: binding.generation, chatId,
        ...(before === undefined ? {} : { before }), ...(limit === undefined ? {} : { limit }),
      }, rewinds)!;
      const unrecorded = this.unrecordedOf(binding.workspaceId, binding.generation, chatId);
      // The read can take long enough for the grant to lapse: access is checked again before delivery.
      const delivering = this.finalCheck(session, "read", target, binding.workspaceId);
      if (!delivering.ok) return refuse(delivering.reason);
      return { ok: true, result: { chatId, ...window, ...unrecorded,
        ...(includeTranscriptBinding && { binding: { workspaceId: binding.workspaceId, repositoryId: binding.repositoryId, generation: binding.generation } }),
      } };
    }
    const chats = await this.deps.port.listChats(binding.nativeWorkspaceId);
    const after = this.recheck(session, "read", target, binding.workspaceId);
    if (!after.ok) return refuse(after.reason);
    return { ok: true, result: { chats: chats.map(chatResult) } };
  }

  /** Grant, binding and repository approval as they stand now, for a target resolved earlier; the clock is read last. */
  private recheck(
    session: RemotePrincipal, capability: RemoteCapability, target: RemoteResolvedTarget, workspaceId: string | null,
    approved: (repositoryId: string) => boolean = id => this.deps.port.repositoryApproved(id), archived = false,
  ): Allowed {
    if (target.kind === "host") return { ok: false, reason: "invalid-request" };
    const authorized = authorizeRemote(this.deps.grant(session.controllerId), session, target.repositoryId, capability, this.now());
    if (!authorized.ok) return authorized;
    const refused = this.refusedDevice(session);
    if (refused) return { ok: false, reason: refused };
    const binding = workspaceId ? this.visibleBinding(session, workspaceId, archived) : undefined;
    if (target.kind === "workspace") {
      if (!binding) return { ok: false, reason: "unknown-workspace" };
      if (binding.repositoryId !== target.repositoryId || binding.nativeWorkspaceId !== target.nativeWorkspaceId ||
        binding.generation !== target.bindingGeneration)
        return { ok: false, reason: "binding-changed" };
    }
    const access = this.access(session, target.repositoryId, capability, binding);
    if (!access.ok) return access;
    if (!approved(target.repositoryId)) return { ok: false, reason: "repository-unavailable" };
    // Approval can run Git for seconds: the grant, and with it its expiry, is read again last.
    if (this.deps.access && (!this.permits(session, target.repositoryId, capability, binding) ||
      (binding && !this.permits(session, target.repositoryId, "read", binding)))) return { ok: false, reason: "capability-not-granted" };
    return authorizeRemote(this.deps.grant(session.controllerId), session, target.repositoryId, capability, this.now());
  }

  /**
   * Who may sign this computer's agents in and say which run here: on an organization's computer its administrators,
   * elsewhere the owner's own devices. A device limited to repositories without Run agent may not, whoever holds it. On a
   * computer nobody enrolled that is all a device says of its owner, so it needs what an agent there needs.
   */
  private managesAgents(session: RemotePrincipal): boolean {
    if (!this.answers(session).ok) return false;
    const grant = this.deps.grant(session.controllerId)!;
    const granted = [...Object.values(grant.repositories), ...(grant.preparation ? [grant.preparation.capabilities] : [])];
    const needed: readonly RemoteCapability[] = this.deps.access ? ["run-agent"] : REMOTE_AGENT_CAPABILITIES;
    return this.administersSignIns(session) && ((!granted.length && !!this.deps.access) || granted.some(held => needed.every(name => held.includes(name))));
  }

  private hostGrant(session: RemotePrincipal): RemoteGrant | undefined {
    const grant = this.deps.grant(session.controllerId);
    return grant && this.managesAgents(session) ? { ...grant, manageAgents: true } : grant;
  }

  /** `recheck` for any operation, one on the host itself included. */
  private standing(
    session: RemotePrincipal, authority: RemoteCapability | RemoteHostPermission, target: RemoteResolvedTarget, workspaceId: string | null, archived = false,
  ): Allowed {
    if (!isRemoteHostPermission(authority)) return this.recheck(session, authority, target, workspaceId, undefined, archived);
    const refused = this.refusedDevice(session);
    if (refused) return { ok: false, reason: refused };
    return authorizeRemoteHost(this.hostGrant(session), session, authority, this.now());
  }

  /** What this host can do. It names no workspace, repository or person, and grants nothing. */
  operationCatalog(): OperationCatalog {
    const { port, transcript } = this.deps;
    const terminals = !!port.terminal && (port.terminalsEnabled !== false || (!!this.deps.access && !!port.fullTerminalsEnabled));
    const signIn = !!port.signIn && port.signInEnabled !== false;
    const has: Record<HostFeature, boolean> = {
      handovers: offersHandovers(this.deps), automation: offersHandovers(this.deps) && !!this.deps.automation, standingGithub: this.offersGithub(), approvals: !!this.deps.keptApprovals, handouts: offersHandovers(this.deps) && !!this.deps.handouts, handedWork: offersHandovers(this.deps), scripts: !!this.deps.scripts, previews: !!this.deps.previews, publishing: this.deps.access ? !!this.deps.github : !!port.publishingEnabled, preparation: this.offersPreparation(),
      terminals, terminalCommands: terminals && !!port.terminalCommandsEnabled, signIn, terminalUse: terminals || (signIn && !!port.terminal),
      names: !!port.renameChat, rewinds: !!this.deps.rewinds && !!port.forgetSession && !!this.prompts, archive: !!this.deps.archives, agents: !!port.listAgents, chatAgent: !!port.chatAgent, choices: !!port.setChatMode && !!port.setChatModel,
      hostAgents: !!port.hostAgents, hostUpdate: !!this.deps.update, hostSpaces: !!port.spaceState, storedHistory: !!port.openHistory, history: !!transcript && !port.openHistory, attachments: !!this.deps.attachments, checkoutReads: !!port.readCheckout, checkoutWrites: !!port.changeCheckout,
    };
    const catalog = hostOperationCatalog(new Set((Object.keys(has) as HostFeature[]).filter(feature => has[feature])));
    if (!port.macOwner) return catalog;
    return { operations: catalog.operations.map(row => MAC_OPERATIONS.has(row.operation) ? row : {
      operation: row.operation, revision: row.revision, state: "unavailable", reason: "not-on-this-placement",
    }) };
  }

  /** What "Always" names for this repository: its project, or itself where there are none. */
  private automationPlace(controllerId: string, repositoryId: string): HostAutomation["projects"][number] | undefined {
    const { access, port } = this.deps, member = access?.member(controllerId, repositoryId);
    if (!member) return undefined;
    if (member.projectId === null) return { projectId: repositoryId, revision: null, name: port.repositoryName?.(repositoryId) || repositoryId };
    return access?.projects?.(controllerId)?.find(row => row.projectId === member.projectId);
  }

  /** This device's person, their choice as it counts now, and what it can name. Undefined for one who may run no agent here. */
  private automationOf(session: RemotePrincipal): { accountId: string; automation: HostAutomation } | undefined {
    if (!this.answers(session).ok) return undefined;
    const { access } = this.deps, { controllerId } = session, grant = this.deps.grant(controllerId);
    const repositories = remoteRepositoriesWith(grant, session, ["run-agent"], this.now()).filter(id => this.permits(session, id, "run-agent"));
    const accountId = repositories.map(id => access?.member(controllerId, id)?.accountId).find(Boolean);
    if (!accountId) return undefined;
    const projects = new Map(repositories.flatMap(id => this.automationPlace(controllerId, id) ?? []).map(place => [place.projectId, place])), own = access?.projects?.(controllerId) ?? null;
    let setting = this.deps.automation?.read(accountId)?.setting ?? null;
    if (setting?.agents === "always") {
      // A project they lost, or lost and have again, isn't theirs to let anybody into by an old choice.
      const chosen = setting.projects.filter(row => !own || own.some(({ projectId, revision }) => projectId === row.projectId && revision === row.revision));
      setting = chosen.length ? { ...setting, cloud: setting.cloud && !!this.letsCloudIn(accountId), projects: chosen } : { agents: "ask" };
    }
    return { accountId, automation: { setting, kind: own ? "projects" : "repositories", projects: [...projects.values()].slice(0, 200), administrator: access?.elsewhere ?? null,
      fromServer: this.takesHandovers() && (this.deps.heardFromServer?.() ?? true), fromComputers: true } };
  }

  /**
   * The app that let work from Cloud in for this person, while it may run agents here itself: in this repository, or in any.
   * Such work starts with its rights and no others.
   */
  private letsCloudIn(accountId: string, repositoryId?: string): RemotePrincipal | null {
    const chosen = this.deps.automation?.read(accountId), grant = chosen && this.deps.grant(chosen.controllerId);
    if (!grant || chosen.setting.agents !== "always" || !chosen.setting.cloud) return null;
    const app = { hostId: this.deps.hostId, profileId: this.deps.profileId, controllerId: chosen.controllerId, grantEpoch: grant.epoch };
    const may = (id: string) => this.accountCurrent({ controllerId: app.controllerId, accountId }, id) && this.permits(app, id, "run-agent");
    return remoteRepositoriesWith(grant, app, ["run-agent"], this.now()).some(id => (repositoryId === undefined || id === repositoryId) && may(id)) ? app : null;
  }

  /** The person's choice for work in this repository, as the shared rule asks for it. Cloud counts only under the app that let it in. */
  private automationFor(accountId: string, controllerId: string, repositoryId: string): RemoteAutomation | null {
    const setting = this.deps.automation?.read(accountId)?.setting ?? null;
    if (setting?.agents !== "always") return setting;
    const place = this.automationPlace(controllerId, repositoryId);
    return place && setting.projects.some(row => row.projectId === place.projectId && row.revision === place.revision)
      ? { agents: "always", cloud: setting.cloud && this.letsCloudIn(accountId, repositoryId)?.controllerId === controllerId, computers: setting.computers, projects: [{ projectId: repositoryId, revision: place.revision }] } : { agents: "ask" };
  }

  private chooseAutomation(session: RemotePrincipal, setting: RemoteAutomation): z.infer<(typeof HOST_AUTOMATION_CHANGES)["hostAutomation.set"]["result"]> {
    const { automation } = this.deps, shown = this.automationOf(session);
    if (!automation || !shown) throw new AccessChanged("capability-not-granted");
    const { accountId, automation: { setting: before, projects } } = shown;
    // What another of their apps chose may stay, also where this one can't run agents.
    const known = [...projects, ...(before?.agents === "always" ? before.projects : [])];
    if (setting.agents === "always" && !setting.projects.every(row => known.some(({ projectId, revision }) => projectId === row.projectId && revision === row.revision)))
      throw new AccessChanged("capability-not-granted");
    automation.save(accountId, session.controllerId, setting, this.now());
    if (setting.agents === "disabled") this.endHandovers("disabled", accountId);
    return { saved: true };
  }

  /** `git` and `gh` with GitHub through Zeros: on a person's own computer only. */
  private offersGithub(): boolean {
    return !!this.deps.standing && !!this.deps.github && this.deps.access?.machine?.kind === "personal";
  }

  /** The repositories with a name on GitHub that this device may push to. */
  private pushable(session: RemotePrincipal): { repositoryId: string; project: string }[] {
    return this.offersGithub() ? this.published(session) : [];
  }

  private published(session: RemotePrincipal): { repositoryId: string; project: string }[] {
    const { github, grant } = this.deps;
    if (!this.answers(session).ok) return [];
    return remoteRepositoriesWith(grant(session.controllerId), session, ["push-publish"], this.now()).flatMap(repositoryId => {
      const project = this.permits(session, repositoryId, "push-publish") && github?.project(repositoryId);
      return project ? [{ repositoryId, project }] : [];
    });
  }

  private changeGithub(session: RemotePrincipal, operation: keyof typeof HOST_GITHUB_CHANGES, params: unknown): { until: number } | { ended: true } {
    const { standing } = this.deps, own = this.pushable(session);
    if (!standing || !own.length) throw new AccessChanged("capability-not-granted");
    if (operation === "hostGithub.end") {
      standing.end();
      return { ended: true };
    }
    const signed = (params as z.infer<(typeof HOST_GITHUB_CHANGES)["hostGithub.allow"]["params"]>).standing;
    const kept = standing.allow(session.controllerId, signed, own.map(row => row.project));
    if (!kept) throw new HostFailure("host-operation-failed");
    return kept;
  }

  private async approvalsOf(session: RemotePrincipal, accountId: string): Promise<HostApproval[]> {
    const { port, keptApprovals } = this.deps, titles = new Map<string, string | null>(), rows = keptApprovals!.list(accountId);
    for (const id of new Set(rows.flatMap(row => row.workspaceId ?? []))) {
      const binding = this.visibleBinding(session, id);
      for (const chat of binding ? await port.listChats(binding.nativeWorkspaceId).catch(() => []) : []) titles.set(chat.chatId, chat.title);
    }
    return rows.map(({ approvalId, provider, text, repositoryId, chatId }) => ({
      approvalId, provider, text, repository: (port.repositoryName?.(repositoryId) || repositoryId).slice(0, 256),
      ...(chatId && { chat: { title: titles.get(chatId)?.slice(0, 256) ?? null } }),
    }));
  }

  /**
   * What the person who writes in this turn said yes to for longer than once. Not for work that another agent handed over:
   * nobody of theirs wrote it.
   */
  private approvalsFor(session: RemotePrincipal, { accountId }: HostSender, turn: { operationId: string; workspaceId: string; chatId: string; repositoryId: string }, provider: string | null | undefined): TurnApprovals | undefined {
    const { keptApprovals } = this.deps, { workspaceId, chatId, repositoryId } = turn;
    if (!keptApprovals || !accountId || !provider || this.fromElsewhere(turn.operationId)) return undefined;
    const place = { accountId, repositoryId, provider, workspaceId, chatId };
    return { allowed: () => this.actsFreely(session, workspaceId), rules: () => keptApprovals.rules(place), keep: (offer, controllerId) => keptApprovals.keep(place, offer, controllerId) };
  }

  /** Whether this device's person may say yes for longer than once in this workspace now. */
  keepsApprovals(session: RemotePrincipal, workspaceId: string): boolean {
    return !!this.deps.keptApprovals && this.actsFreely(session, workspaceId);
  }

  /** Work that another of the person's computers sent here, through their app: for exactly that computer and person, by its number. */
  private async readHandedWork(session: RemotePrincipal, operation: keyof typeof HANDED_WORK_READS, params: unknown): Promise<HostResult> {
    const { handovers } = this.deps, accountId = this.automationOf(session)?.accountId;
    if (!handovers || !offersHandovers(this.deps)) return refuse("not-available");
    if (!accountId) return refuse("capability-not-granted");
    const asked = HANDED_WORK_READS[operation].params.parse(params) as { handoverId: string; from: string }, { handoverId } = asked, own = handovers.sentBy(handoverId, asked.from, accountId);
    if (operation === "agent.handoverStop") {
      let said = own ? await this.stopHandover(handoverId) : null;
      // Its end was on its way already, which takes a moment.
      for (let tries = 0; own && !said && tries < STOP_TRIES; tries++) { await new Promise(resolve => { setTimeout(resolve, STOP_AGAIN_MS).unref?.(); }); said = await this.stopHandover(handoverId); }
      return own && !said ? hostFailed() : { ok: true, result: HANDED_WORK_READS[operation].result.parse({ stop: said && (said.stop ?? "over") }) };
    }
    const { known, waitMs, ends } = HANDED_WORK_READS[operation].params.parse(params);
    const work = { standing: (id: string) => { const now = this.handoverStanding(id); return now && { state: now.state, reason: now.reason, chat: now.chat, result: now.result, ...(ends && { endedAt: now.endedAt }) }; }, watch: (changed: (id: string) => void) => this.watchHandovers(changed) };
    return { ok: true, result: HANDED_WORK_READS[operation].result.parse({ standing: own ? await standingOnce(work, handoverId, known, waitMs) : null }) };
  }

  /** One connection of an app that can carry work. It takes no other device's or person's word. */
  openHandouts(session: RemotePrincipal, send: (frame: HandoutFrame) => void): { read(request: unknown): HostResult; close(): void } | undefined {
    const { handouts } = this.deps;
    if (!handouts || !offersHandovers(this.deps)) return undefined;
    let app: HandoutApp | undefined;
    const close = () => { if (app) handouts.gone(app); app = undefined; };
    return { close, read: request => {
      const parsed = ReadEnvelopeSchema.safeParse(request), operation = parsed.data?.operation as HandoutRead, spec = HANDOUT_READS[operation];
      const params = parsed.success ? spec.params.safeParse(parsed.data.params ?? {}) : undefined;
      if (!parsed.success || !params?.success) return refuse("invalid-params");
      if (!samePrincipal(parsed.data.principal, session)) return refuse("identity-changed");
      const { destination } = parsed.data, accountId = this.automationOf(session)?.accountId;
      if (destination?.kind !== "host" || destination.hostId !== session.hostId) return refuse("invalid-request");
      if (!accountId || (app && app.accountId !== accountId)) { close(); return refuse("capability-not-granted"); }
      if (operation === "handout.open") {
        const { follows, ends, goOn } = params.data as { follows?: true; ends?: true; goOn?: true };
        app ??= { accountId, follows: !!follows, ends: !!ends, ...(goOn && { goOn: workspaceId => this.mayRunIn(session, workspaceId) }), send: frame => { if (this.automationOf(session)?.accountId === accountId) send(frame); } };
        const asks = handouts.open(app);
        // It hears the answer first, so that this app knows its line before it is asked.
        if (app.ends) setImmediate(() => void this.workOver?.opened(accountId).catch(() => {}));
        return { ok: true, result: HANDOUT_READS[operation].result.parse({ asks }) };
      }
      if (!app) return refuse("not-available");
      if (operation === "handout.press") { const { askId, yes } = params.data as { askId: string; yes: boolean }; return { ok: true, result: { go: handouts.press(app, askId, yes) } }; }
      const { askId, answer } = params.data as Extract<typeof params.data, { answer: unknown }>;
      return { ok: true, result: { taken: handouts.answer(app, askId, answer) } };
    } };
  }

  /**
   * One app's line to pages that run here. Whoever may press Run in a workspace may open them, by that same answer: it is
   * asked for each connection, and again for as long as one is open.
   */
  openPreviews(session: RemotePrincipal, line: Pick<PreviewLine, "send" | "room" | "relayed">): PreviewChannel & { read(request: unknown): HostResult } | undefined {
    const { previews, access } = this.deps;
    if (!previews || !access) return undefined;
    const asks = (workspaceId: string): { account: string; binding: RemoteWorkspaceBinding } | { reason: PreviewWord } => {
      const refused = this.refusedDevice(session);
      if (refused) return { reason: refused };
      const binding = this.visibleBinding(session, workspaceId);
      if (!binding) return { reason: "no-workspace" };
      const reason = this.keepsPages(session, binding);
      if (reason) return { reason };
      const account = access.member(session.controllerId, binding.repositoryId)?.accountId;
      return account ? { account, binding } : { reason: "not-a-member" };
    };
    const why = (workspaceId: string, otherwise: PreviewWord) => { const now = asks(workspaceId); return "reason" in now ? now.reason : otherwise; };
    const channel = previews.open({ ...line, who: asks, others: account => access.others?.(account) ?? false, right: async workspaceId => {
      const now = asks(workspaceId);
      if ("reason" in now) return now;
      const scope = await this.scriptScope(session, workspaceTarget(now.binding), workspaceId, "run", true);
      if (!scope) return { reason: why(workspaceId, "failed") };
      return { ...(scope.space && { space: { native: scope.native, account: scope.account } }), refused: () => scope.current() && scope.launch() ? null : why(workspaceId, "failed") };
    } });
    return { take: channel.take.bind(channel), close: channel.close.bind(channel), read: request => {
      const parsed = ReadEnvelopeSchema.safeParse(request), spec = PREVIEW_READS["previews.open"];
      if (!parsed.success || !spec.params.safeParse(parsed.data.params).success) return refuse("invalid-params");
      if (!samePrincipal(parsed.data.principal, session)) return refuse("identity-changed");
      const { destination } = parsed.data, standing = this.answers(session);
      if (destination?.kind !== "host" || destination.hostId !== session.hostId) return refuse("invalid-request");
      return standing.ok ? { ok: true, result: spec.result.parse({ version: 1 }) } : refuse(standing.reason);
    } };
  }

  /** Why somebody may open no page of a workspace: what keeps them from pressing Run there. Null: they may. */
  private keepsPages(session: RemotePrincipal, binding: RemoteWorkspaceBinding): Extract<LaunchDecision, { ok: false }>["reason"] | null {
    const run = this.launchDecision(session, binding, "run");
    if (!run.ok) return run.reason;
    return run.shell === "full" || (run.shell === "space" && this.deps.previews?.spaces) ? null : "isolation-unavailable";
  }

  /** What waits here from agents elsewhere won't start: for one person, or for everybody. What runs goes on. */
  private endHandovers(reason: "disabled" | "administrator", accountId?: string): void {
    const { handovers } = this.deps;
    if (!handovers) return;
    this.endQuestions(reason, handovers.open(accountId));
    this.prompts?.withdraw(operationId => this.fromElsewhere(operationId, accountId));
  }

  /** A yes that comes later finds nothing: whoever sent the work may send it again, which asks anew. */
  private endQuestions(reason: HandoversEnd, questions: readonly { handoverId: string }[]): void {
    if (!questions.length) return;
    this.onHandoversEnd?.(reason, questions.map(({ handoverId }) => handoverId));
    for (const { handoverId } of questions) {
      this.deps.handovers!.forget(handoverId);
      this.handoverChanged(handoverId);
    }
  }

  /** Questions to people who may no longer run agents there. A pause, or a list that is too old, takes that from nobody. */
  private endLostQuestions(): void {
    if (!this.deps.handovers || !this.knowsPeople()) return;
    try { this.endQuestions("no-access", this.deps.handovers.open().filter(({ accountId, goal }) => goal && this.lostAccess(accountId, goal))); }
    catch { /* The next look tries again, and until then every yes is refused. */ }
  }

  /** Another list decides from here on. */
  elsewhereChecked(): void { if (this.deps.access?.elsewhere === "disabled") this.endHandovers("administrator"); }

  /** Where a document's work goes, as `app` sees it: the workspace there, or the repository for one this host makes for it. */
  private handoverPlace(app: RemotePrincipal, handover: AgentHandover): { place: WorkspaceTarget | Extract<RemoteResolvedTarget, { kind: "repository" }>; destination: string | null } | undefined {
    const workspaceId = handoverWorkspace(handover), { to } = handover;
    if (workspaceId === null) return to.kind === "new-chat" ? { place: { kind: "repository", repositoryId: to.projectId }, destination: null } : undefined;
    const binding = this.visibleBinding(app, workspaceId);
    return binding && { place: workspaceTarget(binding), destination: workspaceId };
  }

  /** Whether this host asks Zeros' server for new work that agents hand to it. */
  takesHandovers(): boolean {
    return !!this.deps.fromServer && offersHandovers(this.deps) && !!this.deps.automation && this.deps.access?.elsewhere !== "disabled";
  }

  /**
   * Whether this host can tell now who may do what. While Zeros paused connections, or its list of people is missing or too
   * old, it can't, and nobody lost anything: what arrives then waits, and is never refused for that.
   */
  knowsPeople(): boolean {
    const refusal = this.deps.access?.refusal("");
    return refusal !== undefined && refusal !== "remote-access-paused" && refusal !== "directory-required" && refusal !== "directory-expired";
  }

  /**
   * Whether this app may answer for work that came through Zeros' server (server-handovers.ts), and start it: paired here, listed
   * as the person who began the chain, and allowed to run agents there now, and to make a workspace for a new one.
   */
  mayAnswerHandover(app: RemotePrincipal, handover: AgentHandover): boolean {
    const at = offersHandovers(this.deps) ? this.handoverPlace(app, handover) : undefined;
    if (!at) return false;
    const { place, destination } = at, { to } = handover, may = (capability: RemoteCapability) => this.finalCheck(app, capability, place, destination).ok;
    return this.deps.access?.member(app.controllerId, place.repositoryId)?.accountId === handover.startedBy.accountId && may("run-agent") && may("read") &&
      (to.kind === "chat" || to.workspace.kind === "existing" || may("create-workspace"));
  }

  /** Who decides about such work before anybody answered: the app that let work from Cloud in, or else the first of `apps` that may. */
  handoverApp(handover: AgentHandover, apps: readonly RemotePrincipal[]): RemotePrincipal | null {
    const { to } = handover, workspaceId = handoverWorkspace(handover);
    const repositoryId = workspaceId === null ? (to.kind === "new-chat" ? to.projectId : undefined) : this.deps.bindings.get(workspaceId)?.repositoryId;
    const cloud = repositoryId ? this.letsCloudIn(handover.startedBy.accountId, repositoryId) : null;
    return [...(cloud ? [cloud] : []), ...apps].find(app => this.mayAnswerHandover(app, handover)) ?? null;
  }

  /** Operations this host makes itself for work that Zeros' server passed on. */
  private readonly passing = new Set<string>();
  /** Such work being decided, by its number, and what its sender stopped meanwhile, before this host had a record of it. */
  private readonly sending = new Map<string, number>();
  private readonly halted = new Set<string>();
  private readonly watching = new Set<(handoverId: string) => void>();
  /** Numbers whose standing may have changed, each told once after what changed it. */
  private changedHandovers: Set<string> | null = null;
  /** Told before questions that wait here for a person's answer end, by the numbers of their work. */
  onHandoversEnd?: (reason: HandoversEnd, handoverIds: readonly string[]) => void;

  /**
   * Work that came through Zeros' server, as if `app` had sent it over its own line: the same operation, receipt and checks,
   * decided and started with that app's rights. `agreed`: it carries the person's yes, signed by `app`.
   * `not-allowed`: this app can't stand for it; `failed`: it can't start here; `unavailable`: try again.
   */
  async passedOn(operationId: string, handover: AgentHandover, app: RemotePrincipal, agreed: boolean): Promise<AgentHandoverResult | { state: "not-allowed" | "failed" | "unavailable" }> {
    const at = this.mayAnswerHandover(app, handover) ? this.handoverPlace(app, handover) : undefined;
    if (!at) return { state: "not-allowed" };
    const { hostId } = this.deps, params = { handover, agreed };
    const unsigned = at.destination === null
      ? { operationId, principal: app, destination: { kind: "repository" as const, hostId, repositoryId: at.place.repositoryId }, operation: "agent.handoverApart" }
      : { operationId, principal: app, destination: { kind: "workspace" as const, hostId, workspaceId: at.destination }, operation: "agent.handover" };
    const { handoverId } = handover;
    this.passing.add(operationId);
    this.sending.set(handoverId, (this.sending.get(handoverId) ?? 0) + 1);
    try {
      const done = await this.operate(app, { ...unsigned, payloadDigest: this.digest(canonicalRemoteOperationInput(unsigned, params)) }, params);
      if (done.ok) return done.result as AgentHandoverResult;
      const code = done.reason === "failed" ? done.error?.code : done.reason;
      if (code === "outcome-unknown" || code === "host-operation-failed" || code === "not-available") return { state: "unavailable" };
      return { state: code === "invalid-params" || done.reason === "failed" ? "failed" : "not-allowed" };
    } finally {
      this.passing.delete(operationId);
      const left = this.sending.get(handoverId)! - 1;
      if (left) this.sending.set(handoverId, left);
      else {
        this.sending.delete(handoverId);
        // A record of it may have come meanwhile: from now on that says so.
        if (this.halted.delete(handoverId)) this.deps.handovers?.halt(handoverId, this.now());
      }
    }
  }

  /**
   * Where work that came here stands now, by the number it came with, for whoever may ask about it: that is checked before.
   * Null: nothing came by that number, or a question for it ended before it began.
   */
  handoverStanding(handoverId: string): HandoverStanding | null {
    const row = this.deps.handovers?.find(handoverId);
    if (!row) return null;
    const senderStopped = row.stopped_at !== null, of = { reason: null, result: null, personSince: row.person_since > 0, senderStopped, endedAt: row.stopped_at };
    if (!row.chat_id || !row.workspace_id || !row.operation_id) return { state: senderStopped ? "stopped" : "asking", chat: null, ...of };
    const chat = { workspaceId: row.workspace_id, chatId: row.chat_id }, { status, cutOff, begun, waits, closedAt } = this.handedTurn(row.operation_id, row.account_id, row.cut_off);
    if (senderStopped) return { state: "stopped", chat, ...of };
    if (status?.state === "queued" && begun) return { state: "running", chat, ...of };
    if (status?.state !== "running" || !status.turnId) {
      const state = status?.state ?? "dropped";
      return state === "dropped" && row.cut_off === "no-access" ? { ...of, state: "refused", reason: "no-access", chat } : { state, chat, ...of };
    }
    const { turnId } = status;
    if (this.turns.has(turnId)) return { state: [...this.pending.values()].some(ask => ask.turnId === turnId) ? "needs_answer" : "running", chat, ...of };
    // Without its end in the chat yet, that is on its way.
    const ended = this.deps.transcript?.ended?.({ ...chat, turnId });
    return !ended || waits ? { state: "running", chat, ...of } : { chat, ...of, ...handoverEnd(ended, cutOff), endedAt: Math.max(ended.at, closedAt ?? 0) };
  }

  /** The newest turn of work that this message brought: its own, or a later one that a result of what it sent began. `begun`: the
   * later one. `waits`: another one can still come. */
  private handedTurn(operationId: string, accountId: string, cutOff: HandoverCutOff | null) {
    const own = this.deps.promptStore?.status(operationId), after = own?.state === "running" ? this.deps.sentWork?.after(operationId, this.now()) : undefined;
    // One that left the queue before it began changed nothing.
    const later = after?.told.map(told => ({ ...told, status: this.deps.promptStore?.status(told.operationId) })).filter(({ status }) => status && status.state !== "dropped").at(-1);
    return { operationId: later?.operationId ?? operationId, status: later?.status ?? own, cutOff: later ? later.cutOff : cutOff, begun: !!later,
      waits: !!after?.waits && !this.workOver?.off(accountId), closedAt: after?.closedAt ?? null };
  }

  /**
   * The stop of the agent that handed this work over, for whoever may ask it: that is checked before. What didn't begin never
   * does, also after a restart; what waits leaves its chat's queue, and a turn ends. Nothing ends once a person wrote in that
   * chat since, and the chat is never held as stopped by a person. `stop` is null for work that had ended before. Null: it
   * couldn't be ended now.
   */
  async stopHandover(handoverId: string): Promise<{ stop: "ended" | "person-since" | null; standing: HandoverStanding | null } | null> {
    const { handovers } = this.deps, now = this.handoverStanding(handoverId);
    const ended = () => {
      // Neither does a result of what it sent itself start it again.
      const row = handovers?.find(handoverId);
      if (row?.chat_id && row.operation_id) this.workOver?.stopped(row.chat_id, [row.operation_id, ...this.deps.sentWork?.after(row.operation_id, this.now()).told.map(told => told.operationId) ?? []]);
      handovers?.halt(handoverId, this.now());
      this.handoverChanged(handoverId);
      return { stop: "ended" as const, standing: this.handoverStanding(handoverId) };
    };
    if (!now || now.state === "asking") {
      if (!now && this.sending.has(handoverId)) this.halted.add(handoverId);
      return ended();
    }
    if (now.senderStopped || (now.state !== "queued" && now.state !== "running" && now.state !== "needs_answer")) return { stop: null, standing: now };
    if (now.personSince) return { stop: "person-since", standing: now };
    const row = handovers!.find(handoverId)!, { operationId, status, waits } = this.handedTurn(row.operation_id!, row.account_id, null);
    if (status?.state === "queued") {
      this.prompts?.withdraw(id => id === operationId);
      return this.deps.promptStore?.status(operationId)?.state === "dropped" ? ended() : null;
    }
    const turnId = status!.turnId!, turn = this.turns.get(turnId);
    // Its turn is over, and it only waited for other work.
    if (!turn && waits && this.deps.transcript?.ended?.({ ...now.chat!, turnId })) return ended();
    // Without the turn here its end is on its way, and a person's Stop that is ending it stays theirs.
    if (!turn || this.prompts?.stopped(turnId)) return null;
    // Held as stopping first: a turn whose provider is still opening never begins.
    this.prompts?.halt(turnId);
    const starting = !!turn.queued && this.starting.has(turnId);
    let done = false;
    try {
      const result = await this.deps.port.cancelTurn({ nativeWorkspaceId: turn.nativeWorkspaceId, chatId: turn.chatId, turnId, ...(this.deps.port.macOwner && { owner: true as const }) });
      done = starting || result.cancelled === true;
    } finally {
      if (!done) this.prompts?.halt(turnId, false);
    }
    return done ? ended() : null;
  }

  /** Told the number of work handed over here whenever where it stands may have changed, and nothing else of it. Returns its end. */
  watchHandovers(listener: (handoverId: string) => void): () => void {
    this.watching.add(listener);
    return () => { this.watching.delete(listener); };
  }

  /**
   * Where this person's agents may send work here, as their apps paired here may (their side's `computer.list` counts the same):
   * each repository that one of them may run agents in and read now, whether one may make a workspace there, and the kinds of
   * agent that can start. None while the person turned it off, and none, without saying so of the person, under an
   * administrator's rule against it.
   */
  async handoverRepositories(accountId: string, apps: readonly RemotePrincipal[]): Promise<{ disabled: boolean; repositories: { repositoryId: string; name: string; newWorkspaces: boolean }[]; agents: RemoteAgentProvider[] }> {
    if (this.deps.automation?.read(accountId)?.setting.agents === "disabled") return { disabled: true, repositories: [], agents: [] };
    if (this.deps.access?.elsewhere === "disabled") return { disabled: false, repositories: [], agents: [] };
    const named = new Map<string, { repositoryId: string; name: string; newWorkspaces: boolean }>(), theirs: RemotePrincipal[] = [];
    for (const app of apps) {
      if (!this.answers(app).ok) continue;
      for (const repositoryId of remoteRepositoriesWith(this.deps.grant(app.controllerId), app, ["run-agent", "read"], this.now())) {
        const place = { kind: "repository" as const, repositoryId }, may = (capability: RemoteCapability) => this.finalCheck(app, capability, place, null).ok;
        if (this.deps.access?.member(app.controllerId, repositoryId)?.accountId !== accountId || !may("run-agent") || !may("read")) continue;
        if (!theirs.includes(app)) theirs.push(app);
        named.set(repositoryId, { repositoryId, name: this.deps.port.repositoryName?.(repositoryId) || repositoryId,
          newWorkspaces: !!named.get(repositoryId)?.newWorkspaces || may("create-workspace") });
      }
    }
    const app = theirs[0], listed = app && await this.read(app, { principal: app, operation: "agents.list", params: {} }).catch(() => null);
    const agents = listed?.ok ? (listed.result as RemoteAgentsList).agents.filter(row => row.allowed && !row.unavailable.length).map(row => row.provider) : [];
    return { disabled: false, repositories: [...named.values()], agents };
  }

  private handoverChanged(handoverId: string | undefined): void {
    if (!handoverId || !this.watching.size) return;
    if (this.changedHandovers) {
      this.changedHandovers.add(handoverId);
      return;
    }
    const changed = this.changedHandovers = new Set([handoverId]);
    queueMicrotask(() => {
      this.changedHandovers = null;
      for (const id of changed) for (const listener of [...this.watching]) {
        try { listener(id); } catch { /* Whoever listens asks again later. */ }
      }
    });
  }

  /** This message, and where it only told of results: the ones whose turns had sent that work, back to the first. */
  private origins(operationId: string): string[] { return this.deps.sentWork?.origins(operationId) ?? [operationId]; }

  /** Whether another agent wrote this message, or this host, to tell of a result: nobody puts other words into its place. */
  private byAgents(operationId: string): boolean { return !!this.deps.handovers?.byOperation(operationId) || this.origins(operationId).length > 1; }

  /** Whether this message carries work that an agent elsewhere handed over, or a result of what that work had sent: for this person, or for anybody. */
  private fromElsewhere(operationId: string, accountId?: string): boolean {
    return this.origins(operationId).some(id => this.deps.handovers?.carries(id, accountId));
  }

  private messageChanged(operationId: string): void {
    if (!this.watching.size) return;
    try { for (const id of this.origins(operationId)) this.handoverChanged(this.deps.handovers?.byOperation(id)); }
    catch { /* Only a signal, which no chat waits for. Whoever listens looks at all of it again before asking Zeros. */ }
  }

  private turnChanged(turn: Turn | undefined): void {
    if (turn) this.messageChanged(turn.queued?.sender.operationId ?? turn.operationId);
  }

  /** A person wrote in this chat: the work there is theirs from now on. */
  private personWrote(chatId: string, accountId: string | null): void {
    this.workOver?.wrote(chatId);
    for (const handoverId of this.deps.handovers?.person(chatId, accountId, this.now()) ?? []) this.handoverChanged(handoverId);
  }

  /** Whether this device could write to an agent in that workspace now. */
  private mayRunIn(session: RemotePrincipal, workspaceId: string): boolean {
    const binding = this.trustedBinding(workspaceId), target = binding && workspaceTarget(binding);
    return !!target && (["run-agent", "read"] as const).every(capability => this.finalCheck(session, capability, target, workspaceId).ok);
  }

  /** The device from which a chat's person last wrote there, or whose app brought work into it. What an agent starts by itself runs with its rights. */
  private lastDevice({ workspaceId, chatId, accountId }: AskingChat): RemotePrincipal | null {
    const controllerId = this.deps.sentWork?.device(workspaceId, chatId, accountId), epoch = controllerId && this.deps.grant(controllerId)?.epoch;
    return epoch ? { hostId: this.deps.hostId, profileId: this.deps.profileId, controllerId, grantEpoch: epoch } : null;
  }

  /** Whether this chat can go on by itself now for this person, with the rights that they have at this moment. `sentIn`: with what this message's turn had sent. */
  private goesOnFor(chat: AskingChat & { sentIn?: string }): "now" | "later" | "never" {
    const { chatId, workspaceId, accountId, sentIn } = chat, binding = this.trustedBinding(workspaceId), app = this.lastDevice(chat);
    if (!binding || !app) return "never";
    const off = this.deps.access?.elsewhere === "disabled" || this.deps.automation?.read(accountId)?.setting.agents === "disabled";
    if (off && sentIn !== undefined && this.fromElsewhere(sentIn)) return "never";
    if (this.queueClosed || !this.prompts || this.directoryPending(app.controllerId)) return "later";
    const target = workspaceTarget(binding), may = (capability: RemoteCapability) => this.finalCheck(app, capability, target, workspaceId).ok;
    if (!this.accountCurrent({ controllerId: app.controllerId, accountId }, binding.repositoryId) || !may("run-agent") || !may("read")) return "never";
    return this.prompts.busy({ chatId, workspaceId, target }) || this.localPriority.has(chatId) || this.deps.handovers?.stopped(chatId) ||
      [...this.turns.values()].some(turn => turn.chatId === chatId) ? "later" : "now";
  }

  /** The same operation, receipt and checks as a message from that device, in the mode that the chat has now. */
  private async goOn(chat: AskingChat, prompt: string, operationId: string, record: () => void): Promise<boolean> {
    const app = this.lastDevice(chat), { chatId, workspaceId } = chat;
    if (!app) return true;
    const params = { chatId, prompt }, unsigned = { operationId, principal: app, destination: { kind: "workspace" as const, hostId: this.deps.hostId, workspaceId }, operation: "AGENT_PROMPT" };
    this.tellingOver.set(operationId, record);
    try {
      const done = await this.operate(app, { ...unsigned, payloadDigest: this.digest(canonicalRemoteOperationInput(unsigned, params)) }, params);
      return done.ok || done.error?.code !== "agent-unavailable";
    } finally { this.tellingOver.delete(operationId); }
  }

  /** New chats for handed over work that are being made: its number, and its chain. */
  private readonly handing = new Map<string, string>();
  private readonly answering = new Map<string, Promise<AgentHandoverResult>>();
  /** One answer after the other for one piece of work: two yeses at once must not both make a workspace for it. */
  private async takeHandover(...input: Parameters<HostAdapter["handOver"]>): Promise<AgentHandoverResult> {
    const { handoverId } = input[1].handover, before = this.answering.get(handoverId);
    const mine = (async () => {
      await before?.catch(() => {});
      return this.handOver(...input);
    })();
    this.answering.set(handoverId, mine);
    try { return await mine; } finally { if (this.answering.get(handoverId) === mine) this.answering.delete(handoverId); }
  }

  /**
   * Work from an agent elsewhere. This host decides, with the shared rule and what it knows itself; the line only vouches for
   * the person. When the answer is `ask`, their app shows the question and sends the same document again with their yes.
   */
  private async handOver(operationId: string, { handover, agreed, carried }: HandoverParams, place: RemoteResolvedTarget, session: RemotePrincipal, destination: string | null,
    passedOn = false): Promise<AgentHandoverResult> {
    const { handovers, port } = this.deps, prompts = this.prompts, { handoverId, to, startedBy: { chat: first } } = handover;
    if (!handovers || !prompts || this.queueClosed || place.kind === "host") throw new HostFailure("host-operation-failed");
    const { repositoryId } = place, sender = this.sender(session, repositoryId, operationId), known = handovers.find(handoverId);
    // Another person's number: theirs stays unsaid, and this one can't be taken.
    if (known && known.account_id !== sender.accountId) return { state: "refused", reason: "other-person" };
    const begun = (): AgentHandoverResult | null => {
      const row = handovers.find(handoverId);
      return row?.chat_id ? { state: this.deps.promptStore?.status(row.operation_id!)?.state ?? "dropped", workspaceId: row.workspace_id!, chatId: row.chat_id } : null;
    };
    const before = begun();
    if (before) return before;
    // Its sender stopped it: nothing starts, and nobody is asked again.
    const halted = () => { if (this.halted.has(handoverId) || handovers.find(handoverId)?.stopped_at != null) throw new HostFailure("host-operation-failed"); };
    halted();
    const chatId = to.kind === "chat" ? to.chat.chatId : handoverId;
    // What takes time comes first: between the decision and the start of work in a chat that is there, nothing can change.
    const there = await port.chatWorkspace(chatId), own = to.kind === "chat" && place.kind === "workspace" && there === place.nativeWorkspaceId &&
      (!carried || (handover.from.chat.at === "computer" && handovers.workedIn(chatId, handover.from.chat.computerId, sender.accountId ?? "")));
    // Whoever hands work over is told only of agents that can start now, and couldn't sign one in here.
    const ready = !port.agentAvailable || await port.agentAvailable(chatId, to.kind === "chat" ? undefined : to.provider, true);
    const model = to.kind === "chat" || to.model === null || !ready ? null : port.modelThere ? await port.modelThere(to.provider, to.model, to.effort ?? undefined) : to.effort === null ? to.model : null;
    // Which model an effort without one would be for, nobody knows here.
    const available = ready && (to.kind === "chat" || (to.model === null ? to.effort === null : model !== null));
    this.assertAccess(session, "run-agent", place, destination);
    this.assertAccess(session, "read", place, destination);
    // Its number names the new chat, so it can't be one that somebody made otherwise.
    if (to.kind === "new-chat" && there !== null && !known) throw new HostFailure("chat-unavailable");
    const saved = port.chatChoice?.(chatId), chain = agentChainId(first);
    const works = (id: string) => prompts.works(id) || [...this.turns.values()].some(turn => turn.chatId === id);
    const level = own ? handoverLevel(port.chatProvider?.(chatId) ?? null, saved?.modeId ?? null) : null;
    if (own && !level) return { state: "refused", reason: "not-possible" };
    const answer = decideAgentHandover(handover, {
      place: { at: "computer", computerId: this.deps.hostId }, accountId: sender.accountId ?? "", now: this.now(),
      // A project is named by this host's own id for the repository, which the person's app has from it.
      project: { projectId: repositoryId, revision: this.automationPlace(session.controllerId, repositoryId)?.revision ?? null, runAgents: true, createWorkspace: this.finalCheck(session, "create-workspace", place, destination).ok },
      administrator: this.deps.access?.elsewhere ?? null, setting: this.automationFor(sender.accountId ?? "", session.controllerId, repositoryId), ownCloud: false, passedOn, carried: carried ?? null,
      arrived: handovers.arrived(handover, this.now()),
      // A new chat works from the moment it is decided, not only once it is made.
      chainWorking: handovers.chats(handover).filter(works).length + [...this.handing].filter(([id, other]) => id !== handoverId && other === chain).length,
      chat: level ? { mode: level, working: works(chatId), stoppedByPerson: handovers.stopped(chatId),
        answers: first.at === "computer" && first.computerId === this.deps.hostId && first.chatId === chatId } : null,
    });
    if (answer.decision === "no") return { state: "refused", reason: answer.reason };
    const modeId = to.kind === "chat" ? saved?.modeId ?? null : handoverMode(to.provider, to.mode);
    const fresh = to.kind === "new-chat" && to.workspace.kind === "new" ? to.workspace : null;
    const from = HOST_OPERATION_PARAMS["workspace.create"].safeParse(fresh?.baseBranch ? { baseBranch: fresh.baseBranch } : {}), base = from.data?.baseBranch;
    // A workspace here has no name that anyone could give it.
    if (!available || modeId === undefined || !from.success || fresh?.name != null ||
        (to.kind === "new-chat" && !HostModelIdSchema.nullable().safeParse(to.model).success))
      return { state: "refused", reason: "not-possible" };
    const choice = { ...(to.kind === "chat" ? saved : undefined), modeId, modelId: to.kind === "chat" ? saved?.modelId ?? null : model, ...(to.kind === "new-chat" && to.effort && { effort: to.effort }) } as HostPromptChoice;
    if (!known) handovers.arrive(handover, this.now(), { repositoryId, workspaceId: destination });
    if (answer.decision === "ask" && (!agreed || !known)) return { state: "ask" };
    const start = (workspaceId: string, target: WorkspaceTarget): AgentHandoverResult => {
      halted();
      const message: HostPrompt = { workspaceId, chatId, target, sender, grantEpoch: session.grantEpoch, choice,
        prompt: agentHandoverPrompt(handover) };
      // Asked once more: while a chat or a workspace was made, access may have ended, or the person may have turned this off.
      if (this.deps.access?.elsewhere === "disabled") return { state: "refused", reason: "administrator" };
      if (this.automationFor(sender.accountId ?? "", session.controllerId, repositoryId)?.agents === "disabled") return { state: "refused", reason: "disabled" };
      if (!this.promptAllowed(message)) throw new AccessChanged("capability-not-granted");
      const busy = works(chatId);
      const accepted = prompts.send(message, () => {
        if (workspaceId === destination) handovers.made(handoverId, workspaceId);
        handovers.begin(handover, chatId, operationId, busy);
      }, true);
      if (!accepted) throw new HostFailure("queue-full");
      return { state: accepted.state, workspaceId, chatId };
    };
    if (to.kind === "chat") return start(destination!, place as WorkspaceTarget);
    this.handing.set(handoverId, chain);
    this.membershipRevision += 1;
    try {
      let workspaceId = destination ?? known?.workspace_id ?? null;
      if (!workspaceId) {
        await this.freshBase(repositoryId, base, () => this.finalCheck(session, "create-workspace", place, null).ok);
        halted();
        this.assertAccess(session, "create-workspace", place, null);
        workspaceId = await this.create(operationId, repositoryId, base ? { baseBranch: base } : {}, this.seenIn(session, repositoryId));
        handovers.made(handoverId, workspaceId);
      }
      const binding = this.visibleBinding(session, workspaceId);
      if (!binding) throw new AccessChanged("unknown-workspace");
      const target = workspaceTarget(binding);
      halted();
      const claim = await port.upsertChatIfOwnedOrAbsent(target.nativeWorkspaceId, { chatId, agentId: to.provider, choice, ...(to.name !== null && { title: to.name }) });
      if (claim.status !== "saved") throw new HostFailure("chat-unavailable");
      return start(workspaceId, target);
    } finally {
      this.membershipRevision += 1;
      this.handing.delete(handoverId);
    }
  }

  private offersPreparation(): boolean {
    return !!this.deps.port.prepareRepository && this.deps.port.preparationOffered?.() === true;
  }

  /** Whether a session may negotiate `repository-preparation`: the host offers it, and its controller holds the permission. */
  mayPrepareRepositories(session: RemotePrincipal): boolean {
    return !this.refusedDevice(session) &&
      authorizeRemoteHost(this.deps.grant(session.controllerId), session, "prepare-repository", this.now()).ok && this.offersPreparation();
  }

  /**
   * A checkout this controller may already start work in, or a clone. With a
   * directory of accounts and projects (an organization's machine), nothing
   * is cloned: the directory places no new repository in a project, so only
   * what the administrator approved and placed there is offered.
   */
  private async prepareRepository(
    operationId: string, params: z.infer<(typeof HOST_OPERATION_PARAMS)["repository.prepare"]>, session: RemotePrincipal,
  ): Promise<RepositoryPrepareResult> {
    const allowed = () => authorizeRemoteHost(this.deps.grant(session.controllerId), session, "prepare-repository", this.now());
    const before = allowed();
    if (!before.ok) throw new AccessChanged(before.reason);
    if (!this.deps.port.prepareRepository) throw new HostFailure("host-operation-failed");
    const usable = (repositoryId: string) => this.finalCheck(session, "create-workspace", { kind: "repository", repositoryId }, null).ok;
    let prepared: PreparedRepository;
    try {
      prepared = await this.deps.port.prepareRepository({
        operationId, controllerId: session.controllerId, grantEpoch: session.grantEpoch, ...params,
        usable, reuseOnly: !!this.deps.access, personal: this.deps.access?.machine?.kind === "personal",
        permission: () => !this.refusedDevice(session) && allowed().ok ? this.deps.grant(session.controllerId)?.preparation : undefined,
      });
    } catch (error) {
      const after = allowed();
      throw after.ok ? error : new AccessChanged(after.reason);
    }
    if ("choices" in prepared)
      return RepositoryPrepareResultSchema.parse({ state: "choose", choices: prepared.choices.map(id => ({ repositoryId: id, name: id })) });
    const capabilities = this.deps.grant(session.controllerId)?.repositories[prepared.repositoryId];
    return RepositoryPrepareResultSchema.parse({ state: "ready", ...prepared, capabilities });
  }

  /**
   * Grant and binding as they stand now, without repository approval, so it
   * runs no Git: the last check before a change or a delivery, after a
   * `recheck` that verified the repository. The clock is read last.
   */
  private finalCheck(session: RemotePrincipal, capability: RemoteCapability, target: RemoteResolvedTarget, workspaceId: string | null, archived = false): Allowed {
    return this.recheck(session, capability, target, workspaceId, () => true, archived);
  }

  private launchDecision(session: RemotePrincipal, binding: RemoteWorkspaceBinding, launch: "setup" | "run" | "mcp" | "terminal"): LaunchDecision {
    const facts = this.launchFacts(session, binding);
    return facts ? decideLaunch(launch, facts) : { ok: false, reason: "capability-not-granted" };
  }

  private launchFacts(session: RemotePrincipal, binding: RemoteWorkspaceBinding): LaunchFacts | null {
    const { access } = this.deps;
    const person = access?.member(session.controllerId, binding.repositoryId), sharing = access?.sharing(binding);
    if (!person || !sharing || !access) return null;
    const grant = this.deps.grant(session.controllerId);
    const capabilities = person.capabilities.filter(capability =>
      authorizeRemote(grant, session, binding.repositoryId, capability, this.now()).ok);
    return { ...access.launchFacts(session.controllerId, sharing), capabilities };
  }

  /** Whether this device's person may let an agent act without asking in this workspace now. */
  private actsFreely(session: RemotePrincipal, workspaceId: string): boolean {
    const binding = this.visibleBinding(session, workspaceId), facts = binding && this.launchFacts(session, binding);
    return !!facts && mayActFreely(facts);
  }

  /** The same for the list of agents, which names no workspace. Whoever else can edit in one is asked about there. */
  private modesFor(session: RemotePrincipal): NonNullable<Parameters<NonNullable<HostEnginePort["listAgents"]>>[1]> {
    const { access, personModes } = this.deps, facts = access?.launchFacts(session.controllerId, null);
    const grant = this.deps.grant(session.controllerId), accountId = remoteRepositoriesWith(grant, session, ["run-agent"], this.now()).map(id => access?.member(session.controllerId, id)?.accountId).find(Boolean);
    return { free: !!facts && mayActFreely({ ...facts, capabilities: ["read", "edit", "terminal", "run-agent"], untrustedCanEdit: false }),
      last: provider => accountId ? personModes?.last(accountId, provider) ?? null : null };
  }

  /** What a person's own running turn asked before they let it act without asking. */
  private async allowWaiting(turnId: string): Promise<void> {
    for (const asked of [...this.pending.values()]) {
      if (asked.turnId !== turnId || asked.kind !== "permission" || asked.explicit || asked.publish || this.pending.get(asked.requestId) !== asked) continue;
      this.pending.delete(asked.requestId);
      this.turnChanged(this.turns.get(turnId));
      await this.deps.port.answer({ providerRequestId: asked.providerRequestId, kind: "permission", response: { decision: "allow" } }).catch(() => false);
    }
  }

  private async scriptScope(session: RemotePrincipal, target: WorkspaceTarget, workspaceId: string,
    launch: "setup" | "run" | "mcp", start: boolean, archived = false): Promise<ScriptScope | null> {
    const { access, port } = this.deps;
    const { repositoryId, nativeWorkspaceId: native, bindingGeneration: generation } = target;
    const account = access?.member(session.controllerId, repositoryId)?.accountId;
    if (!access || !account || !port.scriptCheckout) return null;
    const current = () => this.finalCheck(session, "read", target, workspaceId, archived).ok &&
      access.member(session.controllerId, repositoryId)?.accountId === account;
    const shell = () => {
      const binding = this.visibleBinding(session, workspaceId, archived), decision = binding && this.launchDecision(session, binding, launch);
      return decision?.ok ? decision.shell : null;
    };
    // It ends when it would start in another way now, also into and out of a space.
    const first = shell(), allowed = () => first !== null && shell() === first;
    if (!current() || (start && !allowed())) return null;
    const checkout = await port.scriptCheckout(native, repositoryId, start);
    const binding = this.visibleBinding(session, workspaceId, archived);
    if (!checkout || !binding || !current()) return null;
    return { native, generation, cwd: checkout.cwd, account, owner: access.sharing(binding)?.owner === account, ...(first === "space" && { space: true }),
      current: () => current() && checkout.current(), launch: allowed };
  }

  private terminalAllowed(session: RemotePrincipal, target: RemoteResolvedTarget, workspaceId: string) {
    return this.finalCheck(session, "read", target, workspaceId).ok &&
      this.finalCheck(session, "edit", target, workspaceId).ok &&
      this.finalCheck(session, "terminal", target, workspaceId).ok;
  }

  /** Repository approval remembered for one synchronous pass over many rows. */
  private approvalOnce(): (repositoryId: string) => boolean {
    const seen = new Map<string, boolean>();
    return repositoryId => {
      let approved = seen.get(repositoryId);
      if (approved === undefined) {
        approved = this.deps.port.repositoryApproved(repositoryId);
        seen.set(repositoryId, approved);
      }
      return approved;
    };
  }

  /** Throws when access changed; used before anything the operation would change. */
  private assertAccess(session: RemotePrincipal, capability: RemoteCapability, target: RemoteResolvedTarget, workspaceId: string | null, archived = false): void {
    const allowed = this.recheck(session, capability, target, workspaceId, undefined, archived);
    if (!allowed.ok) throw new AccessChanged(allowed.reason);
  }

  private turnBindingCurrent(turn: Turn, archived = false): boolean {
    const binding = this.trustedBinding(turn.workspaceId, archived);
    return !!binding && binding.nativeWorkspaceId === turn.nativeWorkspaceId &&
      binding.generation === turn.bindingGeneration && binding.repositoryId === turn.repositoryId;
  }

  /** Ends a turn the host can no longer drive; its `done` reaches onAgentEvent like any other. */
  private async endTurnQuietly(turnId: string, chatId: string, nativeWorkspaceId: string): Promise<void> {
    try {
      await this.deps.port.cancelTurn({ nativeWorkspaceId, chatId, turnId });
    } catch {
      // Nothing more the host can do; the caller drops the turn's state either way.
    }
  }

  /** Ends a turn nothing can answer for, without waiting: its `done` arrives before it is forgotten. */
  private abandonTurn(turn: Pick<Turn, "turnId" | "chatId" | "nativeWorkspaceId">): void {
    void this.endTurnQuietly(turn.turnId, turn.chatId, turn.nativeWorkspaceId).then(() => {
      if (!this.deps.access && !this.prompts) this.forgetTurn(turn.turnId);
    });
  }

  /** Only the first accepted operation can enter the provider. A receipt replay never joins the queue. */
  private async takeSlot(chatId: string, operationId: string): Promise<void> {
    if (this.queueClosed) throw new HostFailure("host-operation-failed");
    const waiting = this.waiting.get(chatId);
    if (!waiting) this.waiting.set(chatId, []);
    else if (waiting.length >= 32 || !await new Promise<boolean>(resolve => waiting.push(resolve)))
      throw new HostFailure("host-operation-failed");
    this.slots.set(operationId, chatId);
  }

  private releaseSlot(operationId: string): void {
    const chatId = this.slots.get(operationId);
    if (!chatId) return;
    this.slots.delete(operationId);
    const next = this.waiting.get(chatId)?.shift();
    if (next) next(true);
    else this.waiting.delete(chatId);
  }

  /** Before the terminals: somebody in a closed space can keep each program there from ending, but not the space. */
  async stopScripts() { this.deps.previews?.close(); await Promise.all([this.deps.scripts?.close(), this.deps.port.stopSpaces?.()]); }

  stopQueuedTurns(): void {
    this.deps.port.stopPreparations?.();
    this.queueClosed = true;
    this.deps.archives?.stop();
    this.detachOwner?.();
    for (const timeout of this.localPriority.values()) clearTimeout(timeout);
    this.localPriority.clear();
    this.workOver?.close();
    this.prompts?.close();
    for (const waiting of this.waiting.values()) for (const resume of waiting) resume(false);
    this.waiting.clear();
  }

  private forgetTurn(turnId: string, release = true): void {
    const turn = this.turns.get(turnId);
    if (turn && !turn.local && release) {
      if (turn.queued) queueMicrotask(() => {
        this.prompts?.finish(turn.queued!);
        void this.workOver?.rests(turn.chatId).catch(() => {});
      });
      else {
        this.releaseSlot(turn.operationId);
        if (this.prompts) queueMicrotask(() => this.prompts?.recheck());
      }
    }
    for (const [id, pending] of this.pending) if (pending.turnId === turnId) this.pending.delete(id);
    if (this.turns.delete(turnId)) this.turnEndedAt = this.now();
  }

  private trustedBinding(workspaceId: string, archived = false): RemoteWorkspaceBinding | undefined {
    const { archives, bindings } = this.deps, found = archived && archives ? archives.binding(workspaceId) : bindings.get(workspaceId);
    const binding = found && RemoteWorkspaceBindingSchema.safeParse(found).success ? found : undefined;
    return binding && binding.workspaceId === workspaceId && binding.hostId === this.deps.hostId &&
      binding.profileId === this.deps.profileId ? binding : undefined;
  }

  /** What a shared workspace leaves to one person: also what others wrote there. */
  private ownsWorkspace(session: RemotePrincipal, workspaceId: string, { accountId }: Pick<HostSender, "accountId">): boolean {
    const binding = this.visibleBinding(session, workspaceId);
    return !!accountId && !!binding && this.deps.access?.sharing(binding)?.owner === accountId;
  }

  /** Whether this chat may go on from another point now. Its agent's session is let go: that one knows what the chat no longer says. */
  private letSessionGo(chat: PromptChat): boolean {
    const { port } = this.deps, { workspaceId, chatId, target } = chat;
    if (!this.prompts || this.queueClosed || !port.forgetSession || this.unrecordedOf(workspaceId, target.bindingGeneration, chatId).unrecorded)
      throw new HostFailure("host-operation-failed");
    return !this.prompts.active(chat) && ![...this.turns.values()].some(turn => turn.chatId === chatId) && port.forgetSession(chatId);
  }

  /**
   * Goes on from an earlier message. Nothing is taken back before `take`, which the next message's own step may save with it.
   * `taken` tells those who show the chat.
   */
  private rewind(chat: PromptChat, request: RemoteRewindRequest, sender: HostSender, owner: boolean) {
    const { rewinds } = this.deps, { workspaceId, chatId, target } = chat, of = { workspaceId, chatId, bindingGeneration: target.bindingGeneration };
    if (!rewinds) throw new HostFailure("host-operation-failed");
    const reached = rewinds.reach(of, request, sender, owner);
    if (reached === "denied") throw new HostFailure("turn-not-owned");
    if (typeof reached === "string") return reached;
    if (!this.letSessionGo(chat)) return "working" as const;
    const rewindId = this.newId(), range = { from: request.from, to: reached.to }, { ofOthers, messages } = reached;
    return {
      rewindId, ...range,
      // Work that these messages handed on starts nothing here any more, whenever its end is reported.
      take: () => rewinds.take(rewindId, of, { ...range, ofOthers }, sender, () => this.workOver?.stopped(chatId, messages)),
      taken: (alone = true) => {
        this.publishRewound(chat, range, false);
        const results: string[] = [];
        this.prompts?.withdraw(operationId => this.origins(operationId).some(id => messages.includes(id)) && !!results.push(operationId));
        for (const operationId of results) this.workOver?.untold(chatId, operationId, messages);
        if (alone) this.personWrote(chatId, sender.accountId);
      },
    };
  }

  private undoRewind(chat: PromptChat, rewindId: string, sender: HostSender): "undone" | "gone" | "working" {
    const { rewinds } = this.deps, of = { workspaceId: chat.workspaceId, chatId: chat.chatId, bindingGeneration: chat.target.bindingGeneration };
    if (!rewinds) throw new HostFailure("host-operation-failed");
    const last = rewinds.undoable(of);
    if (last?.rewindId !== rewindId) return "gone";
    if (!sameSender(last.by, sender)) throw new HostFailure("turn-not-owned");
    if (!this.letSessionGo(chat)) return "working";
    const range = rewinds.undo(of, rewindId, sender);
    if (typeof range === "string") return "gone";
    this.publishRewound(chat, range, true);
    return "undone";
  }

  private publishRewound({ workspaceId, chatId, target }: PromptChat, range: RemoteRewoundRange, undone: boolean): void {
    this.deps.publish?.({ hostId: this.deps.hostId, profileId: this.deps.profileId, repositoryId: target.repositoryId, kind: "transcript" },
      { kind: "rewound", workspaceId, chatId, ...range, undone }, { workspaceId, bindingGeneration: target.bindingGeneration, turnGrantEpoch: 0 });
  }

  private matchesTurn(turn: Turn, workspaceId: string, chatId: string, target: WorkspaceTarget) {
    return turn.chatId === chatId && turn.workspaceId === workspaceId && turn.repositoryId === target.repositoryId &&
      turn.nativeWorkspaceId === target.nativeWorkspaceId && turn.bindingGeneration === target.bindingGeneration;
  }

  private async requireChatIn(chatId: string, nativeWorkspaceId: string): Promise<void> {
    if (await this.deps.port.chatWorkspace(chatId) !== nativeWorkspaceId) throw new HostFailure("chat-not-in-workspace");
  }

  private async execute(
    operationId: string,
    operation: HostOperationName,
    params: unknown,
    target: RemoteResolvedTarget,
    session: RemotePrincipal,
    workspaceId: string | null,
    capability: RemoteCapability | RemoteHostPermission,
    admitted?: RunningPrompt,
    dispatch?: (record: () => void) => boolean,
    authority = true,
  ): Promise<unknown> {
    if (operation === "repository.prepare")
      return this.prepareRepository(operationId, params as z.infer<(typeof HOST_OPERATION_PARAMS)["repository.prepare"]>, session);
    if (operation === "repository.cancelPrepare") {
      const { operationId: preparing } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["repository.cancelPrepare"]>;
      return { cancelled: this.deps.port.cancelPreparation?.(session.controllerId, preparing) === true };
    }
    if (operation === "hostUpdate.start" || operation === "hostUpdate.cancel") {
      if (!this.managesAgents(session)) throw new AccessChanged("capability-not-granted");
      const done = operation === "hostUpdate.start" ? (params as { byItself?: true }).byItself ? this.deps.update?.follow() : this.deps.update?.start() : this.deps.update?.cancel();
      if (!done) throw new HostFailure("host-operation-failed");
      return done;
    }
    if (operation === "hostAutomation.set") return this.chooseAutomation(session, (params as z.infer<(typeof HOST_AUTOMATION_CHANGES)[typeof operation]["params"]>).setting);
    if (operation === "hostGithub.allow" || operation === "hostGithub.end") return this.changeGithub(session, operation, params);
    if (operation === "hostApprovals.remove") {
      const accountId = this.automationOf(session)?.accountId;
      if (!accountId || !this.deps.keptApprovals) throw new AccessChanged("capability-not-granted");
      this.deps.keptApprovals.remove(accountId, (params as z.infer<(typeof HOST_APPROVAL_CHANGES)[typeof operation]["params"]>).approvalId);
      return { removed: true };
    }
    if (Object.hasOwn(HOST_AGENT_CHANGES, operation)) return this.changeAgents(session, operation as HostAgentChange, params);
    if (isRemoteHostPermission(capability)) throw new HostFailure("host-operation-failed");
    this.assertAccess(session, capability, target, workspaceId, reachesArchived(operation));
    if (operation === "workspace.archive" || operation === "workspace.restore") return this.moveAway(operationId, operation, params, session, target, workspaceId);
    if (operation === "workspace.createFromBranch") {
      if (target.kind !== "repository") throw new HostFailure("host-operation-failed");
      const from = params as z.infer<(typeof HOST_OPERATION_PARAMS)["workspace.createFromBranch"]>;
      const authorize = () => this.finalCheck(session, "read", target, null).ok && this.finalCheck(session, "create-workspace", target, null).ok;
      if (!authorize()) throw new HostFailure("access-changed");
      return { workspaceId: await this.create(operationId, target.repositoryId, {}, undefined, reservation =>
        this.deps.port.createFromBranch!(reservation, from, authorize, this.deps.access?.machine?.kind === "organization"
          ? () => this.seenIn(session, target.repositoryId) ?? [] : undefined)) };
    }
    if (isHandover(operation)) return this.takeHandover(operationId, params as HandoverParams, target, session, workspaceId, this.passing.has(operationId));
    if (operation === "workspace.create") {
      if (target.kind !== "repository") throw new HostFailure("host-operation-failed");
      const { continues, github, ...input } = params as CreateParams, { repositoryId } = target;
      const allowed = () => this.finalCheck(session, "create-workspace", target, null).ok, signed = github && { scope: { ...session, repositoryId }, operationId, ...github };
      const goesOn = continues && await this.freshBranch(repositoryId, continues, allowed, signed);
      if (!goesOn) await this.freshBase(repositoryId, input.baseBranch, allowed, signed);
      this.assertAccess(session, capability, target, workspaceId);
      return { workspaceId: await this.create(operationId, repositoryId, { ...input, ...(goesOn && { continues: goesOn }) }, this.seenIn(session, repositoryId)) };
    }
    if (target.kind !== "workspace" || !workspaceId) throw new HostFailure("host-operation-failed");
    const native = target.nativeWorkspaceId;

    if (Object.hasOwn(REMOTE_SCRIPT_CHANGES, operation)) {
      const scripts = this.deps.scripts;
      const { actionId, operationId: previous } = params as { actionId?: string; operationId?: string };
      const { launch } = REMOTE_SCRIPT_CHANGES[operation as keyof typeof REMOTE_SCRIPT_CHANGES];
      const scope = await this.scriptScope(session, target, workspaceId, launch, !previous);
      if (!scripts || !scope) throw new HostFailure("access-changed");
      const restoreId = (params as { setupRestoreId?: string }).setupRestoreId;
      if (restoreId) return scripts.startRestored(scope, operationId, restoreId);
      return previous ? scripts.stop(scope, previous, actionId) : scripts.start(scope, operationId, actionId);
    }

    if (operation === "workspace.share" || operation === "workspace.reassign") {
      const binding = this.visibleBinding(session, workspaceId), { access } = this.deps;
      if (!binding || !access?.share || !access.reassign) throw new HostFailure("access-changed");
      const failure = operation === "workspace.share"
        ? access.share(session.controllerId, binding, params as z.infer<(typeof HOST_OPERATION_PARAMS)["workspace.share"]>)
        : access.reassign(session.controllerId, binding, params as z.infer<(typeof HOST_OPERATION_PARAMS)["workspace.reassign"]>);
      if (failure) throw new HostFailure(failure);
      return { workspaceId };
    }
    if (operation === "AGENT_SIGN_IN") {
      // The provider login applies to all repositories on this machine, even when opened from a single workspace.
      if (!this.deps.access) this.assertAgentDeviceGrants(session, target, workspaceId);
      this.assertAdministersSignIns(session);
      if (!this.deps.port.signIn) throw new HostFailure("sign-in-unavailable");
      const { provider, cols, rows } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_SIGN_IN"]>;
      const result = await this.deps.port.signIn(native, target.repositoryId, {
        controllerId: session.controllerId, grantEpoch: session.grantEpoch, workspaceId, bindingGeneration: target.bindingGeneration,
      }, { provider, cols, rows }, () => this.signInAllowed(session, target, workspaceId));
      if (result === "busy") throw new HostFailure("sign-in-busy");
      if (result === "unsupported") throw new HostFailure("sign-in-unsupported");
      if (result == null) throw new HostFailure("sign-in-unavailable");
      const verified = terminalResults.PTY_CREATE.safeParse(result);
      if (!verified.success) throw new OutcomeUnknown();
      return verified.data;
    }

    if (operation === "AGENT_SIGN_IN_LINK" || operation === "AGENT_SIGN_IN_CANCEL") {
      // The same login as AGENT_SIGN_IN with no terminal, under the same grants.
      this.assertAdministersSignIns(session);
      if (!this.deps.access) this.assertAgentDeviceGrants(session, target, workspaceId);
      const scope = { controllerId: session.controllerId, grantEpoch: session.grantEpoch, workspaceId, bindingGeneration: target.bindingGeneration };
      if (operation === "AGENT_SIGN_IN_CANCEL") {
        if (!this.deps.port.cancelSignInLink) throw new HostFailure("sign-in-unavailable");
        const { signInId } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_SIGN_IN_CANCEL"]>;
        return { cancelled: this.deps.port.cancelSignInLink(scope, signInId) };
      }
      if (!this.deps.port.signInLink) throw new HostFailure("sign-in-unavailable");
      const { provider } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_SIGN_IN_LINK"]>;
      const result = await this.deps.port.signInLink(native, target.repositoryId, scope, provider,
        () => this.signInAllowed(session, target, workspaceId));
      if (result === "busy") throw new HostFailure("sign-in-busy");
      if (result == null) throw new HostFailure("sign-in-unavailable");
      const verified = RemoteAgentSignInLinkResultSchema.safeParse(result);
      if (!verified.success) throw new OutcomeUnknown();
      return verified.data;
    }

    if (Object.hasOwn(terminalChanges, operation)) {
      const command = { operation, params } as TerminalChange;
      if (capability === "run-agent") this.assertAdministersSignIns(session);
      this.assertAccess(session, "read", target, workspaceId);
      this.assertAccess(session, "edit", target, workspaceId);
      const kind = () => {
        const binding = this.visibleBinding(session, workspaceId), decision = binding && this.launchDecision(session, binding, "terminal");
        return decision?.ok ? decision.shell : null;
      };
      // A terminal ends when it would open in another way now.
      const opens = command.operation === "PTY_CREATE" && this.deps.access ? kind() : null;
      const accountId = this.deps.access?.member(session.controllerId, target.repositoryId)?.accountId;
      const account = opens === "space" ? accountId : undefined;
      // Without it the port would open the separated shell instead, which nothing limits.
      if (opens === "space" && !account) throw new HostFailure("access-changed");
      const result = await this.deps.port.terminal?.(native, target.repositoryId, {
        controllerId: session.controllerId, grantEpoch: session.grantEpoch, workspaceId, bindingGeneration: target.bindingGeneration,
        accountId, ...(opens === "full" && { fullTerminal: true }), ...(account && { space: account }),
      }, command, () => capability === "run-agent"
        ? this.loginTerminal(operation, params) && this.signInAllowed(session, target, workspaceId)
        : this.terminalAllowed(session, target, workspaceId) && (!opens || kind() === opens));
      if (result == null) throw new HostFailure("host-operation-failed");
      const verified = terminalResults[command.operation].safeParse(result);
      if (!verified.success) throw new OutcomeUnknown();
      return verified.data;
    }
    if (Object.hasOwn(checkoutWrites, operation)) {
      const request = { operation, params } as CheckoutWrite;
      this.assertAccess(session, "read", target, workspaceId);
      const switching = checkoutSwitches.has(operation);
      if (switching) this.assertAccess(session, "edit", target, workspaceId);
      const sender = this.deps.access?.member(session.controllerId, target.repositoryId)?.accountId;
      const actor = writesCommit(operation) ? hostGitActor(this.deps.access, session.controllerId, target.repositoryId) : undefined;
      if (actor === null) throw new HostFailure("git-actor-missing");
      const gitAuthor = writesCommit(operation) ? listedGitAuthor(this.deps.access, session.controllerId, target.repositoryId) : undefined;
      const authorize = () => this.finalCheck(session, capability, target, workspaceId).ok &&
        (!this.deps.access || (!!sender && sender === this.deps.access.member(session.controllerId, target.repositoryId)?.accountId)) &&
        (!switching || this.finalCheck(session, "edit", target, workspaceId).ok) &&
        (!actor || sameGitActor(actor, hostGitActor(this.deps.access, session.controllerId, target.repositoryId))) &&
        this.finalCheck(session, "read", target, workspaceId).ok;
      if (switching) this.membershipRevision++;
      const scope = { ...session, workspaceId, bindingGeneration: target.bindingGeneration };
      const change = async (current: () => boolean, publishing?: PublishBinding, continues?: string | null) =>
        this.deps.port.changeCheckout?.(native, target.repositoryId, request, current, {
          ...scope, ...(this.deps.access && { enrolled: true }), publishes: this.publishes(target.repositoryId), seen: this.seenIn(session, target.repositoryId), seesNewFiles: this.seesNewFiles(session, this.visibleBinding(session, workspaceId)), ...(actor && { gitActor: actor }), ...(gitAuthor && { gitAuthor }), ...(publishing && { publishing, continues }),
        });
      let result;
      if (this.deps.access && (request.operation === "git.push" || request.operation === "git.fetch")) {
        if (!request.params.intent) throw new HostFailure(request.operation === "git.push" ? "publish-refused" : "fetch-refused");
        if (!this.deps.github) throw new HostFailure("github-unavailable");
        const bound = { ...scope, repositoryId: target.repositoryId };
        // Zeros takes a branch only beside a push.
        const continues = request.operation === "git.push" ? await this.continued(native, target.repositoryId) : null;
        const reply = await this.deps.github.transfer(bound, operationId, request, authorize,
          (github, current) => change(current, { scope: bound, target: github }, continues), continues);
        if ("refusal" in reply) {
          if (reply.refusal === "capability-not-granted") throw new AccessChanged(reply.refusal);
          throw new HostFailure(reply.refusal);
        }
        result = reply.result;
      } else {
        try { result = await change(authorize); } finally { if (switching) this.membershipRevision++; }
      }
      if (result == null) throw new HostFailure("host-operation-failed");
      const verified = checkoutWriteResults[request.operation].safeParse(result);
      if (!verified.success) throw new CheckoutUncertain();
      return verified.data;
    }
    if (operation === "chats.attach" || operation === "chats.detach") {
      const { attachments } = this.deps, at = { workspaceId, ...target };
      this.assertAccess(session, "read", target, workspaceId);
      const sender = this.sender(session, target.repositoryId, operationId);
      const authorize = () => this.finalCheck(session, "run-agent", target, workspaceId).ok && this.finalCheck(session, "read", target, workspaceId).ok &&
        this.accountCurrent(sender, target.repositoryId);
      if (!attachments || !authorize()) throw new HostFailure("access-changed");
      if (operation === "chats.detach") {
        const { attachmentId } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["chats.detach"]>;
        return { attachmentId, detached: await attachments.detach(at, sender, attachmentId) };
      }
      const progress = await attachments.attach(at, sender, params as z.infer<(typeof HOST_OPERATION_PARAMS)["chats.attach"]>, authorize);
      if (!progress) throw new HostFailure("host-operation-failed");
      return progress;
    }
    if (operation === "chats.createChild") {
      const child = params as z.infer<(typeof HOST_OPERATION_PARAMS)["chats.createChild"]>;
      await this.requireChatIn(child.parentChatId, native);
      const authorize = () => this.finalCheck(session, "read", target, workspaceId).ok && this.finalCheck(session, "run-agent", target, workspaceId).ok;
      if (!authorize()) throw new HostFailure("access-changed");
      this.membershipRevision++;
      const rootChatId = await this.deps.port.createChild!(native, child, authorize).finally(() => { this.membershipRevision++; });
      if (!rootChatId) throw new HostFailure("chat-unavailable");
      return { chatId: child.chatId, parentChatId: child.parentChatId, rootChatId };
    }
    if (operation === "workspace.rename" || operation === "chats.rename" || operation === "workspace.setStatus") {
      this.assertAccess(session, "read", target, workspaceId);
      const { port } = this.deps;
      if (operation === "workspace.rename") {
        const { title } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["workspace.rename"]>;
        if (!port.renameWorkspace?.(native, title)) throw new HostFailure("host-operation-failed");
        return { workspaceId, title };
      }
      if (operation === "workspace.setStatus") {
        const { status } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["workspace.setStatus"]>;
        if (!port.setWorkspaceStatus?.(native, status)) throw new HostFailure("host-operation-failed");
        return { workspaceId, status };
      }
      const { chatId, title } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["chats.rename"]>;
      if (!port.renameChat?.(native, chatId, title)) throw new HostFailure("chat-not-in-workspace");
      return { chatId, title };
    }
    if (operation === "chats.upsert") {
      const { chat } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["chats.upsert"]>;
      // Before and after the write: a snapshot collecting across it collects again.
      this.membershipRevision += 1;
      const claim = await this.deps.port.upsertChatIfOwnedOrAbsent(native, chat).finally(() => {
        this.membershipRevision += 1;
      });
      if (claim.status === "foreign") throw new HostFailure("chat-not-in-workspace");
      if (claim.status !== "saved") throw new HostFailure("chat-unavailable");
      return { chat: chatResult(claim.chat) };
    }
    if (operation === "chats.rewind" || operation === "chats.undoRewind") {
      const { chatId } = params as { chatId: string };
      const sender = this.sender(session, target.repositoryId, operationId);
      await this.requireChatIn(chatId, native);
      this.assertAccess(session, "run-agent", target, workspaceId);
      this.assertAccess(session, "read", target, workspaceId);
      if (!this.accountCurrent(sender, target.repositoryId)) throw new AccessChanged("identity-changed");
      if (operation === "chats.undoRewind") return { state: this.undoRewind({ workspaceId, chatId, target }, (params as { rewindId: string }).rewindId, sender) };
      const back = this.rewind({ workspaceId, chatId, target }, (params as z.infer<(typeof HOST_OPERATION_PARAMS)["chats.rewind"]>).at, sender, this.ownsWorkspace(session, workspaceId, sender));
      if (typeof back === "string") return { state: back };
      back.take();
      back.taken();
      return { state: "rewound", rewindId: back.rewindId, from: back.from, to: back.to };
    }
    if (operation === "AGENT_UNQUEUE" || operation === "AGENT_RESUME_QUEUE") {
      const { chatId } = params as { chatId: string };
      const sender = this.sender(session, target.repositoryId, operationId);
      await this.requireChatIn(chatId, native);
      this.assertAccess(session, "run-agent", target, workspaceId);
      this.assertAccess(session, "read", target, workspaceId);
      if (!this.prompts || this.queueClosed) throw new HostFailure("host-operation-failed");
      if (!this.accountCurrent(sender, target.repositoryId)) throw new AccessChanged("identity-changed");
      const chat = { workspaceId, chatId, target };
      if (operation === "AGENT_RESUME_QUEUE") {
        this.deps.handovers?.stop(chatId, false);
        return { resumed: this.prompts.resume(chat) };
      }
      const { operationId: named, hold } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_UNQUEUE"]>;
      if (hold !== undefined) {
        const held = this.byAgents(named) ? "denied" : this.prompts.keepBack(chat, named, sender, hold);
        if (held === "denied") throw new HostFailure("turn-not-owned");
        return { removed: false, held };
      }
      const owner = this.ownsWorkspace(session, workspaceId, sender);
      const removed = this.prompts.remove(chat, named, sender, owner);
      if (removed === "denied") throw new HostFailure("turn-not-owned");
      return { removed };
    }
    if (operation === "AGENT_STEER" || operation === "AGENT_PROMPT") {
      const { chatId, prompt, modeId, modelId, effort, speed, replaces, rewinds, attachments: named } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_PROMPT"]>;
      // Running an agent reads the workspace: Read is required beside Run agent, never implied by it.
      this.assertAccess(session, "read", target, workspaceId);
      const sender = admitted?.sender ?? this.sender(session, target.repositoryId, operationId);
      await this.requireChatIn(chatId, native);
      this.assertAccess(session, capability, target, workspaceId);
      this.assertAccess(session, "read", target, workspaceId);
      if (!this.accountCurrent(sender, target.repositoryId)) throw new AccessChanged("identity-changed");
      // Without a queue it would be sent as one that goes last.
      if (rewinds && !(authority && this.prompts)) throw new HostFailure("host-operation-failed");
      if (!authority && this.prompts && (this.prompts.busy({ chatId, workspaceId, target }) ||
          [...this.turns.values()].some(turn => turn.chatId === chatId))) throw new HostFailure("host-operation-failed");
      if (!authority && this.prompts && this.deps.port.agentAvailable && !await this.deps.port.agentAvailable(chatId))
        throw new HostFailure("agent-unavailable");
      if (!admitted && this.prompts && authority) {
        if (replaces && this.byAgents(replaces)) throw new HostFailure("turn-not-owned");
        const old = replaces ? this.prompts.waiting({ chatId, workspaceId, target }, replaces, sender) : null;
        const saved = old?.choice ?? this.deps.port.chatChoice?.(chatId);
        const model = modelId === undefined ? saved?.modelId ?? null : modelId;
        // The chat's own effort and speed are for its own model.
        const choice = { modeId: this.deps.port.macOwner || modeId === undefined ? saved?.modeId ?? null : modeId, modelId: model,
          ...askedSettings(saved?.modelId === model ? saved : {}, { effort, speed }) };
        const message = { workspaceId, target, chatId, sender, grantEpoch: session.grantEpoch, prompt, choice };
        const { attachments } = this.deps;
        // What a message came with goes over to the one that takes its place, unless an app says which files are left.
        const former = old?.sender.operationId ?? (rewinds && this.deps.rewinds?.messageAt({ workspaceId, chatId, bindingGeneration: target.bindingGeneration }, rewinds.from));
        const files = (former && (operation === "AGENT_STEER" || !named) ? attachments?.ids(former) : named) ?? [];
        const filesReady = () => { if (files.length && !attachments!.ready({ workspaceId, ...target }, sender, files, former)) throw new HostFailure("attachment-missing"); };
        filesReady();
        if (operation === "AGENT_STEER") {
          const { turnId } = params as { turnId: string };
          const turn = this.turns.get(turnId);
          if (!turn || this.prompts.stopped(turnId) || !this.matchesTurn(turn, workspaceId, chatId, target)) return { state: "turn-ended" };
          // What is written into a turn that acts freely, or for which its person said yes before, is done without a question.
          // So only from a device that may let one: another has its own turn.
          const joins = () => (!hostMode(this.deps.port.chatProvider?.(chatId) ?? null, this.deps.port.runningMode?.(chatId) ?? null)?.free &&
            !(turn.approvals?.allowed() && turn.approvals.rules().length)) || this.actsFreely(session, workspaceId!);
          if (sameSender(turn.sender, sender) && joins()) {
            const current = () => this.turns.get(turnId) === turn && !this.prompts?.stopped(turnId) && this.turnAuthorized(turn) && this.promptAllowed(message) && joins();
            if (!current()) return { state: "turn-ended" };
            // A waiting one is sent in its own words, whole, whatever this device could show of it.
            const text = old?.prompt ?? prompt;
            const steer = async () => {
              const result = await this.deps.port.steerTurn?.(chatId, turnId, files.length ? attachments!.told(text, { ids: files }) : text, current).catch(() => "interrupted" as const) ?? "queued";
              // While this computer stops, one that waited keeps its place and starts after it. The record has it then.
              if (old && this.queueClosed) return { result: "turn-ended" as const, leaves: false };
              const leaves = result === "steered" || result === "interrupted";
              // One that waited keeps its number, in the record as in the queue.
              if (leaves) this.recordTranscript(turn, { kind: "user", text, sender: old?.sender ?? sender });
              return { result, leaves };
            };
            const outcome = replaces ? await this.prompts.offer(message, replaces, sender, turnId, steer) : (await steer()).result;
            if (outcome === "denied") throw new HostFailure("turn-not-owned");
            if (outcome === "gone") return { state: "gone" };
            if (outcome === "steered" || outcome === "interrupted") {
              // The queue has announced one that waited, and its files are with it.
              if (!old) {
                if (files.length) attachments!.send(operationId, files);
                this.publishMessage({ ...message, prompt: text }, "running", turnId);
              }
              this.personWrote(chatId, sender.accountId);
              return { state: outcome };
            }
            if (outcome === "turn-ended" || !current()) return { state: "turn-ended" };
          }
          // It keeps its place.
          if (replaces) return { state: "turn-ended" };
        }
        if (!this.promptAllowed(message)) throw new AccessChanged("capability-not-granted");
        if (this.deps.port.agentAvailable) {
          if (!await this.deps.port.agentAvailable(chatId)) throw new HostFailure("agent-unavailable");
          if (!this.promptAllowed(message)) throw new AccessChanged("capability-not-granted");
        }
        filesReady();
        const wrote = () => {
          this.personWrote(chatId, sender.accountId);
          if (!files.length) return;
          attachments!.send(operationId, files);
          this.deps.port.filesCame?.(native, chatId, files);
        };
        if (replaces) {
          const placed = this.prompts.replace({ ...message, replaces }, wrote);
          if (placed === "denied") throw new HostFailure("turn-not-owned");
          return placed === "gone" ? { state: "gone" } : placed;
        }
        const back = rewinds && this.rewind(message, rewinds, sender, this.ownsWorkspace(session, workspaceId, sender));
        if (typeof back === "string") return { state: back };
        const told = this.tellingOver.get(operationId), over = typeof told === "function" ? told : undefined;
        const accepted = this.prompts.send(message, () => { if (back) back.take(); (over ?? wrote)(); }, !!over, !!back);
        if (!accepted) throw new HostFailure("queue-full");
        if (back) back.taken(false);
        return accepted;
      }
      if (operation === "AGENT_STEER" || this.queueClosed || (admitted && this.prompts?.stopped(admitted.turnId))) throw new HostFailure("host-operation-failed");
      const turnId = admitted?.turnId ?? this.newId();
      // Durable before the provider starts: if the host stops before the
      // turn's last entry is recorded, the next start shows the gap.
      const gitActor = hostGitActor(this.deps.access, session.controllerId, target.repositoryId);
      const provider = this.deps.port.chatProvider?.(chatId);
      if (this.prompts && (!provider || !(this.deps.transcript || (this.deps.port.macOwner && this.deps.recordPayer)))) throw new HostFailure("payer-unavailable");
      if (this.deps.transcript && !admitted) {
        try {
          this.deps.transcript.openTurn({ workspaceId, bindingGeneration: target.bindingGeneration, chatId, turnId }, provider ?? undefined);
        } catch (error) {
          throw new HostFailure(unnamed(error, this.deps.diskFull));
        }
      }
      // Recording the turn can outlast the grant: both capabilities are checked
      // again, without Git, before the provider starts.
      const starting = this.finalCheck(session, capability, target, workspaceId);
      const reading = starting.ok ? this.finalCheck(session, "read", target, workspaceId) : starting;
      if (!reading.ok) {
        try {
          this.deps.transcript?.closeTurn(turnId);
        } catch {
          // Left open, a restart records a gap: incomplete is never shown as whole.
        }
        throw new AccessChanged(reading.reason);
      }
      // A native agent checks every command with its sender. An interactive
      // shell has a separate consent and isolation decision.
      const commandAllowed = () => this.agentAllowed(session, target, workspaceId);
      const commandAtStart = commandAllowed();
      const editAtStart = this.finalCheck(session, "edit", target, workspaceId).ok;
      const approvals = this.approvalsFor(session, sender, { operationId, workspaceId, chatId, repositoryId: target.repositoryId }, provider);
      // Recorded before the provider starts: a provider may raise its first
      // prompt synchronously, and that prompt belongs to this turn's owner.
      this.turns.set(turnId, {
        turnId, workspaceId, chatId, repositoryId: target.repositoryId, nativeWorkspaceId: native,
        bindingGeneration: target.bindingGeneration, sender, queued: admitted, grantEpoch: session.grantEpoch,
        operationId, editAtStart, approvals,
      });
      // Events a provider raises while starting are held until the start
      // succeeds: a failed start publishes nothing, prompts included.
      const held: Array<() => void> = [];
      this.starting.set(turnId, held);
      // The port's ownership lookup is awaited after the check above: the
      // same Git-free check runs again last, just before the provider starts.
      const last: { check: Allowed } = { check: reading };
      let started: boolean;
      const files = this.deps.attachments?.sent(operationId) ?? [];
      try {
        started = await this.deps.port.startTurn({
          scope: { ...session, repositoryId: target.repositoryId },
          nativeWorkspaceId: native, chatId, turnId, prompt: files.length ? this.deps.attachments!.told(prompt, { operationId }) : prompt, ...(files.length && { sent: { text: prompt, files } }), choice: admitted?.choice, exactModel: !!admitted && this.origins(admitted.sender.operationId).some(id => this.deps.handovers?.sentTo(chatId, id)), sender, gitActor, gitAuthor: listedGitAuthor(this.deps.access, session.controllerId, target.repositoryId),
          streamView: count => this.deps.streamView?.({
            hostId: this.deps.hostId, profileId: this.deps.profileId, repositoryId: target.repositoryId, kind: "transcript",
          }, workspaceId, chatId, count) ?? "standard",
          room: () => this.room(sender, turnId),
          said: () => this.deps.transcript?.said?.({ workspaceId, bindingGeneration: target.bindingGeneration, chatId, turnId, limit: SAID_BEFORE }) ?? { messages: [], older: false },
          dispatch: dispatch && (() => dispatch(() => {
            if (this.deps.port.macOwner && this.deps.recordPayer) return this.deps.recordPayer(turnId, provider!);
            const identity = { workspaceId, bindingGeneration: target.bindingGeneration, chatId, turnId };
            this.deps.transcript!.openTurn(identity, provider!);
            this.deps.transcript!.append({ ...identity, kind: "user", text: prompt, sender });
          })),
          mayRunCommand: () => commandAtStart && commandAllowed(), mayActFreely: () => this.actsFreely(session, workspaceId!), approvals,
          canReadWorkspace: id => {
            const binding = this.trustedBinding(id);
            return !!binding && this.finalCheck(session, "read", workspaceTarget(binding), id).ok;
          },
          authorize: () => {
            const runAgain = this.finalCheck(session, capability, target, workspaceId);
            last.check = runAgain.ok ? this.finalCheck(session, "read", target, workspaceId) : runAgain;
            return !this.queueClosed && last.check.ok && !this.prompts?.stopped(turnId) && this.accountCurrent(sender, target.repositoryId) &&
              sameGitActor(gitActor, hostGitActor(this.deps.access, session.controllerId, target.repositoryId));
          },
        });
      } catch (error) {
        // A provider that fails after it started may still be running the turn:
        // end it, so the chat is not left with a turn nobody can reach.
        this.starting.delete(turnId);
        // Ignore cancellation events from the failed start. The outer receipt
        // handler releases the chat only after cancellation returns.
        this.forgetTurn(turnId, false);
        await this.endTurnQuietly(turnId, chatId, native);
        // Nothing it reported was published or recorded: its transcript is whole.
        try {
          this.deps.transcript?.closeTurn(turnId);
        } catch {
          // Left open, a restart records a gap: incomplete is never shown as whole.
        }
        throw error;
      }
      if (!started) {
        this.starting.delete(turnId);
        this.forgetTurn(turnId, !admitted);
        try {
          this.deps.transcript?.closeTurn(turnId);
        } catch {
          // Left open, a restart records a gap: incomplete is never shown as whole.
        }
        if (last.check.ok) throw new HostFailure("host-operation-failed");
        throw new AccessChanged(last.check.reason);
      }
      this.starting.delete(turnId);
      // The prompt that started the turn is recorded once, with the turn's
      // first reported output, so a restart restores the whole conversation.
      // The receipt makes this operation run at most once.
      if (!admitted) this.recordTranscript({ workspaceId, bindingGeneration: target.bindingGeneration, chatId, turnId },
        { kind: "user", text: prompt, ...(this.prompts && { sender }) });
      try {
        for (const deliver of held) deliver();
      } finally {
        if (!this.turns.has(turnId)) {
          if (admitted) this.prompts?.finish(admitted);
          else this.releaseSlot(operationId);
        }
      }
      return { turnId };
    }
    if (operation === "AGENT_COMPACT" || operation === "AGENT_STOP_BACKGROUND_TASK" ||
        operation === "AGENT_SET_MODE" || operation === "AGENT_SET_MODEL") {
      if (!this.deps.access) this.assertAgentDeviceGrants(session, target, workspaceId);
      const { chatId } = params as { chatId: string };
      await this.requireChatIn(chatId, native);
      const authorize = () => this.agentAllowed(session, target, workspaceId);
      if (!authorize()) throw new HostFailure("access-changed");
      if (operation === "AGENT_COMPACT" || operation === "AGENT_STOP_BACKGROUND_TASK") {
        const command = { operation, params } as SessionCommand;
        if (operation === "AGENT_COMPACT") this.compacted.set(chatId, { workspaceId: workspaceId!, chatId, target });
        const value = await this.deps.port.sessionCommand!(native, session.controllerId, command, authorize)
          .catch(() => { throw new OutcomeUnknown(); })
          .finally(() => {
            if (operation === "AGENT_COMPACT") this.prompts?.recheck();
          });
        if (!value) throw new HostFailure("turn-not-owned");
        const response = sessionResponses[operation].safeParse(value);
        if (!response.success) throw new OutcomeUnknown();
        return response.data;
      }
      let saved: HostModeChoice | undefined;
      let result: { modeId: string; appliesTo: "next-turn" } | { modelId: string | null; appliesTo: "next-turn" };
      if (operation === "AGENT_SET_MODE") {
        const { modeId } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_SET_MODE"]>;
        const accountId = this.deps.access?.member(session.controllerId, target.repositoryId)?.accountId, provider = this.deps.port.chatProvider?.(chatId);
        const own = [...this.turns.values()].find(turn => turn.chatId === chatId && !turn.local && !!accountId && turn.sender.accountId === accountId);
        saved = await this.deps.port.setChatMode?.(native, chatId, modeId, { authorize, mayActFreely: () => this.actsFreely(session, workspaceId!), turnId: own?.turnId });
        if (saved === "full-terminal") throw new AccessChanged("full-terminal-required");
        // A plan ends by itself, so nobody's next chat starts with one.
        if (saved === "saved" && accountId && modeId !== "plan" && isHostSessionProvider(provider)) this.deps.personModes?.save(accountId, provider, modeId);
        result = { modeId, appliesTo: "next-turn" };
      } else {
        const { modelId, effort, speed } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_SET_MODEL"]>;
        saved = await this.deps.port.setChatModel?.(native, chatId, modelId, { effort, speed, authorize });
        result = { modelId, appliesTo: "next-turn" };
      }
      if (saved === "invalid") throw new HostFailure("agent-choice-invalid");
      if (saved !== "saved") throw new HostFailure("agent-choice-unavailable");
      this.prompts?.announce({ workspaceId, chatId, target });
      return result;
    }
    const { chatId, turnId, before } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["AGENT_CANCEL"]>;
    await this.requireChatIn(chatId, native);
    this.assertAccess(session, capability, target, workspaceId);
    // Also when the turn ended by itself meanwhile: they were sent before Stop was pressed.
    if (before) this.prompts?.expect(chatId, before, this.sender(session, target.repositoryId, operationId));
    const turn = this.turns.get(turnId);
    const active = this.prompts?.active({ workspaceId, chatId, target });
    if (this.prompts?.stopped(turnId)) return { cancelled: false };
    // A saved turn can be stopped while its provider is still opening.
    if (!turn && active?.turnId !== turnId) return { cancelled: false };
    const origin = turn ?? active!;
    if ((turn && !this.matchesTurn(turn, workspaceId, chatId, target)) || ((!authority || !this.prompts) && !this.deps.access &&
        (origin.sender.controllerId !== session.controllerId || origin.grantEpoch !== session.grantEpoch)))
      throw new HostFailure("turn-not-owned");
    if (turn?.local) {
      if (!this.turnAuthorized(turn)) return { cancelled: false };
      this.prompts?.ownerAction(chatId, "stop", this.sender(session, target.repositoryId, operationId));
    }
    if (active?.turnId === turnId) this.prompts?.pause(active, this.sender(session, target.repositoryId, operationId));
    // Before the turn ends: work that arrives right after must find it.
    this.deps.handovers?.stop(chatId, true);
    if (!turn) { this.workOver?.stopped(chatId); return { cancelled: true }; }
    const starting = !!turn.queued && this.starting.has(turnId);
    let accepted = false;
    try {
      const result = await this.deps.port.cancelTurn({ nativeWorkspaceId: native, chatId, turnId, ...(this.deps.port.macOwner && { owner: true as const }) });
      accepted = starting || result.cancelled === true;
      if (accepted && active?.turnId === turnId) {
        try { this.deps.promptStore?.markStopped?.(turnId); }
        catch { /* Stop was accepted. Recovery can still use the saved chat pause. */ }
      }
      return { cancelled: accepted };
    } finally {
      if (accepted) this.workOver?.stopped(chatId);
      else this.deps.handovers?.stop(chatId, false);
      if (!accepted && active?.turnId === turnId) this.prompts?.failedStop(active);
    }
  }

  private async moveAway(operationId: string, operation: "workspace.archive" | "workspace.restore", params: unknown,
    session: RemotePrincipal, target: RemoteResolvedTarget, workspaceId: string | null): Promise<unknown> {
    const { archives, access, scripts } = this.deps, binding = workspaceId ? this.visibleBinding(session, workspaceId, true) : undefined;
    if (!archives || !binding || target.kind !== "workspace") throw new HostFailure("host-operation-failed");
    const allowed = () => this.mayArchive(session, binding);
    if (!allowed()) throw new HostFailure("archive-not-yours");
    if (operation === "workspace.restore") {
      const { setupRestoreId, ...restored } = await archives.restore({
        binding, allowed, full: () => access?.full?.(binding) === true, alone: !this.seenIn(session, binding.repositoryId),
      });
      if (setupRestoreId && scripts && (params as { includeSetup?: true }).includeSetup) {
        try {
          const scope = await this.scriptScope(session, target, binding.workspaceId, "setup", true);
          if (scope && scripts.offersSetup(scope, setupRestoreId))
            return RemoteWorkspaceRestoreResultSchema.parse({ ...restored, setupRestoreId });
        } catch {
          // The checkout is already live even if its settings could not be read.
        }
      }
      return RemoteWorkspaceRestoreResultSchema.parse(restored);
    }
    const { confirmed = [], keepBranch, details, checkOnly } = params as z.infer<(typeof HOST_OPERATION_PARAMS)["workspace.archive"]>;
    const accountId = access?.member(session.controllerId, binding.repositoryId)?.accountId;
    return RemoteWorkspaceArchiveResultSchema.parse(await archives.archive({
      binding, confirmed, ...(checkOnly && { checkOnly }), ...(details && { details }), ...(keepBranch && { keepBranch }), allowed, others: () => this.othersIn(binding, accountId),
      script: async () => {
        const scope = await this.scriptScope(session, target, binding.workspaceId, "setup", true, true);
        return scope && scripts ? script => scripts.archive(scope, operationId, script) : null;
      },
    }));
  }

  /** Whose work runs in this workspace now beside this person's. On a host nobody enrolled there is only its owner. */
  private othersIn({ nativeWorkspaceId: native, repositoryId }: RemoteWorkspaceBinding, own: string | undefined): { person: RemotePerson; agent: boolean }[] {
    const { access, scripts, port } = this.deps;
    if (!access) return [];
    const agents = new Set([...this.turns.values()].flatMap(turn => turn.nativeWorkspaceId === native ? turn.sender.accountId ?? [] : []));
    const everybody = new Set([...agents, ...(scripts?.accountsIn(native) ?? []),
      ...(port.terminalControllers?.(native) ?? []).flatMap(controllerId => access.member(controllerId, repositoryId)?.accountId ?? [])]);
    return [...everybody].filter(id => id !== own).map(id => ({ person: access.named?.(id) ?? { accountId: id, name: null }, agent: agents.has(id) }));
  }

  private administersSignIns({ controllerId }: RemotePrincipal): boolean {
    return this.deps.access?.administers?.(controllerId) ?? !this.deps.access;
  }

  private async changeAgents(session: RemotePrincipal, operation: HostAgentChange, params: unknown): Promise<unknown> {
    const agents = this.deps.port.hostAgents, allowed = () => this.managesAgents(session);
    if (!allowed()) throw new AccessChanged("capability-not-granted");
    if (!agents) throw new HostFailure("sign-in-unavailable");
    let result: unknown;
    try { result = await agents.change(session, { operation, params } as HostAgentCommand, allowed); }
    catch (error) { throw new HostFailure(noSpaceLeft(error, this.deps.diskFull) ? "no-space" : ["hostAgents.allow", "hostAgents.install"].includes(operation) ? "host-operation-failed" : "sign-in-unavailable"); }
    if (typeof result === "string") throw new HostFailure(result as HostAgentRefusal);
    if (result === null) throw new AccessChanged("capability-not-granted");
    const verified = HOST_AGENT_CHANGES[operation].result.safeParse(result);
    if (!verified.success) throw new OutcomeUnknown();
    return verified.data;
  }

  private async readAgents(session: RemotePrincipal, operation: HostAgentRead, params: unknown): Promise<HostResult> {
    const agents = this.deps.port.hostAgents;
    if (!this.managesAgents(session)) return refuse("capability-not-granted");
    if (!agents) return refuse("not-available");
    let result: unknown;
    try {
      result = await agents.read(session, { operation, params } as HostAgentQuery);
    } catch { return operation === "hostAgents.terminal" ? refuse("not-available") : hostFailed(); }
    // Looking for the agents runs their programs. The permission may have ended meanwhile.
    if (!this.managesAgents(session)) return refuse("capability-not-granted");
    const verified = HOST_AGENT_READS[operation].result.safeParse(result);
    return verified.success ? { ok: true, result: verified.data } : hostFailed();
  }

  private assertAgentDeviceGrants(session: RemotePrincipal, target: RemoteResolvedTarget, workspaceId: string) {
    this.assertAccess(session, "read", target, workspaceId);
    this.assertAccess(session, "edit", target, workspaceId);
    this.assertAccess(session, "terminal", target, workspaceId);
  }

  private agentAllowed(session: RemotePrincipal, target: RemoteResolvedTarget, workspaceId: string) {
    return (!!this.deps.access || this.terminalAllowed(session, target, workspaceId)) &&
      this.finalCheck(session, "run-agent", target, workspaceId).ok;
  }

  private signInAllowed(session: RemotePrincipal, target: RemoteResolvedTarget, workspaceId: string) {
    return this.administersSignIns(session) && this.agentAllowed(session, target, workspaceId);
  }

  private assertAdministersSignIns(session: RemotePrincipal): void {
    if (!this.administersSignIns(session)) throw new HostFailure("sign-in-administrators-only");
  }

  /** What begins at the same moment shares one fetch, and a repository has only one at a time: two can refuse each other the ref. */
  private readonly bases = new Map<string, { base?: string | null; done: Promise<unknown> }>();

  /** `base` null: nobody else begins from it. */
  private async alone<T>(repositoryId: string, base: string | null | undefined, fetch: () => Promise<T>): Promise<T> {
    const running = fetch().finally(() => { this.bases.delete(repositoryId); });
    this.bases.set(repositoryId, { base, done: running.then(() => undefined, () => undefined) });
    return running;
  }

  /** A new workspace begins from what GitHub has now. A person's own computer asks with the access it was given, and without one with its own
   * Git sign-in, which its agents have too. An organization's computer asks with the word of the person who creates it: its own sign-in
   * is its administrator's. Without an answer in time it begins from what is here, and the log says why. */
  private async freshBase(repositoryId: string, base: string | undefined, allowed: () => boolean, signed?: SignedFetch): Promise<void> {
    const { port, github } = this.deps, until = Date.now() + BASE_LIMIT_MS;
    for (let other = this.bases.get(repositoryId); other; other = this.bases.get(repositoryId)) {
      await endsBy(other.done, until);
      if (other.base === base || Date.now() >= until) return;
    }
    if (!github || !port.fetchBase) return;
    await this.alone(repositoryId, base, () => github.fetchForBase(repositoryId, this.fetchAccess(repositoryId, signed), allowed, until,
      (access, current) => port.fetchBase!(repositoryId, base, access, current, until))).catch(() => undefined);
  }

  /** One way, never a second one after it: the access Zeros was given here, the word of the person who asks, then the computer's own sign-in. */
  private fetchAccess(repositoryId: string, signed?: SignedFetch) {
    // Never on a Mac: its keychain, or an SSH key's agent, may ask on the screen, and that window outlives the fetch.
    return this.standingFor(repositoryId) ?? signed ?? (this.deps.access?.machine?.kind === "personal" && process.platform !== "darwin" ? "own" : null);
  }

  /** A workspace that goes on with a picked branch begins from what GitHub has of it now, or isn't made. */
  private async freshBranch(repositoryId: string, continues: RemoteContinuedBranch, allowed: () => boolean, signed?: SignedFetch): Promise<ContinuedHere> {
    const { port, github } = this.deps, project = this.publishes(repositoryId);
    if (!github || !port.fetchContinued || !project) throw new HostFailure("github-not-set");
    const until = Date.now() + PICKED_LIMIT_MS;
    for (let other = this.bases.get(repositoryId); other; other = this.bases.get(repositoryId)) {
      await endsBy(other.done, until);
      if (Date.now() >= until) throw new HostFailure("github-unreachable");
    }
    const reply = await this.alone(repositoryId, null, () => github.fetchForBase(repositoryId, this.fetchAccess(repositoryId, signed), allowed, until,
      (access, current) => port.fetchContinued!(repositoryId, continues, project, access, current, until), true));
    if ("refusal" in reply) {
      if (reply.refusal === "capability-not-granted") throw new AccessChanged(reply.refusal);
      throw new HostFailure(reply.refusal);
    }
    if (!reply.result) throw new HostFailure("branch-gone");
    return { ...continues, project, remote: reply.result };
  }

  /**
   * The remote id and the native id are reserved together before the engine
   * creates anything, so a crash at any point leaves a record naming both. A
   * create the engine cannot prove finished or absent reports `unknown`.
   */
  private async create(operationId: string, repositoryId: string, input: Omit<CreateParams, "continues" | "github"> & { continues?: ContinuedHere },
    seen: SeenWorkspaces | undefined, fromBranch?: (reservation: HostCreationReservation) => Promise<{ nativeWorkspaceId: string }>): Promise<string> {
    let reservation: WorkspaceReservation;
    try {
      reservation = this.deps.bindings.reserve({
        operationId, workspaceId: this.newId(), hostId: this.deps.hostId, profileId: this.deps.profileId,
        repositoryId, nativeWorkspaceId: this.deps.port.allocateNativeWorkspaceId(input.prompt),
      });
    } catch (error) {
      // Nothing was reserved, so the engine was never asked to create anything.
      if (error instanceof WorkspaceLimitReached) throw new HostFailure("workspace-limit");
      this.diagnose(operationId, "reserve", error, "failed");
      throw error;
    }
    this.creating.add(operationId);
    try {
      let created: { nativeWorkspaceId: string } | undefined;
      try {
        created = fromBranch ? await fromBranch(reservation) : await this.deps.port.createWorkspace({
          operationId, workspaceId: reservation.workspaceId, nativeWorkspaceId: reservation.nativeWorkspaceId,
          repositoryId, ...input, ...(seen && { seen }), ...(this.deps.access?.machine?.kind === "personal" && { uniqueBranch: true as const }),
        });
      } catch (error) {
        const state = await this.deps.port.workspaceCreation(reservation).catch(() => "unverified" as const);
        if (state !== "complete") this.diagnose(operationId, "engine-create", error, state === "absent" ? "failed" : "unknown");
        if (state === "absent") {
          this.deps.bindings.abandonReservation(operationId);
          throw new HostFailure(unnamed(error, this.deps.diskFull));
        }
        // Only a workspace the engine proves is this reservation's own is bound:
        // an "already exists" refusal names someone else's workspace.
        if (state !== "complete") throw new OutcomeUnknown();
      }
      if (created && created.nativeWorkspaceId !== reservation.nativeWorkspaceId) throw new OutcomeUnknown();
      try {
        this.deps.bindings.bindReservation(operationId);
        this.membershipRevision += 1;
      } catch (error) {
        // The workspace exists and its reservation still names it: reconciling
        // at the next start binds it, so the outcome is unknown, not failed.
        this.diagnose(operationId, "bind", error, "unknown");
        throw new OutcomeUnknown();
      }
      return reservation.workspaceId;
    } finally {
      this.creating.delete(operationId);
    }
  }

  private diagnose(operationId: string, stage: HostDiagnostic["stage"], error: unknown, outcome: HostDiagnostic["outcome"]): void {
    try {
      this.deps.diagnostic?.({ operationId, operation: "workspace.create", stage, category: hostDiagnosticCategory(error), outcome });
    } catch {
      // A log that can't be written never changes the operation's outcome.
    }
  }
}

function transcriptKey(workspaceId: string, bindingGeneration: number, chatId: string): string {
  return `${workspaceId}\0${bindingGeneration}\0${chatId}`;
}

/**
 * Explicit field lists: whatever else the engine returns stays on the host.
 * The repository is named by the id the host's owner approved it under,
 * unless the engine has a name for it; never by its folder's path.
 */
function workspaceResult(workspaceId: string, view: HostWorkspaceView, repositoryId: string) {
  return {
    workspaceId, branch: view.branch, title: view.title, status: view.status,
    repository: { repositoryId, name: view.repository ?? repositoryId },
  };
}

function chatResult(chat: HostChatView) {
  return { chatId: chat.chatId, title: chat.title, agentId: chat.agentId, updatedAt: chat.updatedAt };
}
