import {
  answersHistoryPage, RemoteHistoryEventSchema, RemoteHistoryResultSchema, RemoteHistoryChangesResultSchema,
  type RemoteHistoryParams, type RemoteChatHistory,
} from "@zeros/protocol/remote-history";
import { REMOTE_SCRIPT_CHANGES, REMOTE_SCRIPT_READS, type RemoteScriptLog } from "@zeros/protocol/remote-scripts";
import type { AgentHandover } from "@zeros/protocol/agent-handover";
import { agentHandoverAnswerMessage, type AgentHandoverAnswer } from "@zeros/protocol/agent-handover-server";
import { HandoverAnswerSchema } from "../../shared/agent-handover";
import { handoutComputer } from "../../shared/agent-handout";
import { githubDeclined } from "../../shared/remote-github-confirmation";
import type { GithubDialog } from "./github-dialog";
import { GithubAgreements, type GithubConfirmation } from "./github-agreements";
import { HOST_GITHUB_CHANGES, HOST_GITHUB_READS, type HostGithubRepository } from "@zeros/protocol/remote-host-github";
import { remoteGithubSigned, RemoteGithubProjectSchema, remotePullRequestText, RemotePublishRequestSchema, type RemoteGithubIntent, type RemoteGithubStanding, type RemotePublishConsent, type RemotePublishRequest } from "@zeros/protocol/remote-github";
import {
  REMOTE_AUTHORITY_REFUSALS, type RemoteAccessFrame, RemoteAccessFrameSchema, RemoteChatQueueSchema, RemoteMessageEventSchema, RemotePromptStatusSchema, RemotePromptResultSchema, RemoteQueueEventSchema,
  RemoteResumeQueueResultSchema, RemoteSenderSchema, RemoteSteerResultSchema, RemoteUnqueueResultSchema, RemoteWorkspaceAccessSchema, type RemoteWorkspaceAccess,
  RemoteWorkspaceAccessSummarySchema,
} from "@zeros/protocol/remote-authority";
import { remoteArchivedList, RemoteWorkspaceArchiveResultSchema, RemoteWorkspaceRestoreResultSchema } from "@zeros/protocol/remote-archive";
import { remoteMachineDeviceProof } from "@zeros/protocol/remote-machines";
import type { StoredPromptFiles } from "./prompt-files";
import { promptQueueKey, type StoredHistoryCache, type StoredWorkspaceNames, type StoredPromptQueue } from "./workspace-storage";
import { workspaceScopeKey, type DevicePrompt, type WorkspaceScope } from "@zeros/protocol/workspace-client";
import { terminalResults, terminalView } from "../../shared/remote-terminal-contract";
import { answersAttachment, ATTACHMENT_CHANGES, ATTACHMENT_READS } from "../../shared/remote-attachment-contract";
import { answersRefList, answersStashPage, type StashPage, base64Bytes, checkoutSwitches, checkoutReadResults, checkoutWriteResults, DEFAULT_BINARY_READ_BYTES, unsignedFetch } from "../../shared/remote-checkout-contract";
import { createHash, randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  REMOTE_PROTOCOL,
  RemoteDestinationSchema,
  RemoteEventCursorSchema,
  canonicalRemoteJson,
  canonicalRemoteOperationInput,
  remoteHostOperationPermission,
  remoteOperationCapability,
  type RemoteCapability,
  type RemoteDestination,
  type RemoteEventCursor,
  type RemoteOperationRequest,
  type RemotePrincipal,
} from "@zeros/protocol/remote-host";
import {
  REMOTE_DEVICE_KEY_VERSIONS,
  REMOTE_PAIRING_TTL_MS,
  remoteComparisonCode,
  signRemoteAdmission,
  signRemotePairCancel,
  signRemotePairConfirm,
  signRemotePairRequest,
  verifyRemoteAccessEnded,
  verifyRemotePairOffer,
  verifyRemotePairVerdict,
  verifyRemoteWelcome,
  type RemoteDeviceSigner,
  RemoteGrantUpdateSchema,
  type RemoteGrantSummary,
  type RemoteIntroduction,
  type RemotePinnedHost,
} from "@zeros/protocol/remote-pairing";
import {
  answersRemoteHistory, remoteHistoryResults, type RemoteHistoryResult,
  REMOTE_RELAY_RECOVERY_PASS_READ,
  REMOTE_SESSION_CAPABILITIES_READ,
  RemoteAgentSignInCancelResultSchema, RemoteAgentSetModeResultSchema, RemoteAgentSetModelResultSchema,
  RemoteAgentSignInLinkResultSchema,
  RemoteAgentSignInStateSchema,
  RemoteAgentsListResultSchema,
  RemoteMessageSearchResultSchema, answersRemoteSearch, type RemoteMessageSearchResult,
  RemoteAgentUpdateSchema,
  RemoteDeferredEventSchema, type RemoteChatFocus, RemoteSessionCapabilitiesResultSchema,
  REMOTE_SESSION_CAPABILITIES_AT_ONCE,
  RemoteInterruptionSchema, RemoteStopReasonSchema,
  RemoteOptionAnswerSchema, RemotePermissionOptionsSchema,
  type RemoteSessionCapability,
} from "@zeros/protocol/remote-agents";
import { HOST_AGENT_CHANGES, HOST_AGENT_READS } from "@zeros/protocol/remote-host-agents";
import { HANDED_WORK_READS, HANDOUT_READS } from "../../shared/agent-handout";
import { HOST_APPROVAL_CHANGES, HOST_APPROVAL_READS } from "@zeros/protocol/remote-host-approvals";
import { HOST_AUTOMATION_CHANGES, HOST_AUTOMATION_READS } from "@zeros/protocol/remote-host-automation";
import { HOST_SPACES_READS } from "@zeros/protocol/remote-host-spaces";
import { HOST_UPDATE_CHANGES, HOST_UPDATE_READS, type HostUpdate } from "@zeros/protocol/remote-host-update";
import { OperationCatalogSchema, REMOTE_OPERATION_CATALOG_READ, type OperationCatalog } from "@zeros/protocol/remote-operation-catalog";
import { PREVIEW_READS, PREVIEW_SERVER_READS, PreviewHostFrameSchema, type PreviewAppFrame } from "@zeros/protocol/remote-previews";
import { PageLine, PageRefused } from "./page-line";
import { newRemoteNonce, nodeRemoteCrypto as crypto } from "../../src/engine/host/device-keys";
import { RepositoryCancelPrepareResultSchema, RepositoryPrepareResultSchema } from "@zeros/protocol/remote-repositories";
import { RemoteChatAgentSchema } from "@zeros/protocol/remote-chat-agent";
import { RemoteRewindResultSchema, RemoteRewoundEventSchema, RemoteRewoundSchema, RemoteUndoRewindResultSchema } from "@zeros/protocol/remote-rewinds";
import { answersRemoteQuestions, remoteAnswerText, RemoteQuestionAnswersSchema, RemoteQuestionsSchema } from "@zeros/protocol/remote-questions";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS, HOST_WIDE_READS, REMOTE_PROMPT_LIMITS, sessionResponses } from "../../src/engine/host/operation-params";
import { encodeRemoteFrame, RemoteFrameDecoder } from "../../src/engine/transport/remote-frames";
import { remoteHostStateOf, type RemoteHostContext, type RemoteHostEvidence, type RemoteHostStateReading } from "./connection-state";
import { deviceKeyFingerprint } from "../../src/engine/host/device-key-fingerprint";
import { logHungUp, type HungUp } from "./connection-log";
import { ControllerIdentityError, type ControllerProfile, type PairingKeys } from "./controller-identity";
import { LOCAL_LABEL, selectedSsh, PairedHostStoreError, type PairedHost, type PairedHostStore, type PendingPairing } from "./paired-hosts";
import { isPushed } from "./pushed-frames";
import { EndingList, ListedPairings, OverdueList, PairingList, ReconnectList } from "./reconnect-list";
import {
  forgetSshHostPin, recordSshHostPin,
  type SshCarrierEvidence, type SshCarrierTarget, type SshHostPin,
} from "./ssh-carrier";
import { readPrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { sshKeyFingerprint } from "./ssh-enrollment";
import type { UncertainNotice, UncertainSendStore } from "./uncertain-sends";

/**
 * The controller side of a paired remote host (gate 2, step 2.4; fixture
 * only until the native macOS checkpoint): pairing through the signed
 * device-key handshake, admission, reconnection and requests, over a carrier
 * that hands back a byte stream to the host's attach helper.
 *
 * Every state comes from evidence (connection-state.ts). Nothing the host
 * sends is persisted: the event cursor and any snapshot stay in memory, so a
 * restarted controller resyncs from the host. Ordinary requests keep only
 * a sealed notice. Opt-in queued prompts have their own sealed store.
 */

/** A byte stream to one host's attach helper, and what its end proves. */
export interface CarrierConnection {
  readonly stream: Duplex;
  readonly ended: Promise<SshCarrierEvidence>;
  close(): void;
  /** The SSH host key this run trusts. */
  readonly pin: SshHostPin;
}

export type OpenCarrier = (target: SshCarrierTarget) =>
  | { ok: true; connection: CarrierConnection }
  | { ok: false; evidence: SshCarrierEvidence };

export interface AdmittedChannel {
  readonly slow?: boolean;
  /** Bytes that were sent and may not have arrived yet. */
  readonly onTheWay?: number;
  readonly ended: Promise<RemoteHostEvidence>;
  send(bytes: Buffer): void;
  listen(receive: (bytes: Buffer) => void): void;
  close(): void;
}

export type RelayConfirmation = Omit<PairInput, "ssh" | "sshPin">;
type DirectPairInput = PairInput | (RelayConfirmation & { carrier: "local"; profileId: string });
export type RelayPairInput = RelayConfirmation & {
  source: "qr" | "copied-text";
  invitation: unknown;
  /** A fresh re-entry invitation after a lost verdict's recovery window. */
  pendingAlias?: string;
  label: string;
  /** Asked where this computer is already paired: true once its old entry was forgotten because its access had ended. */
  replace?: (hostId: string) => Promise<boolean>;
};

export interface ControllerRelay {
  invitations: {
    start(input: RelayPairInput): Promise<PairOutcome>;
    resume(alias: string, input: RelayConfirmation): Promise<PairOutcome>;
    stop(target?: { alias: string } | { hostId: string }): void;
  };
  enable(input: {
    host: PairedHost; principal: RemotePrincipal; transcript: string;
    exchange(proof: { nonce: string; signature: string }): Promise<RemoteCallResult | null>;
    current(): boolean;
  }): Promise<boolean>;
  admit(input: {
    host: PairedHost; signer: RemoteDeviceSigner; signal: AbortSignal; mayAct(): boolean;
  }): Promise<(Admitted & { ok: true; channel: AdmittedChannel }) | { ok: false; reading: RemoteHostStateReading }>;
  /** Keeps the pairing's Relay recovery pass, through `read` (naming the pass held) on a session whose host accepted `relay-recovery`. */
  recover?(input: {
    host: PairedHost; grant: RemoteGrantSummary; read(held?: string): Promise<RemoteCallResult | null>; current(): boolean;
  }): Promise<boolean>;
}

export type RemoteScope = Extract<WorkspaceScope, { placement: "remote" }>;

export interface RemoteControllerDeps {
  confirmGithub?: GithubConfirmation;
  account?: string;
  relay?: ControllerRelay;
  profile: ControllerProfile;
  store: PairedHostStore;
  /** One sealed device key per pairing. */
  keys: PairingKeys;
  /** Sealed notices of sends that may have run. */
  notices: UncertainSendStore;
  promptQueue?: () => StoredPromptQueue;
  historyCache?: () => StoredHistoryCache;
  workspaceNames?: () => StoredWorkspaceNames;
  /** Removes this account's saved chat history from one host. */
  clearHistory?: (hostId: string) => void;
  promptFiles?: () => StoredPromptFiles;
  /** Removes the files that wait here for one host. */
  clearFiles?: (hostId: string) => void;
  open: OpenCarrier;
  openLocal?: (profileId: string) => AdmittedChannel | null;
  discoverLocalProfile?: () => string | null;
  /** The owner's side of a host on this computer. Absent where this app never attaches one by itself. */
  localOwner?: import("./local-attachment").LocalHostOwner;
  now?: () => number;
  /** Spreads Connects after the Relay's daily reset. */
  random?: () => number;
  /** How long a handshake step or a request waits for the host. */
  timeoutMs?: number;
}

export interface PairCodeView {
  code: string;
  hostId: string;
  /** The host's Zeros device key and this pairing's own, as the host's pairing review shows them: both are compared there. */
  hostKey: string;
  controllerKey: string;
  expiresAt: number;
  /** What the owner does with the code: types it on the host, where its owner then approves. */
  instruction: string;
}

export interface PairInput {
  ssh: { user: string; host: string; port: number; identityFile: string };
  /** The SSH host key the owner verified independently of this connection. */
  sshPin: SshHostPin;
  controllerName: string;
  /**
   * Shows the code with its instruction. Resolves true once the owner chose
   * to go on; false cancels the pairing. The pairing's deadline also ends it.
   */
  confirmCode(view: PairCodeView): Promise<boolean>;
  /** "Waiting for approval on <host>": the owner types the code on the host and chooses what to allow. */
  onWaiting?(view: PairCodeView): void;
  /**
   * After the host's approval, for a host that Zeros named and not the owner: whether that host says "Connected.". Another one
   * could have taken the code. Until `until`. False, or left out: nothing of it is kept.
   */
  confirmConnected?(until: number): Promise<boolean>;
  /** Cancels the pairing at any step; the host is told whenever it can be. */
  signal?: AbortSignal;
  /**
   * Whether the owner may still act, checked before the carrier opens and
   * before each signature. Refused before the confirmation leaves, the
   * pairing ends with nothing kept; refused after, it stays pending.
   */
  mayAct?: () => boolean;
}

/** A pending pairing as the owner may see it. */
export interface RemotePendingPairingView {
  alias: string;
  hostId: string;
  name: string;
  hostKeyFingerprint: string;
  carrier?: "local";
  sshKeyFingerprint: string | null;
  startedAt: number;
  expiresAt: number;
}

export type PairOutcome =
  | { ok: true; host: PairedHost }
  /** `pending` names a pairing whose verdict was lost: see {@link RemoteHostController.recoverPairing}. */
  | { ok: false; reason: string; reading?: RemoteHostStateReading; pending?: string };

export type ConnectOutcome =
  /** `reused`: the caller joined a connection that was live or being made; its options were not registered. */
  | { ok: true; session: RemoteHostSession; reused?: true }
  | { ok: false; reading: RemoteHostStateReading };

export type RemoteCallResult = { ok: boolean; started?: false; reason?: string; result?: unknown; replayed?: true; error?: { code: string; message: string } };

export interface ConnectOptions {
  /**
   * What this connection announces it speaks, once, right after admission;
   * `CONTROLLER_SESSION_CAPABILITIES` (nothing) when absent. The app's
   * service passes `APP_SESSION_CAPABILITIES`. The session's
   * `agentSessions` says whether the host accepted agent sessions.
   */
  announce?: readonly RemoteSessionCapability[];
  focus?: () => RemoteChatFocus;
  onFocus?: (chats: RemoteChatFocus) => void;
  onEvent?: (event: RemoteHostEventView, cursor: RemoteEventCursor) => void;
  /**
   * Called once the session caught up, before any event that came after the
   * catch-up point. `requests` is every prompt still waiting for this
   * controller at that point, from the snapshot or, after a replay, read
   * again from the host: a prompt not in it was answered or withdrawn while
   * this controller was away.
   */
  onSync?: (sync: { mode: "replayed" | "resynced"; snapshot: RemoteHostSnapshot | null; requests: readonly RemoteHostPrompt[] }) => void;
  /**
   * Every workspace this controller may see now, and those it knew before, by
   * repository: before a replay or snapshot is delivered. A replay only
   * continues what is held while this answers true.
   */
  onWorkspaces?: (rows: RemoteWorkspaceList["workspaces"], known: ReadonlyMap<string, string>) => boolean;
  /**
   * Asked right before anything is sent on the session (an operation, an
   * answer, a read, a status lookup or a pending list): false holds it back.
   * The owner's decision about whether this controller may act at all, made
   * outside it (an entitlement being read again), checked at the moment of
   * dispatch, after every wait the send made.
   */
  mayDispatch?: () => boolean;
  pendingRevalidation?: () => Promise<void> | undefined;
  /** The host changed what this controller may do, on the same grant epoch and connection. */
  onGrant?: () => void;
  /** What the host says of this person's access: at the start, then whenever something in it changes. */
  onAccess?: (access: RemoteAccessFrame) => void;
  /** What agents there ask of an app that carries work for them, only after this one read `handout.open`. */
  onHandout?: (frame: unknown) => void;
  /** A request no longer waits: answered here, on another device or on that computer, or its turn is over. */
  onAnswered?: (requestId: string) => void;
}

/**
 * What the controller knows of a send whose result never arrived.
 * `outcome-unknown` and `unknown` mean the host holds its receipt and it may
 * have run. `may-have-run` is a send from before a restart, whose parameters
 * were never kept, or one the host refused in a way that does not rule out
 * that it ran.
 */
export type UncertainStatus = "sent" | "unconfirmed" | "accepted" | "unknown" | "outcome-unknown" | "may-have-run";

interface UncertainSend {
  hostId: string;
  alias: string;
  controllerId: string;
  operationId: string;
  operation: string;
  sentAt: number;
  status: UncertainStatus;
  /** The exact request and parameters sent; frozen. Absent for a send restored after a restart. */
  request?: Readonly<RemoteOperationRequest>;
  params?: unknown;
  /**
   * Status lookups run one at a time per send. `issued` counts them and
   * `applied` is the latest whose answer applied; a retry moves both on, so
   * an answer to a lookup made before it never applies.
   */
  issued: number;
  applied: number;
  lookup?: Promise<void>;
}

type Frame = Record<string, unknown> & { type?: unknown };

const DEFAULT_TIMEOUT_MS = 20_000;
/** A connection over which nothing comes back within this time is over. */
const PROOF_MS = 5_000;
/** How long a computer the person looks at may say nothing before it is asked. */
const SILENCE_MS = 45_000;
// Access checks, scoped-token propagation and Git can consume separate waits on the host.
const GIT_TRANSFER_TIMEOUT_MS = 100_000;
/** Agents stop, a script may run, Git saves and brings back whole folders. A host that takes longer is asked how it went. */
const LONG_OPERATIONS: ReadonlySet<string> = new Set(["git.push", "git.fetch", "workspace.archive", "workspace.restore"]);
/** Frames nobody waits for (such as a result after its request timed out) are dropped past this many. */
const UNCLAIMED_FRAME_LIMIT = 256;
/** Events held while a session catches up; a host that sends more is not following the protocol. */
const CATCH_UP_EVENT_LIMIT = 10_000;

const isFrame = (value: unknown): value is Frame => typeof value === "object" && value !== null && !Array.isArray(value);
const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");
const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

/**
 * A deep-frozen copy in plain JSON, taken once, or null for anything the
 * host's canonical form refuses (an explicit undefined among them). Every
 * later check, the frame and the reply's match read this copy, never the
 * caller's objects, which may change while a request is out.
 */
function frozenJson<T>(value: T): T | null {
  try {
    const copy = structuredClone(value);
    canonicalRemoteJson(copy);
    return deepFreeze(copy);
  } catch {
    return null;
  }
}

// ── Shapes the host sends ───────────────────────────────
// Every payload is checked whole before it settles anything, authorizes a
// retry or reaches a consumer: a host that sends anything else ends the
// connection, and the send it answered stays uncertain.

const ErrorSchema = z.object({ code: z.string().max(128), message: z.string().max(4096) }).strict();
const RefusalSchema = z.object({
  ok: z.literal(false),
  reason: z.string().min(1).max(128),
  error: ErrorSchema.optional(),
  started: z.literal(false).optional(),
}).strict();
const ResultSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown().optional(), replayed: z.literal(true).optional() }).strict(),
  RefusalSchema,
]);
const ResultFrameSchema = z.object({ type: z.literal("result"), id: z.string().min(1).max(64), result: z.unknown() }).strict();

const count = z.number().int().nonnegative().safe();
const time = z.number().nonnegative().finite();
const ChatRowSchema = z.object({
  chatId: uuid, title: z.string().max(4096).nullable(), agentId: z.string().max(256).nullable(), updatedAt: time,
}).strict();
const workspaceRow = {
  workspaceId: uuid,
  branch: z.string().max(1024),
  title: z.string().max(4096).nullable(),
  status: z.string().max(128),
  repository: z.object({ repositoryId: z.string().min(1).max(256), name: z.string().max(256) }).strict(),
  /** On an enrolled host only. */
  access: RemoteWorkspaceAccessSummarySchema.optional(),
};
const WorkspaceRowSchema = z.object(workspaceRow).strict();
const PromptWorkspaceSchema = WorkspaceRowSchema.extend({
  promptTarget: z.strictObject({ chatId: uuid, bindingGeneration: z.int().positive() }),
});
const SnapshotWorkspaceSchema = z.object({
  ...workspaceRow, chats: z.array(ChatRowSchema), chatsTruncated: z.literal(true).optional(),
}).strict();
const entry = { seq: count, turnId: uuid, recordedAt: time };
const TranscriptEntrySchema = z.discriminatedUnion("kind", [
  z.object({ ...entry, kind: z.literal("user"), text: z.string(), sender: RemoteSenderSchema.nullable().optional() }).strict(),
  z.object({ ...entry, kind: z.literal("text"), text: z.string() }).strict(),
  z.object({ ...entry, kind: z.literal("done"), stopReason: z.string().max(64), interruption: RemoteInterruptionSchema }).strict(),
  z.object({ ...entry, kind: z.literal("gap"), missing: count }).strict(),
  z.object({ ...entry, kind: z.literal("refused"), capability: z.literal("edit"), reason: z.literal("capability-not-granted") }).strict(),
]);
/** A session that negotiated agent sessions is also shown a provider's activity. */
const AgentSessionEntrySchema = z.discriminatedUnion("kind", [
  ...TranscriptEntrySchema.options,
  z.object({ ...entry, kind: z.literal("update"), update: RemoteAgentUpdateSchema }).strict(),
]);
const windowOf = (entries: z.ZodType<z.infer<typeof AgentSessionEntrySchema>>) =>
  ({ chatId: uuid, entries: z.array(entries), hasOlder: z.boolean(), unrecorded: count.optional() });
const transcriptWindow = windowOf(TranscriptEntrySchema);
/** `rewound`: only to a session that announced `chat-rewinds`. */
const agentSessionWindow = { ...windowOf(AgentSessionEntrySchema), rewound: RemoteRewoundSchema.optional() };
const BoundWindowSchema = z.strictObject({
  ...agentSessionWindow,
  binding: z.strictObject({ workspaceId: uuid, repositoryId: workspaceRow.repository.shape.repositoryId, generation: z.int().positive() }),
});
const eventBase = { workspaceId: uuid, chatId: uuid, turnId: uuid };
const prompt = { ...eventBase, requestId: uuid, resolverEpoch: z.number().int().positive().safe(), expiresAt: time };
const PromptSchema = z.discriminatedUnion("kind", [
  z.object({ ...prompt, kind: z.literal("permission"), title: z.string().max(REMOTE_PROMPT_LIMITS.title),
    /** Only to a session that announced `permission-options`, for a person who may take more than once. */
    options: RemotePermissionOptionsSchema.optional(),
    /** Only to a session that announced `publish-requests`. */
    publish: RemotePublishRequestSchema.optional() }).strict(),
  z.object({ ...prompt, kind: z.literal("question"), prompt: z.string().max(REMOTE_PROMPT_LIMITS.prompt),
    /** Only to a session that announced `questions`. */
    questions: RemoteQuestionsSchema.optional() }).strict(),
]);
type RemotePrompt = z.infer<typeof PromptSchema>;
export type RemoteHostPrompt = RemotePrompt;
const textEvent = z.object({ ...eventBase, kind: z.literal("text"), text: z.string() }).strict();
const refusedEvent = z.object({ ...eventBase, kind: z.literal("refused"), capability: z.literal("edit"), reason: z.literal("capability-not-granted") }).strict();
/** What a controller may see of agent activity on the host (`RemoteHostEvent`). */
export const RemoteHostEventSchema = z.discriminatedUnion("kind", [
  RemoteDeferredEventSchema, textEvent, RemoteMessageEventSchema, RemoteQueueEventSchema, RemoteHistoryEventSchema,
  ...PromptSchema.options,
  z.object({ ...eventBase, kind: z.literal("done"), stopReason: z.enum(["end_turn", "cancelled"]) }).strict(),
  refusedEvent,
]);
/** What a session that negotiated agent sessions may see: a provider's activity and every stop reason too. */
export const RemoteAgentSessionEventSchema = z.discriminatedUnion("kind", [
  RemoteDeferredEventSchema, textEvent, RemoteMessageEventSchema, RemoteQueueEventSchema, RemoteHistoryEventSchema, RemoteRewoundEventSchema,
  ...PromptSchema.options,
  z.object({ ...eventBase, kind: z.literal("done"), stopReason: RemoteStopReasonSchema, interruption: RemoteInterruptionSchema }).strict(),
  refusedEvent,
  z.object({ ...eventBase, kind: z.literal("update"), update: RemoteAgentUpdateSchema }).strict(),
]);
/**
 * An event as a consumer receives it. Only a connection that announced agent
 * sessions (`ConnectOptions.announce`) can be given an `update` or a stop
 * reason other than `end_turn` and `cancelled`.
 */
export type RemoteHostEventView = z.infer<typeof RemoteAgentSessionEventSchema>;
const eventFrame = (event: z.ZodType<RemoteHostEventView>) => z.object({
  type: z.literal("event"),
  cursor: RemoteEventCursorSchema,
  event,
}).strict();
const EventFrameSchema = eventFrame(RemoteHostEventSchema);
const AgentSessionEventFrameSchema = eventFrame(RemoteAgentSessionEventSchema);
const ResumeResultSchema = z.object({
  bootId: uuid,
  cursor: RemoteEventCursorSchema,
  replayed: count,
}).strict();
const snapshotOf = (window: typeof transcriptWindow | typeof agentSessionWindow) => z.object({
  bootId: uuid,
  cursor: RemoteEventCursorSchema,
  workspaces: z.array(SnapshotWorkspaceSchema),
  requests: z.array(PromptSchema),
  transcripts: z.array(z.object({ workspaceId: uuid, ...window }).strict()),
  transcriptsTruncated: z.boolean(),
  workspacesTruncated: z.literal(true).optional(),
}).strict();
const SnapshotResultSchema = snapshotOf(transcriptWindow);
const AgentSessionSnapshotSchema = snapshotOf(agentSessionWindow);
/** Its transcripts hold `update` entries only on a connection that announced agent sessions. */
export type RemoteHostSnapshot = z.infer<typeof AgentSessionSnapshotSchema>;

/** The results of the operations this controller sends, as the host's adapter returns them. */
const OPERATION_RESULTS = {
  "workspace.rerunSetup": REMOTE_SCRIPT_CHANGES["workspace.rerunSetup"].result,
  "workspace.startRun": REMOTE_SCRIPT_CHANGES["workspace.startRun"].result,
  "workspace.stopSetup": REMOTE_SCRIPT_CHANGES["workspace.stopSetup"].result,
  "workspace.stopRun": REMOTE_SCRIPT_CHANGES["workspace.stopRun"].result,
  ...checkoutWriteResults,
  ...terminalResults,
  "workspace.create": z.object({ workspaceId: uuid }).strict(),
  "workspace.createFromBranch": z.strictObject({ workspaceId: uuid }),
  "chats.createChild": z.strictObject({ chatId: uuid, parentChatId: uuid, rootChatId: uuid }),
  "chats.attach": ATTACHMENT_CHANGES["chats.attach"].result,
  "chats.detach": ATTACHMENT_CHANGES["chats.detach"].result,
  "chats.upsert": z.object({ chat: ChatRowSchema }).strict(),
  "workspace.rename": z.strictObject({ workspaceId: uuid, title: z.string() }),
  "workspace.setStatus": z.strictObject({ workspaceId: uuid, status: z.string() }),
  "workspace.archive": RemoteWorkspaceArchiveResultSchema,
  "workspace.restore": RemoteWorkspaceRestoreResultSchema,
  "chats.rename": z.strictObject({ chatId: uuid, title: z.string() }),
  "chats.rewind": RemoteRewindResultSchema,
  "chats.undoRewind": RemoteUndoRewindResultSchema,
  AGENT_COMPACT: sessionResponses.AGENT_COMPACT,
  AGENT_STOP_BACKGROUND_TASK: sessionResponses.AGENT_STOP_BACKGROUND_TASK,
  AGENT_PROMPT: z.union([z.object({ turnId: uuid }).strict(), RemotePromptResultSchema]),
  "agent.handover": HandoverAnswerSchema,
  "agent.handoverApart": HandoverAnswerSchema,
  AGENT_UNQUEUE: RemoteUnqueueResultSchema,
  AGENT_RESUME_QUEUE: RemoteResumeQueueResultSchema,
  AGENT_STEER: RemoteSteerResultSchema,
  "workspace.share": z.strictObject({ workspaceId: uuid }),
  AGENT_CANCEL: z.object({ cancelled: z.boolean() }).strict(),
  AGENT_SIGN_IN: terminalResults.PTY_CREATE,
  AGENT_SIGN_IN_LINK: RemoteAgentSignInLinkResultSchema,
  AGENT_SIGN_IN_CANCEL: RemoteAgentSignInCancelResultSchema,
  AGENT_SET_MODE: RemoteAgentSetModeResultSchema,
  AGENT_SET_MODEL: RemoteAgentSetModelResultSchema,
  "repository.prepare": RepositoryPrepareResultSchema,
  "repository.cancelPrepare": RepositoryCancelPrepareResultSchema,
  "hostAgents.signIn": HOST_AGENT_CHANGES["hostAgents.signIn"].result,
  "hostAgents.signInLink": HOST_AGENT_CHANGES["hostAgents.signInLink"].result,
  "hostAgents.signInCancel": HOST_AGENT_CHANGES["hostAgents.signInCancel"].result,
  "hostAgents.write": HOST_AGENT_CHANGES["hostAgents.write"].result,
  "hostAgents.resize": HOST_AGENT_CHANGES["hostAgents.resize"].result,
  "hostAgents.allow": HOST_AGENT_CHANGES["hostAgents.allow"].result,
  "hostAgents.install": HOST_AGENT_CHANGES["hostAgents.install"].result,
  "hostAgents.cancel": HOST_AGENT_CHANGES["hostAgents.cancel"].result,
  "hostUpdate.start": HOST_UPDATE_CHANGES["hostUpdate.start"].result,
  "hostUpdate.cancel": HOST_UPDATE_CHANGES["hostUpdate.cancel"].result,
  "hostApprovals.remove": HOST_APPROVAL_CHANGES["hostApprovals.remove"].result,
  "hostAutomation.set": HOST_AUTOMATION_CHANGES["hostAutomation.set"].result,
  "hostGithub.allow": HOST_GITHUB_CHANGES["hostGithub.allow"].result,
  "hostGithub.end": HOST_GITHUB_CHANGES["hostGithub.end"].result,
} as const;
type RemoteOperationName = keyof typeof OPERATION_RESULTS;
const MAKES_WORKSPACE: ReadonlySet<string> = new Set(["workspace.create", "workspace.createFromBranch", "agent.handoverApart"]);
const isOperationName = (name: string): name is RemoteOperationName => Object.hasOwn(OPERATION_RESULTS, name);

/** The results of the reads this controller sends. */
const READ_RESULTS = {
  "workspace.setupInfo": REMOTE_SCRIPT_READS["workspace.setupInfo"].result,
  "workspace.runInfo": REMOTE_SCRIPT_READS["workspace.runInfo"].result,
  "workspace.runLog": REMOTE_SCRIPT_READS["workspace.runLog"].result,
  "mcp.resolveComposed": REMOTE_SCRIPT_READS["mcp.resolveComposed"].result,
  "mcp.gateway.status": REMOTE_SCRIPT_READS["mcp.gateway.status"].result,
  ...remoteHistoryResults,
  "chats.history": RemoteHistoryResultSchema,
  "chats.historyChanges": RemoteHistoryChangesResultSchema,
  ...checkoutReadResults,
  PTY_LIST: terminalView,
  AGENT_BACKGROUND_TASK_OUTPUT: sessionResponses.AGENT_BACKGROUND_TASK_OUTPUT,
  "workspace.list": z.strictObject({
    workspaces: z.array(WorkspaceRowSchema.extend({ mayArchive: z.boolean().optional() })),
    ...remoteArchivedList,
  }),
  "workspace.get": WorkspaceRowSchema,
  "workspace.access": RemoteWorkspaceAccessSchema,
  "chats.queue": RemoteChatQueueSchema,
  "chats.agent": RemoteChatAgentSchema,
  "chats.attachments": ATTACHMENT_READS["chats.attachments"].result,
  "chats.attachment": ATTACHMENT_READS["chats.attachment"].result,
  "chats.list": z.object({ chats: z.array(ChatRowSchema) }).strict(),
  "git.diff": z.object({
    // Null for a binary file, whose line counts Git does not know.
    files: z.array(z.object({ path: z.string().min(1).max(4096), additions: count.nullable(), deletions: count.nullable() }).strict()),
    patch: z.string(),
    truncated: z.boolean(),
  }).strict(),
  "messages.search": RemoteMessageSearchResultSchema,
  "messages.window": z.object(transcriptWindow).strict(),
  "agents.list": RemoteAgentsListResultSchema,
  "agents.signIn": RemoteAgentSignInStateSchema,
  "hostUpdate.show": HOST_UPDATE_READS["hostUpdate.show"].result,
  "hostSpaces.show": HOST_SPACES_READS["hostSpaces.show"].result,
  "hostApprovals.list": HOST_APPROVAL_READS["hostApprovals.list"].result,
  "hostAutomation.show": HOST_AUTOMATION_READS["hostAutomation.show"].result,
  "hostGithub.projects": HOST_GITHUB_READS["hostGithub.projects"].result,
  "hostGithub.show": HOST_GITHUB_READS["hostGithub.show"].result,
  "previews.servers": PREVIEW_SERVER_READS["previews.servers"].result,
  "handout.open": HANDOUT_READS["handout.open"].result,
  "handout.press": HANDOUT_READS["handout.press"].result,
  "handout.answer": HANDOUT_READS["handout.answer"].result,
  "agent.handoverState": HANDED_WORK_READS["agent.handoverState"].result,
  "agent.handoverStop": HANDED_WORK_READS["agent.handoverStop"].result,
  "hostAgents.list": HOST_AGENT_READS["hostAgents.list"].result,
  "hostAgents.signInState": HOST_AGENT_READS["hostAgents.signInState"].result,
  "hostAgents.terminal": HOST_AGENT_READS["hostAgents.terminal"].result,
} as const;
export type RemoteWorkspaceList = z.infer<(typeof READ_RESULTS)["workspace.list"]>;
const isReadName = (name: string): name is keyof typeof READ_RESULTS => Object.hasOwn(READ_RESULTS, name);
/** The same reads on a connection that announced agent sessions. */
const AGENT_SESSION_READ_RESULTS: Readonly<Record<keyof typeof READ_RESULTS, z.ZodType>> = {
  ...READ_RESULTS,
  "messages.window": z.object(agentSessionWindow).strict(),
};
const AGENT_SESSION_OPERATIONS: ReadonlySet<string> = new Set([
  "AGENT_SIGN_IN", "AGENT_SIGN_IN_LINK", "AGENT_SIGN_IN_CANCEL", "agents.signIn", "AGENT_SET_MODE", "AGENT_SET_MODEL",
  ...Object.keys(sessionResponses),
]);

export const CONTROLLER_SESSION_CAPABILITIES: readonly RemoteSessionCapability[] = Object.freeze([]);

const PendingResultSchema = z.object({ requests: z.array(PromptSchema) }).strict();
const AnsweredSchema = z.object({ answered: z.boolean() }).strict();
/** A prompt answer's identity: the prompt exactly as it was shown. */
export const RemoteAnswerSchema = z.object({
  destination: z.object({ hostId: uuid, workspaceId: uuid }).strict(),
  requestId: uuid,
  resolverEpoch: z.number().int().positive().safe(),
  turnId: uuid,
  kind: z.enum(["permission", "question"]),
}).strict();
export const RemoteAnswerResponseSchema = z.union([
  z.object({ decision: z.enum(["allow", "deny"]) }).strict(),
  RemoteOptionAnswerSchema,
  z.object({ text: z.string().max(4096) }).strict(),
  z.object({ answers: RemoteQuestionAnswersSchema }).strict(),
]);

/** A status answer for one operation; `unconfirmed` must name the operation asked about. */
const receiptStatus = (operation: RemoteOperationName) => z.discriminatedUnion("state", [
  z.object({ state: z.literal("unconfirmed"), operationId: uuid }).strict(),
  z.object({ state: z.literal("accepted") }).strict(),
  z.object({ state: z.literal("unknown") }).strict(),
  z.object({ state: z.literal("succeeded"), result: OPERATION_RESULTS[operation] }).strict(),
  z.object({ state: z.literal("failed"), error: ErrorSchema }).strict(),
]);

const statusSchema = (operation: RemoteOperationName) => operation === "AGENT_PROMPT" || operation === "AGENT_STEER"
  ? z.union([receiptStatus(operation), RemotePromptStatusSchema]) : receiptStatus(operation);

/**
 * Refusals the host gives only before it claims a receipt, so the operation
 * never started. Every other refusal can also come after the work ran (an
 * access check before delivery, a settlement that failed), so it leaves the
 * send as possibly run.
 */
const NOT_STARTED = new Set(["invalid-request", "unknown-operation", "not-available", "invalid-params"]);
/** States in which the host holds a receipt; a later `unconfirmed` never replaces them. */
const RECEIPT_HELD = new Set<UncertainStatus>(["accepted", "unknown", "outcome-unknown"]);
/** Prompts kept per session for answers; the oldest goes first past this many. */
const PROMPT_LIMIT = 1024;
/** How long an open request goes unchecked: at rest, and once its chat goes on. */
const PROMPT_RECHECK_MS = 10_000, PROMPT_ACTIVE_RECHECK_MS = 1_000;

/** One carrier run, framed. Events and access-ended are claimed by the session; everything else waits in order. */
class FrameLink {
  private readonly frames: Frame[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly decoder = new RemoteFrameDecoder();
  private claimer: ((frame: Frame) => boolean) | null = null;
  private finish!: () => void;
  closed = false;
  /** How often anything arrived. */
  received = 0;
  heardAt = performance.now();
  readonly done: Promise<void>;

  constructor(readonly connection: CarrierConnection | AdmittedChannel, private readonly hostId: string) {
    this.done = new Promise(resolve => (this.finish = resolve));
    const end = () => this.end();
    const receive = (chunk: Buffer) => {
      this.received += 1;
      this.heardAt = performance.now();
      let decoded: unknown[];
      try {
        decoded = this.decoder.push(chunk);
      } catch {
        this.hangUp("bad-frame");
        return;
      }
      for (const frame of decoded) {
        if (this.closed) return;
        if (!isFrame(frame)) {
          this.hangUp("bad-frame");
          return;
        }
        if (this.claimer?.(frame)) continue;
        if (this.frames.length >= UNCLAIMED_FRAME_LIMIT) this.frames.shift();
        this.frames.push(frame);
      }
      this.wake();
    };
    if ("stream" in connection) {
      connection.stream.on("data", receive);
      connection.stream.on("error", end);
      connection.stream.on("end", end);
      connection.stream.on("close", end);
    } else connection.listen(receive);
    void connection.ended.then(end);
  }

  private hangUp(reason: HungUp): void {
    if (!this.closed) logHungUp(this.hostId, reason);
    this.close();
  }

  get onTheWay(): number {
    return "stream" in this.connection ? this.connection.stream.writableLength : this.connection.onTheWay ?? 0;
  }

  /**
   * Hands the frames a session claims (events, access-ended) to it, starting
   * with any that arrived before it attached: a welcome and a signed
   * access-ended can arrive in one chunk.
   */
  attach(claim: (frame: Frame) => boolean): void {
    this.claimer = claim;
    for (let index = 0; index < this.frames.length;) {
      if (claim(this.frames[index]!)) this.frames.splice(index, 1);
      else index += 1;
    }
  }

  send(value: unknown): boolean {
    if (this.closed) return false;
    const encoded = encodeRemoteFrame(value);
    if ("stream" in this.connection) this.connection.stream.write(encoded);
    else {
      try { this.connection.send(encoded); }
      catch { this.hangUp("not-sent"); return false; }
    }
    return true;
  }

  /** The first matching frame, or null once the link closed, the wait ran out or the signal aborted. */
  async next(match: (frame: Frame) => boolean, timeoutMs: number, signal?: AbortSignal): Promise<Frame | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.frames.findIndex(match);
      if (index >= 0) return this.frames.splice(index, 1)[0]!;
      if (this.closed || Date.now() >= deadline || signal?.aborted) return null;
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.max(1, deadline - Date.now()));
        this.waiters.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
  }

  /**
   * Terminal at once: frames already decoded in the same chunk, after an
   * access-ended or a malformed frame, are never delivered.
   */
  close(): void {
    this.claimer = null;
    this.frames.length = 0;
    this.end();
    this.connection.close();
    if ("stream" in this.connection) this.connection.stream.destroy();
  }

  /** The stream ended: frames that arrived before it stay readable. */
  private end(): void {
    if (this.closed) return;
    this.closed = true;
    this.wake();
    this.finish();
  }

  private wake() {
    for (const waiter of [...this.waiters]) waiter();
  }
}

const introduction = (mode: "pair" | "admit"): RemoteIntroduction =>
  ({ type: "introduce", protocol: REMOTE_PROTOCOL, mode, versions: [...REMOTE_DEVICE_KEY_VERSIONS], nonce: newRemoteNonce() });

/** What the owner does with a pairing code: it is typed on the host, never sent. */
export function pairingInstruction(code: string): string {
  return `On the host Mac, run "zeros host pairing review" and type ${code}. Its owner then chooses what this Mac may do there.`;
}

const LOST_KEY: ReadonlySet<string> = new Set(["controller-key-unverifiable", "controller-key-sealed-key-rejected", "controller-key-mismatch"]);
const DECLINED_FILE = "local-forgotten.json";
const FORGOTTEN: RemoteHostStateReading = { state: "not-set-up", cause: "forgotten" };
/** The owner held this controller back (an entitlement being read again): says nothing about the host. */
const REVALIDATING: RemoteHostStateReading = { state: "unreachable", cause: "revalidating" };

/** The store replaced its file but could not sync it: what it shows now is the new state. */
const committed = (error: unknown) => error instanceof PairedHostStoreError && error.committed;

function keyFailure(error: unknown): string {
  return error instanceof ControllerIdentityError ? `controller-key-${error.code}` : "controller-key-failed";
}

type Admitted =
  | { ok: true; transcript: string; bootId: string; principal: RemotePrincipal; grant: RemoteGrantSummary }
  | { ok: false; reading: RemoteHostStateReading };

export class RemoteHostController {
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly sessions = new Map<string, RemoteHostSession>();
  private readonly connecting = new Map<string, Promise<ConnectOutcome>>();
  /** The carrier run of each connection attempt in progress, so Forget can end it. */
  private readonly dialing = new Map<string, AbortController>();
  private readonly attempts = new Map<string, FrameLink>();
  private readonly readings = new Map<string, RemoteHostStateReading>();
  /** Relay hosts whose room used its daily allowance: no Connect dials them before the reading's `retryAt`. */
  private readonly dailyHolds = new Map<string, RemoteHostStateReading & { retryAt: number }>();
  /**
   * Each host's connection generation. Forget moves it on, and every step of
   * an older attempt (signing, storing, publishing, callbacks) checks it
   * first, so nothing started before a Forget acts after it.
   */
  private readonly generations = new Map<string, number>();
  /** The generation of every host not listed above; shutdown moves it on. */
  private generationBase = 0;
  /**
   * Each pending pairing's generation: abandoning it (or shutdown) moves it
   * on, so neither the pairing still waiting for its verdict nor a recovery
   * in flight can complete it.
   */
  private readonly pairingGenerations = new Map<string, number>();
  private pairingGenerationBase = 0;
  /** The carrier run of each pending pairing in progress (its first attempt or a recovery), so abandoning the pairing can end it. */
  private readonly recoveries = new Map<string, FrameLink>();
  /**
   * Every pair() in progress, from key creation to its outcome: shutdown
   * aborts each one and closes its carrier run, so a gate-off, account change
   * or closed window ends a fresh pairing as it ends a connection.
   */
  private readonly pairing = new Set<{ stop: AbortController; link: FrameLink | null }>();
  /** In memory only: a restarted controller has no cursor and resyncs from a snapshot. */
  private readonly cursors = new Map<string, RemoteEventCursor>();
  /**
   * Which repository each workspace the host showed belongs to, for the
   * local grant check, and when each was learned: a full list replaces only
   * what was learned before it was asked.
   */
  private readonly workspaceRepositories = new Map<string, Map<string, { repositoryId: string; at: number }>>();
  /** Archived ones are no workspaces of the host's list. Only archiving and restoring reach them. */
  private readonly archivedRepositories = new Map<string, Map<string, string>>();
  /** Per host, the names its repositories were last read under: labels only, never a path. */
  private readonly repositoryNames = new Map<string, Map<string, string>>();
  private readonly lastWorkspaceList = new Map<string, number>();
  private readonly listRequests = new WeakMap<object, number>();
  private learned = 0;
  /** @internal */
  readonly uncertain = new Map<string, UncertainSend>();
  private unreadable: string[] = [];
  /** Settled sends whose notice could not be removed yet: retried, and never restored as uncertain by this controller. */
  private readonly settledNotices = new Set<string>();
  /** Ended pairings whose pin or key could not be removed yet: retried on the next pairing change. */
  private readonly leftovers = new Set<string>();
  /** Hosts whose saved history could not be cleared yet: retried with {@link leftovers}. */
  private readonly unclearedHistory = new Set<string>();
  private readonly unclearedFiles = new Set<string>();

  readonly github: GithubAgreements;
  readonly reconnects: ReconnectList;
  readonly overdue: OverdueList;
  readonly listed: ListedPairings;
  /** Those an administrator ended, and of them those whose person was added there again. */
  readonly noAccess: PairingList;
  readonly takenOff: PairingList;
  readonly addedAgain: PairingList;
  readonly endings: EndingList;

  constructor(private readonly deps: RemoteControllerDeps) {
    this.github = new GithubAgreements(deps.profile.root, deps.confirmGithub);
    this.reconnects = new ReconnectList(deps.profile.root);
    this.overdue = new OverdueList(deps.profile.root);
    this.listed = new ListedPairings(deps.profile.root);
    this.noAccess = new PairingList(deps.profile.root, "no-access.json");
    this.takenOff = new PairingList(deps.profile.root, "taken-off.json");
    this.addedAgain = new PairingList(deps.profile.root, "added-again.json");
    this.endings = new EndingList(deps.profile.root);
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  openPromptQueue(): StoredPromptQueue | undefined {
    return this.deps.promptQueue?.();
  }

  openPromptFiles(): StoredPromptFiles | undefined {
    return this.deps.promptFiles?.();
  }

  openHistoryCache(): StoredHistoryCache | undefined {
    return this.deps.historyCache?.();
  }

  openWorkspaceNames(): StoredWorkspaceNames | undefined {
    return this.deps.workspaceNames?.();
  }

  /** @internal A queued prompt must belong to this signed-in account. */
  ownsAccount(id: string): boolean {
    return this.deps.account === id;
  }

  /** @internal */
  clock(): number {
    return this.now();
  }

  private readonly unsavedSeen = new Map<string, number>();
  private checkpointTimer: NodeJS.Timeout | undefined;

  private checkpoint(sessions: Iterable<RemoteHostSession>): void {
    const at = this.now();
    const aliases = new Set(Array.from(sessions, s => s.host).filter(h => h.carrier !== "local").map(h => h.pairingAlias));
    if (!aliases.size) return;
    try {
      this.deps.store.checkpoint(aliases, at);
      for (const alias of aliases) this.unsavedSeen.delete(alias);
    } catch {
      for (const alias of aliases) this.unsavedSeen.set(alias, at);
    }
  }

  paired(): PairedHost[] {
    return this.deps.store.list().map(host => {
      const lastSeen = this.unsavedSeen.get(host.pairingAlias);
      return lastSeen === undefined ? host : { ...host, lastSeen };
    });
  }

  pendingPairings(): RemotePendingPairingView[] {
    return this.deps.store.pending().filter(entry => entry.carrier !== "relay").map(entry => ({
      alias: entry.pairingAlias, hostId: entry.hostId, name: entry.label,
      hostKeyFingerprint: deviceKeyFingerprint(entry.hostKey),
      ...(entry.carrier === "local" ? { carrier: "local" as const, sshKeyFingerprint: null }
        : { sshKeyFingerprint: sshKeyFingerprint(selectedSsh(entry).expectedPin.key) }),
      startedAt: entry.startedAt, expiresAt: entry.expiresAt,
    }));
  }

  /** Only the development controller injects an out-of-band invitation handler. */
  async pairRelay(input: RelayPairInput): Promise<PairOutcome> {
    return this.deps.relay?.invitations.start(input) ?? { ok: false, reason: "not-available" };
  }

  async resumeRelay(alias: string, input: RelayConfirmation): Promise<PairOutcome> {
    return this.deps.relay?.invitations.resume(alias, input) ?? { ok: false, reason: "not-available" };
  }

  pendingRelayPairings() {
    return this.deps.store.pending().filter(p => p.carrier === "relay").map(p => ({
      alias: p.pairingAlias, hostId: p.hostId, name: p.label, expiresAt: p.expiresAt,
      startedAt: p.startedAt, carrier: "relay" as const, sshKeyFingerprint: null,
      hostKeyFingerprint: deviceKeyFingerprint(p.hostKey),
    }));
  }

  /** The names this host's granted repositories were last read under; a repository never read has none. */
  repositoryLabels(hostId: string): Record<string, string> {
    const host = this.deps.store.get(hostId);
    const names = this.repositoryNames.get(hostId);
    if (!host || !names) return {};
    const labels: Record<string, string> = {};
    for (const repositoryId of Object.keys(host.grant.repositories)) {
      const name = names.get(repositoryId);
      if (name) labels[repositoryId] = name;
    }
    return labels;
  }

  /** The host's state as last read from evidence, or connected. */
  status(hostId: string): { paired: boolean; connected: boolean; reading: RemoteHostStateReading | null } {
    const paired = this.deps.store.get(hostId) !== undefined;
    const session = this.sessions.get(hostId);
    if (!paired) return { paired, connected: false, reading: { state: "not-set-up" } };
    return { paired, connected: !!session && !session.closed, reading: this.readings.get(hostId) ?? null };
  }

  private generationOf(hostId: string): number {
    return this.generations.get(hostId) ?? this.generationBase;
  }

  private pairingGenerationOf(alias: string): number {
    return this.pairingGenerations.get(alias) ?? this.pairingGenerationBase;
  }

  /** SSH requires an independently verified pin. Both routes require the host owner's signed approval. */
  async pair(given: DirectPairInput): Promise<PairOutcome> {
    if (given.signal?.aborted) return { ok: false, reason: "cancelled" };
    const run = { stop: new AbortController(), link: null as FrameLink | null };
    const stop = () => run.stop.abort();
    given.signal?.addEventListener("abort", stop, { once: true });
    this.pairing.add(run);
    try {
      return await this.pairRun({ ...given, signal: run.stop.signal }, run);
    } finally {
      this.pairing.delete(run);
      given.signal?.removeEventListener("abort", stop);
    }
  }

  discoverLocalProfile(): string | null {
    return this.deps.discoverLocalProfile?.() ?? null;
  }

  get attachesLocal(): boolean {
    return this.deps.localOwner !== undefined;
  }

  /**
   * Pairs with the one host running on this computer, with the host's admin
   * channel in place of a typed code. A host this account already paired
   * keeps the grant it has, unless that is `replace`: one whose saved key
   * can no longer connect. Main calls this; no window request reaches it.
   */
  async attachLocal(input: { account: string; controllerName: string; signal: AbortSignal; mayAct: () => boolean; replace?: string }): Promise<
    { ok: true; hostId: string } | { ok: false; reason: string }
  > {
    const profileId = this.discoverLocalProfile();
    const owner = this.deps.localOwner;
    if (!profileId || !owner) return { ok: false, reason: "not-found" };
    const { account, controllerName, signal, mayAct, replace } = input;
    const paired = this.paired().find(host => host.profileId === profileId);
    if (paired && (paired.carrier !== "local" || paired.hostId !== replace)) return { ok: true, hostId: paired.hostId };
    if (!paired && this.declinedLocal().includes(profileId)) return { ok: false, reason: "declined" };
    for (const pending of this.deps.store.pending()) {
      if (pending.carrier !== "local" || pending.profileId !== profileId) continue;
      // The host may have attached this app and lost the answer: it repeats it for the same device key.
      const known = await owner.attach(profileId, { pairingId: pending.pairingId, controllerKey: pending.controllerKey, account });
      if (signal.aborted || !mayAct()) return { ok: false, reason: "revalidating" };
      if (known.ok) {
        const recovered = await this.recoverPairing(pending.pairingAlias, known.controllerId, { mayAct });
        return recovered.ok ? { ok: true, hostId: recovered.host.hostId } : { ok: false, reason: recovered.reason };
      }
      // Someone may be typing this one's code on the host now.
      if (this.now() < pending.expiresAt) return { ok: false, reason: "pairing-pending" };
    }
    const standing = await owner.standing(profileId, account);
    if (signal.aborted || !mayAct()) return { ok: false, reason: "revalidating" };
    if (standing !== "ready") return { ok: false, reason: standing };
    // Nothing can use this record again. The host ends whatever grant it had as it attaches the new key.
    if (paired) this.forgetRecord(paired.hostId);
    const stop = new AbortController();
    const abort = () => stop.abort();
    signal.addEventListener("abort", abort, { once: true });
    let refused: string | undefined;
    try {
      const outcome = await this.pair({
        carrier: "local", profileId, controllerName, mayAct, signal: stop.signal,
        confirmCode: async () => true,
        onWaiting: view => {
          void owner.attach(profileId, { controllerKey: view.controllerKey, account, expect: { hostKey: view.hostKey, code: view.code } })
            .catch(() => ({ ok: false as const, reason: "failed" }))
            .then(result => {
              if (result.ok) return;
              refused = result.reason;
              stop.abort();
            });
        },
      });
      return outcome.ok ? { ok: true, hostId: outcome.host.hostId } : { ok: false, reason: refused ?? outcome.reason };
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /**
   * After a failed connection: whether this app's saved key for a host on this
   * computer is of no more use, because it cannot be read again or the host's
   * own list no longer allows it. A locked keychain or a stopped host is not that.
   */
  async localKeyRefused(hostId: string): Promise<boolean> {
    const host = this.deps.store.get(hostId);
    if (host?.carrier !== "local") return false;
    if (LOST_KEY.has(this.readings.get(hostId)?.cause ?? "")) return true;
    return await this.deps.localOwner?.grant(host.profileId, host.controllerId) === null;
  }

  /** The record to connect for this computer: the running host's, or the only one there is, so it can be shown as stopped. */
  localHost(): string | undefined {
    const local = this.paired().filter(host => host.carrier === "local");
    const running = this.discoverLocalProfile();
    return (local.find(host => host.profileId === running) ?? (running === null && local.length === 1 ? local[0] : undefined))?.hostId;
  }

  /** Hosts on this computer the person chose to forget. An unreadable list counts as one that names every host. */
  private declinedLocal(): { includes(profileId: string): boolean } {
    try {
      const text = readPrivateFile(this.deps.profile.root, DECLINED_FILE, 16 * 1024);
      return text === null ? [] : z.array(uuid).parse(JSON.parse(text));
    } catch {
      return { includes: () => true };
    }
  }

  /** Pairing it again, with a code, takes back an earlier Forget. */
  private localPaired(host: PairedHost): void {
    if (host.carrier !== "local") return;
    // Left as it was on failure: only the automatic attachment stays off.
    try { this.setDeclinedLocal(host.profileId, false); } catch { /* as above */ }
  }

  private setDeclinedLocal(profileId: string, declined: boolean): void {
    const current = this.declinedLocal();
    if (current.includes(profileId) === declined) return;
    const others = Array.isArray(current) ? (current as string[]).filter(id => id !== profileId) : [];
    writePrivateFile(this.deps.profile.root, DECLINED_FILE, JSON.stringify(declined ? [...others, profileId] : others), { exclusive: false });
  }

  private openLocal(profileId: string) {
    const connection = this.deps.openLocal?.(profileId);
    return connection ? { ok: true as const, connection } : { ok: false as const, evidence: { kind: "host-not-running" as const } };
  }

  private openDirect(host: PairedHost | PendingPairing) {
    return host.carrier === "local" ? this.openLocal(host.profileId)
      : this.deps.open({ ...selectedSsh(host), pinDirectory: this.deps.profile.pins });
  }

  private async pairRun(input: DirectPairInput, run: { link: FrameLink | null }): Promise<PairOutcome> {
    this.retryLeftovers();
    const pins = this.deps.profile.pins;
    const alias = `zeros-${randomUUID()}`;
    if ("ssh" in input && recordSshHostPin(pins, alias, input.sshPin) !== "recorded") return { ok: false, reason: "ssh-pin-conflict" };
    let keep = false;
    try {
      let signer: RemoteDeviceSigner;
      try {
        signer = await this.deps.keys.create(alias);
      } catch (error) {
        return { ok: false, reason: keyFailure(error) };
      }
      // Sealing a key is asynchronous: a cancel while it ran launches nothing.
      if (input.signal?.aborted) return { ok: false, reason: "cancelled" };
      // So is an authorization change while it ran: nothing is launched for an owner who may not act.
      if (input.mayAct && !input.mayAct()) return { ok: false, reason: "revalidating" };
      const opened = "ssh" in input
        ? this.deps.open({ ...input.ssh, pinDirectory: pins, hostKeyAlias: alias, expectedPin: input.sshPin })
        : this.openLocal(input.profileId);
      if (!opened.ok) return { ok: false, reason: "carrier", reading: remoteHostStateOf(opened.evidence, { paired: false }) };
      const link = new FrameLink(opened.connection, "new");
      run.link = link;
      // Stopped while the carrier started: nothing goes out on it.
      if (input.signal?.aborted) link.close();
      try {
        const { outcome, kept } = await this.pairOver(link, alias, signer, input);
        keep = kept;
        return outcome;
      } finally {
        link.close();
        await link.connection.ended;
      }
    } finally {
      // A pairing that ended without approval leaves nothing: no pin, no key, no pending record.
      if (!keep) this.discardPairing(alias);
    }
  }

  private discardPairing(alias: string): void {
    try {
      this.deps.store.removePending(alias);
    } catch (error) {
      if (!committed(error)) throw error;
    } finally {
      this.removePairingFiles(alias);
    }
  }

  /**
   * Removes an ended pairing's pin and key, each tried even when the other
   * fails. An alias with anything left is kept and tried again on the next
   * pair, abandon or forget: its record is gone, so nothing else names it.
   */
  private removePairingFiles(alias: string): void {
    this.overdue.answered(alias, undefined);
    let failed = false;
    try {
      forgetSshHostPin(this.deps.profile.pins, alias);
    } catch {
      failed = true;
    }
    try {
      this.deps.keys.forget(alias);
    } catch {
      failed = true;
    }
    if (failed) this.leftovers.add(alias);
    else this.leftovers.delete(alias);
  }

  private retryLeftovers(): void {
    for (const alias of [...this.leftovers]) this.removePairingFiles(alias);
    for (const hostId of [...this.unclearedHistory]) this.clearHistory(hostId);
    for (const hostId of [...this.unclearedFiles]) this.clearFiles(hostId);
  }

  /** The person removed this host. One that only took this device off, or that is paired again, still gets what waits for it. */
  clearFiles(hostId: string): void {
    try {
      this.deps.clearFiles?.(hostId);
      this.unclearedFiles.delete(hostId);
    } catch {
      this.unclearedFiles.add(hostId);
    }
  }

  /** Set by whoever opens pages that run there. */
  clearPages?: (hostId: string) => void;

  /** Also what this device saved of its workspaces' names, and what its pages kept here. */
  clearHistory(hostId: string): void {
    let failed = false;
    for (const clear of [this.clearPages, this.deps.clearHistory]) try { clear?.(hostId); } catch { failed = true; }
    if (failed) this.unclearedHistory.add(hostId);
    else this.unclearedHistory.delete(hostId);
  }

  /** Zeros said so where the host itself no longer can. A try under way would write "unreachable" over it. */
  accessRevoked(hostId: string): void {
    this.disconnect(hostId);
    this.setReading(hostId, { state: "access-revoked" });
  }

  /** Every way a host reports lost access ends here, so none leaves its saved history behind. */
  private setReading(hostId: string, reading: RemoteHostStateReading): void {
    this.readings.set(hostId, reading);
    if (reading.state === "access-revoked" || reading.cause === "not-a-member") this.clearHistory(hostId);
  }

  /** Resolves with the owner's answer, "expired" at the pairing's deadline, or "aborted". */
  private async untilExpiry(answer: Promise<boolean>, expiresAt: number, signal?: AbortSignal): Promise<boolean | "expired" | "aborted"> {
    if (signal?.aborted) return "aborted";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        answer.then(value => value === true, () => false),
        new Promise<"expired">(resolve => {
          timer = setTimeout(() => resolve("expired"), Math.min(Math.max(0, expiresAt - this.now()), REMOTE_PAIRING_TTL_MS));
        }),
        new Promise<"aborted">(resolve => {
          onAbort = () => resolve("aborted");
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  private async pairOver(link: FrameLink, alias: string, signer: RemoteDeviceSigner, input: DirectPairInput): Promise<{ outcome: PairOutcome; kept: boolean }> {
    const { signal } = input;
    const mayAct = () => !input.mayAct || input.mayAct();
    const fail = (reason: string, reading?: RemoteHostStateReading) => ({ outcome: { ok: false as const, reason, ...(reading ? { reading } : {}) }, kept: false });
    const ended = async (reason: string) => {
      link.close();
      return fail(reason, remoteHostStateOf(await link.connection.ended, { paired: false }));
    };
    const intro = introduction("pair");
    link.send(intro);
    const challenge = await link.next(frame => frame.type === "challenge", this.timeoutMs, signal);
    if (signal?.aborted) return fail("cancelled");
    if (!challenge) return ended("no-challenge");
    // Nothing is signed for an owner who may no longer act.
    if (!mayAct()) return fail("revalidating");
    if ("profileId" in input && challenge.profileId !== input.profileId) return fail("wrong-profile");
    const signed = signRemotePairRequest(crypto, signer, intro, challenge, null, input.controllerName);
    if (!signed.ok) return fail(signed.reason);
    const { hostId, profileId, hostKey } = signed.challenge;
    if (this.deps.store.get(hostId)) return fail("already-paired");
    const generation = this.generationOf(hostId);
    link.send(signed.request);
    const offerFrame = await link.next(frame => frame.type === "pair-offer", this.timeoutMs, signal);
    if (signal?.aborted) return fail("cancelled");
    if (!offerFrame) return ended("no-offer");
    const offer = verifyRemotePairOffer(crypto, hostKey, signed.transcript, offerFrame);
    if (!offer.ok) return fail(`offer-${offer.reason}`);
    const code = remoteComparisonCode(crypto, signed.transcript, offer.pairingId);
    const view: PairCodeView = {
      code, hostId, hostKey, controllerKey: signer.publicKey, expiresAt: offer.expiresAt, instruction: pairingInstruction(code),
    };
    const cancel = async (reason: string) => {
      // Not even a cancel is signed for an owner who may no longer act; the host's unconfirmed offer just expires.
      if (!mayAct()) return fail("revalidating");
      link.send(signRemotePairCancel(crypto, signer, signed.transcript, offer.pairingId));
      await link.next(frame => frame.type === "pair-verdict", this.timeoutMs);
      return fail(reason);
    };
    const answer = await this.untilExpiry(input.confirmCode(view), offer.expiresAt, signal);
    // Stopped by shutdown, which closed the run, even right after a yes: nothing is signed after it, and the host's unconfirmed offer just expires.
    if (link.closed) return fail("cancelled");
    if (answer !== true) return cancel(answer === "expired" ? "expired" : "cancelled");
    // A late timer can let an answer win the race after the deadline: the deadline still decides.
    if (this.now() >= offer.expiresAt) return cancel("expired");
    if (generation !== this.generationOf(hostId)) return cancel("forgotten");
    if (!mayAct()) return fail("revalidating");

    // Kept before the confirmation leaves: from then on the owner may approve,
    // and this pairing's key must survive to recover a verdict that is lost.
    const pending: PendingPairing = {
      hostId, profileId, hostKey, controllerKey: signer.publicKey, pairingId: offer.pairingId,
      pairingAlias: alias, startedAt: this.now(), expiresAt: offer.expiresAt,
      ...("ssh" in input
        ? { label: input.ssh.host, carrier: "ssh" as const, carriers: { ssh: { ...input.ssh, sshPin: { ...input.sshPin } } } }
        : { label: LOCAL_LABEL, carrier: "local" as const, carriers: { local: true as const } }),
    };
    const pairingGeneration = this.pairingGenerationOf(alias);
    const fenced = () => pairingGeneration !== this.pairingGenerationOf(alias);
    try {
      this.deps.store.addPending(pending);
    } catch {
      return cancel("store-unavailable");
    }
    let verdictFrame: Frame | null = null;
    let unsigned = false;
    this.recoveries.set(alias, link);
    try {
      link.send(signRemotePairConfirm(crypto, signer, signed.transcript, offer.pairingId));
      try {
        input.onWaiting?.(view);
      } catch {
        // Only a report to the window: a failure to deliver it never decides a pairing the host may approve.
      }
      const wait = Math.min(Math.max(0, offer.expiresAt - this.now()), REMOTE_PAIRING_TTL_MS) + this.timeoutMs;
      verdictFrame = await link.next(frame => frame.type === "pair-verdict", wait, signal);
      if (!verdictFrame && signal?.aborted && !link.closed) {
        if (mayAct()) {
          // The owner may still have approved before the cancel arrives: the verdict decides.
          link.send(signRemotePairCancel(crypto, signer, signed.transcript, offer.pairingId));
          verdictFrame = await link.next(frame => frame.type === "pair-verdict", this.timeoutMs);
        } else {
          // No cancel is signed for an owner who may no longer act: the pairing stays pending to recover or abandon.
          unsigned = true;
        }
      }
    } catch {
      // The confirmation may have left: anything failing after it keeps the pairing, to recover or abandon.
      verdictFrame = null;
    } finally {
      if (this.recoveries.get(alias) === link) this.recoveries.delete(alias);
    }
    const unknown = (reason: string) => ({ outcome: { ok: false as const, reason, pending: alias }, kept: true });
    if (fenced()) {
      // Abandoned while it waited: its alias is never handed out again, whatever the verdict.
      // Stopped by shutdown: the pairing stays pending, to be recovered once remote hosts run again.
      // A record that can't be read is not proof it is gone: the pairing is kept, so it can still be recovered.
      return this.pendingGone(alias) ? fail("abandoned") : unknown("stopped");
    }
    if (!verdictFrame) return unknown(unsigned ? "revalidating" : "approval-unknown");
    // The confirmation left, so the host may have approved: an owner who may no longer act keeps the pairing pending to recover.
    if (!mayAct()) return unknown("revalidating");
    const verdict = verifyRemotePairVerdict(crypto, hostKey, signed.transcript, offer.pairingId, verdictFrame);
    if (!verdict.ok) return unknown(`verdict-${verdict.reason}`);
    if (verdict.verdict.kind !== "approved") return fail(verdict.verdict.kind);
    if (generation !== this.generationOf(hostId)) return fail("forgotten");
    const now = this.now();
    const host: PairedHost = {
      hostId, profileId, hostKey,
      controllerId: verdict.verdict.controllerId,
      controllerKey: signer.publicKey,
      pairingAlias: alias, label: pending.label, carrier: pending.carrier, carriers: pending.carrier === "local" ? { local: true } : { ssh: pending.carriers.ssh },
      grant: verdict.verdict.grant,
      pairedAt: now,
      lastSeen: now,
    };
    try {
      this.deps.store.completePending(alias, host);
    } catch (error) {
      // Replaced but not synced: the host is paired now, and a crash would bring back the pending pairing, which can still be recovered.
      if (!committed(error)) return unknown("store-unavailable");
    }
    this.readings.delete(hostId);
    this.localPaired(host);
    return { outcome: { ok: true, host }, kept: true };
  }

  private pendingGone(alias: string): boolean {
    try {
      return this.deps.store.getPending(alias) === undefined;
    } catch {
      return false;
    }
  }

  /** Admission under the controller id the owner read on the host proves a lost approval. */
  async recoverPairing(alias: string, controllerId: string, options: { mayAct?: () => boolean } = {}): Promise<PairOutcome> {
    const mayAct = () => !options.mayAct || options.mayAct();
    const pending = this.deps.store.getPending(alias);
    if (!pending || pending.carrier === "relay") return { ok: false, reason: "not-pending" };
    if (!uuid.safeParse(controllerId).success) return { ok: false, reason: "invalid-controller-id", pending: alias };
    if (this.deps.store.get(pending.hostId)) return { ok: false, reason: "already-paired", pending: alias };
    const generation = this.generationOf(pending.hostId);
    const pairingGeneration = this.pairingGenerationOf(alias);
    const current = () => generation === this.generationOf(pending.hostId) &&
      pairingGeneration === this.pairingGenerationOf(alias) && this.deps.store.getPending(alias) !== undefined;
    if (this.recoveries.has(alias)) return { ok: false, reason: "recovery-in-progress", pending: alias };
    let signer: RemoteDeviceSigner;
    try {
      signer = await this.deps.keys.load(alias);
    } catch (error) {
      return { ok: false, reason: keyFailure(error), pending: alias };
    }
    if (signer.publicKey !== pending.controllerKey) return { ok: false, reason: "controller-key-mismatch", pending: alias };
    // Interrupted by shutdown, the pairing is still pending and can be recovered again; only an abandoned one is gone.
    const interrupted = (): PairOutcome =>
      this.pendingGone(alias) ? { ok: false, reason: "abandoned" } : { ok: false, reason: "stopped", pending: alias };
    if (!current()) return interrupted();
    if (this.recoveries.has(alias)) return { ok: false, reason: "recovery-in-progress", pending: alias };
    // Loading the key is asynchronous: an owner who may no longer act launches nothing, and the pairing stays pending.
    if (!mayAct()) return { ok: false, reason: "revalidating", pending: alias };
    if (!isDeepStrictEqual(pending, this.deps.store.getPending(alias)))
      return { ok: false, reason: "not-available", pending: alias };
    const opened = this.openDirect(pending);
    if (!opened.ok) return { ok: false, reason: "carrier", reading: remoteHostStateOf(opened.evidence, { paired: false }), pending: alias };
    const link = new FrameLink(opened.connection, pending.hostId);
    this.recoveries.set(alias, link);
    try {
      const pinned = { hostId: pending.hostId, profileId: pending.profileId, hostKey: pending.hostKey };
      const admitted = await this.handshake(link, pinned, signer, controllerId, current, { paired: false }, mayAct);
      if (!current()) return interrupted();
      if (!mayAct()) return { ok: false, reason: "revalidating", pending: alias };
      if (!admitted.ok) return { ok: false, reason: "not-admitted", reading: admitted.reading, pending: alias };
      const now = this.now();
      const host: PairedHost = {
        hostId: pending.hostId, profileId: pending.profileId, hostKey: pending.hostKey, controllerId,
        controllerKey: pending.controllerKey, pairingAlias: alias, label: pending.label, carrier: pending.carrier,
        carriers: pending.carrier === "local" ? { local: true } : { ssh: pending.carriers.ssh }, grant: admitted.grant, pairedAt: now, lastSeen: now,
      };
      try {
        this.deps.store.completePending(alias, host);
      } catch (error) {
        if (!committed(error)) return { ok: false, reason: "store-unavailable", pending: alias };
      }
      this.localPaired(host);
      return { ok: true, host };
    } finally {
      if (this.recoveries.get(alias) === link) this.recoveries.delete(alias);
      link.close();
      await link.connection.ended;
    }
  }

  /**
   * Ends a pairing that will not be recovered: its record, pin and key, and
   * the pairing's carrier run in flight, its first attempt or a recovery.
   */
  abandonPairing(alias: string): boolean {
    this.deps.relay?.invitations.stop({ alias });
    this.pairingGenerations.set(alias, this.pairingGenerationOf(alias) + 1);
    this.recoveries.get(alias)?.close();
    this.recoveries.delete(alias);
    this.retryLeftovers();
    let removed: boolean;
    try {
      removed = this.deps.store.removePending(alias) !== undefined;
    } catch (error) {
      // A store that could not replace its file still lists the pairing, so abandoning it can be tried again.
      if (!committed(error)) throw error;
      removed = true;
    }
    if (!removed) return false;
    this.removePairingFiles(alias);
    return true;
  }

  /** Selecting a route invalidates outstanding admissions and connections,
   * but keeps the same replay cursor, uncertain sends and pairing. */
  selectCarrier(hostId: string, alias: string, carrier: PairedHost["carrier"]): boolean {
    const record = this.deps.store.get(hostId);
    if (!record || record.pairingAlias !== alias || !record.carriers[carrier] ||
        (carrier === "relay" && !this.deps.relay)) return false;
    if (record.carrier === carrier) return true;
    this.deps.relay?.invitations.stop({ hostId });
    try {
      this.deps.store.selectCarrier(hostId, alias, carrier);
    } catch (error) {
      if (!committed(error)) throw error;
    }
    this.disconnect(hostId);
    this.readings.delete(hostId);
    this.dailyHolds.delete(hostId);
    return true;
  }

  /** Ends the connection, or the attempt at one. The pairing, its key and what is kept of the host stay. */
  disconnect(hostId: string): void {
    this.generations.set(hostId, this.generationOf(hostId) + 1);
    this.dialing.get(hostId)?.abort();
    this.dialing.delete(hostId);
    this.attempts.get(hostId)?.close();
    this.attempts.delete(hostId);
    this.connecting.delete(hostId);
    const session = this.sessions.get(hostId);
    if (session) this.checkpoint([session]);
    session?.close();
    this.sessions.delete(hostId);
  }

  /**
   * Forgets a host: its record, its SSH pin and its pairing's device key.
   * The owner's explicit step before pairing again after a key change or a
   * revocation; connecting never removes a pin. Any connection to it,
   * published or still in progress, ends here and can no longer act.
   */
  forget(hostId: string): void {
    const host = this.deps.store.get(hostId);
    if (host?.carrier === "local") this.setDeclinedLocal(host.profileId, true);
    this.forgetRecord(hostId);
  }

  /** The name that Zeros lists a computer under. Nobody names one in the app itself. True: it changed. */
  nameListed(alias: string, name: string): boolean {
    const host = this.deps.store.list().find(entry => entry.pairingAlias === alias);
    if (!host || !name || host.label === name) return false;
    this.deps.store.rename(host.hostId, name);
    return true;
  }

  private forgetRecord(hostId: string): void {
    this.deps.relay?.invitations.stop({ hostId });
    this.disconnect(hostId);
    this.dailyHolds.delete(hostId);
    this.retryLeftovers();
    const record = this.deps.store.get(hostId);
    let removed: PairedHost | undefined;
    try {
      removed = this.deps.store.forget(hostId);
    } catch (error) {
      // A store that could not replace its file still lists the host, so Forget can be tried again.
      if (!committed(error)) throw error;
      removed = record;
    }
    if (removed) this.removePairingFiles(removed.pairingAlias);
    this.clearHistory(hostId);
    this.cursors.delete(hostId);
    this.readings.delete(hostId);
    this.workspaceRepositories.delete(hostId);
    this.archivedRepositories.delete(hostId);
    this.lastWorkspaceList.delete(hostId);
    this.repositoryNames.delete(hostId);
    for (const [operationId, send] of this.uncertain) if (send.hostId === hostId) this.settleSend(operationId);
  }

  /**
   * Stops all connection work without forgetting anything: every admission,
   * pairing in progress (from key creation to its verdict) and pairing
   * recovery, published or not, ends here and can no longer sign, store, publish or
   * call back, and every session closes. Pairings (a stopped one stays
   * pending), device keys, SSH pins and uncertain-send notices stay, so a
   * later connect admits again under a new generation.
   */
  shutdown(): void {
    this.deps.relay?.invitations.stop();
    // Moved on before anything closes: a step woken by a close already sees the new generation.
    for (const [hostId, generation] of this.generations) this.generations.set(hostId, generation + 1);
    this.generationBase += 1;
    for (const run of this.dialing.values()) run.abort();
    this.dialing.clear();
    for (const [alias, generation] of this.pairingGenerations) this.pairingGenerations.set(alias, generation + 1);
    this.pairingGenerationBase += 1;
    const pairings = [...this.pairing];
    const links = [...this.attempts.values(), ...this.recoveries.values(), ...pairings.flatMap(run => (run.link ? [run.link] : []))];
    const sessions = [...this.sessions.values()];
    clearInterval(this.checkpointTimer);
    this.checkpointTimer = undefined;
    this.checkpoint(sessions);
    this.attempts.clear();
    this.recoveries.clear();
    this.connecting.clear();
    this.sessions.clear();
    // Closed before the aborts wake anything: a stopped pairing sees its run closed and signs nothing more.
    for (const link of links) link.close();
    for (const run of pairings) run.stop.abort();
    for (const session of sessions) session.close();
  }

  /**
   * Connects to a paired host and admits this controller with its pairing's
   * device key. With a cursor from this controller's run on the same host
   * boot it resumes and replays; otherwise (first connection, controller
   * restart, a new host boot or `snapshot-required`) it resyncs from the
   * host's snapshot. The session is handed out only once it caught up.
   * `options` are registered only by the call that starts the admission;
   * every caller that joins it gets the same session with `reused` set.
   */
  connect(hostId: string, options: ConnectOptions = {}): Promise<ConnectOutcome> {
    // Options belong to the admission that uses them: a caller that joins a live or pending connection is told so.
    const live = this.sessions.get(hostId);
    if (live && !live.closed) return Promise.resolve({ ok: true, session: live, reused: true });
    const pending = this.connecting.get(hostId);
    if (pending) return pending.then(outcome => (outcome.ok ? { ...outcome, reused: true as const } : outcome));
    const generation = this.generationOf(hostId);
    const attempt: Promise<ConnectOutcome> = this.admit(hostId, options, generation).finally(() => {
      if (this.connecting.get(hostId) === attempt) this.connecting.delete(hostId);
    });
    this.connecting.set(hostId, attempt);
    return attempt;
  }

  private settle(hostId: string, reading: RemoteHostStateReading, generation: number): ConnectOutcome {
    if (generation !== this.generationOf(hostId)) return { ok: false, reading: FORGOTTEN };
    const settled = this.held(hostId, reading);
    this.setReading(hostId, settled);
    return { ok: false, reading: settled };
  }

  /**
   * The Relay's daily allowance returns at 00:00 UTC by the room's clock.
   * Connects wait until a random point in the ten minutes after it, so hosts
   * and devices refused together do not all dial at once. The room's own
   * `resetIn` is used when it gives one, since a skewed local clock would
   * otherwise dial before the reset and be held a further day.
   */
  private held(hostId: string, reading: RemoteHostStateReading): RemoteHostStateReading {
    if (reading.state !== "relay-allowance-used" || reading.retryAt !== undefined) return reading;
    const { resetIn, ...rest } = reading;
    const day = 86_400_000, now = this.now();
    const reset = resetIn !== undefined && resetIn > 0 && resetIn <= day ? now + resetIn : (Math.floor(now / day) + 1) * day;
    const retryAt = reset + Math.floor((this.deps.random ?? Math.random)() * 10 * 60_000);
    const hold = { ...rest, retryAt };
    this.dailyHolds.set(hostId, hold);
    return hold;
  }

  /** The admission handshake over a carrier run, signing only while `current` holds. */
  private async handshake(
    link: FrameLink, pinned: RemotePinnedHost, signer: RemoteDeviceSigner, controllerId: string,
    current: () => boolean, context: RemoteHostContext, mayAct: () => boolean = () => true,
  ): Promise<Admitted> {
    const fail = async (reading?: RemoteHostStateReading): Promise<Admitted> => {
      link.close();
      return { ok: false, reading: reading ?? remoteHostStateOf(await link.connection.ended, context) };
    };
    const intro = introduction("admit");
    link.send(intro);
    const challenge = await link.next(frame => frame.type === "challenge", this.timeoutMs);
    if (!current()) return fail(FORGOTTEN);
    if (!challenge) return fail();
    // The owner may have stopped this controller from acting while the challenge was out: nothing is signed then.
    if (!mayAct()) return fail(REVALIDATING);
    // Nothing is signed for a host whose identity differs from the pin.
    const signed = signRemoteAdmission(crypto, signer, intro, challenge, pinned, controllerId);
    if (!signed.ok) {
      const changed = signed.reason === "device-key-changed" || signed.reason === "wrong-host" || signed.reason === "wrong-profile";
      return fail(changed ? { state: "device-key-changed", cause: signed.reason } : { state: "unreachable", cause: `handshake-${signed.reason}` });
    }
    link.send(signed.hello);
    const reply = await link.next(frame => frame.type === "welcome" || frame.type === "access-ended", this.timeoutMs);
    if (!current()) return fail(FORGOTTEN);
    if (!reply) return fail();
    if (reply.type === "access-ended") {
      const ended = verifyRemoteAccessEnded(crypto, pinned.hostKey, signed.transcript, reply);
      // An access-ended the pinned host did not sign for this connection is no evidence of anything.
      return fail(ended.ok
        ? remoteHostStateOf({ kind: "access-ended", verified: true, reason: ended.reason }, context)
        : { state: "unreachable", cause: "access-ended-unverified" });
    }
    const welcome = verifyRemoteWelcome(crypto, pinned, signed.transcript, controllerId, reply);
    if (!welcome.ok) return fail({ state: "unreachable", cause: `welcome-${welcome.reason}` });
    return { ok: true, transcript: signed.transcript, bootId: signed.challenge.bootId, principal: welcome.principal, grant: welcome.grant };
  }

  private async admit(hostId: string, options: ConnectOptions, generation: number): Promise<ConnectOutcome> {
    const current = () => generation === this.generationOf(hostId);
    const mayAct = () => !options.mayDispatch || options.mayDispatch();
    const host = this.deps.store.get(hostId);
    if (!host) return this.settle(hostId, { state: "not-set-up" }, generation);
    const alias = host.pairingAlias;
    let signer: RemoteDeviceSigner;
    try {
      signer = await this.deps.keys.load(alias);
    } catch (error) {
      return this.settle(hostId, { state: "unreachable", cause: keyFailure(error) }, generation);
    }
    if (signer.publicKey !== host.controllerKey) return this.settle(hostId, { state: "unreachable", cause: "controller-key-mismatch" }, generation);
    if (!current()) return { ok: false, reading: FORGOTTEN };
    // Loading the key can outlive the authorization that started this connection.
    if (!mayAct()) return { ok: false, reading: REVALIDATING };
    const relay = this.deps.relay;
    if ((host.carrier === "relay" && !relay) || !isDeepStrictEqual(host, this.deps.store.get(hostId)))
      return this.settle(hostId, { state: "unreachable", cause: "not-available" }, generation);
    const hold = this.dailyHolds.get(hostId);
    if (hold && host.carrier === "relay" && this.now() < hold.retryAt) return this.settle(hostId, hold, generation);
    this.dailyHolds.delete(hostId);
    let link: FrameLink;
    let ready: Admitted | undefined;
    if (host.carrier === "relay" && relay) {
      const run = new AbortController();
      this.dialing.set(hostId, run);
      try {
        const result = await relay.admit({ host, signer, signal: run.signal, mayAct: () => current() && mayAct() });
        if (!result.ok) return current() && !mayAct()
          ? { ok: false, reading: REVALIDATING } : this.settle(hostId, result.reading, generation);
        if (!current() || !mayAct()) {
          result.channel.close();
          return { ok: false, reading: current() ? REVALIDATING : FORGOTTEN };
        }
        ready = result;
        link = new FrameLink(result.channel, hostId);
      } finally {
        if (this.dialing.get(hostId) === run) this.dialing.delete(hostId);
      }
    } else {
      const opened = this.openDirect(host);
      if (!opened.ok) return this.settle(hostId, remoteHostStateOf(opened.evidence, { paired: true }), generation);
      link = new FrameLink(opened.connection, hostId);
    }
    this.attempts.set(hostId, link);
    // Every way out but a published session closes this run, whatever threw.
    let published = false;
    try {
      const pinned: RemotePinnedHost = { hostId: host.hostId, profileId: host.profileId, hostKey: host.hostKey };
      const admitted = ready ?? await this.handshake(link, pinned, signer, host.controllerId, current, { paired: true }, mayAct);
      // Held back by the owner, not by the host: nothing is learned about the host, so no state is recorded.
      if (!admitted.ok) return admitted.reading === REVALIDATING ? { ok: false, reading: REVALIDATING } : this.settle(hostId, admitted.reading, generation);
      if (!current()) return { ok: false, reading: FORGOTTEN };
      if (!mayAct()) return { ok: false, reading: REVALIDATING };
      try {
        this.deps.store.seen(hostId, { lastSeen: this.now(), grant: admitted.grant });
      } catch (error) {
        if (!committed(error)) return this.settle(hostId, { state: "unreachable", cause: "store-unavailable" }, generation);
      }

      const session = new RemoteHostSession(this, host, link, admitted.principal, admitted.grant, admitted.transcript, admitted.bootId, {
        timeoutMs: this.timeoutMs,
        signer,
        alive: current,
        relay,
        announce: options.announce ?? CONTROLLER_SESSION_CAPABILITIES,
        focus: options.focus, onFocus: options.onFocus,
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        ...(options.onSync ? { onSync: options.onSync } : {}),
        ...(options.onWorkspaces ? { onWorkspaces: (rows, known) => {
          const same = options.onWorkspaces!(rows, known);
          // Also when this connection ends before its snapshot: the next one knows these workspaces already.
          if (!same) this.cursors.delete(hostId);
          return same;
        } } : {}),
        ...(options.mayDispatch ? { mayDispatch: options.mayDispatch } : {}),
        ...(options.pendingRevalidation ? { pendingRevalidation: options.pendingRevalidation } : {}),
        ...(options.onGrant ? { onGrant: options.onGrant } : {}),
        ...(options.onAccess ? { onAccess: options.onAccess } : {}),
        ...(options.onHandout ? { onHandout: options.onHandout } : {}),
        ...(options.onAnswered ? { onAnswered: options.onAnswered } : {}),
        onCursor: cursor => {
          if (current()) this.cursors.set(hostId, cursor);
        },
      });
      const started = await session.start(this.cursors.get(hostId));
      if (!current()) {
        session.close();
        return { ok: false, reading: FORGOTTEN };
      }
      if (!started.ok && started.reason === "revalidating") {
        session.close();
        return { ok: false, reading: REVALIDATING };
      }
      if (!started.ok || session.closed) {
        session.close();
        const reading = await session.ended;
        // What the host answered outlasts how its connection then ended, which each carrier names its own way.
        const settled = !started.ok && reading.state === "unreachable" &&
          (reading.cause === "disconnected" || Object.hasOwn(REMOTE_AUTHORITY_REFUSALS, started.reason))
          ? { state: "unreachable" as const, cause: started.reason } : reading;
        return this.settle(hostId, settled, generation);
      }
      this.outlive(hostId, session.principal);
      // Published only now, caught up: nothing hands out a session still syncing.
      this.sessions.set(hostId, session);
      void session.ended.then(reading => {
        // A session that is no longer this host's current one never writes its state over a newer one's.
        if (this.sessions.get(hostId) !== session) return;
        this.sessions.delete(hostId);
        if (current()) this.checkpoint([session]);
        if (current()) this.setReading(hostId, this.held(hostId, reading));
      });
      try {
        session.goLive();
      } catch {
        if (this.sessions.get(hostId) === session) this.sessions.delete(hostId);
        // Refused because the owner is being revalidated: that says nothing about the host, so its last reading stays.
        if (!mayAct()) return { ok: false, reading: REVALIDATING };
        return this.settle(hostId, { state: "unreachable", cause: "sync-failed" }, generation);
      }
      if (session.closed || !current()) {
        if (this.sessions.get(hostId) === session) this.sessions.delete(hostId);
        return current() ? this.settle(hostId, await session.ended, generation) : { ok: false, reading: FORGOTTEN };
      }
      // Cleared only once the session is live: a sync refused for a revalidation keeps the host's last reading.
      this.readings.delete(hostId);
      published = true;
      this.unsavedSeen.delete(host.pairingAlias);
      if (host.carrier !== "local") this.checkpointTimer ??= setInterval(() => {
        this.checkpoint(this.sessions.values());
      }, 5 * 60_000).unref();
      // In the background: a recovery pass never delays or fails the session.
      void session.keepRelayRecovery();
      return { ok: true, session };
    } finally {
      if (!published) link.close();
      if (this.attempts.get(hostId) === link) this.attempts.delete(hostId);
    }
  }

  /** @internal Whether a session's pairing is still this host's current one: same alias and controller. */
  currentPairing(hostId: string, alias: string, controllerId: string, carrier?: PairedHost["carrier"]): boolean {
    const paired = this.deps.store.get(hostId);
    return !!paired && paired.pairingAlias === alias && paired.controllerId === controllerId &&
      (carrier === undefined || paired.carrier === carrier);
  }

  /** Proves this pairing's key to Zeros, for one account and enrolled computer (`remoteMachineDeviceProof`). Null once it can't. */
  async machineProof(hostId: string, input: Parameters<typeof remoteMachineDeviceProof>[0]): Promise<string | null> {
    const signer = await this.pairingSigner(hostId, input.accountId);
    return signer && signer.sign(new TextEncoder().encode(remoteMachineDeviceProof(input)));
  }

  /** The person's answer to what a computer asks through Zeros: only that computer's own pairing signs it, as the account that
   * the document names, and only while `still`. */
  async handoverAnswer(handover: AgentHandover, said: Pick<AgentHandoverAnswer, "decision" | "challenge">, still: () => boolean): Promise<AgentHandoverAnswer | null> {
    const hostId = handoutComputer(handover), signer = hostId === null ? null : await this.pairingSigner(hostId, handover.startedBy.accountId);
    if (!signer || !still()) return null;
    const answer = { ...said, signedAt: this.clock() };
    return { ...answer, deviceKey: signer.publicKey, signature: signer.sign(agentHandoverAnswerMessage(answer, handover)) };
  }

  private async pairingSigner(hostId: string, accountId: string): Promise<RemoteDeviceSigner | null> {
    const host = this.deps.store.get(hostId);
    if (!host || !this.ownsAccount(accountId)) return null;
    const signer = await this.deps.keys.load(host.pairingAlias).catch(() => null);
    return signer?.publicKey === host.controllerKey && this.currentPairing(hostId, host.pairingAlias, host.controllerId) ? signer : null;
  }

  /** @internal The host's current grant as its session last confirmed it. A record that can't be kept is confirmed again at the next Connect. */
  rememberGrant(hostId: string, grant: RemoteGrantSummary): void {
    try {
      this.deps.store.seen(hostId, { lastSeen: this.now(), grant });
    } catch { /* as above */ }
  }

  // ── Workspaces the host showed ─────────────────────────

  /** @internal Each workspace it last knew on the host, with its repository. */
  knownWorkspaces(hostId: string): ReadonlyMap<string, string> {
    return new Map([...this.workspaceRepositories.get(hostId) ?? []].map(([workspaceId, { repositoryId }]) => [workspaceId, repositoryId]));
  }

  /** @internal */
  repositoryOf(hostId: string, workspaceId: string): string | undefined {
    return this.workspaceRepositories.get(hostId)?.get(workspaceId)?.repositoryId;
  }

  archivedRepositoryOf(hostId: string, workspaceId: string): string | undefined {
    return this.archivedRepositories.get(hostId)?.get(workspaceId);
  }

  learnArchived(hostId: string, rows: ReadonlyArray<{ workspaceId: string; repository: { repositoryId: string } }>): void {
    this.archivedRepositories.set(hostId, new Map(rows.map(row => [row.workspaceId, row.repository.repositoryId])));
  }

  /** Before the host is asked: it says that the workspace is gone before it answers, and an answer may never come. */
  noteArchived(destination: RemoteDestination): void {
    if (destination.kind !== "workspace") return;
    const { hostId, workspaceId } = destination, repositoryId = this.repositoryOf(hostId, workspaceId);
    if (repositoryId === undefined) return;
    const known = this.archivedRepositories.get(hostId) ?? new Map<string, string>();
    this.archivedRepositories.set(hostId, known.set(workspaceId, repositoryId));
  }

  noteRestored(destination: RemoteDestination): void {
    if (destination.kind !== "workspace") return;
    const { hostId, workspaceId } = destination, repositoryId = this.archivedRepositoryOf(hostId, workspaceId);
    if (repositoryId !== undefined) this.learnWorkspaces(hostId, [{ workspaceId, repository: { repositoryId } }], false);
  }

  /** A read that answers for one of these afterwards is dropped with it. */
  forgetWorkspaces(hostId: string, workspaceIds: readonly string[]): void {
    for (const workspaceId of workspaceIds) this.workspaceRepositories.get(hostId)?.delete(workspaceId);
  }

  nextWorkspaceRequest(): number {
    return ++this.learned;
  }

  listRevision(hostId: string): number {
    return this.lastWorkspaceList.get(hostId) ?? 0;
  }

  isCurrentList(hostId: string, list: RemoteWorkspaceList): boolean {
    return this.listRequests.get(list.workspaces) === this.listRevision(hostId);
  }

  confirmWorkspace(hostId: string, row: z.infer<typeof WorkspaceRowSchema>): boolean {
    if (this.repositoryOf(hostId, row.workspaceId) !== row.repository.repositoryId) return false;
    this.repositoryNames.get(hostId)?.set(row.repository.repositoryId, row.repository.name);
    return true;
  }

  learnWorkspaces(
    hostId: string, rows: ReadonlyArray<{ workspaceId: string; repository: { repositoryId: string; name?: string } }>, replace: boolean,
    at = this.nextWorkspaceRequest(),
  ): boolean {
    // Order full lists by request, including empty answers. A later create survives an older list.
    if (replace && this.listRevision(hostId) > at) return false;
    const previous = this.workspaceRepositories.get(hostId);
    const known = new Map(replace ? [] : previous ?? []);
    if (replace && previous) for (const [workspaceId, entry] of previous) if (entry.at > at) known.set(workspaceId, entry);
    const names = this.repositoryNames.get(hostId) ?? new Map<string, string>();
    for (const row of rows) {
      if ((known.get(row.workspaceId)?.at ?? 0) > at) continue;
      if (row.repository.name) names.set(row.repository.repositoryId, row.repository.name);
      known.set(row.workspaceId, { repositoryId: row.repository.repositoryId, at });
    }
    if (replace) {
      this.listRequests.set(rows, at);
      this.lastWorkspaceList.set(hostId, at);
    }
    this.repositoryNames.set(hostId, names);
    this.workspaceRepositories.set(hostId, known);
    return true;
  }

  // ── Sends that may have run ────────────────────────────

  /** @internal Keeps the sealed notice before a send leaves. */
  async noteSend(notice: UncertainNotice): Promise<void> {
    await this.deps.notices.record(notice);
  }

  /**
   * @internal The send's fate is known: nothing about it is kept. A notice
   * that can't be removed now never changes the result the caller gets; its
   * removal is tried again on the next settle.
   */
  settleSend(operationId: string): void {
    this.uncertain.delete(operationId);
    this.settledNotices.add(operationId);
    for (const id of [...this.settledNotices]) {
      try {
        this.deps.notices.remove(id);
        this.settledNotices.delete(id);
      } catch {
        // Kept for the next settle.
      }
    }
  }

  /**
   * @internal A new grant epoch is a new principal: the host answers no
   * status, and takes no retry, for a send made under an earlier one. Such a
   * send reads "may have run", so its owner can put it away. What the host
   * already said it can't tell stays as it said it.
   */
  outlive(hostId: string, principal: RemotePrincipal): void {
    for (const send of this.uncertain.values()) {
      if (send.hostId === hostId && send.request && send.request.principal.grantEpoch !== principal.grantEpoch &&
          send.status !== "unknown" && send.status !== "outcome-unknown") send.status = "may-have-run";
    }
  }

  /**
   * Settled sends whose notice could not be removed yet. Their results were
   * already returned; this only reports the cleanup, which the next settle
   * retries. After a restart such a notice reads "may have run".
   */
  noticeCleanupPending(): string[] {
    return [...this.settledNotices];
  }

  /**
   * Restores the notices of sends from before a restart. Their parameters
   * were never kept, so each reads "may have run" until the owner dismisses
   * it; none is ever sent again, under its id or a new one.
   */
  async restoreUncertain(): Promise<void> {
    const unreadable: string[] = [];
    for (const stored of await this.deps.notices.list()) {
      if (!stored.ok) {
        if (!this.settledNotices.has(stored.operationId)) unreadable.push(stored.operationId);
        continue;
      }
      const { notice } = stored;
      if (this.uncertain.has(notice.operationId) || this.settledNotices.has(notice.operationId)) continue;
      this.uncertain.set(notice.operationId, {
        hostId: notice.hostId, alias: notice.alias, controllerId: notice.controllerId, operationId: notice.operationId,
        operation: notice.operation, sentAt: notice.sentAt, status: "may-have-run", issued: 0, applied: 0,
      });
    }
    this.unreadable = unreadable;
  }

  /**
   * Sends that never got a conclusive result, for one host's current
   * pairing: a notice from an earlier pairing of the same host (another
   * alias or controller) is never shown under its replacement.
   */
  uncertainSends(hostId: string): Array<{ operationId: string; operation: string; status: UncertainStatus; sentAt: number }> {
    return [...this.uncertain.values()]
      .filter(send => send.hostId === hostId && this.currentPairing(hostId, send.alias, send.controllerId))
      .map(send => ({ operationId: send.operationId, operation: send.operation, status: send.status, sentAt: send.sentAt }));
  }

  /**
   * The same sends, each with the destination it was sent to, so the window
   * can scope it to that workspace or repository. Null for a send restored
   * after a restart: its notice kept no destination.
   */
  uncertainSendViews(hostId: string): Array<{
    operationId: string; operation: string; status: UncertainStatus; sentAt: number; destination: RemoteDestination | null;
  }> {
    return [...this.uncertain.values()]
      .filter(send => send.hostId === hostId && this.currentPairing(hostId, send.alias, send.controllerId))
      .map(send => ({
        operationId: send.operationId, operation: send.operation, status: send.status, sentAt: send.sentAt,
        destination: send.request ? structuredClone(send.request.destination) : null,
      }));
  }

  /**
   * The window lost track of this host's events: the next connection
   * resyncs from a snapshot instead of replaying after the cursor, and the
   * current session closes so that connection can be made.
   */
  requireSnapshot(hostId: string): void {
    this.cursors.delete(hostId);
    const session = this.sessions.get(hostId);
    if (session && !session.closed) logHungUp(hostId, "snapshot-needed");
    session?.close();
  }

  /** Notices this keychain could not read: shown, never silently dropped. */
  unreadableNotices(): string[] {
    return [...this.unreadable];
  }

  /**
   * The owner has seen an uncertain send and dismisses it; nothing is sent.
   * The notice goes first: if it can't be removed this throws and the send
   * stays listed, so dismissing it can be tried again.
   */
  dismissUncertain(operationId: string): boolean {
    const known = this.uncertain.has(operationId) || this.unreadable.includes(operationId);
    if (!known) return false;
    this.deps.notices.remove(operationId);
    this.uncertain.delete(operationId);
    this.unreadable = this.unreadable.filter(id => id !== operationId);
    return true;
  }
}

export interface RemoteHostSessionOptions {
  signer?: RemoteDeviceSigner;
  relay?: ControllerRelay;
  timeoutMs: number;
  /** See `ConnectOptions.announce`. */
  announce?: readonly RemoteSessionCapability[];
  /** False once the host was forgotten: nothing from this session reaches anyone after that. */
  alive: () => boolean;
  focus?: ConnectOptions["focus"];
  onFocus?: ConnectOptions["onFocus"];
  onEvent?: ConnectOptions["onEvent"];
  onSync?: ConnectOptions["onSync"];
  onWorkspaces?: ConnectOptions["onWorkspaces"];
  mayDispatch?: ConnectOptions["mayDispatch"];
  pendingRevalidation?: ConnectOptions["pendingRevalidation"];
  onGrant?: ConnectOptions["onGrant"];
  onAccess?: ConnectOptions["onAccess"];
  onHandout?: ConnectOptions["onHandout"];
  onAnswered?: ConnectOptions["onAnswered"];
  onCursor: (cursor: RemoteEventCursor) => void;
}

const refuse = (reason: string): RemoteCallResult => ({ ok: false, reason });

/**
 * The controller's own check before anything is sent, alongside the host's:
 * the grant the session was admitted under, its expiry, the destination's
 * host and repository, and the operation's capability. Run agent also needs
 * Read; Edit is never implied. Null when the send may go.
 */
export function remoteLocalRefusal(input: {
  grant: RemoteGrantSummary;
  principal: RemotePrincipal;
  operation: string;
  destination: unknown;
  now: number;
  /** The repository of a workspace the host showed this controller. */
  repositoryOf: (workspaceId: string) => string | undefined;
  /** For reads: the capability the operation must require. */
  required?: RemoteCapability;
}): string | null {
  const { grant, principal } = input;
  if (grant.expiresAt !== undefined && grant.expiresAt <= input.now) return "expired";
  const parsed = RemoteDestinationSchema.safeParse(input.destination);
  if (!parsed.success) return "invalid-request";
  if (parsed.data.hostId !== principal.hostId) return "wrong-host";
  if (remoteHostOperationPermission(input.operation)) return parsed.data.kind === "host" && (!input.required || HOST_WIDE_READS.has(input.operation)) ? null : "invalid-request";
  const capability = remoteOperationCapability(input.operation);
  if (!capability || (input.required && capability !== input.required)) return "unknown-operation";
  // A repository destination only ever creates a workspace; every other operation names a workspace.
  if (parsed.data.kind === "host" || (capability === "create-workspace") !== (parsed.data.kind === "repository")) return "invalid-request";
  const repositoryId = parsed.data.kind === "repository" ? parsed.data.repositoryId : input.repositoryOf(parsed.data.workspaceId);
  if (repositoryId === undefined) return "unknown-workspace";
  const allowed = Object.hasOwn(grant.repositories, repositoryId) ? grant.repositories[repositoryId] : undefined;
  if (!allowed) return "repository-not-granted";
  if (!allowed.includes(capability)) return "capability-not-granted";
  if (checkoutSwitches.has(input.operation) && !allowed.includes("edit")) return "capability-not-granted";
  if (capability === "terminal" && (!allowed.includes("read") || !allowed.includes("edit"))) return "capability-not-granted";
  if (AGENT_SESSION_OPERATIONS.has(input.operation) &&
      !(["read", "edit", "terminal"] as const).every(needed => allowed.includes(needed)))
    return "capability-not-granted";
  if ((capability === "run-agent" || input.operation === "workspace.createFromBranch" || Object.hasOwn(checkoutWriteResults, input.operation)) && !allowed.includes("read")) return "capability-not-granted";
  return null;
}

/** The params fit what the host admits for this operation or read (the host's own schemas). */
function paramsAdmitted(operation: string, params: unknown): boolean {
  const schema = Object.hasOwn(HOST_OPERATION_PARAMS, operation) ? HOST_OPERATION_PARAMS[operation as keyof typeof HOST_OPERATION_PARAMS]
    : Object.hasOwn(HOST_READ_PARAMS, operation) ? HOST_READ_PARAMS[operation as keyof typeof HOST_READ_PARAMS] : null;
  return !!schema && schema.safeParse(params).success;
}

/**
 * A successful result is about what was asked: the workspace read, or the
 * chat upserted or read. A well-formed answer about another id settles
 * nothing and is never learned or delivered.
 */
function answersRequest(operation: string, destination: RemoteDestination | undefined, params: unknown, result: unknown, operationId?: string): boolean {
  const asked = params as { chatId?: unknown; chat?: { chatId?: unknown } };
  switch (operation) {
    case "workspace.startRun":
    case "workspace.rerunSetup": {
      const start = result as { alreadyRunning: boolean; operationId?: string };
      return start.alreadyRunning || start.operationId === operationId;
    }
    case "workspace.stopSetup":
    case "workspace.stopRun":
      return (params as { operationId: string }).operationId === (result as { operationId: string }).operationId;
    case "workspace.runLog":
    case "workspace.setupInfo": {
      const { operationId: id, cursor = 0, statusOnly, omitLog } = params as {
        operationId?: string; cursor?: number; statusOnly?: boolean; omitLog?: boolean;
      };
      const page = operation === "workspace.runLog" ? result as RemoteScriptLog : (result as { output?: RemoteScriptLog }).output;
      if (!page) return !id;
      return !statusOnly && !omitLog && (!id || page.operationId === id) &&
        (page.truncated ? page.cursor > cursor : page.cursor === cursor);
    }
    case "AGENT_COMPACT":
    case "AGENT_STOP_BACKGROUND_TASK":
    case "AGENT_BACKGROUND_TASK_OUTPUT": {
      const request = params as { chatId: string; turnId: string; taskId?: string };
      const response = result as typeof request;
      return response.chatId === request.chatId && response.turnId === request.turnId && response.taskId === request.taskId;
    }
    case "workspace.access":
      return destination?.kind === "workspace" && destination.workspaceId === (result as { workspaceId: string }).workspaceId &&
        !!(result as RemoteWorkspaceAccess).candidates === !!(params as { candidates?: true } | undefined)?.candidates;
    case "workspace.share":
      return destination?.kind === "workspace" && destination.workspaceId === (result as { workspaceId: string }).workspaceId;
    case "chats.history":
      return answersHistoryPage(params as RemoteHistoryParams, result as RemoteChatHistory);
    case "chats.historyChanges":
    case "chats.queue":
      return asked.chatId === (result as { chatId: string }).chatId;
    case "chats.attach":
      return answersAttachment.piece(params, result);
    case "chats.detach":
      return (params as { attachmentId: string }).attachmentId === (result as { attachmentId: string }).attachmentId;
    case "chats.attachments":
      return answersAttachment.files(params, result);
    case "chats.attachment":
      return answersAttachment.read(params, result);
    case "hostAgents.install":
      return (result as { provider: string }).provider === (params as { provider: string }).provider;
    case "hostAgents.allow": {
      const asked = params as { provider: string; allowed: boolean }, saved = result as typeof asked;
      return saved.provider === asked.provider && saved.allowed === asked.allowed;
    }
    case "PTY_LIST":
    case "PTY_RESIZE":
    case "hostAgents.write":
    case "hostAgents.resize":
    case "hostAgents.terminal":
    case "PTY_WRITE":
    case "PTY_KILL": {
      const id = (params as { terminalId?: string } | undefined)?.terminalId;
      return id ? (result as { terminalId?: string }).terminalId === id : Object.hasOwn(result as object, "terminals");
    }
    case "repository.prepare": {
      const { repositoryId, cloneAgain } = params as { repositoryId?: string; cloneAgain?: true };
      const prepared = result as z.infer<typeof RepositoryPrepareResultSchema>;
      if (cloneAgain) return prepared.state === "ready" && prepared.origin === "cloned";
      return repositoryId === undefined || (prepared.state === "ready" && prepared.repositoryId === repositoryId);
    }
    case "git.merge": {
      const report = result as { state: string; sha: string; paths?: string[]; truncated?: boolean };
      const input = params as { mode: string; expectedHead: string; expectedTarget: string; includeUntracked?: true };
      // A merge may fast-forward, find nothing to merge, or record a new commit.
      if (report.state === "merged") return input.mode === "merge" || report.sha === input.expectedTarget;
      if (report.state === "untracked") {
        if (!input.includeUntracked || (!report.paths!.length && !report.truncated)) return false;
      } else if (report.state !== "dirty" && (report.state === "diverged") !== (input.mode === "ff-only")) return false;
      return report.sha === input.expectedHead;
    }
    case "git.reset":
      return (result as { sha: string }).sha === (params as { expectedTarget: string }).expectedTarget;
    case "git.revert":
    case "git.cherryPick":
    case "git.rebase": {
      const report = result as { state: string; sha: string };
      return (report.state !== "dirty" && (report.state !== "conflicted" || operation === "git.rebase")) ||
        report.sha === (params as { expectedHead: string }).expectedHead;
    }
    case "git.continue":
      return (result as { state: string }).state === "conflicted" ||
        ((result as { state: string }).state === "merged") === ((params as { kind: string }).kind === "merge");
    case "git.abort":
      return (result as { kind: string }).kind === (params as { kind: string }).kind;
    case "git.status":
      return Object.hasOwn(result as object, "operation") === ((params as { includeOperation?: boolean }).includeOperation === true);
    case "git.push":
    case "git.fetch": {
      const report = result as { branch: string; project: string; state: string; sha: string | null };
      const input = params as { expectedHead: string; project: string; branch?: string };
      if (destination?.kind !== "workspace" || report.branch !== (input.branch ?? "zeros/" + destination.workspaceId)) return false;
      return (operation === "git.fetch" && !input.project) || (input.project === report.project &&
        (report.state !== "published" || report.sha === input.expectedHead));
    }
    case "git.stashApply":
    case "git.stashPop":
    case "git.stashDrop":
      return (result as { stashRef: string }).stashRef === (params as { expectedStash: string }).expectedStash;
    case "git.setTarget":
      return (result as { base: string }).base === (params as { base: string }).base;
    case "git.renameBranch": {
      const ref = result as { name: string; sha: string };
      const input = params as { to: string; expectedTarget: string };
      return ref.name === input.to && ref.sha === input.expectedTarget;
    }
    case "git.tagDelete":
    case "git.deleteBranch":
    case "git.checkoutBranch": {
      const ref = result as { name: string; sha: string };
      const input = params as { name: string; expectedTarget: string };
      return ref.name === input.name && ref.sha === input.expectedTarget;
    }
    case "git.createBranch":
    case "git.tagCreate": {
      const ref = result as { name: string; sha: string };
      const input = params as { name: string; expectedHead: string };
      return ref.name === input.name && ref.sha === input.expectedHead;
    }
    case "git.show":
    case "git.blame": {
      const input = params as { sha?: string; stage?: number; path: string; start?: number; limit?: number };
      const file = result as { sha?: string; stage?: number; path: string; text: string; digest: string; lines: { line: number }[] };
      if (file.path !== input.path || file.sha !== input.sha || file.stage !== input.stage) return false;
      if (operation === "git.show") return sha256(file.text) === file.digest;
      return file.lines.length <= (input.limit ?? 200) && file.lines.every((item, i) => item.line === i + (input.start ?? 1));
    }
    case "checkout.delete":
    case "checkout.rename": {
      const file = result as { path: string; digest: string };
      const wanted = params as { path: string; to?: string; expectedDigest: string };
      return file.path === (wanted.to ?? wanted.path) && file.digest === wanted.expectedDigest;
    }
    case "checkout.upload": {
      const report = result as { uploadId: string; state: string; path?: string; digest?: string; received?: number };
      const input = params as { uploadId: string; path: string; size: number; digest: string; offset: number; base64: string };
      const end = input.offset + base64Bytes(input.base64);
      if (report.uploadId !== input.uploadId) return false;
      if (report.state === "receiving") return report.received! >= end && report.received! < input.size;
      // Only the chunk that reaches the last byte completes an upload.
      return report.state === "restart" || (report.path === input.path && report.digest === input.digest && end === input.size);
    }
    case "checkout.read":
    case "checkout.create":
    case "checkout.write": {
      const file = result as { path: string; digest: string; text?: string; encoding?: string; base64?: string; offset?: number; size?: number };
      const wanted = params as { path: string; text?: string; encoding?: string; base64?: string; maxBytes?: number; offset?: number };
      if (file.path !== wanted.path || (operation === "checkout.read" && file.encoding !== wanted.encoding)) return false;
      if (operation === "checkout.read" && (wanted.offset !== undefined || file.offset !== undefined)) {
        // One chunk of a larger file: its digest is the whole file's, which the transfer checks once every chunk arrived.
        const { offset, size, base64 } = file;
        if (offset === undefined || offset !== wanted.offset || size === undefined || size < offset || base64 === undefined) return false;
        return base64Bytes(base64) === Math.min(wanted.maxBytes ?? DEFAULT_BINARY_READ_BYTES, size - offset);
      }
      const content = operation === "checkout.read" ? file : wanted;
      if (content.encoding === "base64" && content.base64 !== undefined) {
        const data = Buffer.from(content.base64, "base64");
        if (operation === "checkout.read" && data.length > (wanted.maxBytes ?? DEFAULT_BINARY_READ_BYTES)) return false;
        return file.digest === createHash("sha256").update(data).digest("hex");
      }
      return typeof content.text === "string" && file.digest === sha256(content.text);
    }
    case "git.branches":
    case "git.tagList":
      return answersRefList(params, result);
    case "git.stashList":
      return answersStashPage(params, result as StashPage);
    case "git.clean":
      return isDeepStrictEqual((result as { removed: string[] }).removed, (params as { paths: string[] }).paths);
    case "git.stageHunk":
    case "git.unstageHunk":
    case "git.discardHunk":
      return isDeepStrictEqual((result as { paths: string[] }).paths, [(params as { path: string }).path]);
    case "git.discard":
    case "git.restore":
    case "git.stage":
    case "git.unstage":
      return isDeepStrictEqual((result as { paths: string[] }).paths, (params as { paths: string[] }).paths);
    case "workspace.get":
      return destination?.kind === "workspace" && (result as { workspaceId: string }).workspaceId === destination.workspaceId;
    case "chats.titleSeeds":
    case "chats.summariesForFolder":
      return destination?.kind === "workspace" && answersRemoteHistory(result as RemoteHistoryResult, destination.workspaceId,
        params as { chatIds?: string[]; excludeChatId?: string });
    case "messages.search":
      return destination?.kind === "workspace" &&
        answersRemoteSearch(result as RemoteMessageSearchResult, destination.workspaceId, (params as { limit?: number }).limit);
    case "messages.window":
      return (result as { chatId: string }).chatId === asked.chatId;
    case "chats.createChild": {
      const child = result as { chatId: string; parentChatId: string };
      return child.chatId === asked.chatId && child.parentChatId === (params as { parentChatId: string }).parentChatId;
    }
    case "workspace.list":
      return ("archived" in (result as object)) === ("archived" in (params as object));
    case "workspace.archive":
    case "workspace.restore":
      return destination?.kind === "workspace" && (result as { workspaceId: string }).workspaceId === destination.workspaceId;
    case "workspace.rename":
    case "workspace.setStatus":
      return destination?.kind === "workspace" && isDeepStrictEqual(result, { workspaceId: destination.workspaceId, ...(params as object) });
    case "chats.rename":
      return isDeepStrictEqual(result, params);
    case "chats.upsert":
      return (result as { chat: { chatId: string } }).chat.chatId === asked.chat?.chatId;
    default:
      return true;
  }
}

/** The host ends a connection with more than 32 requests open. What is left is for the requests that never wait. */
const MAX_OPEN = 24;
/** A page sends on once less than this waits, so that a chat's next word isn't behind a page's upload. */
const PAGE_BACKLOG = 128 * 1024;

/** One admitted connection to a host. */
export class RemoteHostSession {
  readonly ended: Promise<RemoteHostStateReading>;
  /** How this connection caught up: replayed missed events, or resynced from a snapshot. */
  mode: "replayed" | "resynced" | null = null;
  replayed = 0;
  /** The host's state at the snapshot's cursor; in memory only, frozen. */
  snapshot: RemoteHostSnapshot | null = null;
  private access: RemoteAccessFrame | null = null;
  /** The host knows people, so it keeps a revision of each one's access to a workspace. */
  get enrolled(): boolean {
    return !!this.access?.machine;
  }
  private accessEnded: RemoteHostStateReading | null = null;
  /** This computer keeps the person's yes for its programs (`hostGithub.show`), so the window says so. */
  private keepsGithub = false;
  /** The consumer threw on an event: the connection ends and the cursor stays before that event. */
  private deliveryFailed = false;
  private live = false;
  /** After a replay: the prompts still waiting, read again from the host before going live. */
  private recovered: RemotePrompt[] = [];
  /** Events that arrived while catching up, delivered once the catch-up point is installed. */
  private readonly held: Array<z.infer<typeof EventFrameSchema>> = [];
  private last: RemoteEventCursor | null = null;
  private catchUp: RemoteEventCursor | null = null;
  /**
   * The prompts this session was shown (events, the snapshot, `pending()`):
   * the host offers a prompt only to its turn's owner, so an answer goes out
   * only for one of these, exactly as it was shown.
   */
  private readonly prompts = new Map<string, RemotePrompt>();
  /**
   * Where in this connection's stream each shown prompt was learned. A
   * refresh of pending prompts is authoritative only for what came before it
   * was asked: a prompt learned later may be newer than the host's answer.
   */
  private readonly promptAt = new Map<string, number>();
  /** After a replay: the last stream position received before the pending refresh was asked. */
  private refreshedAt = -1;
  /**
   * Prompts retired (answered or expired here, or their turn finished) while
   * an explicit refresh is out: its list may have been read before that, so
   * it must not bring them back.
   */
  private readonly refreshes = new Set<Set<string>>();
  private recheck?: { timer: NodeJS.Timeout; at: number };
  private ids = 0;
  private open = 0;
  private readonly waiting: (() => void)[] = [];
  /** Set once, before catching up, from the host's answer to `session.capabilities`. */
  private agentSessionsAccepted = false;
  private focusAccepted = false;
  private questionNotesAccepted = false;
  private selection: RemoteChatFocus = null;
  private desired: RemoteChatFocus = null;
  private changing?: Promise<boolean>;

  focus(chats: RemoteChatFocus): Promise<boolean> {
    if (!this.focusAccepted) return Promise.resolve(true);
    this.desired = chats;
    if (this.changing) return this.changing;
    if (JSON.stringify(chats) === JSON.stringify(this.selection)) return Promise.resolve(true);
    return this.changing = this.sendFocus();
  }

  private async sendFocus(): Promise<boolean> {
    try {
      do {
        const chats = this.desired;
        const reply = await this.call("chat-focus", { chats });
        if (!reply?.ok || reply.result !== true) {
          this.hangUp(reply ? "bad-result" : "no-answer", "chat-focus");
          return false;
        }
        this.selection = chats;
        if (this.live && this.options.alive() && !this.closed) this.options.onFocus?.(chats);
      } while (!this.closed && JSON.stringify(this.desired) !== JSON.stringify(this.selection));
      return true;
    } finally {
      this.changing = undefined;
    }
  }
  private transcriptBindingAccepted = false;
  /** Likewise: the host answers `relay.recoveryPass` on this connection. */
  private relayRecoveryAccepted = false;
  /** Likewise: this controller may bring repositories to the host. */
  private repositoryPreparationAccepted = false;
  /** Likewise: the host says which operations it supports. */
  private operationCatalogAccepted = false;
  private granted: RemoteGrantSummary;

  constructor(
    private readonly controller: RemoteHostController,
    readonly host: PairedHost,
    private readonly link: FrameLink,
    readonly principal: RemotePrincipal,
    grant: RemoteGrantSummary,
    private readonly transcript: string,
    /** The host run the signed challenge named; every cursor must be from it. */
    readonly bootId: string,
    private readonly options: RemoteHostSessionOptions,
  ) {
    deepFreeze(principal);
    this.granted = deepFreeze(grant);
    this.ended = link.done.then(async () => this.accessEnded ??
      (this.deliveryFailed ? { state: "unreachable" as const, cause: "delivery-failed" } : remoteHostStateOf(await link.connection.ended, { paired: true })));
    void link.done.then(() => { this.watch(false); this.line?.close(); });
    link.attach(frame => this.claim(frame));
  }

  get slow(): boolean {
    const { connection } = this.link;
    return "slow" in connection && connection.slow === true;
  }

  get closed(): boolean {
    return this.link.closed;
  }

  /** What the host last confirmed for this grant epoch: at admission, then in each update it sends or repository it answers `ready` for. */
  get grant(): RemoteGrantSummary {
    return this.granted;
  }

  /**
   * Access that came with a repository moves no grant epoch, so the welcome
   * this connection was admitted with doesn't name it. Taken only from the
   * host's own answer to this controller, for the epoch it was asked under.
   */
  private learnPrepared(request: Readonly<RemoteOperationRequest>, result: unknown): void {
    const prepared = result as z.infer<typeof RepositoryPrepareResultSchema>;
    if (request.operation !== "repository.prepare" || prepared.state !== "ready" || request.principal.grantEpoch !== this.granted.grantEpoch ||
        Object.hasOwn(this.granted.repositories, prepared.repositoryId)) return;
    this.granted = deepFreeze({ ...this.granted, repositories: { ...this.granted.repositories, [prepared.repositoryId]: [...prepared.capabilities] } });
    this.controller.rememberGrant(this.host.hostId, this.granted);
  }

  /**
   * The host accepted agent sessions on this connection: it may send
   * `AGENT_SIGN_IN` and is shown `lastSignIn`. A connection that announced
   * them parses a provider's activity either way.
   */
  get agentSessions(): boolean {
    return this.agentSessionsAccepted;
  }

  private get announcedAgentSessions(): boolean {
    return !!this.options.announce?.includes("agent-sessions");
  }

  close(): void {
    this.link.close();
  }

  /** The app ends it by itself, for something that came or didn't come from there. */
  private hangUp(reason: HungUp, detail?: unknown): void {
    if (!this.closed) logHungUp(this.host.hostId, reason, detail);
    this.link.close();
  }

  private proving?: Promise<void>;

  /**
   * Asks the host something, and ends the connection when nothing at all comes
   * back. One can die without closing, as while this Mac sleeps: Relay has no
   * ping, and SSH's takes longer. The host on this computer has no such route.
   */
  prove(): Promise<void> {
    if (this.closed || this.host.carrier === "local") return Promise.resolve();
    return this.proving ??= (async () => {
      const { received } = this.link;
      await this.call("read", { request: { principal: this.principal, operation: REMOTE_OPERATION_CATALOG_READ, params: {} } }, Math.min(PROOF_MS, this.options.timeoutMs), true);
      if (this.link.received === received) this.hangUp("no-answer");
    })().finally(() => { this.proving = undefined; });
  }

  private silence?: NodeJS.Timeout;

  /** While on, a host that says nothing for {@link SILENCE_MS} has to {@link prove} it is there. */
  watch(on: boolean): void {
    clearTimeout(this.silence);
    this.silence = undefined;
    if (!on || this.closed || this.host.carrier === "local") return;
    const timer = this.silence = setTimeout(async () => {
      if (performance.now() - this.link.heardAt >= SILENCE_MS) await this.prove();
      if (this.silence === timer) this.watch(true);
    }, Math.max(0, this.link.heardAt + SILENCE_MS - performance.now()));
  }

  /**
   * Asks the host for this pairing's Relay recovery pass, naming the one it
   * holds, when the pairing has a Relay route and the host accepted
   * `relay-recovery` here. False when no new pass was kept.
   */
  async keepRelayRecovery(): Promise<boolean> {
    const { relay } = this.options;
    const current = () => !this.refusal() && (this.grant.expiresAt === undefined || this.controller.clock() < this.grant.expiresAt);
    if (!relay?.recover || !this.relayRecoveryAccepted || !this.host.carriers.relay || !current()) return false;
    const principal = { ...this.principal };
    return relay.recover({
      host: this.host, grant: this.grant, current,
      read: held => current()
        ? this.call("read", { request: { principal, operation: REMOTE_RELAY_RECOVERY_PASS_READ, params: held ? { held } : {} } })
        : Promise.resolve(null),
    }).catch(() => false);
  }

  /** Add a route, never switch implicitly. No pass bytes leave this controller. */
  async enableRelay(): Promise<boolean> {
    const { relay } = this.options;
    const current = () => !this.refusal() && (this.grant.expiresAt === undefined || this.controller.clock() < this.grant.expiresAt);
    if (!relay || this.host.carrier !== "ssh" || !current()) return false;
    return relay.enable({
      host: this.host, principal: this.principal, transcript: this.transcript, current,
      exchange: proof => this.call("relay-pass", proof),
    });
  }

  /** A cursor this controller may hold: its own principal, its grant epoch, the boot the handshake named. */
  private owned(cursor: RemoteEventCursor): boolean {
    const { principal } = this;
    return cursor.hostId === principal.hostId && cursor.profileId === principal.profileId &&
      cursor.controllerId === principal.controllerId && cursor.grantEpoch === principal.grantEpoch && cursor.bootId === this.bootId;
  }

  private claim(frame: Frame): boolean {
    const { type: kind } = frame;
    if (kind === "access-ended") {
      const verified = verifyRemoteAccessEnded(crypto, this.host.hostKey, this.transcript, frame);
      if (verified.ok) this.accessEnded = remoteHostStateOf({ kind: "access-ended", verified: true, reason: verified.reason }, { paired: true });
      this.hangUp(verified.ok ? "access-ended" : "unsigned-end");
      return true;
    }
    if (!isPushed(kind)) return false;
    if (kind === "event") {
      const parsed = (this.announcedAgentSessions ? AgentSessionEventFrameSchema : EventFrameSchema).safeParse(frame);
      if (!parsed.success || !this.owned(parsed.data.cursor) || (parsed.data.event.kind === "deferred" && !this.focusAccepted)) {
        this.hangUp("bad-event");
        return true;
      }
      if (!this.live) {
        if (this.held.length >= CATCH_UP_EVENT_LIMIT) this.hangUp("too-many-events");
        else this.held.push(parsed.data);
        return true;
      }
      this.emit(parsed.data);
      return true;
    }
    if (kind === "grant") {
      const update = RemoteGrantUpdateSchema.safeParse(frame);
      if (!update.success || !this.options.announce?.includes("grant-updates") || update.data.grant.grantEpoch !== this.principal.grantEpoch) {
        this.hangUp("bad-grant");
        return true;
      }
      const { grant, prepares } = update.data;
      this.repositoryPreparationAccepted = prepares && this.options.announce.includes("repository-preparation");
      if (canonicalRemoteJson(grant) === canonicalRemoteJson(this.granted)) return true;
      this.granted = deepFreeze(grant);
      if (this.options.alive()) {
        this.controller.rememberGrant(this.host.hostId, grant);
        this.options.onGrant?.();
      }
      return true;
    }
    if (kind === "access") {
      const update = RemoteAccessFrameSchema.safeParse(frame);
      if (!update.success || !this.options.announce?.includes("authority") ||
          (update.data.account && !this.controller.ownsAccount(update.data.account.accountId))) this.hangUp("bad-access");
      else {
        this.access = update.data;
        if (this.options.alive()) {
          this.controller.forgetWorkspaces(this.host.hostId, update.data.removed);
          this.options.onAccess?.(update.data);
        }
      }
      return true;
    }
    if (kind === "preview") {
      const pages = PreviewHostFrameSchema.safeParse(frame);
      if (!pages.success || !this.line) this.hangUp("bad-preview");
      else this.line.take(pages.data.parts);
      return true;
    }
    // Doesn't compile once the list has a kind that nothing here takes.
    kind satisfies "handout";
    if (this.options.alive()) this.options.onHandout?.(frame);
    return true;
  }

  private notePrompt(prompt: RemotePrompt, at: number): void {
    const known = this.promptAt.get(prompt.requestId);
    this.forgetPrompt(prompt.requestId);
    if (this.prompts.size >= PROMPT_LIMIT) this.forgetPrompt(this.prompts.keys().next().value!);
    this.prompts.set(prompt.requestId, prompt);
    this.promptAt.set(prompt.requestId, Math.max(known ?? at, at));
  }

  private forgetPrompt(requestId: string): void {
    this.prompts.delete(requestId);
    this.promptAt.delete(requestId);
  }

  /** Forgets a prompt that is finished, not just evicted: an outstanding refresh must not restore it. */
  private retirePrompt(requestId: string): void {
    for (const refresh of this.refreshes) refresh.add(requestId);
    this.forgetPrompt(requestId);
    this.options.onAnswered?.(requestId);
  }

  /** An answer on another device, or on that computer, comes without a word to this one: while a request is open, the host is asked. */
  private recheckPrompts(delay: number): void {
    const at = performance.now() + delay;
    if (!this.prompts.size || this.recheck && this.recheck.at <= at) return;
    clearTimeout(this.recheck?.timer);
    const timer = setTimeout(() => {
      this.recheck = undefined;
      if (this.closed || !this.options.alive()) return;
      void this.pending().catch(() => undefined).finally(() => this.recheckPrompts(PROMPT_RECHECK_MS));
    }, delay);
    timer.unref();
    this.recheck = { timer, at };
  }

  /**
   * Installs an authoritative list of pending prompts read when the stream
   * stood at `at`: a prompt learned at or before that point and missing from
   * the list was answered, expired or ended meanwhile.
   */
  private reconcilePrompts(requests: readonly RemotePrompt[], at: number): void {
    const listed = new Set(requests.map(request => request.requestId));
    for (const [requestId, learned] of this.promptAt) if (learned <= at && !listed.has(requestId)) {
      this.forgetPrompt(requestId);
      this.options.onAnswered?.(requestId);
    }
    for (const request of requests) this.notePrompt(request, at);
    this.recheckPrompts(PROMPT_RECHECK_MS);
  }

  /** Moves the cursor past an event the consumer is not shown. False when nothing more may be delivered on this connection. */
  private pass(entry: z.infer<typeof EventFrameSchema>): boolean {
    if (this.last && entry.cursor.sequence <= this.last.sequence) return true;
    if (!this.options.alive() || this.closed) return false;
    this.last = entry.cursor;
    this.options.onCursor(entry.cursor);
    return true;
  }

  /**
   * Delivers one event in sequence order; a duplicate or an older one is
   * dropped. The cursor moves past an event only once the consumer took it:
   * if it throws, the connection ends and the next one replays that event.
   * False when nothing more may be delivered on this connection.
   */
  private emit(entry: z.infer<typeof EventFrameSchema>): boolean {
    if (this.last && entry.cursor.sequence <= this.last.sequence) return true;
    if (!this.options.alive() || this.closed) return false;
    const { event } = entry;
    const prompted = event.kind === "permission" || event.kind === "question";
    // Answerable before the consumer hears of it: a consumer may answer from inside the callback.
    if (prompted) this.notePrompt(event, entry.cursor.sequence);
    try {
      this.options.onEvent?.(event, entry.cursor);
    } catch {
      if (prompted) this.forgetPrompt(event.requestId);
      this.deliveryFailed = true;
      this.hangUp("event-not-taken", event.kind);
      return false;
    }
    this.last = entry.cursor;
    if (event.kind === "done")
      for (const [requestId, prompt] of this.prompts) if (prompt.turnId === event.turnId) this.retirePrompt(requestId);
    this.options.onCursor(entry.cursor);
    const waits = [...this.prompts.values()].some(prompt => prompt.chatId === event.chatId);
    if (waits) this.recheckPrompts(prompted ? PROMPT_RECHECK_MS : PROMPT_ACTIVE_RECHECK_MS);
    return true;
  }

  /** @internal Catches up after admission. Events are held, not delivered, until {@link goLive}. */
  async start(previous: RemoteEventCursor | undefined): Promise<{ ok: true } | { ok: false; reason: string }> {
    const end = (reason: string) => {
      this.hangUp("start", reason);
      return { ok: false as const, reason };
    };
    // Each catch-up request is a send like any other: the owner's hold applies to it too.
    const holding = () => !!this.options.mayDispatch && !this.options.mayDispatch();
    if (this.options.announce?.length) {
      if (holding()) return end("revalidating");
      if (!await this.negotiate(this.options.announce)) return end("no-answer");
    }
    if (this.options.focus && !await this.focus(this.options.focus())) return end("no-answer");
    const { onWorkspaces } = this.options, known = this.controller.knownWorkspaces(this.host.hostId);
    let listed: boolean | undefined;
    // Asked before a replay: once one was given, the host sends no snapshot on this connection.
    const list = async () => {
      const answer = await this.read("workspace.list");
      if (answer.ok) listed = onWorkspaces!((answer.result as RemoteWorkspaceList).workspaces, known);
      return answer.reason;
    };
    let from = previous && this.owned(previous) ? previous : undefined;
    if (from && onWorkspaces) {
      const reason = await list();
      if (reason === "revalidating" || reason === "no-answer") return end(reason);
      if (!listed) from = undefined;
    }
    if (from) {
      if (holding()) return end("revalidating");
      const resumed = await this.call("resume", { bootId: from.bootId, cursor: from });
      if (!resumed) return end("no-answer");
      if (resumed.ok) {
        const parsed = ResumeResultSchema.safeParse(resumed.result);
        if (!parsed.success || parsed.data.bootId !== this.bootId || !this.owned(parsed.data.cursor) || parsed.data.cursor.sequence < from.sequence)
          return end("invalid-resume");
        // A replay starts after the saved cursor, so prompts shown before it are read again: the session starts with none.
        // Every event received before the refresh is asked was sent before the host read its pending prompts.
        this.refreshedAt = Math.max(parsed.data.cursor.sequence, this.held.at(-1)?.cursor.sequence ?? -1);
        if (holding()) return end("revalidating");
        const pending = await this.call("pending", {});
        if (!pending) return end("no-answer");
        if (!pending.ok) return end(pending.reason ?? "refused");
        const prompts = PendingResultSchema.safeParse(pending.result);
        if (!prompts.success) return end("invalid-pending");
        this.recovered = prompts.data.requests;
        this.mode = "replayed";
        this.replayed = parsed.data.replayed;
        this.last = from;
        this.catchUp = parsed.data.cursor;
        return { ok: true };
      }
      if (resumed.reason !== "snapshot-required") return end(resumed.reason ?? "refused");
    }
    if (holding()) return end("revalidating");
    const snapshot = await this.call("snapshot", {});
    if (!snapshot) return end("no-answer");
    if (!snapshot.ok) return end(snapshot.reason ?? "refused");
    const parsed = (this.announcedAgentSessions ? AgentSessionSnapshotSchema : SnapshotResultSchema).safeParse(snapshot.result);
    if (!parsed.success || parsed.data.bootId !== this.bootId || !this.owned(parsed.data.cursor)) return end("invalid-snapshot");
    if (onWorkspaces && listed === undefined && known.size) {
      if (!parsed.data.workspacesTruncated) onWorkspaces(parsed.data.workspaces, known);
      else if (await list() === "revalidating") return end("revalidating");
    }
    this.mode = "resynced";
    this.snapshot = deepFreeze(parsed.data);
    // A snapshot's cursor starts this connection's line of events: anything at or below it is in the snapshot.
    this.last = parsed.data.cursor;
    this.catchUp = parsed.data.cursor;
    return { ok: true };
  }

  /**
   * @internal The session was published: installs the catch-up point, then
   * delivers the events held meanwhile, in order and once each.
   */
  goLive(): void {
    this.live = true;
    if (!this.options.alive() || this.closed) return;
    const { snapshot } = this;
    const resynced = this.mode === "resynced" && snapshot;
    const requests = resynced ? snapshot.requests : this.recovered;
    const listedAt = resynced ? snapshot.cursor.sequence : this.refreshedAt;
    this.reconcilePrompts(requests, listedAt);
    // A consumer that refuses it throws: the admission fails as sync-failed and closes the run before the cursor moves
    // past the catch-up point, so the next connection syncs again.
    this.options.onSync?.({ mode: this.mode!, snapshot, requests });
    if (this.selection) this.options.onFocus?.(this.selection);
    // Installed only once the consumer took the snapshot: one it refused leaves nothing of itself behind.
    if (resynced) this.controller.learnWorkspaces(this.host.hostId, snapshot.workspaces, !snapshot.workspacesTruncated);
    const listed = new Set(requests.map(request => request.requestId));
    for (const entry of this.held.splice(0)) {
      const { event } = entry;
      // A replayed prompt the authoritative refresh no longer lists was answered meanwhile: it is never shown or made answerable again.
      const settled = !resynced && (event.kind === "permission" || event.kind === "question") &&
        entry.cursor.sequence <= listedAt && !listed.has(event.requestId);
      if (!(settled ? this.pass(entry) : this.emit(entry))) return;
    }
    if (this.catchUp && (!this.last || this.catchUp.sequence > this.last.sequence)) this.last = this.catchUp;
    if (this.last && this.options.alive() && !this.closed) this.options.onCursor(this.last);
  }

  /**
   * Announces what this connection speaks, once and without retrying. False
   * when no answer came: every host answers this, an earlier one with a refusal
   * such as `unknown-operation`, so silence says that the line is slow or broken
   * and never that the host is an earlier one. A refusal, or an answer that names
   * what wasn't announced, leaves nothing accepted, and catching up goes on.
   */
  private async negotiate(announce: readonly RemoteSessionCapability[]): Promise<boolean> {
    const rounds: RemoteSessionCapability[][] = [];
    for (let from = 0; from < announce.length; from += REMOTE_SESSION_CAPABILITIES_AT_ONCE) rounds.push(announce.slice(from, from + REMOTE_SESSION_CAPABILITIES_AT_ONCE));
    // Sent together. A host that takes only the first refuses the second, and the session goes on without what it names.
    return (await Promise.all(rounds.map(names => this.announce(names)))).every(Boolean);
  }

  private async announce(announce: readonly RemoteSessionCapability[]): Promise<boolean> {
    const result = await this.call("read", { request: { principal: { ...this.principal }, operation: REMOTE_SESSION_CAPABILITIES_READ, params: { announce: [...announce] } } });
    // A host says `not-available` here only while it pauses for an update, never because it is an earlier one.
    if (!result || result.reason === "not-available") return false;
    const accepted = result.ok ? RemoteSessionCapabilitiesResultSchema.safeParse(result.result).data?.accepted ?? [] : [];
    if (accepted.some(name => !announce.includes(name))) return true;
    this.focusAccepted ||= accepted.includes("chat-focus");
    this.questionNotesAccepted ||= accepted.includes("question-notes");
    this.agentSessionsAccepted ||= accepted.includes("agent-sessions");
    this.transcriptBindingAccepted ||= accepted.includes("transcript-binding");
    this.relayRecoveryAccepted ||= accepted.includes("relay-recovery");
    this.repositoryPreparationAccepted ||= accepted.includes("repository-preparation");
    this.operationCatalogAccepted ||= accepted.includes("operation-catalog");
    return true;
  }

  /**
   * Null when no result arrived: the connection ended or the wait ran out. A malformed result ends the connection.
   * Past `MAX_OPEN` a request waits its turn, except an answer, Stop and `prove`.
   */
  private async call(type: string, body: Record<string, unknown>, timeoutMs = this.options.timeoutMs,
    urgent = type === "answer" || (type === "operate" && (body.request as RemoteOperationRequest).operation === "AGENT_CANCEL")): Promise<RemoteCallResult | null> {
    if (!urgent) {
      if (this.open < MAX_OPEN) this.open += 1;
      else {
        await new Promise<void>(go => this.waiting.push(go));
        // What allowed it when it was asked may have ended meanwhile.
        const refused = this.refusal();
        if (refused) {
          this.makeRoom();
          return { ...refused, started: false };
        }
      }
    }
    const id = `c${++this.ids}`;
    let frame: Frame | null;
    try {
      if (!this.link.send({ type, id, ...body })) return null;
      frame = await this.link.next(candidate => candidate.type === "result" && candidate.id === id, timeoutMs);
    } finally {
      if (!urgent) this.makeRoom();
    }
    if (!frame) {
      void this.prove();
      return null;
    }
    const outer = ResultFrameSchema.safeParse(frame);
    const parsed = outer.success ? ResultSchema.safeParse(outer.data.result) : null;
    if (!parsed?.success) {
      this.hangUp("bad-result", type);
      return null;
    }
    return parsed.data as RemoteCallResult;
  }

  /** The next one that waits takes this one's place. */
  private makeRoom(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.open -= 1;
  }

  /** A successful answer whose payload is not in the expected shape: the host left the protocol, so the connection ends. */
  private malformed(operation: string): null {
    this.hangUp("bad-answer", operation);
    return null;
  }

  /**
   * Execution needs this live, admitted connection, under the pairing that
   * is still this host's current one. A host in a state that needs the owner
   * never has one: admission is refused in each of those states, and a
   * signed access-ended closes the session it arrives on.
   */
  private refusal(): RemoteCallResult | null {
    if (this.closed || !this.options.alive()) return refuse("not-connected");
    if (!this.controller.currentPairing(this.host.hostId, this.host.pairingAlias, this.principal.controllerId, this.host.carrier)) return refuse("not-connected");
    if (this.options.mayDispatch && !this.options.mayDispatch()) return refuse("revalidating");
    return null;
  }

  private authorizeLocally(operation: string, destination: unknown, required?: RemoteCapability): RemoteCallResult | null {
    const reason = remoteLocalRefusal({
      grant: this.grant, principal: this.principal, operation, destination, now: this.controller.clock(),
      repositoryOf: workspaceId => this.controller.repositoryOf(this.principal.hostId, workspaceId) ??
        (operation === "workspace.archive" || operation === "workspace.restore" ? this.controller.archivedRepositoryOf(this.principal.hostId, workspaceId) : undefined),
      ...(required ? { required } : {}),
    });
    if (reason) return refuse(reason);
    const permission = remoteHostOperationPermission(operation);
    if (permission === "prepare-repository" && !this.repositoryPreparationAccepted) return refuse("not-available");
    // Who may manage a computer's agents is the host's to say: no grant names it.
    if (permission === "manage-agents" && !this.agentSessions) return refuse("not-available");
    // Status and retry carry the original parameters, but only this connection's acceptance counts.
    return AGENT_SESSION_OPERATIONS.has(operation) && !this.agentSessions ? refuse("not-available") : null;
  }

  /** A frozen send belongs to this session only under the exact pairing and principal it was sent with. */
  private sameIdentity(send: UncertainSend): RemoteCallResult | null {
    const sent = send.request?.principal;
    const { principal } = this;
    if (send.alias !== this.host.pairingAlias || send.controllerId !== principal.controllerId || !sent ||
      sent.hostId !== principal.hostId || sent.profileId !== principal.profileId ||
      sent.controllerId !== principal.controllerId || sent.grantEpoch !== principal.grantEpoch)
      return refuse("identity-changed");
    return null;
  }

  private readonly delivering = new Set<string>();

  private queuedPrompts(scope: RemoteScope, current: () => RemoteScope | undefined) {
    const key = workspaceScopeKey(scope);
    const operation = "AGENT_PROMPT" as const;
    const destination = { kind: "workspace" as const, hostId: scope.hostId, workspaceId: scope.workspaceId };
    const check = () => {
      const active = current();
      if (!active || workspaceScopeKey(active) !== key || workspaceScopeKey(scope) !== key ||
          !this.controller.ownsAccount(scope.accountId) || scope.deviceId !== this.principal.controllerId ||
          scope.hostId !== this.principal.hostId || scope.profileId !== this.principal.profileId ||
          scope.grantEpoch !== this.principal.grantEpoch || scope.pairingId !== this.host.pairingAlias ||
          scope.repositoryId !== this.controller.repositoryOf(scope.hostId, scope.workspaceId)) return refuse("identity-changed");
      return this.refusal() ?? this.authorizeLocally(operation, destination);
    };
    return { operation, destination, check };
  }

  private promptRequest(scope: RemoteScope, { operationId, text, files, modeId, modelId, effort, speed, replaces }: DevicePrompt) {
    const destination = { kind: "workspace" as const, hostId: scope.hostId, workspaceId: scope.workspaceId };
    const params = { chatId: scope.chatId, prompt: text, ...(modeId !== undefined && { modeId }), ...(modelId !== undefined && { modelId }),
      ...(effort !== undefined && { effort }), ...(speed !== undefined && { speed }), ...(files && { attachments: files.map(file => file.attachmentId) }), ...(replaces !== undefined && { replaces }) };
    const unsigned = { operationId, principal: { ...this.principal }, destination, operation: "AGENT_PROMPT" };
    return { request: { ...unsigned, payloadDigest: sha256(canonicalRemoteOperationInput(unsigned, params)) }, params };
  }

  /** Reads what became of one prompt, and records it where the host holds its receipt. */
  private async promptStatus(
    queue: StoredPromptQueue, scope: RemoteScope, prompt: DevicePrompt, check: () => RemoteCallResult | null,
  ): Promise<RemoteCallResult> {
    const { operationId } = prompt;
    const reply = await this.call("status", this.promptRequest(scope, prompt));
    const stale = check();
    if (stale) return stale;
    if (!reply?.ok) return reply ?? refuse("uncertain");
    const status = statusSchema("AGENT_PROMPT").safeParse(reply.result);
    if (!status.success || (status.data.state === "unconfirmed" && status.data.operationId !== operationId))
      return this.malformed("AGENT_PROMPT") ?? refuse("invalid-response");
    const { state } = status.data;
    if (state === "unconfirmed") return reply;
    await queue.noteReceipt(scope, operationId);
    if (state === "queued") await queue.noteWaiting(scope, operationId);
    else if (state === "failed" || state === "dropped") await queue.retainFailedDraft(scope, operationId);
    else if (state === "succeeded" || state === "running") await queue.settle(scope, operationId);
    return check() ?? reply;
  }

  /** What became of the prompts the host queued: their events are only sent live. */
  async followQueuedPrompts(queue: StoredPromptQueue, scope: RemoteScope, current: () => RemoteScope | undefined): Promise<RemoteCallResult> {
    const { check } = this.queuedPrompts(scope, current);
    for (const prompt of await queue.list(scope)) {
      if (prompt.state !== "waiting") continue;
      const refused = check();
      if (refused) return refused;
      const reply = await this.promptStatus(queue, scope, prompt, check);
      if (!reply.ok) return reply;
      // It has lost its receipt, and with it the prompt.
      if ((reply.result as { state: string }).state === "unconfirmed") await queue.retainFailedDraft(scope, prompt.operationId);
    }
    return { ok: true };
  }

  /**
   * Main process only. The current scope comes from the active attachment.
   * An uncertain prompt blocks later drafts until a terminal receipt. A retry
   * names that exact prompt and performs a fresh status check before sending.
   * `there`: the files its computer has. One with another file is `files-first`.
   */
  async deliverQueuedPrompt(
    queue: StoredPromptQueue, scope: RemoteScope, current: () => RemoteScope | undefined, retryId?: string, there?: ReadonlySet<string>,
  ): Promise<RemoteCallResult> {
    const { operation, destination, check } = this.queuedPrompts(scope, current);
    const chat = promptQueueKey(scope);
    if (this.delivering.has(chat)) return refuse("superseded");
    this.delivering.add(chat);
    try {
      const blocked = check();
      if (blocked) return blocked;
      const head = (await queue.list(scope)).find(item => item.state !== "waiting");
      const changed = check();
      if (changed) return changed;
      if (!head || (retryId !== undefined && (head.state !== "uncertain" || retryId !== head.operationId)))
        return refuse("unknown-operation");
      if (head.held) return refuse(head.held === "pairing-changed" ? "identity-changed" : "binding-changed");
      const { operationId, text, files = [] } = head;
      // Changed since its files were brought there.
      if (there && head.state === "unsent" && files.some(file => !there.has(file.attachmentId))) return refuse("files-first");
      const { request, params } = this.promptRequest(scope, head);
      if (!uuid.safeParse(operationId).success || !paramsAdmitted(operation, params)) return refuse("invalid-params");
      if (head.state === "uncertain") {
        const reply = await this.promptStatus(queue, scope, head, check);
        if (!reply.ok || (reply.result as { state: string }).state !== "unconfirmed") return reply;
        if (!await queue.canRetry(scope, operationId)) return refuse("not-unconfirmed");
        const revoked = check();
        if (revoked || retryId === undefined) return revoked ?? reply;
      }
      const { bindingGeneration, chatId } = scope;
      const confirmed = await this.read("workspace.get", destination, { promptTarget: { bindingGeneration, chatId } });
      const changedTarget = check();
      if (changedTarget || !confirmed.ok) return changedTarget ?? confirmed;
      if (head.state === "unsent" && !await queue.claimUnsent(scope, operationId, text, () => !check(), files)) return refuse("superseded");
      const before = check();
      if (before) return before;
      // Keep the original payload digest for receipts created before generation checks.
      const reply = await this.call("operate", { request, params, expectedBindingGeneration: bindingGeneration });
      const stale = check();
      if (stale) return stale;
      if (!reply) return refuse("uncertain");
      if (reply.ok && !OPERATION_RESULTS.AGENT_PROMPT.safeParse(reply.result).success)
        return this.malformed("AGENT_PROMPT") ?? refuse("invalid-response");
      if (reply.reason === "outcome-unknown") await queue.noteReceipt(scope, operationId);
      if (reply.started === false) {
        await queue.restoreUnsent(scope, operationId);
        return check() ?? reply;
      }
      if (reply.ok || (reply.reason === "failed" && reply.error)) {
        await queue.noteReceipt(scope, operationId);
        if (reply.ok && (reply.result as { state?: string }).state === "queued") await queue.noteWaiting(scope, operationId);
        else if (reply.ok) await queue.settle(scope, operationId);
        else await queue.retainFailedDraft(scope, operationId);
      }
      return check() ?? reply;
    } finally {
      this.delivering.delete(chat);
    }
  }

  /**
   * Sends an operation under a new operation id. A sealed notice is kept
   * before it leaves; when no conclusive result arrives (none at all, the
   * host's `outcome-unknown`, or a refusal that does not rule out a run), the
   * send stays visible as uncertain. Only its status is asked for afterwards
   * (see {@link statusOf}); it is never sent again implicitly.
   */
  async operate(operation: string, destination: RemoteDestination, params: unknown = {}, ask?: GithubDialog): Promise<RemoteCallResult & { operationId?: string }> {
    const refused = this.refusal() ?? this.authorizeLocally(operation, destination);
    if (refused) return refused;
    if (!isOperationName(operation)) return refuse("not-available");
    let frozen = frozenJson(params);
    const transfer = operation === "git.fetch" || operation === "git.push";
    if (frozen && typeof frozen === "object" && ((transfer && "intent" in frozen) || (operation === "workspace.create" && "github" in frozen))) return refuse("invalid-params");
    if (transfer && this.access?.machine && operation === "git.fetch") {
      const asked = unsignedFetch.safeParse(frozen).data;
      if (!asked) return refuse("invalid-params");
      const access = await this.read("workspace.access", destination);
      if (!access.ok) return access;
      const { github } = RemoteWorkspaceAccessSchema.parse(access.result);
      if (!github) return refuse("github-not-set");
      if (asked.project && asked.project !== github) return refuse("fetch-refused");
      frozen = Object.freeze({ ...asked, project: github });
    } else if (frozen === null || !paramsAdmitted(operation, frozen)) return refuse("invalid-params");
    const unsigned = { operationId: randomUUID(), principal: { ...this.principal }, destination: { ...destination }, operation };
    const request: Readonly<RemoteOperationRequest> = deepFreeze({ ...unsigned, payloadDigest: sha256(canonicalRemoteOperationInput(unsigned, frozen)) });
    const sentAt = this.controller.clock();
    try {
      await this.controller.noteSend({
        hostId: this.host.hostId, alias: this.host.pairingAlias, controllerId: this.principal.controllerId,
        operationId: request.operationId, operation, sentAt, lastStatus: "sent",
      });
    } catch {
      return refuse("notice-unavailable");
    }
    // Checked again after the notice was kept, against the frozen request: the connection or its grant may have changed meanwhile.
    const again = this.refusal() ?? this.authorizeLocally(operation, request.destination);
    if (again) {
      this.controller.settleSend(request.operationId);
      return again;
    }
    this.controller.uncertain.set(request.operationId, {
      hostId: this.host.hostId, alias: this.host.pairingAlias, controllerId: this.principal.controllerId,
      operationId: request.operationId, operation, sentAt, status: "sent", request, params: frozen, issued: 0, applied: 0,
    });
    return this.deliver(request, operation, frozen, ask);
  }

  private signIntent(asked: Pick<RemoteGithubIntent, "operationId" | "project" | "use" | "pullRequest">) {
    const signer = this.options.signer!, { hostId, profileId } = this.principal;
    const payload = canonicalRemoteJson({ format: 1, hostId, profileId, at: this.controller.clock(), ...asked } satisfies RemoteGithubIntent);
    return { payload, deviceKey: signer.publicKey, signature: signer.sign(remoteGithubSigned("intent", payload)) };
  }

  /** This person's word for one fetch, so that a new workspace on an organization's computer begins from what GitHub has now. Only where
   * they said yes to GitHub there before: nothing asks for it. Their own computer has a word of theirs already. */
  private async wordToFetch({ operationId, destination }: Readonly<RemoteOperationRequest>) {
    if (destination.kind !== "repository" || this.access?.machine?.kind !== "organization" || !this.access.account || !this.options.signer) return null;
    const { hostId, profileId } = this.principal, { repositoryId } = destination, reply = await this.read("hostGithub.projects", { kind: "host", hostId });
    const project = reply.ok && HOST_GITHUB_READS["hostGithub.projects"].result.parse(reply.result).repositories.find(row => row.repositoryId === repositoryId)?.project;
    return project && this.controller.github.agreed({ hostId, profileId, pairingAlias: this.host.pairingAlias, repositoryId, project })
      ? { project, intent: this.signIntent({ operationId, project, use: "fetch" }) } : null;
  }

  /** Null once this person agreed to this repository's GitHub project on that host, and nothing changed since. */
  private async agreedProject(destination: RemoteDestination, project: string, refusal: string, operation: RemoteOperationName, ask?: GithubDialog): Promise<RemoteCallResult & { ok: false } | null> {
    const { hostId, profileId } = this.principal;
    const repositoryId = destination.kind === "workspace" && this.controller.repositoryOf(hostId, destination.workspaceId);
    const denied = (reason: string) => ({ ok: false as const, reason });
    if (!repositoryId || destination.kind !== "workspace") return denied("unknown-workspace");
    const access = await this.read("workspace.access", destination);
    if (!access.ok) return denied(access.reason ?? "not-available");
    const { github } = RemoteWorkspaceAccessSchema.parse(access.result);
    const agreement = { hostId, profileId, pairingAlias: this.host.pairingAlias, repositoryId };
    if (github !== project) return denied(github ? refusal : "github-not-set");
    const confirm: GithubConfirmation | undefined = ask && (async ({ project }) => {
      if (this.refusal()) return false;
      const name = this.controller.repositoryLabels(hostId)[repositoryId] ?? repositoryId;
      return await ask(this.host.label, name, project, this.keepsGithub) && !this.refusal();
    });
    if (!await this.controller.github.allows({ ...agreement, project: github }, confirm)) {
      const ended = this.refusal();
      if (ended) return denied(ended.reason ?? "not-connected");
      return { ...denied(githubDeclined.code), error: githubDeclined };
    }
    const latest = await this.read("workspace.access", destination);
    if (!latest.ok || RemoteWorkspaceAccessSchema.parse(latest.result).github !== github || !this.access?.account ||
        !this.access.machine || this.controller.repositoryOf(hostId, destination.workspaceId) !== repositoryId ||
        this.refusal() || this.authorizeLocally(operation, destination)) return denied("access-changed");
    return null;
  }

  /** The repositories that programs on this person's own computer may use on GitHub, in its own words. Null: it keeps no such
   * permission. Undefined: it hasn't said yet whose it is. */
  async githubThere(): Promise<HostGithubRepository[] | null | undefined> {
    if (!this.access) return undefined;
    if (this.access.machine?.kind !== "personal" || !this.access.account || !this.options.signer) return null;
    const { hostId } = this.host, reply = await this.read("hostGithub.show", { kind: "host", hostId });
    this.keepsGithub = reply.ok;
    return reply.ok ? HOST_GITHUB_READS["hostGithub.show"].result.parse(reply.result).repositories : null;
  }

  /** Zeros on this person's own computer. Null: it isn't theirs, or can't say. */
  async updateThere(): Promise<HostUpdate | null> {
    if (this.access?.machine?.kind !== "personal") return null;
    const reply = await this.read("hostUpdate.show", { kind: "host", hostId: this.host.hostId });
    return reply.ok ? HOST_UPDATE_READS["hostUpdate.show"].result.parse(reply.result) : null;
  }

  /** Asks for its newest version without a press. It says its version either way, and asking twice is once. */
  async followApp(): Promise<void> {
    const reply = await this.operate("hostUpdate.start", { kind: "host", hostId: this.host.hostId }, { byItself: true });
    if (!reply.ok && reply.operationId) try { this.controller.dismissUncertain(reply.operationId); } catch { /* It stays in the list of what may have run. */ }
  }

  /** Lets programs there use this repository as this person, from now on for REMOTE_GITHUB_STANDING_MS. Null ends all of them there. */
  async letGithub(project: string | null): Promise<boolean> {
    const { signer } = this.options, { hostId, profileId } = this.principal;
    if (this.access?.machine?.kind !== "personal" || !signer) return false;
    const payload = project && canonicalRemoteJson({ format: 1, hostId, profileId, project, at: this.controller.clock() } satisfies RemoteGithubStanding);
    const reply = await (payload
      ? this.operate("hostGithub.allow", { kind: "host", hostId }, { standing: { payload, deviceKey: signer.publicKey, signature: signer.sign(remoteGithubSigned("standing", payload)) } })
      : this.operate("hostGithub.end", { kind: "host", hostId }));
    // Whether it came through shows at the next look, and saying it twice changes nothing.
    if (!reply.ok && reply.operationId) try { this.controller.dismissUncertain(reply.operationId); } catch { /* It stays in the list of what may have run. */ }
    return reply.ok;
  }

  /** The person's saved yes for exactly this repository there. Without one `ask` is asked, once: the app does so by itself. `shown`: they
   * saw its name just now. On this computer they chose its projects in this same app. */
  async agreedGithub({ repositoryId, project }: Pick<HostGithubRepository, "repositoryId" | "project">, given?: GithubDialog | "shown"): Promise<boolean> {
    const { hostId, profileId } = this.principal, { pairingAlias, label, carrier } = this.host, ask = given ?? (carrier === "local" ? "shown" : undefined);
    const name = this.controller.repositoryLabels(hostId)[repositoryId] ?? repositoryId;
    return await this.controller.github.allows({ hostId, profileId, pairingAlias, repositoryId, project },
      ask && (async () => ask === "shown" || (!this.refusal() && await ask(label, name, project, true) && !this.refusal())), true);
  }

  /** What Allow on a pull request carries: this device's word for exactly what its person read. */
  private async consentTo({ project, pullRequest }: RemotePublishRequest, destination: RemoteDestination, ask?: GithubDialog): Promise<RemoteCallResult & { ok: false } | { consent: RemotePublishConsent }> {
    if (!this.options.signer || !this.access?.machine || !this.access.account) return { ok: false, reason: "publish-refused" };
    const refused = await this.agreedProject(destination, project, "publish-refused", "git.push", ask);
    return refused ?? { consent: {
      push: this.signIntent({ operationId: randomUUID(), project, use: "push" }),
      pullRequest: this.signIntent({ operationId: randomUUID(), project, use: "pull-request", pullRequest: createHash("sha256").update(remotePullRequestText(pullRequest)).digest("base64url") }),
    } };
  }

  private async deliver(request: Readonly<RemoteOperationRequest>, operation: RemoteOperationName, params: unknown, ask?: GithubDialog): Promise<RemoteCallResult & { operationId: string }> {
    const operationId = request.operationId;
    const uncertain = { ok: false as const, reason: "uncertain", operationId };
    const listed = this.controller.listRevision(this.host.hostId);
    let delivery = params;
    if (this.access?.machine && (operation === "git.push" || operation === "git.fetch")) {
      const { signer } = this.options;
      const project = RemoteGithubProjectSchema.safeParse((params as { project?: unknown }).project);
      if (!project.success || !signer || !this.access.account) {
        this.controller.settleSend(operationId);
        return { ok: false, reason: "invalid-params", operationId };
      }
      const refused = await this.agreedProject(request.destination, project.data, operation === "git.push" ? "publish-refused" : "fetch-refused", operation, ask);
      if (refused) {
        this.controller.settleSend(operationId);
        return { ...refused, operationId };
      }
      delivery = { ...params as object, intent: this.signIntent({ operationId, project: project.data, use: operation === "git.push" ? "push" : "fetch" }) };
    }
    if (operation === "workspace.create") {
      const github = await this.wordToFetch(request), again = this.refusal() ?? this.authorizeLocally(operation, request.destination);
      if (again) {
        this.controller.settleSend(operationId);
        return { ...again, operationId };
      }
      if (github) delivery = { ...params as object, github };
    }
    if (operation === "workspace.archive") this.controller.noteArchived(request.destination);
    // A computer first asks GitHub what a new workspace begins from, for up to 30 s, and for up to 80 s when somebody picked it.
    const timeout = LONG_OPERATIONS.has(operation) || (operation === "workspace.create" && "continues" in (params as object)) ? GIT_TRANSFER_TIMEOUT_MS
      : request.destination.kind === "repository" ? this.options.timeoutMs * 3 : undefined;
    const result = await this.call("operate", { request, params: delivery }, timeout);
    if (!result) return uncertain;
    if (result.ok) {
      const parsed = OPERATION_RESULTS[operation].safeParse(result.result);
      // A success without its result, or about another id, is no conclusion: the send stays uncertain.
      if (!parsed.success || !answersRequest(operation, request.destination, params, parsed.data, operationId)) return this.malformed(operation) ?? uncertain;
      this.controller.settleSend(operationId);
      if (this.options.alive()) this.learnPrepared(request, parsed.data);
      if (operation === "workspace.restore" && this.options.alive()) this.controller.noteRestored(request.destination);
      if (MAKES_WORKSPACE.has(operation) && this.options.alive())
        await this.learnCreated(request, parsed.data, result.replayed || this.controller.listRevision(this.host.hostId) !== listed);
      return { ok: true, result: parsed.data, ...(result.replayed ? { replayed: true as const } : {}), operationId };
    }
    const send = this.controller.uncertain.get(operationId);
    if (result.reason === "outcome-unknown") {
      // The host holds a receipt and says it may have run: kept until the owner resolves or dismisses it.
      if (send) send.status = "outcome-unknown";
      return { ...result, operationId };
    }
    // A failure the host recorded for this operation (it carries the recorded error), or a refusal given before any receipt was claimed.
    const definitive = result.started === false || (result.reason === "failed" && result.error !== undefined) || NOT_STARTED.has(result.reason ?? "");
    if (definitive) this.controller.settleSend(operationId);
    else if (send) send.status = "may-have-run";
    return { ...result, operationId };
  }

  private async learnCreated(request: Readonly<RemoteOperationRequest>, result: unknown, refresh: boolean): Promise<void> {
    if (request.destination.kind !== "repository") return;
    // Handed over work names one only once it has begun.
    const { workspaceId } = result as Partial<z.infer<(typeof OPERATION_RESULTS)["workspace.create"]>>;
    if (workspaceId === undefined || this.controller.repositoryOf(this.host.hostId, workspaceId) !== undefined) return;
    // A receipt proves creation, but the workspace may since have been retired.
    if (!refresh) {
      this.controller.learnWorkspaces(this.host.hostId, [{ workspaceId, repository: { repositoryId: request.destination.repositoryId } }], false);
      return;
    }
    for (;;) {
      const pending = this.options.pendingRevalidation?.();
      if (!pending) break;
      await pending;
    }
    await this.read("workspace.list");
  }

  /**
   * Asks the host what it recorded for an uncertain send. Read-only: never
   * claims or starts it. The original parameters go out only under the
   * pairing and principal they were sent with, while the current grant still
   * allows the original destination and operation.
   */
  async statusOf(operationId: string): Promise<RemoteCallResult> {
    const send = this.controller.uncertain.get(operationId);
    if (!send || send.hostId !== this.host.hostId) return refuse("unknown-operation");
    // The status lookup needs the original parameters, which a restart never kept.
    if (!send.request) return refuse("params-not-kept");
    const refused = this.refusal() ?? this.sameIdentity(send) ?? this.authorizeLocally(send.request.operation, send.request.destination);
    if (refused) return refused;
    const operation = send.request.operation;
    if (!isOperationName(operation)) return refuse("not-available");
    const previous = send.lookup;
    let finished!: () => void;
    const mine = new Promise<void>(resolve => (finished = resolve));
    send.lookup = mine;
    try {
      if (previous) await previous;
      return await this.lookUp(send, send.request, operation);
    } finally {
      finished();
      if (send.lookup === mine) delete send.lookup;
    }
  }

  private async lookUp(send: UncertainSend, request: Readonly<RemoteOperationRequest>, operation: RemoteOperationName): Promise<RemoteCallResult> {
    const { operationId } = send;
    // Checked again: an earlier lookup may have settled it, or the session ended, while this one waited.
    if (this.controller.uncertain.get(operationId) !== send) return refuse("superseded");
    const refused = this.refusal() ?? this.sameIdentity(send) ?? this.authorizeLocally(operation, request.destination);
    if (refused) return refused;
    const lookup = ++send.issued;
    const result = await this.call("status", { request, params: send.params });
    if (!result) return refuse("uncertain");
    if (!result.ok) return result;
    const parsed = statusSchema(operation).safeParse(result.result);
    if (!parsed.success || (parsed.data.state === "unconfirmed" && parsed.data.operationId !== operationId) ||
      (parsed.data.state === "succeeded" && !answersRequest(operation, request.destination, send.params, parsed.data.result, operationId)))
      return this.malformed(operation) ?? refuse("invalid-response");
    const status = parsed.data;
    // A retry since this lookup was asked makes its answer stale; a held receipt never reads as unconfirmed again.
    if (this.controller.uncertain.get(operationId) !== send || lookup < send.applied) return refuse("superseded");
    send.applied = lookup;
    if (status.state === "succeeded" || status.state === "failed" || status.state === "queued" || status.state === "running" || status.state === "dropped") {
      this.controller.settleSend(operationId);
      if (status.state === "succeeded" && this.options.alive()) this.learnPrepared(request, status.result);
      if (status.state === "succeeded" && MAKES_WORKSPACE.has(operation) && this.options.alive())
        await this.learnCreated(request, status.result, true);
    } else if (status.state === "unconfirmed" && RECEIPT_HELD.has(send.status)) {
      // The host reported a receipt before: that stands, and is what the caller hears.
      return { ok: true, result: { state: send.status } };
    } else {
      send.status = status.state;
    }
    return { ok: true, result: status };
  }

  /**
   * Sends an uncertain operation again, with its original id and exactly its
   * original payload, which the host claims at most once. Allowed only after
   * the host reported it `unconfirmed` (no receipt): a send that is
   * `accepted`, `unknown`, `outcome-unknown` or may have run is never resent.
   */
  async retry(operationId: string, ask?: GithubDialog): Promise<RemoteCallResult> {
    const send = this.controller.uncertain.get(operationId);
    if (!send || send.hostId !== this.host.hostId) return refuse("unknown-operation");
    if (send.status !== "unconfirmed" || !send.request) return refuse("not-unconfirmed");
    const operation = send.request.operation;
    if (!isOperationName(operation)) return refuse("not-available");
    const refused = this.refusal() ?? this.sameIdentity(send) ?? this.authorizeLocally(operation, send.request.destination);
    if (refused) return refused;
    send.status = "sent";
    // Any lookup still in flight was asked before this send: its answer no longer applies.
    send.applied = ++send.issued;
    return this.deliver(send.request, operation, send.params, ask);
  }

  /**
   * Reads from the host. `workspace.list` and `agents.list` take no
   * destination: one lists what the grant shows, the other the agents the
   * host can run, for Run agent in any granted repository. Every other read
   * names a workspace it may read.
   */
  async read(operation: string, destination?: RemoteDestination, params: Record<string, unknown> = {},
    mode?: "confirm-transcript"): Promise<RemoteCallResult> {
    const blocked = this.refusal();
    if (blocked) return blocked;
    const target = destination === undefined ? undefined : frozenJson(destination);
    if (target === null) return refuse("invalid-request");
    const asked = frozenJson(params);
    if (operation === REMOTE_OPERATION_CATALOG_READ) return this.readCatalog(target, asked);
    let refused: RemoteCallResult | null;
    if (operation === "workspace.list" || operation === "agents.list") {
      refused = target !== undefined ? refuse("invalid-request")
        : this.grant.expiresAt !== undefined && this.grant.expiresAt <= this.controller.clock() ? refuse("expired")
        : operation === "agents.list" && !Object.values(this.grant.repositories).some(allowed => allowed.includes("run-agent"))
          ? refuse("capability-not-granted") : null;
    } else {
      const required = operation === "PTY_LIST" || operation === "workspace.runLog" ? "terminal"
        : AGENT_SESSION_OPERATIONS.has(operation) || operation === "mcp.resolveComposed" || operation === "mcp.gateway.status" ? "run-agent" : "read";
      refused = this.authorizeLocally(operation, target, required);
    }
    if (refused) return refused;
    if (!isReadName(operation)) return refuse("not-available");
    if (asked === null || !paramsAdmitted(operation, asked)) return refuse("invalid-params");
    const bound = operation === "messages.window" && mode === "confirm-transcript" && this.transcriptBindingAccepted;
    const repository = bound && target?.kind === "workspace" ? this.controller.repositoryOf(target.hostId, target.workspaceId) : undefined;
    const request = { principal: this.principal, operation, ...(target ? { destination: target } : {}), params: asked };
    const askedAt = operation === "workspace.list" ? this.controller.nextWorkspaceRequest() : undefined;
    const result = await this.call("read", { request, ...(bound && { includeTranscriptBinding: true }) });
    if (!result) return refuse("no-answer");
    if (!result.ok) return result;
    if (bound) {
      const page = BoundWindowSchema.safeParse(result.result);
      if (!page.success || target?.kind !== "workspace" || page.data.chatId !== asked.chatId ||
          page.data.binding.workspaceId !== target.workspaceId || page.data.binding.repositoryId !== repository)
        return this.malformed(operation) ?? refuse("invalid-response");
      const { binding, ...window } = page.data;
      // The workspace UUID and chat can survive a remap while this page is in transit.
      const checked = await this.read("workspace.get", target, {
        promptTarget: { chatId: window.chatId, bindingGeneration: binding.generation },
      });
      if (!checked.ok) return checked;
      if ((checked.result as z.infer<typeof WorkspaceRowSchema>).repository.repositoryId !== repository)
        return refuse("binding-changed");
      return { ok: true, result: window };
    }
    const prompt = operation === "workspace.get" ? (asked as z.infer<(typeof HOST_READ_PARAMS)["workspace.get"]>).promptTarget : undefined;
    const discover = prompt && prompt.bindingGeneration === undefined;
    const schema = discover ? PromptWorkspaceSchema : (this.announcedAgentSessions ? AGENT_SESSION_READ_RESULTS : READ_RESULTS)[operation];
    const parsed = schema.safeParse(result.result);
    if (!parsed.success || (discover && (parsed.data as z.infer<typeof PromptWorkspaceSchema>).promptTarget.chatId !== prompt.chatId) ||
        !answersRequest(operation, target, asked, parsed.data)) return this.malformed(operation) ?? refuse("invalid-response");
    if (operation === "chats.titleSeeds" || operation === "chats.summariesForFolder") {
      const page = parsed.data as RemoteHistoryResult;
      const rows = "seeds" in page ? page.seeds : page.summaries;
      const confirmed = await this.read("workspace.get", target, {
        historyTarget: { bindingGeneration: page.bindingGeneration, chatIds: rows.map(row => row.chatId) },
      });
      if (!confirmed.ok) return confirmed;
    }
    if (this.options.alive()) {
      if (operation === "workspace.list") {
        const { workspaces, archived } = parsed.data as RemoteWorkspaceList;
        if (!this.controller.learnWorkspaces(this.host.hostId, workspaces, true, askedAt)) return refuse("binding-changed");
        if (archived) this.controller.learnArchived(this.host.hostId, archived);
      } else if (operation === "workspace.get") {
        if (!this.controller.confirmWorkspace(this.host.hostId, parsed.data as z.infer<typeof WorkspaceRowSchema>))
          return refuse("binding-changed");
      }
    }
    return { ok: true, result: parsed.data };
  }

  /** `not-available` from a host that never offered the list, which has only what every host had before it. */
  private async readCatalog(target: RemoteDestination | undefined, params: unknown): Promise<RemoteCallResult> {
    if (target || !z.strictObject({}).safeParse(params).success) return refuse("invalid-request");
    if (!this.operationCatalogAccepted) return refuse("not-available");
    const result = await this.call("read", { request: { principal: this.principal, operation: REMOTE_OPERATION_CATALOG_READ, params: {} } });
    // A host that offered the list and is only paused must not pass for one without it.
    if (!result || result.reason === "not-available") return refuse("no-answer");
    if (!result.ok) return result;
    const catalog = OperationCatalogSchema.safeParse(result.result);
    return catalog.success ? { ok: true, result: catalog.data } : this.malformed(REMOTE_OPERATION_CATALOG_READ) ?? refuse("invalid-response");
  }

  /** For pages that run there, from the first one on. */
  private line: PageLine | null = null;
  private opening: Promise<PageLine> | null = null;

  /** The line for pages that run there. It fails with a {@link PageRefused}, and the next one who asks starts anew. */
  pages(): Promise<PageLine> {
    return this.opening ??= this.openLine().catch(error => { this.opening = null; throw error; });
  }

  private async openLine(): Promise<PageLine> {
    const gone = (reply: RemoteCallResult | null) => new PageRefused(reply?.reason === "not-available" ? "unavailable" : "offline");
    if (this.refusal()) throw gone(null);
    // A computer that doesn't know it would end the connection at a page's frame, so it is asked first.
    const catalog = await this.readCatalog(undefined, {});
    if (!catalog.ok) throw gone(catalog);
    if (!(catalog.result as OperationCatalog).operations.some(({ operation, state }) => operation === "previews.open" && state === "available")) throw new PageRefused("unavailable");
    const { link } = this;
    const line = this.line = new PageLine({
      relayed: this.host.carrier === "relay",
      // Nothing goes out while the account is being checked again.
      room: () => !this.refusal() && link.onTheWay < PAGE_BACKLOG,
      send: parts => link.send({ type: "preview", parts } satisfies PreviewAppFrame),
    });
    const { params, result } = PREVIEW_READS["previews.open"];
    const reply = await this.call("read", { request: { principal: this.principal, operation: "previews.open", destination: { kind: "host", hostId: this.host.hostId }, params: params.parse({ version: 1 }) } });
    if (reply?.ok && result.safeParse(reply.result).success && !line.closed) return line;
    line.close();
    this.line = null;
    if (reply?.ok) this.malformed("previews.open");
    throw gone(reply);
  }

  /**
   * Answers a permission or question prompt. Only a prompt this session was
   * shown, exactly as shown (workspace, turn, kind, resolver epoch) and before
   * its deadline, on this host, while the grant still lets this controller
   * run agents and read in that workspace's repository.
   */
  async answer(answer: unknown, response: unknown, ask?: GithubDialog): Promise<RemoteCallResult> {
    const refused = this.refusal();
    if (refused) return refused;
    const target = RemoteAnswerSchema.safeParse(answer);
    const reply = RemoteAnswerResponseSchema.safeParse(response);
    if (!target.success || !reply.success) return refuse("invalid-request");
    const { destination, requestId } = target.data;
    if (destination.hostId !== this.principal.hostId) return refuse("wrong-host");
    const shown = this.prompts.get(requestId);
    if (!shown || shown.workspaceId !== destination.workspaceId || shown.turnId !== target.data.turnId ||
      shown.kind !== target.data.kind || shown.resolverEpoch !== target.data.resolverEpoch)
      return refuse("wrong-request");
    if (("decision" in reply.data || "optionId" in reply.data) !== (shown.kind === "permission")) return refuse("wrong-kind");
    const { data } = reply;
    if ("optionId" in data && !(shown.kind === "permission" && shown.options?.some(option => option.optionId === data.optionId))) return refuse("invalid-request");
    if ("answers" in reply.data && !(shown.kind === "question" && shown.questions && answersRemoteQuestions(shown.questions, reply.data.answers))) return refuse("invalid-request");
    if (shown.expiresAt <= this.controller.clock()) {
      this.retirePrompt(requestId);
      return refuse("expired");
    }
    const grant = this.authorizeLocally("AGENT_PROMPT", { kind: "workspace", hostId: destination.hostId, workspaceId: destination.workspaceId });
    if (grant) return grant;
    let sent: typeof reply.data & { publish?: RemotePublishConsent } = reply.data;
    // Older hosts count text as another choice on single-select questions.
    if (!this.questionNotesAccepted && "answers" in data && shown.kind === "question" && shown.questions) {
      const questions = shown.questions;
      sent = { answers: data.answers.map((answer, index) => {
        const question = questions[index]!;
        return !question.several && answer.choices.length && answer.text
          ? { choices: [], text: remoteAnswerText(question, answer) } : answer;
      }) };
    }
    if (shown.kind === "permission" && shown.publish && "decision" in reply.data && reply.data.decision === "allow") {
      const agreed = await this.consentTo(shown.publish, { kind: "workspace", hostId: destination.hostId, workspaceId: destination.workspaceId }, ask);
      if (!("consent" in agreed)) return agreed;
      if (!this.stillPending(shown)) return refuse("wrong-request");
      sent = { ...reply.data, publish: agreed.consent };
    }
    const result = await this.call("answer", { request: { principal: this.principal, answer: target.data, response: sent } });
    if (!result) return refuse("uncertain");
    if (!result.ok) return result;
    const parsed = AnsweredSchema.safeParse(result.result);
    if (!parsed.success) return this.malformed("answer") ?? refuse("invalid-response");
    this.retirePrompt(requestId);
    return { ok: true, result: parsed.data };
  }

  stillPending(prompt: RemoteHostPrompt): boolean {
    return !this.closed && isDeepStrictEqual(this.prompts.get(prompt.requestId), prompt);
  }

  /** The host's authoritative list of this controller's unanswered prompts. */
  async pending(): Promise<RemoteCallResult> {
    const blocked = this.refusal();
    if (blocked) return blocked;
    if (this.grant.expiresAt !== undefined && this.grant.expiresAt <= this.controller.clock()) return refuse("expired");
    // Live events are delivered in order, so every prompt learned up to here came before the host read its list.
    const askedAt = this.last?.sequence ?? -1;
    const retired = new Set<string>();
    this.refreshes.add(retired);
    let result: RemoteCallResult | null;
    try {
      result = await this.call("pending", {});
    } finally {
      this.refreshes.delete(retired);
    }
    if (!result) return refuse("no-answer");
    if (!result.ok) return result;
    const parsed = PendingResultSchema.safeParse(result.result);
    if (!parsed.success) return this.malformed("pending") ?? refuse("invalid-response");
    // The host may have read its list before a turn finished or a prompt was answered here: those stay retired.
    const requests = parsed.data.requests.filter(request => !retired.has(request.requestId));
    if (this.options.alive()) this.reconcilePrompts(requests, askedAt);
    return { ok: true, result: { ...parsed.data, requests } };
  }
}
