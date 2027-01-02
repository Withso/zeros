import { isDeepStrictEqual } from "node:util";
import type { ConsentDecision, DeviceQuestion } from "../../src/engine/host/admin-channel";
import { saysSomething, type AttachmentPiece, type AttachmentRead, type DeviceFileAction, type MessageFile } from "../../shared/remote-attachment-contract";
import { readPiece, readTerminal, sendPiece } from "./checkout-transfer";
import type { PromptFileWriter, StoredPromptFiles } from "./prompt-files";
import { PromptUploads, type FilePlace, type FileStanding } from "./prompt-uploads";
import type { GithubDialog } from "./github-dialog";
import type { ComputersFollow, ComputersFollowDeps } from "./computers-follow";
import type { GithubStandings, GithubStandingsDeps } from "./github-standings";
import { REMOTE_AUTHORITY_REFUSALS, type RemoteAccessFrame, type RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import type { DeviceRegistrations } from "./device-registration";
import type { OwnComputerAdding } from "./adding-client";
import { WorkspaceScopeSchema, workspaceScopeKey } from "@zeros/protocol/workspace-client";
import { openHostReader } from "./workspace-reader";
import { SavedWorkspaceLists } from "./saved-workspaces";
import { SavedHistory } from "./saved-history";
import { DevicePrompts, type DeviceDraftAction, type DevicePromptAction, type DevicePromptChat, type DevicePromptsView } from "./device-prompts";
import { LOCAL_LABEL, selectedSsh } from "./paired-hosts";
import type { RemoteChatFocus, RemoteSessionCapability } from "@zeros/protocol/remote-agents";
import type { RemoteDestination } from "@zeros/protocol/remote-host";
import { logHungUp, type HungUp } from "./connection-log";
import { remoteHostRefused, remoteHostStateBlocksExecution, type RemoteHostConnectionState, type RemoteHostStateReading } from "./connection-state";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { deviceKeyFingerprint } from "../../src/engine/host/device-key-fingerprint";
import { offeredComputerName } from "../../src/engine/host/computer-name";
import type {
  PairCodeView, PairOutcome, RelayConfirmation, RelayPairInput, RemoteCallResult, RemoteHostController, RemoteHostEventView, RemoteHostPrompt, RemoteHostSession,
  RemoteHostSnapshot, RemoteScope, RemoteWorkspaceList, UncertainStatus,
} from "./controller";
import type { Ending } from "./reconnect-list";
import { OperationCatalogSchema, REMOTE_OPERATION_CATALOG_READ } from "@zeros/protocol/remote-operation-catalog";
import type { HandoverHosts } from "./agent-handover-control";
import type { ComputerHandoutCard, HandoutCard, HandoutElsewhere, HandoutGoOn } from "../../shared/agent-handout";
import type { CloudQuestions, CloudSeat } from "./cloud-questions";
import type { HandoutCarrier, HandoutCarrierDeps } from "./handout-carrier";
import type { RemoteNoticeReader, RemoteNotices } from "./notices";
import { PageRefused, type PageLine } from "./page-line";
import type { PageTabs } from "./page-tabs";
import type { PageView, RemotePages } from "./remote-pages";
import type { PairedHost } from "./paired-hosts";
import { computerName, pairingName } from "../local-commands/device-identity";
import { WorkspaceStorageError, type SavedNames, type SavedPage, type SavedWorkspace, type StoredPromptQueue } from "./workspace-storage";
import type { SshHostPin } from "./ssh-carrier";
import { sshKeyFingerprint, type SshHostScanner, type SshIdentityResult, type SshScanResult } from "./ssh-enrollment";

/**
 * The Electron-main side of remote workspaces: the only place a window
 * reaches a host. Main decides who may use it. A window asks to turn it on;
 * main admits the request only from the app's own window, for the account
 * main holds, when its authorizer entitles that account. The admission
 * belongs to that one window document and account session: every command and
 * every event is bound to it, and a reload, navigation, closed window,
 * account or session change, sign-out or gate-off ends it, stopping all
 * connection work in progress. Each account reaches hosts only through a
 * controller over its own pairings, so another account signed in on this
 * Mac never sees or reaches them. Nothing a host sends is kept here: content goes to the window as
 * it arrives and is read again from the host when needed.
 */

/**
 * What the window may know about a paired host: how to recognise it and
 * what it allows. No keys, no SSH user, identity file or alias, and nothing
 * about administering the host (approval and revoking stay on the host).
 */
export interface RemoteHostView {
  hostId: string;
  /** The label entered at pairing. */
  name: string;
  /** The Zeros device key the host proved, as `zeros host` prints it. */
  hostKeyFingerprint: string;
  carrier?: "relay" | "ssh" | "local";
  sshKeyFingerprint: string | null;
  /** Last contact with this computer, if known. */
  lastSeen: number | null;
  /** Names the granted repositories were last read under; a repository not read yet has none. */
  repositoryLabels: Record<string, string>;
  connected: boolean;
  /** The connection state as last read from evidence; null while connected or never tried. */
  state: RemoteHostConnectionState | null;
  cause?: string;
  recovering?: true;
  /** With `relay-allowance-used`: when a Connect dials again. */
  retryAt?: number;
  /** The grant the host last confirmed: repositories and their capabilities, and its expiry. */
  grant: { repositories: Record<string, string[]>; expiresAt?: number };
  /** This pairing of the host, opaque: replies about a pairing that was forgotten are told apart by it. */
  pairing: string;
  /** Its chats are kept on this device: the person left that on, and no organization forbids it. */
  savesHistory?: true;
  /** Its organization doesn't let its chats be kept on this device. */
  historyProhibited?: true;
  /** The organization the computer belongs to, once known. Null: nobody's but its owner's. */
  organizationId?: string | null;
  /** It could not check for too long who may use it: nothing held of it may be shown until it answers. */
  expired?: true;
  /** Zeros has not confirmed this person there either: not even the names of its workspaces may be shown. */
  unconfirmed?: true;
  /** An administrator took this person's access there. It stays so until they add the computer again. */
  noAccess?: true;
  /** This device was taken off the person's own computer. Adding it again is the only way back. */
  takenOff?: true;
  /** With `takenOff`, once Zeros' list could tell: that computer ended it itself, or it left the person's account. */
  endedBy?: "computer" | "account";
  /** The app connects it by itself at the next start. */
  reconnects?: true;
  /** Zeros has paused everybody's connections. The app connects this one again by itself, so it ends with the pause. */
  paused?: true;
}

/** What the owner is asked to compare: the code typed on the host and both Zeros device keys, as the host's review shows them. */
export interface RemotePairingCode {
  code: string;
  hostId: string;
  hostKeyFingerprint: string;
  controllerKeyFingerprint: string;
  expiresAt: number;
  instruction: string;
}

/** Where one Add a Mac pairing stands, as main tells the window that started it. */
export type RemotePairingProgress =
  | { step: "connecting" }
  /** The owner compares the code and keys, then goes on or cancels. */
  | { step: "confirm-code"; code: RemotePairingCode }
  /** Confirmed: the host owner types the code on the host and chooses what to allow. */
  | { step: "waiting"; code: RemotePairingCode }
  /** One's own computer, added through Zeros: its setup doesn't run yet, and main waits for it. */
  | { step: "run-setup" }
  /** It took the code. Whether it was that computer, only the owner can see there. */
  | { step: "confirm-connected"; expiresAt: number }
  | { step: "approved"; host: RemoteHostView }
  /** `pending` names a pairing whose verdict was lost: it can be recovered or abandoned. */
  | { step: "failed"; reason: string; state?: RemoteHostConnectionState; pending?: string };

/** What a paired host needs to start an Add a Mac pairing: the SSH endpoint, the owner's SSH identity and the SSH key they confirmed. */
export interface RemotePairRequest {
  ssh: { user: string; host: string; port: number; identityFile: string };
  sshPin: SshHostPin;
  controllerName: string;
}

type PairRequest = RemotePairRequest | { carrier: "local"; profileId: string; controllerName: string } |
  { carrier: "local"; discover: true; controllerName: string } |
  ({ carrier: "relay" } & Pick<RelayPairInput, "invitation" | "source" | "label" | "pendingAlias">) |
  { carrier: "relay"; resume: string } |
  /** One of the person's own computers in Zeros' list. */
  { carrier: "relay"; machineId: string };

/** Where a host event or snapshot stands in the host's own line: its boot and sequence. Never the cursor's controller ids. */
export interface RemoteHostOrder {
  bootId: string;
  sequence: number;
}

/**
 * The host's state at a resync, as the window receives it: bounded by the
 * host (each list may say it was cut short), ordered by the boot and
 * sequence it was taken at.
 */
export interface RemoteHostSnapshotView {
  order: RemoteHostOrder;
  workspaces: RemoteHostSnapshot["workspaces"];
  requests: RemoteHostSnapshot["requests"];
  transcripts: RemoteHostSnapshot["transcripts"];
  transcriptsTruncated: boolean;
  workspacesTruncated: boolean;
}

/**
 * A host's content reaches the window as one stream per connection: `stream`
 * names the connection main handed out, and `seq` counts what main delivered
 * on it, the sync first (0), then each event (1, 2, ...). Only a gap in `seq`
 * or a new stream with no baseline means the window missed something; a jump
 * in the host's own sequence does not, because the host replays only what
 * this controller may still see.
 */
type VisibleChat = { hostId: string; workspaceId: string; chatId: string };
const SCREEN_AWAY_MS = 2_000;

export type RemoteHostsEvent =
  | { kind: "focus"; hostId: string; stream: string; chats: RemoteChatFocus }
  | { kind: "hosts"; enabled: boolean; hosts: RemoteHostView[] }
  | { kind: "pairing"; pairingId: string; progress: RemotePairingProgress }
  /** What this device keeps for one chat, after every change of it. */
  | ({ kind: "prompts" } & DevicePromptChat & DevicePromptsView)
  /** A file that waits here for its computer, or is on its way there. */
  | ({ kind: "file"; attachmentId: string } & FilePlace & FileStanding)
  /** What the window holds of these workspaces is no longer valid. The removed ones can't be seen any more. */
  /** `listed`: named again under the access it had. Only what a list says of it may differ. */
  | { kind: "access"; hostId: string; changed: readonly string[]; removed: readonly string[]; listed?: readonly string[] }
  /** An administrator took this person's access there. The window says so once. */
  | { kind: "access-ended"; hostId: string }
  /** They were added there again, which this pairing no longer opens. Said once too. */
  | { kind: "access-back"; hostId: string }
  /** This device lost the person's own computer, and how. Said once for each pairing. */
  | { kind: "computer-ended"; hostId: string; by: "computer" | "account" }
  | { kind: "event"; hostId: string; stream: string; seq: number; order: RemoteHostOrder; event: RemoteHostEventView }
  /** A request no longer waits: answered here, on another device or on that computer. */
  | { kind: "answered"; hostId: string; stream: string; requestId: string }
  /** Everything that agents on connected computers and in Cloud now ask this person to let them hand on. */
  | { kind: "handouts"; cards: readonly HandoutCard[]; elsewhere: readonly HandoutElsewhere[]; goOn: readonly HandoutGoOn[] }
  | {
    kind: "sync"; hostId: string; stream: string; seq: 0; mode: "replayed" | "resynced";
    /** Present only for a resync: a replay continues what the window was last given on an earlier stream. */
    snapshot: RemoteHostSnapshotView | null;
    requests: readonly RemoteHostPrompt[];
  };

/**
 * A send whose result never arrived, as the window may know it: what it was
 * and where, never its parameters. `destination` is null for a notice
 * restored after a restart, which kept neither.
 */
export interface RemoteUncertainSendView {
  operationId: string;
  operation: string;
  status: UncertainStatus;
  sentAt: number;
  destination: RemoteDestination | null;
}

/** A command's sender, as main identifies it; nothing here comes from the renderer's own claims. */
export interface RemoteHostsCaller {
  /** The sender's web contents. */
  contents: number;
  /** Main's count of documents those contents loaded: a reload or navigation moves it on. */
  document: number;
  /** The top frame of the app's own window. */
  appWindow: boolean;
}

/** The signed-in account main holds, and the session it is signed in with. */
export interface RemoteHostsIdentity {
  /** The stable account id: the controller's pairings, keys, pins and notices belong to it. */
  account: string;
  /** This sign-in of the account: a new one ends the admission but keeps the account's pairings. */
  session: string;
}

/** The one window document and account session the feature is on for. */
export interface RemoteHostsOwner extends RemoteHostsIdentity {
  contents: number;
  document: number;
}

/**
 * One window request to turn the feature on or off, numbered when main
 * received it. Turning on may wait for main's entitlement read; a later
 * request from the app window (a gate-off, or another turn-on) supersedes it,
 * and so does a change of the account session main holds meanwhile.
 */
export interface RemoteHostsRequest {
  number: number;
  identity: RemoteHostsIdentity | null;
}

export interface RemoteHostsAuthorizer {
  /**
   * Whether this signed-in account may use remote workspaces, from what main
   * already holds. Asked when a window turns the feature on, never per command.
   */
  entitled(identity: RemoteHostsIdentity): boolean;
  /** Whether a read decided this account session's role; false while it is unknown (never read, or the read failed). */
  decided?(identity: RemoteHostsIdentity): boolean;
}

const sameIdentity = (a: RemoteHostsIdentity | null, b: RemoteHostsIdentity | null) =>
  !!a && !!b && a.account === b.account && a.session === b.session;
/** How the host lists this app; a person sees it in `zeros devices`. */
const LOCAL_CONTROLLER_NAME = "Zeros on this computer";
/** What the app speaks on every connection. The first eight go out alone, so a host from before `questions` still takes them. */
export const APP_SESSION_CAPABILITIES: readonly RemoteSessionCapability[] = Object.freeze([
  "authority", "agent-sessions", "transcript-binding", "repository-preparation", "grant-updates", "operation-catalog", "relay-recovery", "publish-requests",
  "questions", "agent-modes", "permission-options", "chat-rewinds", "chat-focus", "question-notes", "interruptions",
]);
const LOCAL_RETRY_MS = [250, 1_000, 5_000, 15_000, 30_000] as const;
/** Only the person can change these: a typed code, or pairing again what they chose to forget. */
const LOCAL_FINAL: ReadonlySet<string> = new Set(["code-required", "declined"]);

const identityKey = (identity: RemoteHostsIdentity) => JSON.stringify([identity.account, identity.session]);

/** Entitles nobody. */
export const denyRemoteHosts: RemoteHostsAuthorizer = { entitled: () => false };

/** `accessRevision`: absent from a host that keeps none, where the grant alone decides. */
type OpenedWorkspace = { repositoryId: string; bindingGeneration: number; accessRevision?: string };

/** A person's own scope for a workspace on a host: its repository stands for the project. */
function remoteScope(
  account: string,
  host: { hostId: string; profileId: string; controllerId: string; pairingAlias: string; grant: { grantEpoch: number } },
  workspaceId: string, chatId: string, { repositoryId, bindingGeneration, accessRevision }: OpenedWorkspace,
): RemoteScope | null {
  const { hostId, profileId, controllerId: deviceId, pairingAlias: pairingId, grant: { grantEpoch } } = host;
  const scope = WorkspaceScopeSchema.safeParse({
    placement: "remote", accountId: account, owner: "personal", ownerId: account, projectId: repositoryId, repositoryId,
    workspaceId, chatId, hostId, profileId, deviceId, grantEpoch, pairingId, bindingGeneration,
    accessRevision: accessRevision ?? `grant-${grantEpoch}`,
  });
  return scope.success ? scope.data as RemoteScope : null;
}

type WorkspaceAnswer = { repository: { repositoryId: string } };

type ChatAttachment = Pick<RemoteScope,
  "hostId" | "workspaceId" | "chatId" | "accountId" | "owner" | "ownerId" | "projectId" | "repositoryId" | "accessRevision">;

export interface RemoteHostsServiceDeps {
  /**
   * Builds the controller for one account the first time the feature is on
   * for it, over that account's own pairings, keys, pins and notices: another
   * account's are never reachable through it. Null where this build may not
   * reach hosts.
   */
  controller: (account: string) => RemoteHostController | null;
  authorizer: RemoteHostsAuthorizer;
  /** The signed-in account and session main holds; null when signed out. */
  identity: () => RemoteHostsIdentity | null;
  /** Whether main still holds a sign-in of this account, active or parked. */
  signedIn?: (account: string) => boolean;
  /** Removes what this app saved of the account's chats and workspace names on other computers. Needs no keychain. */
  forgetSaved?: (account: string) => void;
  /** What pages that run on the person's computers kept on this one, and those that are open in the window. */
  pages?: Pick<RemotePages<PageView>, "clear" | "keep"> & Pick<PageTabs, "leave" | "moved">;
  /** Main → the owner's window document only. */
  emit: (owner: RemoteHostsOwner, event: RemoteHostsEvent) => void;
  now?: () => number;
  online?: () => boolean;
  /** What this device calls itself to a computer it asks to be added to. */
  deviceName?: () => Promise<string>;
  /** Asks one of the person's own computers for an invitation, as the account signed in now. */
  ownComputers?: () => Pick<OwnComputerAdding, "invitation"> | null;
  /** The name `zeros setup` offers for this computer. A separate host on it is shown under that name until Zeros says which one its person chose. */
  setupName?: () => string | undefined;
  /**
   * Fetches a host's SSH keys for the owner to confirm. Never defaulted:
   * whoever builds the service passes it explicitly (the system scanner, or a
   * fixture's), and without one the step is refused.
   */
  scanSshHost?: SshHostScanner;
  /** Reads the public half of the owner's SSH identity. Never defaulted either: without one the step is refused. */
  readSshIdentity?: (file: string) => SshIdentityResult;
  /** Absent where there is no Zeros account to register a device with. */
  registrations?: Pick<DeviceRegistrations, "start" | "forget" | "stop" | "organizationOf"> & Partial<Pick<DeviceRegistrations, "standing" | "again" | "owners">>;
  notices?: RemoteNotices;
  /** Whether this person has a computer paired. False again once nobody is admitted. */
  hostsChanged?: (any: boolean | null) => void;
  /** Carries work between the person's computers for agents on them. */
  handouts?: Pick<HandoutCarrier, "connected" | "again" | "gone" | "frame" | "press">;
  /** Lets programs on the person's own computers use GitHub as them. */
  github?: Pick<GithubStandings, "connected" | "used" | "first" | "shown">;
  /** Has the person's own computers follow this app's version. */
  follow?: Pick<ComputersFollow, "connected">;
  /** For work that chats on this Mac handed on: a turn ended in a chat there, and the line to that computer is up. */
  handedOn?: { ended(hostId: string, workspaceId: string, chatId: string): void; back(hostId: string): void };
  /** What the person's computers ask about work of an agent in Cloud. */
  cloudQuestions?: Pick<CloudQuestions, "cards" | "elsewhere" | "goesOn" | "has" | "press" | "seated" | "listed" | "computerBack">;
  consent?: {
    devices?: ReturnType<typeof import("./local-attachment").localDevicesAt>;
    unlocked(): boolean;
    watch(host: { hostId: string; profileId: string }, signal: AbortSignal,
      ask: (question: DeviceQuestion, pending: AbortSignal) => Promise<ConsentDecision>): Promise<void>;
    present(owner: RemoteHostsOwner, event: { id: string; request: { kind: "terminal"; device: string } | { kind: "untracked" } | null }): void;
  };
}

/** Whom a computer's or Zeros' word turned away: the person, this device, or everybody, as the computer left the account. */
type Turned = "person" | "device" | "gone";
const endedBy = (ending: Ending | undefined) => ending === "computer" || ending === "account" ? { endedBy: ending } : {};

/** Relay's words where the host may have ended this device's access. */
const ACCESS_GONE: ReadonlySet<string> = new Set(["relay-pass-revoked", "relay-room-expired", "relay-ended"]);
/** How long a Connect waits, each time, for the host to hear that Zeros lists this device. */
const EXPIRY_CHECK_MS = 60_000;
const FILES_SWEEP_MS = 60_000;
/** How often the names of files are read again, as messages can leave meanwhile. */
const RELEASE_TRIES = 5;
/** Before Zeros' list is read again to tell how an access ended. */
const ENDING_ASK_MS = 30_000;
/** Between two questions to Zeros about computers whose names are about to go. */
const ZEROS_ASK_MS = 5 * 60_000;
const LISTED_WAITS_MS = [500, 1_000, 2_000, 4_000];
const RECONNECTS_AT_ONCE = 3;
/** Before each try to connect again. After these, and without an end, every ten minutes; every minute for visible or pending work or while Zeros has paused connections. */
const RECONNECT_WAITS_MS = [0, 2_000, 10_000, 30_000, 120_000, 120_000, 120_000, 120_000, 120_000] as const;
const RECONNECT_LATER_MS = 600_000, RECONNECT_PENDING_MS = 60_000;
const PENDING_LIMIT_MS = 4 * 60 * 60_000;

interface Outage {
  alias: string;
  until: number;
  queued: boolean;
  running: boolean;
  scan: number;
  failures: number;
  fullStreak: number;
  refused?: true;
  recovering: boolean;
  warning?: "device-key-changed" | "ssh-key-changed";
  cause?: string;
}
/** A connection that ended sooner didn't hold, so the next try takes the next wait. */
const HELD_MS = 60_000;

/** One Add a Mac pairing in progress: bound to the document that started it and the generation it started under. */
interface PairingRun {
  contents: number;
  document: number;
  generation: number;
  stop: AbortController;
  progress: RemotePairingProgress;
  /** Set while the owner is asked, for the code and whether that computer is connected: the window's answer resolves it. */
  answer: ((go: boolean) => void) | null;
  /** The latest step has not reached the window yet: a revalidation held it, and a matching yes delivers it. */
  unsent: boolean;
  /** The run settled; it is kept only until its outcome reaches the window. */
  ended: boolean;
}

const codeOf = (view: PairCodeView): RemotePairingCode => ({
  code: view.code,
  hostId: view.hostId,
  hostKeyFingerprint: deviceKeyFingerprint(view.hostKey),
  controllerKeyFingerprint: deviceKeyFingerprint(view.controllerKey),
  expiresAt: view.expiresAt,
  instruction: view.instruction,
});

/** The grant this device has there covers reading it. */
const mayList = ({ grant: { repositories } }: PairedHost, repositoryId: string) =>
  Object.hasOwn(repositories, repositoryId) && repositories[repositoryId]!.includes("read");
const refuse = (reason: string): RemoteCallResult => ({ ok: false, reason });

function snapshotView(snapshot: RemoteHostSnapshot): RemoteHostSnapshotView {
  return {
    order: { bootId: snapshot.cursor.bootId, sequence: snapshot.cursor.sequence },
    workspaces: snapshot.workspaces,
    requests: snapshot.requests,
    transcripts: snapshot.transcripts,
    transcriptsTruncated: snapshot.transcriptsTruncated,
    workspacesTruncated: snapshot.workspacesTruncated === true,
  };
}

/** A status lookup's receipt states: whether the host claimed, finished or failed the send, never what it returned. */
const RECEIPT_STATES = new Set(["unconfirmed", "accepted", "unknown", "outcome-unknown", "succeeded", "failed"]);

function receiptState(result: unknown): string | undefined {
  const state = typeof result === "object" && result !== null ? (result as { state?: unknown }).state : undefined;
  return typeof state === "string" && RECEIPT_STATES.has(state) ? state : undefined;
}

/**
 * Whether it happened, its id and (for a status lookup) its receipt state, so
 * a send whose notice was settled can still be told apart as succeeded or
 * failed; nothing the host returned with it.
 */
function minimalOutcome(result: RemoteCallResult & { operationId?: string }): RemoteCallResult & { operationId?: string } {
  const state = receiptState(result.result);
  return {
    ok: result.ok,
    ...(result.started === false && { started: false as const }),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.operationId === undefined ? {} : { operationId: result.operationId }),
    ...(state === undefined ? {} : { result: { state } }),
  };
}

/** An opaque name for one pairing of a host: a Forget and a new pairing of the same host give another one. */
function pairingRevision(host: { hostId: string; controllerId: string; pairingAlias: string }): string {
  return createHash("sha256").update(`zeros-remote-pairing:${host.hostId}:${host.pairingAlias}:${host.controllerId}`).digest("hex").slice(0, 32);
}

export class RemoteHostsService {
  private owner: RemoteHostsOwner | null = null;
  private controller: RemoteHostController | null = null;
  /** Moved on by every invalidation: work started under an older generation never reaches a window. */
  private generation = 0;
  /** The session each host was explicitly connected with, under the current generation. */
  private readonly sessions = new Map<string, RemoteHostSession>();
  /** The computers whose work the window shows now. */
  private visibleChats?: VisibleChat[];
  private screenLocked = false;
  private hidden = false;
  private away = false;
  private awayTimer?: ReturnType<typeof setTimeout>;
  private watched: ReadonlySet<string> = new Set();
  // Drafts remain available offline until a new connection must confirm their binding.
  private readonly draftStreams = new Map<string, string>();
  /** Account sessions being signed out: none of them is admitted again, whatever a window asks meanwhile. */
  private readonly retiring = new Set<string>();
  /** The app window's latest feature request: only it may still decide. */
  private requests = 0;
  /**
   * Set while main reads the owner's entitlement again after an authorization
   * change: no command is sent and no host event is delivered until a
   * matching yes resumes the admission. `token` is the newest revalidation;
   * only its result decides. `settled` resolves once it is decided either way.
   */
  private suspension: { token: number; settled: Promise<void>; release: () => void } | null = null;
  /** Counts suspensions: a connect that saw one start meanwhile is not handed out. */
  private suspensions = 0;
  /** Each host's Connect in progress, with the generation and suspension count it started under. */
  private readonly connecting = new Map<string, { generation: number; suspensions: number; done: Promise<void> }>();
  /** Counts each host's Disconnects: a connection begun before one is never handed out. */
  private readonly disconnects = new Map<string, number>();
  /** The host on this computer under the current admission: its attachment, and the connection main keeps to it. */
  private local: { stop: AbortController; done: Promise<void> } | null = null;
  /** Accounts whose app already took over from a key the host refused, in this launch. */
  private readonly reattached = new Set<string>();
  /** The role could not be read (offline): only a host on this computer that this account already paired is reachable. */
  private localOnly = false;
  /** Add a Mac pairings in progress under the current generation, by the id main gave each. */
  private readonly pairings = new Map<string, PairingRun>();

  /** The binding each workspace had when it was last opened: a prompt can be saved for it without a connection. */
  private readonly opened = new Map<string, OpenedWorkspace & { account: string; saved?: true }>();
  private readonly organizations = new Map<string, string | null>();
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private toldExpiries = "[]";
  /** Counts what a host said of each workspace's access, so an answer from before it isn't kept. */
  private readonly moves = new Map<string, number>();
  /**
   * The access each workspace was first shown under, then what the host's own
   * notices say. A later answer never changes it: it can arrive before the
   * notice that what came earlier is no longer valid.
   */
  private readonly shown = new Map<string, string>();
  private readonly handouts = new Map<string, ComputerHandoutCard>();
  private readonly goOns = new Map<string, HandoutGoOn & { hostId: string }>();
  /** The pairing of each computer whose connection dropped, while the window keeps what it shows of it. */
  private readonly kept = new Map<string, string>();
  private readonly history = new SavedHistory({
    account: () => this.owner?.account, cache: () => this.current()?.openHistoryCache(), now: () => this.now(),
  });
  private readonly names = new SavedWorkspaceLists({ account: () => this.owner?.account, store: () => this.current()?.openWorkspaceNames() });
  private readonly prompts = new DevicePrompts({
    admission: () => this.suspension ?? (this.owner && this.ownerCurrent() ? this.generation : null),
    scope: chat => this.promptScope(chat),
    queue: () => this.current()?.openPromptQueue(),
    saved: hostId => this.promptChats(hostId),
    connected: hostId => this.isLive(hostId),
    attach: async chat => {
      const caller = this.ownerCaller(), scope = this.promptScope(chat), { generation } = this;
      if (!caller || !scope) return null;
      const { placement: _, profileId: _profile, deviceId: _device, grantEpoch: _epoch, pairingId: _pairing, bindingGeneration: _binding, ...attachment } = scope;
      return this.openPromptQueue(caller, () => this.generation === generation ? attachment : undefined);
    },
    unqueue: ({ hostId, workspaceId, chatId }, operationId) => this.promptOperation(hostId, "AGENT_UNQUEUE", { kind: "workspace", hostId, workspaceId }, { chatId, operationId }),
    change: ({ hostId, workspaceId, chatId }, replaces, text, files) => this.promptOperation(hostId, "AGENT_PROMPT", { kind: "workspace", hostId, workspaceId }, { chatId, prompt: text, ...(files && { attachments: files.map(file => file.attachmentId) }), replaces }),
    // Its computer takes the waiting message's own words and files, whatever is said here.
    steer: ({ hostId, workspaceId, chatId }, replaces, turnId) => this.promptOperation(hostId, "AGENT_STEER", { kind: "workspace", hostId, workspaceId }, { chatId, turnId, prompt: "Send now", replaces }),
    bring: (chat, files) => this.uploads.bring(chat, files),
    letGo: (chat, files) => void this.releaseFiles(chat, files.map(file => file.attachmentId)),
    missing: ({ hostId }, files) => {
      const store = this.current()?.openPromptFiles();
      return !!store && files.some(file => !store.has(hostId, file.attachmentId));
    },
    changed: (chat, view) => {
      this.emitFrom(this.generation, { kind: "prompts", ...chat, ...view });
      this.sweepFiles();
    },
  });
  private readonly uploads = new PromptUploads({
    connected: hostId => this.isLive(hostId),
    files: () => this.current()?.openPromptFiles(),
    send: ({ hostId, workspaceId }, piece) => this.promptOperation(hostId, "chats.attach", { kind: "workspace", hostId, workspaceId }, piece),
    detach: ({ hostId, workspaceId }, attachmentId) => this.promptOperation(hostId, "chats.detach", { kind: "workspace", hostId, workspaceId }, { attachmentId }),
    show: ({ hostId, workspaceId }, attachmentId, standing) => this.emitFrom(this.generation, { kind: "file", hostId, workspaceId, attachmentId, ...standing }),
  });
  /** Files a window is handing over, by their place in it. */
  private readonly writers = new Map<string, { file: MessageFile; writer: PromptFileWriter }>();
  private filesSweep?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: RemoteHostsServiceDeps) {}

  /**
   * A file goes once no message has named it for a minute: Edit takes a message
   * back before the box has saved what it holds. Looked after a minute from a
   * change on, however much changes meanwhile. After a quit it is done at the
   * next start.
   */
  private sweepFiles(): void {
    this.filesSweep ??= setTimeout(async () => {
      this.filesSweep = undefined;
      try { if (await this.current()?.openPromptFiles()?.sweep()) this.sweepFiles(); }
      catch { /* Every file stays while a message, or their folder, can't be read. The next change tries again. */ }
    }, FILES_SWEEP_MS);
    this.filesSweep.unref();
  }

  private isLive(hostId: string): boolean {
    const session = this.sessions.get(hostId);
    return !!session && !session.closed && !this.suspension;
  }

  /** What waits here for this computer goes. */
  private bringBack(hostId: string): Promise<void> {
    this.uploads.connected(hostId);
    return this.prompts.connected(hostId);
  }

  /** A message or a box named these. One that nothing else names needn't go there any more, and with `away` a whole one is deleted there too. */
  private async releaseFiles(place: FilePlace, attachmentIds: readonly string[], away = false): Promise<void> {
    if (!attachmentIds.length) return;
    const { generation } = this;
    // While a record can't be read or changes, every file stays: it is cleared here once nothing names it, and there after a week.
    let named: Awaited<ReturnType<StoredPromptQueue["fileIds"]>> | null | undefined;
    for (let tries = 0; tries < RELEASE_TRIES && !named?.unchanged(); tries++) named = await this.current()?.openPromptQueue()?.fileIds().catch(() => null);
    if (!named?.unchanged() || this.generation !== generation) return;
    for (const attachmentId of attachmentIds) if (!named.ids.has(attachmentId)) this.uploads.drop({ hostId: place.hostId, workspaceId: place.workspaceId }, attachmentId, away);
  }

  /** The files of the box and of what waits here, which a window hands over once. Needs no connection. */
  async deviceFiles(caller: RemoteHostsCaller, { hostId, workspaceId }: FilePlace, action: DeviceFileAction): Promise<RemoteCallResult> {
    await this.checked();
    const refused = this.refusal(caller);
    if (refused) return refused;
    const { generation } = this, store = this.current()?.openPromptFiles();
    if (!store || !this.current()?.paired().some(host => host.hostId === hostId)) return refuse("not-connected");
    const place = { hostId, workspaceId };
    try {
      const result = await this.fileStep(place, action, store, () => this.generation === generation);
      return this.generation !== generation ? refuse("host-changed") : "refused" in result ? refuse(result.refused) : { ok: true, result };
    } catch (error) {
      const code = error instanceof WorkspaceStorageError ? error.code : "unavailable";
      return refuse(code === "locked" ? "storage-locked" : code === "no-space" ? "no-space-here" : code);
    }
  }

  private async fileStep(place: FilePlace, action: DeviceFileAction, store: StoredPromptFiles, live: () => boolean): Promise<object | { refused: string }> {
    const abandoned = (attachmentId: string) => {
      const before = this.writers.get(attachmentId);
      this.writers.delete(attachmentId);
      return before?.writer.abandon().catch(() => {});
    };
    // The account can be another one once the keychain has answered.
    const begin = (file: MessageFile) => { if (live()) this.uploads.begin(place, file); };
    if (action.do === "begin") {
      const { file, source } = action;
      await abandoned(file.attachmentId);
      const writer = await store.begin(place.hostId, file, source);
      if (!writer) begin(file);
      else if (live()) this.writers.set(file.attachmentId, { file, writer });
      else await writer.abandon();
      return { here: !writer };
    }
    if (action.do === "bring") {
      const reply = await this.uploads.bring(place, action.files);
      return reply.ok ? {} : { refused: reply.reason ?? "file-not-sent" };
    }
    const { attachmentId } = action;
    if (action.do === "remove") {
      await abandoned(attachmentId);
      await this.releaseFiles(place, [attachmentId], true);
      this.sweepFiles();
      return {};
    }
    if (action.do === "have" || action.do === "read") {
      const kept = await store.open(place.hostId, attachmentId);
      if (action.do === "read") return { base64: (await kept?.read(action.offset, action.maxBytes))?.toString("base64") ?? null, size: kept?.file.size ?? 0 };
      if (kept) begin(kept.file);
      return { here: !!kept, ...(kept?.source && { source: kept.source }) };
    }
    const going = this.writers.get(attachmentId);
    if (!going) return { refused: "unavailable" };
    // One that failed takes nothing more.
    if (action.do === "write") await going.writer.write(Buffer.from(action.base64, "base64"));
    else {
      this.writers.delete(attachmentId);
      await going.writer.finish();
      begin(going.file);
    }
    return {};
  }

  private async promptOperation(hostId: string, operation: string, destination: RemoteDestination, params: unknown): Promise<RemoteCallResult & { operationId?: string }> {
    const caller = this.ownerCaller();
    return caller ? this.operate(caller, hostId, operation, destination, params) : refuse("feature-off");
  }

  private ownerCaller(): RemoteHostsCaller | null {
    return this.owner && { contents: this.owner.contents, document: this.owner.document, appWindow: true };
  }

  /** The chats with prompts on a connected host, once their workspaces were opened there. */
  private async promptChats(hostId: string): Promise<DevicePromptChat[]> {
    const account = this.owner?.account, caller = this.ownerCaller();
    const host = this.current()?.paired().find(entry => entry.hostId === hostId);
    const queue = this.current()?.openPromptQueue();
    if (!account || !caller || !host || !queue) return [];
    const chats = await queue.chats({ accountId: account, hostId, profileId: host.profileId });
    for (const workspaceId of new Set(chats.map(chat => chat.workspaceId)))
      if (!this.confirmed(`${hostId}/${workspaceId}`)) await this.openWorkspace(caller, hostId, workspaceId);
    return chats.map(chat => ({ hostId, ...chat }));
  }

  /** Opened over a connection, not only known from what is saved here. */
  private confirmed(key: string): boolean {
    const known = this.opened.get(key);
    return !!known && !known.saved;
  }

  private promptScope({ hostId, workspaceId, chatId }: DevicePromptChat): RemoteScope | null {
    const account = this.owner?.account, known = this.opened.get(`${hostId}/${workspaceId}`);
    const host = this.current()?.paired().find(entry => entry.hostId === hostId);
    return account && known?.account === account && host ? remoteScope(account, host, workspaceId, chatId, known) : null;
  }

  /** What this device keeps for one chat. Needs no connection, except to take back what already waits on the host. */
  async devicePrompts(caller: RemoteHostsCaller, chat: DevicePromptChat, action: DevicePromptAction | DeviceDraftAction): Promise<RemoteCallResult> {
    if (action.do === "draft" || action.do === "keep-draft") return this.refusal(caller) ?? this.deviceDraft(chat, action);
    const reply = this.refusal(caller) ?? await this.prompts.act(chat, action);
    if (reply.ok && action.do !== "list") {
      const outage = this.outages.get(chat.hostId);
      if (outage) void this.checkQueue(chat.hostId, outage, action.do === "save");
    }
    if (reply.ok && action.do === "save") this.githubUsed(chat.hostId, this.current()?.repositoryOf(chat.hostId, chat.workspaceId));
    return reply;
  }

  /** The person's own words, kept for them alone: their computer needn't have answered, nor know the chat. */
  private async deviceDraft({ hostId, workspaceId, chatId }: DevicePromptChat, action: DeviceDraftAction): Promise<RemoteCallResult> {
    const { generation } = this, account = this.owner?.account, live = () => this.generation === generation && this.ownerCurrent() && !this.suspension;
    const host = this.current()?.paired().find(entry => entry.hostId === hostId), queue = this.current()?.openPromptQueue();
    if (!account || !host || !queue) return refuse("not-connected");
    const chat = { accountId: account, hostId, profileId: host.profileId, workspaceId, chatId };
    try {
      if (action.do === "keep-draft") {
        await queue.keepDraft(chat, saysSomething(action.text, action.files) ? { text: action.text, files: action.files } : null, live);
        this.sweepFiles();
      }
      const kept = action.do === "draft" ? await queue.draft(chat) : null;
      return live() ? { ok: true, result: { text: null, ...kept } } : refuse("host-changed");
    } catch (error) {
      return refuse(!live() ? "host-changed" : error instanceof WorkspaceStorageError && error.code === "locked" ? "storage-locked" : "unavailable");
    }
  }

  /** Whether chats are kept on this device to read without a connection. Off also removes them. */
  keepHistory(caller: RemoteHostsCaller, on: boolean): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const done = this.history.keep(on);
    this.publish();
    return done ? { ok: true } : refuse("unavailable");
  }

  historyState(caller: RemoteHostsCaller): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    try {
      return { ok: true, result: this.history.state() };
    } catch {
      return refuse("unavailable");
    }
  }

  clearHistory(caller: RemoteHostsCaller): RemoteCallResult {
    return this.refusal(caller) ?? (this.history.clear() ? { ok: true } : refuse("unavailable"));
  }

  /** What the window last confirmed of a chat. `seen` is the access it read it under: a page read under any other is refused. */
  async saveHistory(
    caller: RemoteHostsCaller, chat: DevicePromptChat, seen: { accessRevision: string; bindingGeneration: number }, page: SavedPage,
    names?: SavedNames,
  ): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const session = this.sessions.get(chat.hostId), scope = this.promptScope(chat);
    if (!session || session.closed || !scope) return refuse("not-connected");
    if (scope.accessRevision !== seen.accessRevision || scope.bindingGeneration !== seen.bindingGeneration || !this.mayRead(scope)) return refuse("host-changed");
    try {
      const organizationId = this.organizations.get(chat.hostId);
      return await this.history.save(scope, page, names && { ...names, ...(organizationId !== undefined && { organizationId }) }) ? { ok: true } : refuse("not-available");
    } catch {
      return refuse("unavailable");
    }
  }

  async savedHistory(caller: RemoteHostsCaller, chat: DevicePromptChat): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const { generation } = this, { hostId } = chat, session = this.sessions.get(hostId);
    try {
      const page = await this.history.read(chat, scope => this.mayRead(scope), !!session, chat => this.currentScope(caller, chat));
      const changed = this.refusal(caller);
      if (changed || this.generation !== generation || this.sessions.get(hostId) !== session) return changed ?? refuse("host-changed");
      return page ? { ok: true, result: page } : refuse("not-available");
    } catch {
      return refuse("unavailable");
    }
  }

  /** The chats that open without a connection, with what they were called. A message can then also be saved for one. */
  async savedChats(caller: RemoteHostsCaller): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const { generation } = this, account = this.owner!.account;
    try {
      const chats = await this.history.list(scope => this.mayRead(scope));
      const changed = this.refusal(caller);
      if (changed || this.generation !== generation) return changed ?? refuse("host-changed");
      for (const { scope: { hostId, workspaceId, repositoryId, bindingGeneration, accessRevision } } of chats) {
        const key = `${hostId}/${workspaceId}`;
        if (!this.sessions.has(hostId) && !this.opened.has(key)) this.opened.set(key, { account, repositoryId, bindingGeneration, accessRevision, saved: true });
      }
      this.watchExpiry();
      return { ok: true, result: { chats: chats.map(({ scope: { hostId, workspaceId, chatId }, names, savedAt }) => ({ hostId, workspaceId, chatId, savedAt, ...names })) } };
    } catch {
      return refuse("unavailable");
    }
  }

  /** The workspaces each computer last listed, and only their names: before any connection, and as long as someone confirms this person there. */
  async savedWorkspaces(caller: RemoteHostsCaller): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const { generation } = this;
    try {
      const lists = await this.names.list(list => {
        const host = this.current()?.paired().find(entry => entry.hostId === list.hostId);
        if (!host || host.pairingAlias !== list.pairingId) {
          this.current()?.openWorkspaceNames()?.clear(list);
          return null;
        }
        if (this.localOnly || this.unconfirmed(list.hostId)) return null;
        return { ...list, workspaces: list.workspaces.filter(row => mayList(host, row.repository.repositoryId)) };
      });
      const changed = this.refusal(caller);
      if (changed || this.generation !== generation) return changed ?? refuse("host-changed");
      return { ok: true, result: { hosts: lists.map(({ hostId, organizationId, savedAt, workspaces }) =>
        ({ hostId, savedAt, workspaces, ...(organizationId !== undefined && { organizationId }) })) } };
    } catch {
      return refuse("unavailable");
    }
  }

  /** What the window showed of a connected computer. Main keeps only what that computer listed on this connection. */
  async saveWorkspaces(caller: RemoteHostsCaller, hostId: string, workspaces: readonly SavedWorkspace[]): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const session = this.sessions.get(hostId), controller = this.current(), { generation } = this;
    if (!session || !controller) return refuse("not-connected");
    try {
      await this.names.save(hostId, workspaces, () => {
        const host = controller.paired().find(entry => entry.hostId === hostId);
        if (!host || this.generation !== generation || this.sessions.get(hostId) !== session) return;
        const organizationId = this.organizations.get(hostId);
        return {
          pairingId: host.pairingAlias, enrolled: session.enrolled, ...(organizationId !== undefined && { organizationId }),
          shows: ({ workspaceId, repository: { repositoryId }, archivedAt }) => mayList(host, repositoryId) &&
            (archivedAt === undefined ? controller.repositoryOf(hostId, workspaceId) : controller.archivedRepositoryOf(hostId, workspaceId)) === repositoryId,
        };
      });
      return { ok: true };
    } catch {
      return refuse("unavailable");
    }
  }

  /** Neither the computer nor Zeros said within its limit that this person may use it: not even the names show. */
  private unconfirmed(hostId: string): boolean {
    const until = this.names.openUntil(hostId);
    return until !== undefined && until <= this.now();
  }

  private zerosAskedAt = 0;

  /** Asks Zeros about computers that are away, whether this person still has them, and what each one is called now. No answer changes nothing. */
  private async askZeros(): Promise<void> {
    const { generation, owner } = this, controller = this.current(), { registrations } = this.deps, at = this.now();
    if (!owner || !controller || !registrations?.standing || this.localOnly) return;
    this.zerosAskedAt = at;
    try {
      const enrolled = await this.names.list(list => list.enrolled && !this.sessions.has(list.hostId) ? list : null);
      // Asked before: one named only meanwhile isn't in this answer.
      const paired = controller.paired(), listed = new Set(paired.filter(host => controller.listed.has(host.pairingAlias)).map(host => host.hostId));
      const hosts = paired.filter(host => enrolled.some(list => list.hostId === host.hostId && list.pairingId === host.pairingAlias));
      const asked = paired.filter(host => hosts.includes(host) || listed.has(host.hostId));
      const standing = asked.length ? await registrations.standing(asked, { account: owner.account, session: owner.session }) : undefined;
      if (!standing || this.generation !== generation) return;
      this.takeNames(controller, standing.names);
      for (const { hostId, pairingAlias } of hosts) {
        // Connected meanwhile, it answers for itself.
        if (this.generation !== generation || this.sessions.has(hostId) || !controller.paired().some(host => host.pairingAlias === pairingAlias)) continue;
        if (standing.confirmed.includes(hostId)) {
          this.setListed(controller, pairingAlias);
          this.registerSignIn(hostId);
          void this.names.confirmed(hostId, at).catch(() => {});
        } else if (listed.has(hostId)) {
          this.endAccess(controller, hostId, standing.gone.includes(hostId) ? "gone" : "device");
          continue;
        }
        if (standing.gone.includes(hostId)) {
          controller.clearHistory(hostId);
          void this.turnedAway(hostId, "gone");
          this.dropAll(hostId);
        } else if (standing.projects[hostId]) {
          const removed = await this.names.outside(hostId, standing.projects[hostId]);
          if (this.generation !== generation || this.sessions.has(hostId)) continue;
          this.history.lost(hostId, removed);
          void this.accessMoved(hostId, { changed: [], removed });
        }
      }
      this.watchExpiry();
    } catch { /* Asked again at the next wake or start. */ }
  }

  /** Computers that named this person on this connection or an earlier one since the start. */
  private readonly namedBy = new Set<string>();
  /** The person's own Connect gets its answer there. */
  private readonly asking = new Set<string>();

  private hasNoAccess(hostId: string): boolean {
    const controller = this.current(), alias = controller?.paired().find(host => host.hostId === hostId)?.pairingAlias;
    return alias !== undefined && controller!.noAccess.aliases().includes(alias);
  }

  private setNoAccess(hostId: string, on: boolean): void {
    const controller = this.current(), paired = controller?.paired() ?? [], alias = paired.find(host => host.hostId === hostId)?.pairingAlias;
    if (!controller || alias === undefined || this.hasNoAccess(hostId) === on) return;
    const aliases = paired.map(host => host.pairingAlias);
    try {
      controller.addedAgain.set(alias, false, aliases);
      controller.noAccess.set(alias, on, aliases);
    } catch { return; /* Said by the next answer. */ }
    this.publish();
  }

  /**
   * A device that was just added is named by nobody yet either, so only a computer that named the person before can say
   * this. One whose list is over its limit names nobody, and says nothing about anyone. Before it has let this app in
   * its refusal is the word, since an earlier one names nobody during a pause either.
   */
  private personNamed(hostId: string, { account, machine, expiresInMs }: RemoteAccessFrame): void {
    if (account) {
      this.namedBy.add(hostId);
      this.setNoAccess(hostId, false);
    } else if (this.sessions.has(hostId) && machine && expiresInMs !== 0 && this.namedBy.delete(hostId)) {
      if (machine.kind === "organization") this.lostAccess(hostId, !this.asking.has(hostId));
      // It no longer names this device, which was signed out from another one, or the computer left the account.
      else this.noteEnding(hostId, "refused");
    }
  }

  private lostAccess(hostId: string, tell: boolean): void {
    if (this.hasNoAccess(hostId)) return;
    this.setNoAccess(hostId, true);
    if (tell) this.emitFrom(this.generation, { kind: "access-ended", hostId });
    void this.watchAccess(hostId);
  }

  /** Says once when an administrator added the person there again. */
  private async watchAccess(hostId: string): Promise<void> {
    const { registrations } = this.deps, { owner, generation } = this, controller = this.current();
    const host = controller?.paired().find(entry => entry.hostId === hostId);
    if (!registrations?.again || !owner || !controller || !host || !this.hasNoAccess(hostId) || controller.addedAgain.aliases().includes(host.pairingAlias)) return;
    const outcome = await registrations.again(host, { account: owner.account, session: owner.session }, input => controller.machineProof(hostId, input));
    const paired = controller.paired().map(entry => entry.pairingAlias);
    if (outcome !== "refused" || this.generation !== generation || !paired.includes(host.pairingAlias) || !this.hasNoAccess(hostId)) return;
    try { controller.addedAgain.set(host.pairingAlias, true, paired); } catch { /* Said again at the next start. */ }
    this.emitFrom(generation, { kind: "access-back", hostId });
  }

  private takenOff(hostId: string): boolean {
    const controller = this.current(), alias = controller?.paired().find(host => host.hostId === hostId)?.pairingAlias;
    return alias !== undefined && controller!.takenOff.aliases().includes(alias);
  }

  private setTakenOff(hostId: string, on: boolean): void {
    const controller = this.current(), paired = controller?.paired() ?? [], alias = paired.find(host => host.hostId === hostId)?.pairingAlias;
    if (!controller || alias === undefined || this.takenOff(hostId) === on) return;
    try { controller.takenOff.set(alias, on, paired.map(host => host.pairingAlias)); } catch { return; /* Said by the next answer. */ }
    this.publish();
  }

  /** Turned away, as after a removal while the app was closed. `who`: whom, where the answer says so, and `gone` where Zeros'
   * list no longer has the computer. On the person's own computer it is always this device alone. An administrator's removal
   * is said only where this device still showed something. */
  private async turnedAway(hostId: string, who?: Turned): Promise<void> {
    const { generation } = this, asked = this.asking.has(hostId), shown = this.names.known(hostId).length > 0 || [...this.opened.keys()].some(key => key.startsWith(`${hostId}/`));
    let organization = this.organizations.get(hostId);
    if (organization === undefined) organization = (await this.names.list(list => list.hostId === hostId ? list : null).catch(() => []))[0]?.organizationId;
    if (this.generation !== generation || this.sessions.has(hostId) || this.hasNoAccess(hostId)) return;
    if (organization === null || who === "device") this.setTakenOff(hostId, true);
    else if (who) this.lostAccess(hostId, shown && !asked);
    if (organization === null && who !== "device") this.noteEnding(hostId, who === "gone" ? "account" : who ? "refused" : "revoked");
  }

  /** The computer's own signed word or Zeros' list, kept since an earlier start. */
  private endedForGood(hostId: string): boolean {
    const controller = this.current(), host = controller?.paired().find(entry => entry.hostId === hostId), ending = host && controller!.endings.of(host.pairingAlias);
    return ending !== undefined && ending !== "refused";
  }

  private noteEnding(hostId: string, ending: Ending): void {
    const controller = this.current(), paired = controller?.paired() ?? [], host = paired.find(entry => entry.hostId === hostId);
    if (!controller || !host || host.carrier === "local") return;
    const { pairingAlias } = host, before = controller.endings.of(pairingAlias), said = before === "computer" || before === "account";
    if (said && ending !== "account") return;
    try { controller.endings.set(pairingAlias, ending, paired.map(entry => entry.pairingAlias)); } catch { return; /* Said by the next answer. */ }
    if (ending !== "account" && ending !== "computer") return void this.settleEndings();
    this.publish();
    if (!said) this.emitFrom(this.generation, { kind: "computer-ended", hostId, by: ending });
  }

  private endingAsk?: ReturnType<typeof setTimeout>;

  /** Somebody who takes a computer out of the account there ends every device's access too, so its own word alone doesn't
   * tell which of the two it was. Without an answer from Zeros neither is said, and it is asked again. */
  private async settleEndings(): Promise<void> {
    clearTimeout(this.endingAsk);
    const { generation, owner } = this, controller = this.current(), { registrations } = this.deps;
    if (!owner || !controller || this.localOnly) return;
    // One that ended it itself can still leave the account.
    const open = controller.paired().flatMap(host => {
      const word = controller.endings.of(host.pairingAlias);
      return word && word !== "account" ? [{ host, word }] : [];
    });
    const listed = open.flatMap(({ host }) => registrations?.standing && controller.listed.has(host.pairingAlias) ? [host] : []);
    const standing = listed.length ? await registrations!.standing!(listed, { account: owner.account, session: owner.session }).catch(() => undefined) : { gone: [] as string[] };
    if (this.generation !== generation) return;
    if (!standing) {
      clearTimeout(this.endingAsk);
      if (open.every(({ word }) => word === "computer")) return;
      this.endingAsk = setTimeout(() => void this.settleEndings(), ENDING_ASK_MS);
      this.endingAsk.unref?.();
      return;
    }
    const aliases = controller.paired().map(host => host.pairingAlias);
    for (const { host: { hostId, pairingAlias }, word } of open) {
      if (!aliases.includes(pairingAlias) || controller.endings.of(pairingAlias) !== word) continue;
      if (standing.gone.includes(hostId)) {
        // It keeps the connection of a person it no longer names.
        if (this.sessions.delete(hostId)) this.endAccess(controller, hostId, "gone");
        else this.noteEnding(hostId, "account");
      } else if (word === "revoked") this.noteEnding(hostId, "computer");
      else if (word === "refused") {
        // Only this device was signed out, from another one.
        try { controller.endings.set(pairingAlias, undefined, aliases); } catch { /* Asked again at the next start. */ }
      }
    }
  }

  /** The window lets go of every workspace it knows there. */
  private dropAll(hostId: string): void {
    const opened = [...this.opened.keys()].filter(key => key.startsWith(`${hostId}/`)).map(key => key.slice(hostId.length + 1));
    void this.accessMoved(hostId, { changed: [], removed: [...new Set([...opened, ...this.names.known(hostId)])] });
  }

  /** A saved page can predate the last answer. Zeros can extend the names alone. */
  private hostLimit({ hostId, pairingAlias }: PairedHost): number | undefined {
    return this.current()?.overdue.until(pairingAlias) ?? this.history.openUntil(hostId);
  }

  private expired(hostId: string): boolean {
    const controller = this.current(), host = controller?.paired().find(entry => entry.hostId === hostId);
    return !!controller && !!host && (controller.overdue.has(host.pairingAlias) || (this.hostLimit(host) ?? Infinity) <= this.now());
  }

  private expiries(hosts: readonly string[]): string {
    return JSON.stringify(hosts.map(hostId => [hostId, this.expired(hostId), this.unconfirmed(hostId)]));
  }

  private setOverdue(hostId: string, on: boolean): void {
    const controller = this.current(), paired = controller?.paired() ?? [], host = paired.find(entry => entry.hostId === hostId);
    if (!controller || !host) return;
    try { controller.overdue.set(host.pairingAlias, on, paired.map(entry => entry.pairingAlias)); } catch { /* It holds until a restart. */ }
  }

  /** Publishes a limit once it passed. Looks at least every minute: a computer that slept has no other clock to go by. */
  private watchExpiry(): void {
    clearTimeout(this.expiry);
    const controller = this.current(), paired = controller?.paired() ?? [], now = this.now();
    // An offline computer can't announce expiry. After a restart the expired chats
    // no longer supply their deadline, so keep the reason until it answers.
    for (const host of paired) {
      const { hostId, pairingAlias } = host, until = this.hostLimit(host);
      if (until !== undefined && until <= now && !this.sessions.has(hostId) && !controller?.overdue.has(pairingAlias))
        this.setOverdue(hostId, true);
    }
    const hosts = paired.map(host => host.hostId);
    if (this.expiries(hosts) !== this.toldExpiries) return this.publish();
    const away = hosts.filter(hostId => !this.sessions.has(hostId) && !this.unconfirmed(hostId));
    if (this.zerosAskedAt + ZEROS_ASK_MS <= now && away.some(hostId => (this.names.askFrom(hostId) ?? Infinity) <= now)) void this.askZeros();
    const next = Math.min(...paired.flatMap(host => [this.hostLimit(host), this.names.openUntil(host.hostId)]).map(until => until ?? Infinity).filter(until => until > now));
    if (!Number.isFinite(next)) return;
    this.expiry = setTimeout(() => this.watchExpiry(), Math.min(next - now, EXPIRY_CHECK_MS));
    this.expiry.unref?.();
  }

  private async learnOrganization(hostId: string, kind: "personal" | "organization"): Promise<void> {
    if (kind === "personal") {
      this.organizations.set(hostId, null);
      return void this.names.organization(hostId, null).catch(() => {});
    }
    const { owner, generation } = this, host = this.current()?.paired().find(entry => entry.hostId === hostId);
    if (!owner || !host || this.organizations.get(hostId)) return;
    this.organizations.delete(hostId);
    const organizationId = await this.deps.registrations?.organizationOf(host, { account: owner.account, session: owner.session }).catch(() => undefined);
    if (!organizationId || this.generation !== generation) return;
    this.organizations.set(hostId, organizationId);
    void this.names.organization(hostId, organizationId).catch(() => {});
    this.publish();
  }

  /** A saved page belongs to this pairing and its grant, and this host has not said since that it can't tell who may read it. */
  private mayRead({ hostId, repositoryId, deviceId, profileId, pairingId, grantEpoch }: RemoteScope): boolean {
    const controller = this.current(), host = controller?.paired().find(entry => entry.hostId === hostId);
    if (!controller || !host || this.lapsed(hostId) || this.expired(hostId) || (this.localOnly && host.carrier !== "local")) return false;
    const { reading } = controller.status(hostId);
    return host.controllerId === deviceId && host.profileId === profileId && host.pairingAlias === pairingId && host.grant.grantEpoch === grantEpoch &&
      Object.hasOwn(host.grant.repositories, repositoryId) && host.grant.repositories[repositoryId]!.includes("read") &&
      (this.sessions.has(hostId) || !reading || !remoteHostStateBlocksExecution(reading.state));
  }

  /** The scope a chat has on its host now, or why the host refused. */
  private async currentScope(caller: RemoteHostsCaller, { hostId, workspaceId, chatId }: DevicePromptChat): Promise<{ scope: RemoteScope } | RemoteCallResult> {
    const [answer, access] = await Promise.all([
      this.read(caller, hostId, "workspace.get", { kind: "workspace", hostId, workspaceId }, { promptTarget: { chatId } }),
      this.accessRevision(caller, hostId, workspaceId),
    ]);
    // Its list can pass the limit meanwhile. Then nothing it answered says that the person lost anything.
    if (this.expired(hostId)) return refuse("directory-expired");
    if (!answer.ok) return answer;
    if ("ok" in access) return access;
    const account = this.owner?.account, host = this.current()?.paired().find(entry => entry.hostId === hostId);
    const row = answer.result as WorkspaceAnswer & { promptTarget: { bindingGeneration: number } };
    const scope = account && host ? remoteScope(account, host, workspaceId, chatId, {
      repositoryId: row.repository.repositoryId, bindingGeneration: row.promptTarget.bindingGeneration, ...access,
    }) : null;
    return scope ? { scope } : refuse("not-available");
  }

  private async accessRevision(caller: RemoteHostsCaller, hostId: string, workspaceId: string): Promise<{ accessRevision?: string } | RemoteCallResult> {
    if (!this.sessions.get(hostId)?.enrolled) return {};
    const answer = await this.read(caller, hostId, "workspace.access", { kind: "workspace", hostId, workspaceId }, {});
    return answer.ok ? { accessRevision: (answer.result as { accessRevision: string }).accessRevision } : answer;
  }

  private async checkHistory(hostId: string): Promise<void> {
    const caller = this.ownerCaller();
    if (!caller) return;
    try {
      // Also teaches the controller every workspace this device may see, so one it then doesn't know is lost, and its name goes.
      if ((await this.read(caller, hostId, "workspace.list", undefined, {})).ok && this.history.opensFor(hostId))
        await this.history.check(hostId, chat => this.currentScope(caller, chat));
    } catch { /* Asked again at the next connection, and before a page opens. */ }
  }

  get active(): boolean {
    return this.owner !== null;
  }

  get authorizer(): RemoteHostsAuthorizer {
    return this.deps.authorizer;
  }

  /** The owner's account session is still the one main holds. Checked on every command and every event. */
  private ownerCurrent(): boolean {
    return sameIdentity(this.owner, this.deps.identity());
  }

  /** True while an authorization change is being revalidated. */
  get suspended(): boolean {
    return this.suspension !== null;
  }

  /** Once main has read again whether this account may use the feature. */
  async checked(): Promise<void> {
    while (this.suspension) await this.suspension.settled;
  }

  private owns(caller: RemoteHostsCaller): boolean {
    const owner = this.owner;
    return !!owner && caller.appWindow && caller.contents === owner.contents && caller.document === owner.document && this.ownerCurrent();
  }

  /** The refusal for a caller that is not the owner, or null when it is. */
  private refusal(caller: RemoteHostsCaller): RemoteCallResult | null {
    if (!this.owner) return refuse("feature-off");
    if (!this.owns(caller)) return refuse("not-authorized");
    return this.suspension ? refuse("revalidating") : null;
  }

  /**
   * Numbers a window's feature request as main receives it. A request from
   * the app window supersedes every earlier one; any other sender's is
   * refused by {@link setEnabled} and supersedes nothing.
   */
  request(caller: RemoteHostsCaller): RemoteHostsRequest {
    if (caller.appWindow) this.requests += 1;
    return { number: this.requests, identity: this.deps.identity() };
  }

  /**
   * A window asks for the feature on or off. On needs the app's window, a
   * signed-in account and the authorizer's yes; off is taken only from the
   * owner, so another window can neither take nor end its admission.
   */
  setEnabled(caller: RemoteHostsCaller, enabled: boolean, request: RemoteHostsRequest = this.request(caller), focus?: VisibleChat[], hidden = false): { enabled: boolean; reason?: string } {
    if (!enabled) {
      if (!this.owner) return { enabled: false };
      if (!this.owns(caller)) return { enabled: false, reason: "not-authorized" };
      this.invalidate(true, "turned-off");
      return { enabled: false };
    }
    const identity = this.deps.identity();
    // A turn-on that waited for the entitlement read: a later request, or another account session, decides instead.
    const sameSession = request.identity === null ? identity === null : sameIdentity(request.identity, identity);
    if (request.number !== this.requests || !sameSession) return { enabled: false, reason: "superseded" };
    if (this.owns(caller)) {
      if (!this.localOnly || identity === null) return { enabled: true };
      if (this.deps.authorizer.entitled(identity)) {
        this.localOnly = false;
        this.deps.cloudQuestions?.seated();
        this.keepLocal();
        this.reconnect();
        return { enabled: true };
      }
      if (this.deps.authorizer.decided?.(identity) === false) return { enabled: true, reason: "entitlement-unknown" };
      this.invalidate(true, "not-entitled");
      return { enabled: false, reason: "not-entitled" };
    }
    if (!caller.appWindow || identity === null) return { enabled: false, reason: "not-authorized" };
    if (this.retiring.has(identityKey(identity))) return { enabled: false, reason: "signing-out" };
    if (!this.deps.authorizer.entitled(identity)) {
      // A role that could not be read is not a no: the window may ask again, and is never admitted meanwhile.
      const unknown = this.deps.authorizer.decided?.(identity) === false;
      if (unknown) { this.admit(caller, identity, true); this.setView(focus, hidden); }
      const controller = unknown ? this.current() : null;
      if (controller?.attachesLocal && controller.paired().some(host => host.carrier === "local")) {
        this.publish();
        this.keepLocal();
        return { enabled: true, reason: "entitlement-unknown" };
      }
      if (unknown) this.invalidate(false, "not-entitled");
      return { enabled: false, reason: unknown ? "entitlement-unknown" : "not-entitled" };
    }
    this.admit(caller, identity, false);
    this.setView(focus, hidden);
    this.publish();
    this.keepLocal();
    this.reconnect();
    return { enabled: true };
  }

  private admit(caller: RemoteHostsCaller, identity: RemoteHostsIdentity, localOnly: boolean): void {
    // An older document of the app window, or an older account, is replaced, never shared.
    if (this.owner) this.invalidate(false, "window-ended");
    this.owner = { contents: caller.contents, document: caller.document, account: identity.account, session: identity.session };
    this.localOnly = localOnly;
    this.history.start();
    this.names.start();
    this.sweepFiles();
  }

  /**
   * Attaches the host running on this computer and keeps it connected while
   * this admission lasts, so its workspaces open without another step. A
   * host that ended this app's access, or that needs a code, is left alone.
   */
  private keepLocal(): void {
    const owner = this.owner;
    const controller = this.current();
    if (!owner || !controller?.attachesLocal) return;
    this.local?.stop.abort();
    const { generation } = this;
    const caller: RemoteHostsCaller = { contents: owner.contents, document: owner.document, appWindow: true };
    const stop = new AbortController();
    const { signal } = stop;
    const live = () => !signal.aborted && this.generation === generation;
    const pause = (attempt: number) => delay(LOCAL_RETRY_MS[Math.min(attempt, LOCAL_RETRY_MS.length - 1)]!, undefined, { signal, ref: false }).catch(() => undefined);
    // A host can start, or approve its first repository, while the app is open.
    const run = async () => {
      let refused: string | undefined;
      for (let attempt = 0; live(); attempt++) {
        await this.suspension?.settled;
        if (!live()) return;
        let hostId = controller.localHost();
        if (!this.localOnly && (hostId === undefined || hostId === refused)) {
          const attached = await controller.attachLocal({
            account: owner.account, controllerName: LOCAL_CONTROLLER_NAME, signal, mayAct: this.mayActFor(caller, generation),
            ...(refused === undefined ? {} : { replace: refused }),
          });
          if (!live() || (!attached.ok && LOCAL_FINAL.has(attached.reason))) return;
          hostId = attached.ok ? attached.hostId : undefined;
          if (attached.ok) {
            if (refused !== undefined) this.reattached.add(owner.account);
            refused = undefined;
            this.publish();
          }
        }
        // Paired over another route: it connects like any other computer.
        if (hostId !== undefined && controller.paired().find(host => host.hostId === hostId)?.carrier !== "local") return;
        if (hostId !== undefined) {
          const connected = await this.reach(caller, hostId);
          const session = this.sessions.get(hostId);
          if (connected.ok && session) {
            const stopWatching = this.watchConsent(caller, session, hostId, signal);
            try { await session.ended; } finally { stopWatching?.abort(); }
            attempt = 0;
          }
          if (!live()) return;
          if (await controller.localKeyRefused(hostId)) {
            // Once for each launch: two apps of one account wait for each other and never take turns.
            if (this.localOnly || this.reattached.has(owner.account)) return;
            refused = hostId;
          }
        }
        await pause(attempt);
      }
    };
    this.local = { stop, done: run().catch(() => undefined) };
  }

  sleeping = false;
  private offline = false;
  private missedNetwork = false;

  private networkTimer: NodeJS.Timeout | undefined;
  private readonly outages = new Map<string, Outage>();
  // The controller returns the same failed outcome to every caller that joined an admission.
  private readonly counted = new WeakSet<object>();
  private lastPublished: RemoteHostView[] | undefined;
  private stagger = 0;

  private canDial(): boolean {
    if (this.sleeping) return false;
    if (this.deps.online?.() !== false) return true;
    this.missedNetwork = true;
    return false;
  }

  private watchNetwork(): void {
    if (!this.deps.online || this.networkTimer) return;
    // A brief change of network stops a dial immediately, but need not change any words.
    let missed = 0;
    this.networkTimer = setInterval(() => {
      if (this.sleeping || this.suspension) return;
      if (this.deps.online!()) {
        missed = 0;
        if (!this.missedNetwork && !this.offline) return;
        try { this.reconnect(); } catch { this.missedNetwork = true; }
      } else {
        if (++missed < 3 || this.offline) return;
        this.offline = true;
        try { this.publish(); } catch { this.offline = false; }
      }
    }, 3_000).unref();
  }

  private outage(hostId: string, alias: string, recovering = false): Outage {
    const previous = this.outages.get(hostId);
    if (previous?.alias === alias) return previous;
    const outage = {
      alias, until: this.now() + PENDING_LIMIT_MS, queued: false, scan: 0, failures: 0, fullStreak: 0, recovering,
      running: this.deps.notices?.running(hostId) ?? false,
    };
    this.outages.set(hostId, outage);
    return outage;
  }

  private hasPendingWork(outage: Outage): boolean {
    return this.now() < outage.until && (outage.queued || outage.running);
  }

  private async checkQueue(hostId: string, outage: Outage, saved = false): Promise<void> {
    const controller = this.current(), accountId = this.owner?.account;
    if (!controller || !accountId) return;
    const scan = ++outage.scan;
    try {
      const host = controller.paired().find(entry => entry.pairingAlias === outage.alias);
      if (!host || controller.noAccess.aliases().includes(outage.alias) || controller.takenOff.aliases().includes(outage.alias)) return;
      const chats = await controller.openPromptQueue()?.chats({ hostId, accountId, profileId: host.profileId }, {
        deviceId: host.controllerId, pairingId: outage.alias, binding: id => this.opened.get(hostId + "/" + id)?.bindingGeneration,
      });
      if (this.outages.get(hostId) !== outage || outage.scan !== scan) return;
      const pending = this.hasPendingWork(outage);
      outage.queued = !!chats?.length;
      if (saved && outage.queued) outage.until = this.now() + PENDING_LIMIT_MS;
      const attempt = this.tries.get(hostId);
      if (attempt?.idle === undefined || attempt.turn < 4 || attempt.stop.signal.aborted) return;
      if (pending !== this.hasPendingWork(outage)) this.comeBack(hostId, attempt.turn);
    } catch { if (outage.scan === scan) outage.scan = 0; }
  }

  /** The try each computer is at, what ends its tries, and since when none is under way. */
  private readonly tries = new Map<string, { turn: number; stop: AbortController; idle?: number }>();
  private trying = 0;
  private readonly line: (() => void)[] = [];

  /** From the first try, for every computer the person left connected: when they are admitted, and when this Mac wakes or has its network back. */
  reconnect(): void {
    if (!this.canDial()) return;
    this.missedNetwork = false;
    if (this.offline) {
      this.offline = false;
      for (const outage of this.outages.values()) {
        outage.recovering = false;
        outage.failures = 0;
        outage.fullStreak = 0;
        if (outage.cause !== "update-required") delete outage.cause;
      }
      this.publish();
    }
    for (const session of this.sessions.values()) void session.prove();
    void this.askZeros();
    void this.settleEndings();
    for (const { hostId } of this.current()?.paired() ?? []) {
      void this.watchAccess(hostId);
      this.comeBack(hostId, 0);
    }
  }

  /** Connects a computer the person left connected, a few at a time, from this try on. */
  private comeBack(hostId: string, from: number): void {
    const { generation } = this, caller = this.ownerCaller(), controller = this.current();
    const alias = controller?.paired().find(host => host.hostId === hostId)?.pairingAlias;
    if (!caller || !controller || alias === undefined || this.localOnly || this.sessions.has(hostId)) return;
    this.tries.get(hostId)?.stop.abort();
    if (!controller.reconnects.aliases().includes(alias)) return;
    const stop = new AbortController(), { signal } = stop, state: { turn: number; stop: AbortController; idle?: number } = { turn: from, stop };
    this.tries.set(hostId, state);
    if (from >= 4) state.idle = this.now();
    const outage = this.outage(hostId, alias);
    // A short-lived connection can inherit a long wait before its first new try.
    if (from >= 4 && !outage.scan) void this.checkQueue(hostId, outage);
    const wanted = () => !signal.aborted && this.generation === generation && !this.sessions.has(hostId) &&
      controller.paired().some(host => host.pairingAlias === alias) && controller.reconnects.aliases().includes(alias);
    const pause = (ms: number) => new Promise<void>(resolve => {
      const done = () => { signal.removeEventListener("abort", done); clearTimeout(timer); resolve(); };
      const timer = setTimeout(done, ms);
      timer.unref();
      signal.addEventListener("abort", done, { once: true });
    });
    const run = async () => {
      // Nobody tells the app when a pause for everyone is over.
      let forEveryone = controller.status(hostId).reading?.cause === "remote-access-paused";
      let staggered = false;
      for (; wanted(); state.turn++) {
        const wait = RECONNECT_WAITS_MS[state.turn] ?? RECONNECT_LATER_MS;
        const pending = this.hasPendingWork(outage);
        const fast = !outage.refused && (pending || forEveryone || (!this.hidden && this.watched.has(hostId))) &&
          !controller.noAccess.aliases().includes(alias) && !controller.takenOff.aliases().includes(alias);
        const spread = fast && pending && !forEveryone && !staggered && wait > RECONNECT_PENDING_MS;
        const delay = spread ? (this.stagger++ % 10) * 1_000 : 0;
        if (spread) staggered = true;
        if (wait && !controller.status(hostId).reading?.retryAt) await pause(fast ? Math.min(wait, RECONNECT_PENDING_MS - delay) : wait);
        for (let until = 0; wanted() && (until = controller.status(hostId).reading?.retryAt ?? 0) > this.now();) {
          state.turn = 0;
          await pause(until - this.now());
        }
        state.idle = undefined;
        // A try the role's revalidation cut short proved nothing about the computer, so it isn't the one.
        for (let reason: string | undefined = "revalidating"; reason === "revalidating";) {
          await this.suspension?.settled;
          while (this.trying >= RECONNECTS_AT_ONCE) await new Promise<void>(resolve => this.line.push(resolve));
          this.trying += 1;
          try {
            if (!wanted() || !this.canDial()) return;
            const reply = await this.reach(caller, hostId).catch(() => refuse("not-connected"));
            if (reply.ok) return;
            ({ reason } = reply);
            forEveryone = reason === "remote-access-paused";
          } finally {
            this.trying -= 1;
            this.line.shift()?.();
          }
        }
        state.idle = this.now();
        if (!outage.scan) void this.checkQueue(hostId, outage);
        if (!this.sleeping && this.deps.online?.() !== false) void this.askZeros();
      }
    };
    void run().catch(() => undefined);
  }

  private setReconnects(hostId: string, on: boolean): boolean {
    const controller = this.current(), paired = controller?.paired() ?? [];
    const host = paired.find(entry => entry.hostId === hostId);
    // The host on this computer has its own rule (keepLocal).
    if (!controller || !host || host.carrier === "local") return true;
    try {
      controller.reconnects.set(host.pairingAlias, on, paired.map(entry => entry.pairingAlias));
      return true;
    } catch {
      return false;
    }
  }

  private question?: { id: string; done(allow: boolean): void };

  private watchConsent(caller: RemoteHostsCaller, session: RemoteHostSession, hostId: string, signal: AbortSignal) {
    const { owner, deps: { consent } } = this;
    if (!owner || !consent || this.localOnly) return;
    const host = this.controller?.paired().find(row => row.hostId === hostId && row.carrier === "local");
    if (!host) return;
    const stop = new AbortController();
    const attached = AbortSignal.any([signal, stop.signal]);
    const current = () => this.owner === owner && !attached.aborted && !session.closed && this.sessions.get(hostId) === session;
    void consent.watch({ hostId, profileId: host.profileId }, attached, async (question, pending) => {
      if (!current() || this.question || pending.aborted) return "deny";
      if (this.refusal(caller) || !consent.unlocked()) return "terminal";
      const { id } = question;
      return new Promise<ConsentDecision>(resolve => {
        const done = (allow: boolean) => {
          if (this.question?.id !== id) return;
          this.question = undefined;
          resolve(allow && current() && !pending.aborted && !this.refusal(caller) && consent.unlocked() ? "allow" : "deny");
          consent.present(owner, { id, request: null });
        };
        this.question = { id, done };
        pending.addEventListener("abort", () => done(false), { once: true });
        consent.present(owner, { id, request: question.consent === "full-terminal" ? { kind: "terminal", device: question.device } : { kind: "untracked" } });
      });
    }).catch(() => {});
    return stop;
  }

  async localDevices(caller: RemoteHostsCaller, change?: import("../../shared/local-devices").DeviceChange) {
    const { consent } = this.deps, owner = this.owner;
    if (this.localOnly || !owner || this.refusal(caller) || !consent?.devices || !consent.unlocked()) return [];
    const controller = this.current(), id = controller?.localHost();
    const host = controller?.paired().find(row => row.hostId === id && row.carrier === "local");
    const session = id && this.sessions.get(id);
    if (!host || !session) return [];
    const current = () => this.owner === owner && !this.refusal(caller) && consent.unlocked() &&
      !session.closed && this.sessions.get(host.hostId) === session && !this.expired(host.hostId);
    if (!current()) return [];
    const devices = await consent.devices(host, owner.account, current, change).catch(() => []);
    return current() ? devices : [];
  }

  answerConsent(caller: RemoteHostsCaller, id: string, allow: boolean): boolean {
    if (!this.owns(caller) || this.question?.id !== id) return false;
    this.question.done(allow);
    return true;
  }

  /** The owner's window started a new document or is gone. */
  contentsEnded(contents: number): void {
    if (this.owner?.contents === contents) this.invalidate(false, "window-ended");
  }

  /** Main's active account or session changed: an owner that is no longer the one main holds ends. */
  accountChanged(): void {
    if (this.owner && !this.ownerCurrent()) this.invalidate(true, "account-changed");
  }

  /** The account's authorization changed and main read it again: an owner no longer entitled loses the feature. */
  reauthorize(): void {
    if (this.owner && !this.deps.authorizer.entitled(this.owner)) this.invalidate(true, "not-entitled");
  }

  /**
   * The owner's authorization changed and main is reading it again: from now
   * until {@link resume} with the returned token, no command is sent, a host
   * event ends its connection (the next Connect replays it) and work in
   * flight waits for the decision before anything is handed back. Null when
   * the feature is off. A newer suspension replaces the token.
   */
  suspend(): number | null {
    if (!this.owner) return null;
    this.suspensions += 1;
    if (this.suspension) {
      this.suspension.token = this.suspensions;
    } else {
      let release!: () => void;
      const settled = new Promise<void>(resolve => (release = resolve));
      this.suspension = { token: this.suspensions, settled, release };
    }
    return this.suspensions;
  }

  /**
   * The revalidation started with `token` finished. Only the newest decides:
   * the owner resumes only if the authorizer still entitles it; otherwise the
   * admission ends.
   */
  resume(token: number): void {
    const suspension = this.suspension;
    if (!suspension || suspension.token !== token) return;
    this.suspension = null;
    try {
      if (this.owner && !this.deps.authorizer.entitled(this.owner)) this.invalidate(true, "not-entitled");
      else {
        this.publish();
        this.deliverHeldPairings();
      }
    } finally {
      // Released even when the host list can't be published: each waiter checks the generation and owner itself.
      suspension.release();
    }
    this.tellHandouts();
    for (const hostId of this.sessions.keys()) {
      void this.bringBack(hostId);
      // Nothing could be shown meanwhile.
      void this.deps.handouts?.again(hostId).catch(() => {});
      void this.deps.github?.connected(hostId);
    }
  }

  /** Whether the revalidation started with `token` is still the one main is waiting on. */
  suspendedBy(token: number): boolean {
    return this.suspension?.token === token;
  }

  /**
   * An account session was retired: signed out, revoked or replaced. Only
   * the owner's own session ends the admission; retiring a parked account
   * leaves the active one connected.
   */
  sessionRetired(retired: RemoteHostsIdentity): void {
    this.retiring.delete(identityKey(retired));
    if (sameIdentity(this.owner, retired)) this.invalidate(true, "account-changed");
    else this.accountChanged();
  }

  /**
   * As for Cloud: once main holds no sign-in of an account, what this app saved of its chats and workspace names on other
   * computers goes. Its pairings, keys and unsent messages stay: an app that was offline can't tell a sign-out from a
   * sign-in that ran out, and unsent messages have no other copy. Needs no admission.
   */
  forgetSavedOf(account: string): void {
    if (this.deps.signedIn?.(account) !== false) return;
    try {
      this.deps.forgetSaved?.(account);
    } catch {
      console.warn("[remote-hosts] What a signed-out account saved could not be removed");
    }
  }

  /**
   * The active account session is about to be signed out. Its admission ends
   * now, and no window can re-enable it for that session until main holds
   * another one.
   */
  signingOut(): void {
    const identity = this.deps.identity();
    if (!identity) return;
    this.retiring.add(identityKey(identity));
    if (sameIdentity(this.owner, identity)) this.invalidate(true, "account-changed");
  }

  /**
   * A sign-out of `identity` failed and its session is still the one main
   * holds: the block ends, so a window may enable again. The admission it
   * ended stays ended, and the role is read afresh first.
   */
  signOutFailed(identity: RemoteHostsIdentity): void {
    if (sameIdentity(this.deps.identity(), identity)) this.retiring.delete(identityKey(identity));
  }

  /**
   * Ends the admission: every admission in progress and every session stop
   * now, so an immediate re-enable starts fresh under a new generation.
   * Pairings, keys, pins and uncertain-send notices are the controller's and stay.
   */
  private invalidate(tell: boolean, why: Extract<HungUp, "turned-off" | "not-entitled" | "window-ended" | "account-changed">): void {
    const owner = this.owner;
    if (this.sessions.size) logHungUp(null, why);
    this.generation += 1;
    this.owner = null;
    const suspension = this.suspension;
    this.suspension = null;
    // Work waiting on a revalidation wakes to the new generation and is dropped.
    suspension?.release();
    const controller = this.controller;
    this.controller = null;
    this.local?.stop.abort();
    this.local = null;
    this.localOnly = false;
    this.sessions.clear();
    this.watched = new Set();
    this.setView(undefined, false);
    this.draftStreams.clear();
    this.organizations.clear();
    this.namedBy.clear();
    this.shown.clear();
    this.kept.clear();
    for (const { stop } of this.tries.values()) stop.abort();
    this.tries.clear();
    this.outages.clear();
    this.lastPublished = undefined;
    this.offline = false;
    this.missedNetwork = false;
    clearInterval(this.networkTimer);
    this.networkTimer = undefined;
    clearTimeout(this.expiry);
    clearTimeout(this.endingAsk);
    clearTimeout(this.filesSweep);
    this.filesSweep = undefined;
    this.uploads.clear();
    for (const { writer } of this.writers.values()) void writer.abandon().catch(() => {});
    this.writers.clear();
    // A pairing waiting on the owner's answer is answered no; shutdown below stops every pairing at whatever step it is.
    const pairings = [...this.pairings.values()];
    this.pairings.clear();
    for (const run of pairings) {
      run.answer?.(false);
      run.stop.abort();
    }
    this.deps.hostsChanged?.(null);
    this.deps.cloudQuestions?.seated();
    controller?.shutdown();
    this.deps.registrations?.stop();
    this.deps.notices?.clear();
    // Another account in front is no sign-out.
    this.deps.pages?.leave(!!owner && (this.retiring.has(identityKey(owner)) || this.deps.signedIn?.(owner.account) === false));
    // Only a document that still exists is told; a reloaded or closed one gets nothing.
    if (owner && tell) this.deps.emit(owner, { kind: "hosts", enabled: false, hosts: [] });
  }

  private current(): RemoteHostController | null {
    if (!this.owner) return null;
    this.controller ??= this.withPages(this.owner.account, this.deps.controller(this.owner.account));
    return this.controller;
  }

  private withPages(account: string, controller: RemoteHostController | null): RemoteHostController | null {
    const { pages } = this.deps;
    if (!controller || !pages) return controller;
    controller.clearPages = hostId => pages.clear(account, hostId);
    // A list of computers that can't be read says nothing about which ones are left.
    try { pages.keep(account, controller.paired().map(host => host.hostId)); } catch { /* Tried again at the next start. */ }
    return controller;
  }

  /** Whose pages the window's document may open and drive. Also while the account is read again: a page must still get out of the way. */
  pageOwner(caller: RemoteHostsCaller): RemoteHostsOwner | null { return this.owns(caller) ? this.owner : null; }

  /** Whether the workspace is closed off there for this person, with ports of its own. */
  async closedOff(account: string, hostId: string, workspaceId: string): Promise<boolean> {
    const caller = this.owner?.account === account ? this.ownerCaller() : null;
    const answer = caller && await this.read(caller, hostId, "workspace.access", { kind: "workspace", hostId, workspaceId }, {});
    if (answer?.ok) return (answer.result as RemoteWorkspaceAccess).may.terminal === "isolated";
    throw new PageRefused(answer?.reason === "unknown-workspace" ? "no-workspace" : answer?.reason === "not-available" ? "unavailable" : "offline");
  }

  /** Whether this person may open pages of that workspace now, by the same answer as each connection gets. It fails with a {@link PageRefused}. */
  async mayOpenPages(account: string, hostId: string, workspaceId: string): Promise<void> { await (await this.pageLine(account, hostId)).allowed(workspaceId); }

  /** The line for pages on a computer that this account is connected to now. */
  async pageLine(account: string, hostId: string): Promise<PageLine> {
    const session = this.owner?.account === account ? this.sessions.get(hostId) : undefined;
    if (!session || session.closed) throw new PageRefused("offline");
    return session.pages();
  }

  private reader(hostId: string): RemoteNoticeReader {
    return { account: this.owner?.account ?? "", controllerId: this.current()?.paired().find(host => host.hostId === hostId)?.controllerId };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Whether the host's confirmed grant has lapsed (or the host is no longer paired). */
  private lapsed(hostId: string): boolean {
    const host = this.controller?.paired().find(entry => entry.hostId === hostId);
    return !host || (host.grant.expiresAt !== undefined && host.grant.expiresAt <= this.now());
  }

  /**
   * Emits to the owner only while the generation the work started under is
   * current and the owner's account session is still the one main holds. An
   * account change main has not announced yet drops the event and ends the
   * admission itself. True when it was emitted.
   */
  private emitFrom(generation: number, event: RemoteHostsEvent): boolean {
    if (this.generation !== generation || !this.owner || this.suspension) return false;
    if (!this.ownerCurrent()) {
      // Not from inside the host's callback: the shutdown it causes closes that same session.
      queueMicrotask(() => this.accountChanged());
      return false;
    }
    this.deps.emit(this.owner, event);
    return true;
  }

  /**
   * Refuses a host event or sync by throwing, so the controller ends the
   * connection without moving its cursor past it. An account change main has
   * not announced yet also ends the admission.
   */
  private undeliverable(): never {
    if (this.owner && !this.ownerCurrent()) queueMicrotask(() => this.accountChanged());
    throw new Error("revalidating");
  }

  private publish(): void {
    if (this.suspension) return;
    const hosts = this.views();
    if (!this.localOnly && hosts.some(host => host.carrier !== "local")) this.watchNetwork();
    else {
      clearInterval(this.networkTimer);
      this.networkTimer = undefined;
    }
    this.letGo(hosts);
    this.toldExpiries = this.expiries(hosts.map(host => host.hostId));
    this.watchExpiry();
    if (!isDeepStrictEqual(this.lastPublished, hosts) && this.emitFrom(this.generation, { kind: "hosts", enabled: true, hosts }))
      this.lastPublished = hosts;
    this.deps.hostsChanged?.(hosts.length > 0);
    this.deps.cloudQuestions?.seated();
  }

  /** What a computer offers. An older one has no such list. Null: it can't be read now, which says nothing. */
  private async offers(hostId: string) {
    const caller = this.ownerCaller(), reply = caller ? await this.read(caller, hostId, REMOTE_OPERATION_CATALOG_READ, undefined, {}) : refuse("feature-off");
    if (!reply.ok && reply.reason !== "not-available") return null;
    const catalog = reply.ok ? OperationCatalogSchema.safeParse(reply.result).data : undefined;
    return (names: readonly string[], revision: number) => !!catalog && names.every(name => catalog.operations.some(row => row.operation === name && row.state === "available" && row.revision >= revision));
  }

  /** The person's computers for work that an agent hands over. Empty while nobody is admitted, or their role is read again. */
  handoverHosts(): HandoverHosts & Pick<HandoutCarrierDeps, "owners" | "dates"> & { asks: HandoutCarrierDeps["offers"] } {
    const as = <T>(run: (caller: RemoteHostsCaller) => Promise<T>) => { const caller = this.ownerCaller(); return caller ? run(caller) : Promise.resolve(refuse("feature-off")); };
    const offers = (hostId: string) => this.offers(hostId);
    const work = ["agent.handover", "agent.handoverApart"];
    return {
      list: () => {
        const caller = this.ownerCaller();
        return caller ? this.hosts(caller).hosts.map(({ hostId, name, connected, grant, repositoryLabels }) => ({ hostId, name, online: connected, repositories: grant.repositories, labels: repositoryLabels })) : [];
      },
      takes: async hostId => (await offers(hostId))?.(work, 1) ?? null,
      carries: async hostId => (await offers(hostId))?.(work, 2) ?? null,
      findsModels: async hostId => (await offers(hostId))?.(work, 3) ?? null,
      asks: async hostId => {
        const has = await offers(hostId);
        return has ? has(["handout.open", "handout.press", "handout.answer"], 1) ? { follows: has(["handout.open"], 2), cloud: has(["handout.open"], 3), ends: has(["handout.open"], 4), goOn: has(["handout.open"], 5) } : null : undefined;
      },
      dates: async hostId => (await offers(hostId))?.(["agent.handoverState"], 2) ?? false,
      owners: async () => {
        const { owner } = this;
        return owner ? this.deps.registrations?.owners?.(this.current()?.paired() ?? [], { account: owner.account, session: owner.session }) : undefined;
      },
      operate: (hostId, operation, destination, params) => as(caller => this.operate(caller, hostId, operation, destination, params)),
      read: (hostId, operation, destination, params) => as(caller => this.read(caller, hostId, operation, destination, params)),
      pending: hostId => as(caller => this.pending(caller, hostId)),
      status: (hostId, operationId) => as(caller => this.checkStatus(caller, hostId, operationId)),
    };
  }

  /** The person's computers for {@link GithubStandings}. */
  githubHosts(): GithubStandingsDeps["hosts"] {
    return {
      connected: () => [...this.sessions.keys()],
      show: async hostId => await this.sessions.get(hostId)?.githubThere(),
      allow: async (hostId, project) => await this.sessions.get(hostId)?.letGithub(project) ?? false,
      agreed: async (hostId, repository, ask) => await this.sessions.get(hostId)?.agreedGithub(repository, ask) ?? false,
    };
  }

  /** The person's computers for {@link ComputersFollow}. */
  followHosts(): ComputersFollowDeps["hosts"] {
    return {
      connected: () => [...this.sessions.keys()],
      show: async hostId => (await this.offers(hostId))?.(["hostUpdate.start"], 2) ? await this.sessions.get(hostId)?.updateThere() ?? null : null,
      follow: async hostId => { await this.sessions.get(hostId)?.followApp(); },
    };
  }

  private githubUsed(hostId: string, repositoryId: string | undefined): void {
    if (repositoryId) void this.deps.github?.used(hostId, repositoryId).catch(() => {});
  }

  /** The computer that the window's dialog added last. Only that dialog gives the person's word for what is there. */
  private justAdded: { hostId: string; generation: number } | null = null;

  /** `shown`: the person has seen what the first call answered. */
  async githubAdded(caller: RemoteHostsCaller, hostId: string, shown: boolean): Promise<string[]> {
    const { justAdded } = this, { github } = this.deps;
    if (!github || this.refusal(caller) || justAdded?.hostId !== hostId || justAdded.generation !== this.generation) return [];
    if (!shown) return github.first(hostId);
    this.justAdded = null;
    await github.shown(hostId);
    return [];
  }

  /** Where {@link HandoutCarrier} shows its questions: in the chat that asks. */
  readonly handoutCards = {
    show: (card: ComputerHandoutCard) => {
      this.handouts.set(card.askId, card);
      this.tellHandouts();
      this.deps.notices?.handout(card);
    },
    goOn: (question: HandoutGoOn & { hostId: string }) => {
      this.goOns.set(question.askId, question);
      this.tellHandouts();
      this.deps.notices?.goOn(question);
    },
    over: (askId: string) => {
      const card = this.handouts.get(askId) ?? this.goOns.get(askId);
      if (!card) return;
      this.handouts.delete(askId);
      this.goOns.delete(askId);
      this.tellHandouts();
      this.deps.notices?.answered(card.hostId, askId);
    },
  };

  tellHandouts(): void {
    const { handouts, cloudQuestions } = this.deps;
    if (handouts || cloudQuestions)
      this.emitFrom(this.generation, { kind: "handouts", cards: [...this.handouts.values(), ...cloudQuestions?.cards() ?? []], elsewhere: cloudQuestions?.elsewhere() ?? [], goOn: [...this.goOns.values(), ...cloudQuestions?.goesOn() ?? []] });
  }

  /** Whom an answer to a question from Zeros is signed as. */
  cloudSeat(): CloudSeat | null {
    const { owner } = this, controller = this.current();
    return owner && !this.localOnly ? { account: owner.account, session: owner.session, computers: (controller?.paired() ?? []).map(host =>
      ({ hostId: host.hostId, name: this.nameOf(host), deviceKey: host.controllerKey, labels: controller!.repositoryLabels(host.hostId) })) } : null;
  }
  signHandover: ConstructorParameters<typeof CloudQuestions>[0]["sign"] = async (...input) => await this.current()?.handoverAnswer(...input) ?? null;

  /** What the person pressed on such a card. */
  async pressHandout(caller: RemoteHostsCaller, askId: string, yes: boolean, always = false): Promise<RemoteCallResult> {
    const { handouts, cloudQuestions } = this.deps;
    return this.refusal(caller) ?? { ok: true, result: await (cloudQuestions?.has(askId) ? cloudQuestions.press(askId, yes, always) : handouts?.press(askId, yes)) ?? "over" };
  }

  /** What the window lets go of has nothing a replay could go on from: it would ask for a second connection. */
  private letGo(hosts: readonly RemoteHostView[]): void {
    const controller = this.current(), paired = controller?.paired() ?? [];
    for (const [hostId, alias] of this.kept) {
      const view = hosts.find(host => host.hostId === hostId);
      if (view?.reconnects && !view.expired && !view.unconfirmed && paired.some(host => host.hostId === hostId && host.pairingAlias === alias)) continue;
      this.kept.delete(hostId);
      controller?.requireSnapshot(hostId);
    }
  }

  /** Beside the app's own Local workspaces, which are "This Mac" too. */
  private nameOf({ carrier, label }: PairedHost): string {
    return carrier === "local" && label === LOCAL_LABEL ? (this.deps.setupName ?? offeredComputerName)() ?? label : label;
  }

  private views(): RemoteHostView[] {
    const controller = this.current();
    if (!controller) return [];
    const reconnects = controller.reconnects.aliases(), noAccess = controller.noAccess.aliases(), takenOff = controller.takenOff.aliases();
    return controller.paired().map(host => {
      const status = controller.status(host.hostId);
      const connected = status.connected && this.sessions.has(host.hostId);
      const prior = this.outages.get(host.hostId);
      const outage = prior?.alias === host.pairingAlias ? prior : undefined;
      const state = status.reading?.state;
      const ended = state === "access-revoked" || state === "access-expired";
      const transientFull = state === "relay-full" && (outage?.fullStreak ?? 0) < 3;
      const recovering = !connected && !ended && outage?.recovering && !this.offline;
      const cause = host.carrier === "local" ? undefined : this.offline ? "offline" : !connected ? outage?.cause : undefined;
      return {
        hostId: host.hostId,
        name: this.nameOf(host),
        hostKeyFingerprint: deviceKeyFingerprint(host.hostKey),
        ...(host.carrier !== "ssh"
          ? { carrier: host.carrier, sshKeyFingerprint: null }
          : { sshKeyFingerprint: sshKeyFingerprint(selectedSsh(host).expectedPin.key) }),
        lastSeen: host.lastSeen,
        repositoryLabels: controller.repositoryLabels(host.hostId),
        connected,
        state: connected ? null : ended ? state : outage?.warning ?? (transientFull ? "unreachable" : state ?? null),
        ...(recovering && { recovering: true as const }),
        ...(cause && { cause }),
        ...(!connected && reconnects.includes(host.pairingAlias) && status.reading?.retryAt !== undefined ? { retryAt: status.reading.retryAt } : {}),
        grant: {
          repositories: Object.fromEntries(Object.entries(host.grant.repositories).map(([id, caps]) => [id, [...caps]])),
          ...(host.grant.expiresAt === undefined ? {} : { expiresAt: host.grant.expiresAt }),
        },
        pairing: pairingRevision(host),
        ...((connected ? this.history.savesFor(host.hostId) : this.history.opensFor(host.hostId)) && { savesHistory: true as const }),
        ...(this.history.prohibits(host.hostId) && { historyProhibited: true as const }),
        ...(this.organizations.has(host.hostId) && { organizationId: this.organizations.get(host.hostId)! }),
        ...(this.expired(host.hostId) && { expired: true as const }),
        ...(this.unconfirmed(host.hostId) && { unconfirmed: true as const }),
        ...(noAccess.includes(host.pairingAlias) && { noAccess: true as const }),
        ...(takenOff.includes(host.pairingAlias) && { takenOff: true as const, ...endedBy(controller.endings.of(host.pairingAlias)) }),
        ...(reconnects.includes(host.pairingAlias) && { reconnects: true as const }),
        // One on this Mac has no such mark: keepLocal connects it again by itself.
        ...((reconnects.includes(host.pairingAlias) || host.carrier === "local") && !connected && status.reading?.cause === "remote-access-paused" && { paused: true as const }),
      };
    });
  }

  hosts(caller: RemoteHostsCaller): { enabled: boolean; revalidating?: true; hosts: RemoteHostView[] } {
    // The owner's list while its role is read again is unknown, not empty: the window keeps the one it last had.
    if (this.owner && this.owns(caller) && this.suspension) return { enabled: true, revalidating: true, hosts: [] };
    if (this.refusal(caller)) return { enabled: false, hosts: [] };
    return { enabled: true, hosts: this.views() };
  }

  /**
   * How admission starts: the owner's explicit Connect, or {@link keepLocal}
   * for the host on this computer. Allowed
   * under an expired grant, so a grant the host renewed is discovered; the
   * host decides admission and the views show the grant it confirmed.
   */
  async connect(caller: RemoteHostsCaller, hostId: string): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    // At the press, not once connected: a Disconnect meanwhile has the last word.
    this.setReconnects(hostId, true);
    this.tries.get(hostId)?.stop.abort();
    this.tries.delete(hostId);
    const { generation } = this;
    this.asking.add(hostId);
    // The computer's own signed word, from an earlier connection.
    const told = this.current()?.status(hostId).reading?.state === "access-revoked";
    try {
      void this.watchAccess(hostId);
      const reply = await this.reach(caller, hostId), controller = this.current();
      // Relay's word is all a computer that was removed can leave behind. "Ended": the host turned this device away before Relay heard of it.
      if (!reply.ok && controller && this.generation === generation &&
          ACCESS_GONE.has(controller.status(hostId).reading?.cause ?? "")) {
        if (told) this.endAccess(controller, hostId);
        if (told || await this.removedAtZeros(hostId)) return refuse("access-revoked");
      }
      if (!reply.ok && this.generation === generation) this.comeBack(hostId, 1);
      return reply;
    } finally {
      this.asking.delete(hostId);
    }
  }

  locked(locked: boolean): void {
    this.screenLocked = locked;
    this.setView(this.visibleChats, this.hidden);
  }

  private focusFor(hostId: string): RemoteChatFocus {
    if (!this.visibleChats) return null;
    if (this.away) return [];
    return this.visibleChats.filter(c => c.hostId === hostId).map(({ workspaceId, chatId }) => ({ workspaceId, chatId }));
  }

  private setView(chats: VisibleChat[] | undefined, hidden: boolean): void {
    this.hidden = hidden;
    const before = this.visibleChats;
    this.visibleChats = chats;
    if (!before && !chats) return;
    if (chats && (hidden || this.screenLocked)) {
      if (!this.away) this.awayTimer ??= setTimeout(() => {
        this.awayTimer = undefined;
        this.away = true;
        this.sendView();
      }, SCREEN_AWAY_MS);
    } else {
      clearTimeout(this.awayTimer);
      this.awayTimer = undefined;
      this.away = false;
    }
    this.sendView();
  }

  private sendView(): void {
    for (const [id, session] of this.sessions)
      if (session.host.carrier !== "local") void session.focus(this.focusFor(id));
  }

  /** Also while the role is read again: the window says it once. */
  watch(caller: RemoteHostsCaller, hostIds: readonly string[], focus?: VisibleChat[], hidden = false): RemoteCallResult {
    if (!this.owns(caller)) return refuse(this.owner ? "not-authorized" : "feature-off");
    this.setView(focus, hidden);
    const before = this.watched;
    this.watched = new Set(hostIds);
    for (const [hostId, session] of this.sessions) session.watch(this.watched.has(hostId));
    // Somebody came back to its work: no long wait, and no second try right after the last.
    for (const hostId of hostIds) {
      const { idle, turn } = this.tries.get(hostId) ?? {};
      if (before.has(hostId) || this.outages.get(hostId)?.refused || this.sessions.has(hostId) || idle === undefined || turn! <= 2) continue;
      this.comeBack(hostId, this.now() - idle < RECONNECT_WAITS_MS[2] ? 2 : 0);
    }
    return { ok: true };
  }

  /** Ends the connection and keeps the pairing and what is saved here. The app connects again only after a Connect. */
  disconnect(caller: RemoteHostsCaller, hostId: string): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const host = controller.paired().find(entry => entry.hostId === hostId);
    if (!host) return refuse("not-paired");
    if (host.carrier === "local") return refuse("not-available");
    const kept = this.setReconnects(hostId, false);
    this.tries.get(hostId)?.stop.abort();
    this.outages.delete(hostId);
    this.disconnects.set(hostId, (this.disconnects.get(hostId) ?? 0) + 1);
    this.sessions.delete(hostId);
    controller.disconnect(hostId);
    controller.requireSnapshot(hostId);
    this.publish();
    return kept ? { ok: true } : refuse("unavailable");
  }

  private async reach(caller: RemoteHostsCaller, hostId: string): Promise<RemoteCallResult> {
    const { generation, suspensions } = this, ended = this.disconnects.get(hostId);
    let reply = await this.dial(caller, hostId);
    // Zeros may be listing this device right now: the owner's Connect goes on then, instead of having to be made again.
    for (const ms of LISTED_WAITS_MS) {
      if (reply.ok || reply.reason !== "device-not-listed" || !["listed", "held"].includes(await this.registerDevice(hostId) ?? "")) return reply;
      await new Promise(resolve => setTimeout(resolve, ms));
      if (this.generation !== generation || this.suspensions !== suspensions) return this.refusal(caller) ?? refuse("revalidating");
      if (this.disconnects.get(hostId) !== ended) return refuse("not-connected");
      reply = await this.dial(caller, hostId);
    }
    return reply;
  }

  /** Lets Zeros know this device for an enrolled host (device-registration.ts). Only a Connect the host refused for it waits for it. */
  private async registerDevice(hostId: string): Promise<string | undefined> {
    const { registrations } = this.deps, { owner } = this, controller = this.current();
    const host = controller?.paired().find(entry => entry.hostId === hostId);
    if (!registrations || !owner || !controller || !host) return;
    const outcome = await registrations.start(host, { account: owner.account, session: owner.session }, input => controller.machineProof(hostId, input), name => this.takeNames(controller, { [hostId]: name }));
    if (outcome === "listed" || outcome === "held") this.setListed(controller, host.pairingAlias);
    if (outcome === "listed") {
      try { controller.listed.register(owner.session, host.pairingAlias, controller.paired().map(entry => entry.pairingAlias)); } catch { /* Registered again at the next start. */ }
      this.deps.cloudQuestions?.listed();
    }
    return outcome;
  }

  /** As Zeros lists them now. Until it does, a computer has the name it was added under. */
  private takeNames(controller: RemoteHostController, names: Record<string, string>): void {
    try {
      const changed = controller.paired().filter(({ hostId, pairingAlias }) => names[hostId] && controller.nameListed(pairingAlias, names[hostId]));
      if (changed.length && this.current() === controller) this.publish();
    } catch { /* Said again at the next start. */ }
  }

  /**
   * Once for each sign-in: Zeros removes this device from its computers when that sign-in is signed out from elsewhere.
   * And until this Mac's own computer has its name.
   */
  private registerSignIn(hostId: string): void {
    const { owner } = this, controller = this.current(), host = controller?.paired().find(entry => entry.hostId === hostId);
    if (this.deps.registrations && owner && controller && host && (!controller.listed.registered(owner.session, host.pairingAlias) || (host.carrier === "local" && host.label === LOCAL_LABEL)))
      void this.registerDevice(hostId);
  }

  private setListed(controller: RemoteHostController, alias: string): void {
    try { controller.listed.add(alias, controller.paired().map(host => host.pairingAlias)); } catch { /* Said again with Zeros' next answer. */ }
  }

  /** Whether Zeros took this pairing off its list. Without an answer, or where it never was on it, nobody knows. */
  private async removedAtZeros(hostId: string): Promise<boolean> {
    const { generation, owner } = this, controller = this.current(), { registrations } = this.deps;
    const host = controller?.paired().find(entry => entry.hostId === hostId);
    if (!owner || !controller || !host || !registrations?.standing || this.localOnly || !controller.listed.has(host.pairingAlias)) return false;
    const standing = await registrations.standing([host], { account: owner.account, session: owner.session }).catch(() => undefined);
    if (!standing || standing.confirmed.includes(hostId) || this.generation !== generation || this.sessions.has(hostId) ||
        !controller.paired().some(entry => entry.pairingAlias === host.pairingAlias)) return false;
    this.endAccess(controller, hostId, standing.gone.includes(hostId) ? "gone" : "device");
    return true;
  }

  private endAccess(controller: RemoteHostController, hostId: string, who?: Turned): void {
    controller.accessRevoked(hostId);
    this.accessEnded(hostId, { state: "access-revoked" }, who);
    this.tries.get(hostId)?.stop.abort();
    this.tries.delete(hostId);
    this.publish();
  }

  private async dial(caller: RemoteHostsCaller, hostId: string): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const host = controller.paired().find(entry => entry.hostId === hostId);
    if (!host) return refuse("not-paired");
    if (this.localOnly && host.carrier !== "local") return refuse("entitlement-unknown");
    if (host.carrier !== "local" && !this.canDial()) return refuse("not-connected");
    const existing = this.sessions.get(hostId);
    if (existing && host.grant.expiresAt !== undefined && host.grant.expiresAt <= this.now()) {
      // Admitted under a grant that has lapsed: only a fresh admission can show whether the host renewed it.
      this.sessions.delete(hostId);
      existing.close();
    }
    const generation = this.generation;
    const suspensions = this.suspensions;
    const ended = this.disconnects.get(hostId);
    // An earlier Connect for this host that a revalidation has since invalidated is never joined (a gate change
    // already ended it, with its controller): it is refused and closed by its own caller, so this one waits for it.
    // The wait never renews this request: it goes on only under the generation, owner and revalidation count it
    // began with, so a gate turned off and on again meanwhile needs a new explicit Connect.
    for (let earlier = this.connecting.get(hostId);
      earlier && earlier.generation === generation && earlier.suspensions !== suspensions;
      earlier = this.connecting.get(hostId)) {
      await earlier.done;
      if (this.generation !== generation) return refuse("feature-off");
      const changed = this.refusal(caller);
      if (changed) return changed;
      if (this.suspensions !== suspensions) return refuse("revalidating");
      if (this.disconnects.get(hostId) !== ended) return refuse("not-connected");
    }
    let handedOut = false, askedForFocus = false;
    /**
     * Whether this attempt may still deliver or act: the same generation, the
     * same owner under the account session main holds now, no revalidation
     * running, and (until the session is handed out) none started since the
     * attempt began.
     */
    const valid = () =>
      this.generation === generation && this.owns(caller) && this.suspension === null && (handedOut || this.suspensions === suspensions) &&
      this.disconnects.get(hostId) === ended;
    /** Content the host sent is handed over only under a grant that has not lapsed; a Connect can still find a renewed one. */
    const deliverable = () => valid() && !this.lapsed(hostId);
    let finish!: () => void;
    const done = new Promise<void>(resolve => (finish = resolve));
    const entry = { generation, suspensions, done };
    this.connecting.set(hostId, entry);
    // This connection's stream: its sync is delivery 0 and each event delivered after it the next number.
    const stream = randomUUID();
    let delivered = 0;
    let outcome: Awaited<ReturnType<RemoteHostController["connect"]>>;
    this.history.connecting(hostId);
    try {
      outcome = await controller.connect(hostId, {
        announce: APP_SESSION_CAPABILITIES,
        focus: () => {
          askedForFocus = host.carrier !== "local" && !!this.visibleChats;
          return askedForFocus ? this.focusFor(hostId) : null;
        },
        onFocus: chats => {
          if (deliverable()) this.emitFrom(generation, { kind: "focus", hostId, stream, chats });
        },
        onEvent: (event, cursor) => {
          // Thrown, not dropped: the controller ends this connection without moving past the event, so the next Connect replays it.
          if (this.generation === generation && !deliverable()) this.undeliverable();
          const seq = delivered + 1;
          const order = { bootId: cursor.bootId, sequence: cursor.sequence };
          // Numbered only once emitted: nothing dropped here leaves a gap the window would read as lost.
          if (this.emitFrom(generation, { kind: "event", hostId, stream, seq, order, event })) {
            delivered = seq;
            this.deps.notices?.event(hostId, this.reader(hostId), event);
          }
          void this.prompts.receive(hostId, event);
          if (event.kind === "done") this.deps.handedOn?.ended(hostId, event.workspaceId, event.chatId);
        },
        // The list names what the host allows now. A revalidation publishes it again when it ends.
        onGrant: () => { if (this.generation === generation) this.publish(); },
        onSync: sync => {
          // Refused the same way: the controller installs nothing and keeps its cursor, so the next Connect syncs again.
          // A revalidation that started and already ended while the snapshot was held still invalidates it.
          if (this.generation === generation && !deliverable()) this.undeliverable();
          delivered = 0;
          for (const row of sync.snapshot?.workspaces ?? []) if (row.access) this.shown.set(`${hostId}/${row.workspaceId}`, row.access.accessRevision);
          if (this.emitFrom(generation, {
            kind: "sync", hostId, stream, seq: 0, mode: sync.mode, snapshot: sync.snapshot ? snapshotView(sync.snapshot) : null, requests: sync.requests,
          })) this.deps.notices?.sync(hostId, this.reader(hostId), this.nameOf(host), sync.snapshot, sync.requests);
        },
        onAccess: access => {
          if (this.generation === generation) void this.accessMoved(hostId, { ...access, pairingAlias: host.pairingAlias });
        },
        onHandout: frame => { if (this.generation === generation && this.sessions.has(hostId)) this.deps.handouts?.frame(hostId, frame); },
        onAnswered: requestId => {
          if (this.generation !== generation) return;
          this.deps.notices?.answered(hostId, requestId);
          this.emitFrom(generation, { kind: "answered", hostId, stream, requestId });
        },
        onWorkspaces: (rows, known) => this.generation === generation && this.wasAway(hostId, rows, known),
        // Checked by the controller at the moment of sending, after any wait the send made (such as sealing its notice),
        // and before each step of the admission itself: the challenge's answer and the catch-up requests.
        mayDispatch: valid,
        pendingRevalidation: () => this.generation === generation ? this.suspension?.settled : undefined,
      });
    } finally {
      if (this.connecting.get(hostId) === entry) this.connecting.delete(hostId);
      finish();
    }
    if (this.generation !== generation || !this.owns(caller)) {
      if (outcome.ok) outcome.session.close();
      return refuse("feature-off");
    }
    if (this.disconnects.get(hostId) !== ended) {
      if (outcome.ok) outcome.session.close();
      return refuse("not-connected");
    }
    if (!outcome.ok && remoteHostStateBlocksExecution(outcome.reading.state)) {
      this.draftStreams.delete(hostId);
      this.deps.notices?.lost(hostId);
    }
    if (!outcome.ok) this.accessEnded(hostId, outcome.reading);
    if (this.suspensions !== suspensions) {
      // A revalidation started while it connected: its sync may have been dropped, so this session is never handed out.
      if (outcome.ok) outcome.session.close();
      return refuse("revalidating");
    }
    if (!outcome.ok) {
      if (host.carrier !== "local" && !this.counted.has(outcome)) {
        this.counted.add(outcome);
        const outage = this.outage(hostId, host.pairingAlias);
        const { state, cause } = outcome.reading;
        if (state === "device-key-changed" || state === "ssh-key-changed") outage.warning = state;
        outage.fullStreak = state === "relay-full" ? outage.fullStreak + 1 : 0;
        const settled = state === "relay-full" ? outage.fullStreak >= 3 :
          state !== "unreachable" || remoteHostRefused(outcome.reading) || cause === "remote-access-paused" || ++outage.failures >= 3;
        if (settled) {
          outage.recovering = false;
          if (cause === "relay-host-offline" || cause === "relay-host-stale" || cause === "relay-unavailable" || cause === "relay-disconnected" || cause === "update-required")
            outage.cause = cause;
          else delete outage.cause;
        }
      }
      this.publish();
      // Zeros may have ended this access meanwhile, which cut the try short.
      const now = controller.status(hostId).reading, { state, cause } = now?.state === "access-revoked" ? now : outcome.reading;
      // An enrolled host's own word on this device's person, which only it can give.
      return refuse(remoteHostStateBlocksExecution(state) || state === "relay-full" || state === "relay-allowance-used" ? state : cause !== undefined && Object.hasOwn(REMOTE_AUTHORITY_REFUSALS, cause) ? cause : "not-connected");
    }
    const { session } = outcome;
    handedOut = true;
    if (this.sessions.get(hostId) !== session) {
      this.sessions.set(hostId, session);
      this.outages.delete(hostId);
      // The view may have changed while the connection was catching up.
      if (askedForFocus || (this.visibleChats && host.carrier !== "local")) void session.focus(this.focusFor(hostId));
      session.watch(this.watched.has(hostId));
      this.kept.delete(hostId);
      this.setOverdue(hostId, false);
      this.setTakenOff(hostId, false);
      try { controller.endings.set(host.pairingAlias, undefined, controller.paired().map(entry => entry.pairingAlias)); } catch { /* Shown only with the mark above. */ }
      if (!session.enrolled) {
        this.organizations.set(hostId, null);
        this.history.unenrolled(hostId);
        controller.overdue.answered(host.pairingAlias, undefined);
        void this.names.answered(hostId, this.now(), null).catch(() => {});
      } else this.registerSignIn(hostId);
      this.draftStreams.set(hostId, stream);
      const since = this.now();
      void session.ended.then(reading => {
        if ((this.sessions.get(hostId) ?? session) === session) this.deps.handouts?.gone(hostId);
        if (this.draftStreams.get(hostId) === stream && remoteHostStateBlocksExecution(reading.state))
          this.draftStreams.delete(hostId);
        // Only this generation's current session for the host is removed, and the window hears the state it ended in.
        if (this.generation !== generation || this.sessions.get(hostId) !== session) return;
        this.sessions.delete(hostId);
        if (remoteHostStateBlocksExecution(reading.state)) this.deps.notices?.lost(hostId);
        this.accessEnded(hostId, reading);
        if (host.carrier !== "local")
          this.outage(hostId, host.pairingAlias, reading.state === "relay-full" || reading.state === "unreachable" && !remoteHostRefused(reading) && reading.cause !== "remote-access-paused");
        this.kept.set(hostId, host.pairingAlias);
        this.publish();
        this.comeBack(hostId, this.now() - since < HELD_MS ? (this.tries.get(hostId)?.turn ?? -1) + 1 : 0);
      });
    }
    this.publish();
    // A message for a chat that was only known from what is saved here goes out under what the host says now.
    const unconfirmed = [...this.opened].some(([key, known]) => known.saved && key.startsWith(`${hostId}/`));
    void (unconfirmed ? this.promptChats(hostId).catch(() => {}).then(() => this.bringBack(hostId)) : this.bringBack(hostId));
    void this.checkHistory(hostId);
    void this.deps.handouts?.connected(hostId).catch(() => {});
    void this.deps.github?.connected(hostId);
    void this.deps.follow?.connected(hostId);
    this.deps.handedOn?.back(hostId);
    this.deps.cloudQuestions?.computerBack();
    return { ok: true };
  }

  /** A host that turned the person away isn't tried by itself again. Refused for good, the window also lets go of every workspace it opened there. */
  private accessEnded(hostId: string, reading: RemoteHostStateReading, who?: Turned): void {
    if (remoteHostRefused(reading) && !this.setReconnects(hostId, false)) {
      // The old preference can still schedule ordinary retries. Never hurry them after a refusal.
      const host = this.current()?.paired().find(entry => entry.hostId === hostId);
      if (host) this.outage(hostId, host.pairingAlias).refused = true;
    }
    const { state, cause } = reading;
    if (cause === "directory-expired") this.setOverdue(hostId, true);
    if (state !== "access-revoked" && cause !== "not-a-member") return;
    void this.turnedAway(hostId, who ?? (cause === "not-a-member" ? "person" : undefined));
    this.dropAll(hostId);
  }

  private noteShown(hostId: string, workspaceId: string, accessRevision: string): void {
    const key = `${hostId}/${workspaceId}`;
    if (!this.shown.has(key)) this.shown.set(key, accessRevision);
  }

  /** What this device may no longer see goes first. True: nothing else moved, so what the window has can go on. */
  private wasAway(hostId: string, rows: RemoteWorkspaceList["workspaces"], known: ReadonlyMap<string, string>): boolean {
    const now = new Map(rows.map(row => [row.workspaceId, row])), removed = [...known.keys()].filter(workspaceId => !now.has(workspaceId));
    const changed = rows.flatMap(({ workspaceId, access }) => access && known.has(workspaceId) && this.shown.get(`${hostId}/${workspaceId}`) !== access.accessRevision
      ? [{ workspaceId, accessRevision: access.accessRevision }] : []);
    void this.accessMoved(hostId, { changed, removed });
    return !changed.length && rows.every(row => known.get(row.workspaceId) === row.repository.repositoryId);
  }

  private async accessMoved(hostId: string, access: Pick<RemoteAccessFrame, "changed" | "removed"> | (RemoteAccessFrame & { pairingAlias: string })): Promise<void> {
    if ("machine" in access) {
      const before = [this.history.prohibits(hostId), this.organizations.get(hostId)];
      this.history.access(hostId, access);
      this.current()?.overdue.answered(access.pairingAlias, this.history.openUntil(hostId));
      void this.names.answered(hostId, this.now(), access.machine?.kind === "organization" ? access.expiresInMs : null).catch(() => {});
      // A computer nobody enrolled answers for no organization.
      void this.learnOrganization(hostId, access.machine?.kind ?? "personal");
      this.personNamed(hostId, access);
      if (this.sessions.has(hostId)) {
        void this.deps.github?.connected(hostId);
        void this.deps.follow?.connected(hostId);
      }
      if (this.history.prohibits(hostId) !== before[0] || this.organizations.get(hostId) !== before[1]) this.publish();
      else this.watchExpiry();
    }
    const { removed } = access, changed: string[] = [], listed: string[] = [];
    for (const { workspaceId, accessRevision } of access.changed) {
      const key = `${hostId}/${workspaceId}`;
      (this.shown.get(key) === accessRevision ? listed : changed).push(workspaceId);
      this.shown.set(key, accessRevision);
    }
    if (!access.changed.length && !removed.length) return;
    // A closed-off workspace had ports of its own, so its pages kept things apart from every other's.
    if (removed.length && this.owner) try { this.deps.pages?.clear(this.owner.account, hostId, removed); } catch { /* It goes with the computer. */ }
    for (const workspaceId of [...changed, ...removed]) {
      const key = `${hostId}/${workspaceId}`;
      this.moves.set(key, (this.moves.get(key) ?? 0) + 1);
    }
    for (const { workspaceId, accessRevision } of access.changed) {
      const known = this.opened.get(`${hostId}/${workspaceId}`);
      if (known) known.accessRevision = accessRevision;
    }
    for (const workspaceId of removed) {
      this.opened.delete(`${hostId}/${workspaceId}`);
      this.shown.delete(`${hostId}/${workspaceId}`);
    }
    this.deps.pages?.moved(hostId, changed, removed);
    void this.names.remove(hostId, removed);
    this.deps.notices?.lost(hostId, removed);
    const { generation } = this;
    // The window is told nothing while the owner's role is read again, and must still hear this.
    while (this.suspension && this.generation === generation) await this.suspension.settled;
    this.emitFrom(generation, { kind: "access", hostId, changed, removed, ...(listed.length && { listed }) });
  }

  /**
   * Runs work on the host's explicitly connected session. Never connects:
   * without a live session the call is refused, and its answer is delivered
   * only if the admission it started under still stands. A read is also
   * bound to the host session it ran on: once that session ended or was
   * replaced (the host disconnected, renewed or revoked the grant), its
   * content is dropped. An operation's or answer's outcome is still
   * delivered then, because it already happened on the host and the
   * controller settled its notice on it; an outcome that is not known keeps
   * its notice either way.
   */
  private async on(
    caller: RemoteHostsCaller, hostId: string, destination: RemoteDestination | undefined, kind: "read" | "list" | "change",
    work: (session: RemoteHostSession) => Promise<RemoteCallResult & { operationId?: string }>,
  ): Promise<RemoteCallResult & { operationId?: string }> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    if (destination !== undefined && destination.hostId !== hostId) return refuse("wrong-host");
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const host = controller.paired().find(entry => entry.hostId === hostId);
    if (!host) return refuse("not-paired");
    if (host.grant.expiresAt !== undefined && host.grant.expiresAt <= this.now()) return refuse("expired");
    const session = this.sessions.get(hostId);
    if (!session || session.closed) return refuse("not-connected");
    const generation = this.generation;
    const workspaceId = kind === "read" && destination?.kind === "workspace" ? destination.workspaceId : undefined;
    const repository = workspaceId && controller.repositoryOf(hostId, workspaceId);
    const result = await work(session);
    // A revalidation that started meanwhile decides first: nothing is handed back before a matching yes.
    // The loop's last check and the delivery check below run in one synchronous step, so a second
    // revalidation can't start between them; a helper awaited here would add that gap.
    while (this.suspension && this.generation === generation) await this.suspension.settled;
    if (this.generation !== generation || !this.owns(caller)) return refuse("feature-off");
    const changed = this.sessions.get(hostId) !== session || session.closed;
    // The grant can lapse while the call is out, with nothing else changing: checked again at delivery.
    const now = controller.paired().find(entry => entry.hostId === hostId);
    const expired = !!now && now.grant.expiresAt !== undefined && now.grant.expiresAt <= this.now();
    if (kind !== "change") {
      if (changed || !now) return refuse("host-changed");
      if (expired) return refuse("expired");
      if (!result.ok) return result;
      if (workspaceId && controller.repositoryOf(hostId, workspaceId) !== repository) return refuse("binding-changed");
      if (kind === "list" && !controller.isCurrentList(hostId, result.result as RemoteWorkspaceList)) return refuse("binding-changed");
      return result;
    }
    // The outcome happened on the host and stays; the content it carries (ids to open, rows) is dropped once access changed or lapsed.
    return changed || !now || expired ? minimalOutcome(result) : result;
  }

  /** Main supplies the live project membership. Only the paired host supplies the workspace binding. */
  private async attachChat(caller: RemoteHostsCaller, current: () => ChatAttachment | undefined, capability: "read" | "run-agent") {
    if (this.refusal(caller)) return null;
    let initial: ChatAttachment | undefined;
    try { initial = current(); } catch { return null; }
    if (!initial || initial.accountId !== this.owner?.account) return null;
    const attached = { ...initial };
    const { hostId, workspaceId, chatId, repositoryId } = attached;
    const controller = this.current();
    const session = this.sessions.get(hostId);
    const generation = this.generation;
    const stream = this.draftStreams.get(hostId);
    if (!controller?.ownsAccount(attached.accountId) || controller.repositoryOf(hostId, workspaceId) !== repositoryId ||
        !session || !stream || !Object.hasOwn(session.grant.repositories, repositoryId) ||
        !session.grant.repositories[repositoryId]!.includes(capability)) return null;
    const reply = await this.read(caller, hostId, "workspace.get", { kind: "workspace", hostId, workspaceId }, {
      promptTarget: { chatId },
    });
    if (!reply.ok || this.sessions.get(hostId) !== session || generation !== this.generation) return null;
    const target = reply.result as { repository: { repositoryId: string }; promptTarget: { bindingGeneration: number } };
    if (target.repository.repositoryId !== repositoryId) return null;
    const { profileId, controllerId: deviceId, grantEpoch } = session.principal;
    const binding = {
      placement: "remote" as const, profileId, deviceId, grantEpoch, pairingId: session.host.pairingAlias,
      bindingGeneration: target.promptTarget.bindingGeneration,
    };
    const scope = Object.freeze({ ...attached, ...binding });
    const active = () => {
      if (this.generation !== generation || this.refusal(caller) || this.controller !== controller ||
          controller.repositoryOf(hostId, workspaceId) !== repositoryId ||
          this.draftStreams.get(hostId) !== stream || this.connecting.has(hostId)) return;
      const selected = current();
      if (!selected) return;
      const paired = controller.paired().find(entry => entry.hostId === hostId);
      if (!paired || paired.controllerId !== deviceId || paired.profileId !== profileId ||
          paired.pairingAlias !== binding.pairingId || paired.grant.grantEpoch !== grantEpoch ||
          (paired.grant.expiresAt !== undefined && paired.grant.expiresAt <= this.now())) return;
      const reading = controller.status(hostId).reading;
      if (reading && remoteHostStateBlocksExecution(reading.state)) return;
      if (workspaceScopeKey({ ...selected, ...binding }) === workspaceScopeKey(scope)) return scope;
    };
    try { return active() ? { scope, active, controller, session } : null; }
    catch { return null; }
  }

  /**
   * The scope a window's panels attach to one workspace under. Its access and binding come from the host and this
   * session, never from the window. It names no chat, so its chat id is the workspace's own.
   */
  async openWorkspace(caller: RemoteHostsCaller, hostId: string, workspaceId: string): Promise<RemoteCallResult> {
    const destination = { kind: "workspace" as const, hostId, workspaceId };
    const read = (operation: string, params: Record<string, unknown> = {}) => this.read(caller, hostId, operation, destination, params);
    const session = this.sessions.get(hostId), key = `${hostId}/${workspaceId}`, moves = this.moves.get(key);
    const listed = await read("chats.list");
    if (!listed.ok) return listed;
    const [chat] = (listed.result as { chats: { chatId: string }[] }).chats;
    // Only these two reads name the binding's generation; the second also answers for a workspace with no chat.
    const [row, access] = await Promise.all([
      read("workspace.get", chat ? { promptTarget: { chatId: chat.chatId } } : {}), this.accessRevision(caller, hostId, workspaceId),
    ]);
    if (!row.ok) return row;
    if ("ok" in access) return access;
    const workspace = row.result as WorkspaceAnswer & { promptTarget?: { bindingGeneration: number } };
    let generation = workspace.promptTarget?.bindingGeneration;
    if (generation === undefined) {
      const history = await read("chats.summariesForFolder");
      if (!history.ok) return history;
      generation = (history.result as { bindingGeneration: number }).bindingGeneration;
    }
    const account = this.owner?.account;
    if (!session || this.sessions.get(hostId) !== session || !account || this.moves.get(key) !== moves) return refuse("host-changed");
    const known = { repositoryId: workspace.repository.repositoryId, bindingGeneration: generation, ...access };
    const { profileId, controllerId, grantEpoch } = session.principal;
    const scope = remoteScope(account, { hostId, profileId, controllerId, grant: { grantEpoch }, pairingAlias: session.host.pairingAlias },
      workspaceId, workspaceId, known);
    if (!scope) return refuse("not-available");
    this.opened.set(key, { account, ...known });
    if (known.accessRevision !== undefined) this.noteShown(hostId, workspaceId, known.accessRevision);
    const { promptTarget: _, ...view } = workspace;
    return { ok: true, result: { scope, workspace: view } };
  }

  async openChatReader(caller: RemoteHostsCaller, current: () => ChatAttachment | undefined) {
    const suspensions = this.suspensions;
    const attachment = await this.attachChat(caller, current, "read");
    if (!attachment) return null;
    const { scope, active, session } = attachment;
    const { hostId, workspaceId, chatId, bindingGeneration } = scope;
    const grants = session.grant.repositories[scope.repositoryId]!;
    const mayPrompt = grants.includes("run-agent");
    const canRun = mayPrompt && session.agentSessions && grants.includes("edit") && grants.includes("terminal");
    const destination = { kind: "workspace" as const, hostId, workspaceId };
    return openHostReader(scope, {
      current: () => this.suspensions === suspensions && this.sessions.get(hostId) === session && !session.closed ? active() : undefined,
      confirm: async () => (await this.read(caller, hostId, "workspace.get", destination, {
        promptTarget: { chatId, bindingGeneration },
      })).ok,
      // Legacy sessions omit provider updates and can leave a page with no usable cursor.
      ...(session.agentSessions ? {
        transcript: page => this.on(caller, hostId, destination, "read",
          live => live.read("messages.window", destination, { ...page, chatId })),
      } : {}),
      ...(mayPrompt ? { pending: () => this.pending(caller, hostId) } : {}),
      stillPending: prompt => session.stillPending(prompt),
      ...(canRun ? { agents: () => this.read(caller, hostId, "agents.list", undefined, {}) } : {}),
      now: () => this.now(),
    });
  }

  async openPromptQueue(caller: RemoteHostsCaller, current: () => ChatAttachment | undefined) {
    const attachment = await this.attachChat(caller, current, "run-agent");
    if (!attachment) return null;
    const { scope, active, controller } = attachment;
    try {
      if (!active()) return null;
      const queue = controller.openPromptQueue();
      if (!queue) return null;
      const writable = () => !!active();
      async function guard<T>(action: () => Promise<T>, refused: T) {
        try {
          if (!active()) return refused;
          const result = await action();
          return active() ? result : refused;
        } catch { return refused; }
      }
      return {
        list: () => guard(() => queue.list(scope), null),
        putUnsent: (draft: { operationId: string; text: string }) => guard(async (): Promise<RemoteCallResult> => {
          try {
            await queue.putUnsent(scope, draft, writable);
            return { ok: true };
          } catch (error) {
            const code = error instanceof WorkspaceStorageError ? error.code : "unavailable";
            return refuse(code === "locked" ? "storage-locked" : code);
          }
        }, refuse("superseded")),
        cancelUnsent: (id: string) => guard(() => queue.cancelUnsent(scope, id, writable), false),
        dismissUncertain: (id: string) => guard(() => queue.dismissUncertain(scope, id, writable), false),
        failedDrafts: () => guard(() => queue.failedDrafts(scope), null),
        dismissFailedDraft: (id: string) => guard(() => queue.dismissFailedDraft(scope, id, writable), false),
        deliver: (retryId?: string, there?: ReadonlySet<string>) => this.deliverQueuedPrompt(caller, queue, scope, active, retryId, there),
        follow: () => this.onPrompts(caller, scope, active, (session, current) => session.followQueuedPrompts(queue, scope, current)),
      };
    } catch { return null; }
  }

  private async deliverQueuedPrompt(
    caller: RemoteHostsCaller, queue: StoredPromptQueue, scope: RemoteScope, current: () => RemoteScope | undefined,
    retryId?: string, there?: ReadonlySet<string>,
  ): Promise<RemoteCallResult> {
    return this.onPrompts(caller, scope, current, (session, active) => session.deliverQueuedPrompt(queue, scope, active, retryId, there));
  }

  private async onPrompts(
    caller: RemoteHostsCaller, { hostId, workspaceId }: RemoteScope, current: () => RemoteScope | undefined,
    work: (session: RemoteHostSession, current: () => RemoteScope | undefined) => Promise<RemoteCallResult>,
  ): Promise<RemoteCallResult> {
    const generation = this.generation;
    return this.on(caller, hostId, { kind: "workspace", hostId, workspaceId }, "change", async session => {
      const active = () => this.generation === generation && !this.refusal(caller) && this.sessions.get(hostId) === session
        ? current() : undefined;
      try { return await work(session, active); }
      catch { return refuse("notice-unavailable"); }
    });
  }

  async operate(
    caller: RemoteHostsCaller, hostId: string, operation: string, destination: RemoteDestination, params: unknown, ask?: GithubDialog,
  ): Promise<RemoteCallResult & { operationId?: string }> {
    let agreed = false;
    const reply = await this.on(caller, hostId, destination, "change", session => operation === "chats.attach" ? this.attachPiece(session, destination, params as AttachmentPiece)
      : session.operate(operation, destination, params, ask && (async (...about) => agreed = await ask(...about))));
    // The same yes counts for programs there, from now on and not only from the next connection.
    if (agreed) void this.deps.github?.connected(hostId);
    if (reply.ok && destination.kind === "repository" && operation.startsWith("workspace.create")) this.githubUsed(hostId, destination.repositoryId);
    return reply;
  }

  /** Pieces go one after the other, and one may come again: one that got no answer is nobody's to look after. */
  private async attachPiece(session: RemoteHostSession, destination: RemoteDestination, piece: AttachmentPiece): Promise<RemoteCallResult & { operationId?: string }> {
    const reply = await sendPiece(session, "chats.attach", destination, piece);
    if (reply.reason === "uncertain" && reply.operationId) try { this.current()?.dismissUncertain(reply.operationId); } catch { /* It stays in the list of what may have run. */ }
    return reply;
  }

  async read(
    caller: RemoteHostsCaller, hostId: string, operation: string, destination: RemoteDestination | undefined, params: Record<string, unknown>,
  ): Promise<RemoteCallResult> {
    const result = await this.on(caller, hostId, destination, operation === "workspace.list" ? "list" : "read", session => operation === "messages.window"
      ? session.read(operation, destination, params, "confirm-transcript")
      : operation === "PTY_LIST" ? readTerminal(session, destination!, params)
      : operation === "chats.attachment" ? readPiece(session, operation, destination!, params as AttachmentRead) : session.read(operation, destination, params));
    if (result.ok && operation === "workspace.list") {
      const { workspaces } = result.result as RemoteWorkspaceList;
      for (const { workspaceId, access } of workspaces) if (access) this.noteShown(hostId, workspaceId, access.accessRevision);
      void this.names.retain(hostId, workspaces.map(row => row.workspaceId));
    }
    return result;
  }

  async answer(caller: RemoteHostsCaller, hostId: string, answer: { destination: { hostId: string } }, response: unknown, ask?: GithubDialog): Promise<RemoteCallResult> {
    if (answer.destination.hostId !== hostId) return this.refusal(caller) ?? refuse("wrong-host");
    const result = await this.on(caller, hostId, undefined, "change", session => session.answer(answer, response, ask));
    const { requestId } = answer as { requestId?: unknown };
    if (result.ok && typeof requestId === "string") this.deps.notices?.answered(hostId, requestId);
    return result;
  }

  async pending(caller: RemoteHostsCaller, hostId: string): Promise<RemoteCallResult> {
    return this.on(caller, hostId, undefined, "read", session => session.pending());
  }

  /**
   * The window missed part of a host's stream (a gap in what main delivered,
   * or a replay it has no baseline for): the host's connection is made again
   * from a fresh snapshot. Only for a host the owner explicitly connected and
   * that is still connected: it never starts admission by itself.
   */
  async resync(caller: RemoteHostsCaller, hostId: string): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const generation = this.generation;
    const suspensions = this.suspensions;
    const owner = this.owner;
    const ended = this.disconnects.get(hostId);
    // A sync is emitted while its Connect is still running, before main publishes that connection: a window with no
    // baseline asks right away. The request waits for that Connect, so it resyncs the connection the sync came from.
    const inFlight = this.connecting.get(hostId);
    if (inFlight && inFlight.generation === generation) {
      await inFlight.done;
      if (this.generation !== generation || this.owner !== owner) return refuse("feature-off");
      const changed = this.refusal(caller);
      if (changed) return changed;
      if (this.suspensions !== suspensions) return refuse("revalidating");
    }
    const session = this.sessions.get(hostId);
    if (!session || session.closed) return refuse("not-connected");
    const pairing = controller.paired().find(entry => entry.hostId === hostId)?.pairingAlias;
    this.sessions.delete(hostId);
    controller.requireSnapshot(hostId);
    await session.ended;
    // This request goes on only under the admission it began with: not after a gate turned off and on,
    // another account, a revalidation or a replacement pairing meanwhile.
    if (this.generation !== generation || this.owner !== owner || this.current() !== controller) return refuse("feature-off");
    const changed = this.refusal(caller);
    if (changed || this.suspensions !== suspensions) {
      this.comeBack(hostId, 1);
      return changed ?? refuse("revalidating");
    }
    if (this.disconnects.get(hostId) !== ended) return refuse("not-connected");
    const now = controller.paired().find(entry => entry.hostId === hostId);
    if (pairing === undefined || now?.pairingAlias !== pairing) return refuse("not-paired");
    // A grant that lapsed while the old connection ended needs the owner's explicit Connect, which can find a renewed one.
    if (now.grant.expiresAt !== undefined && now.grant.expiresAt <= this.now()) return refuse("expired");
    const reply = await this.reach(caller, hostId);
    if (!reply.ok && this.generation === generation) this.comeBack(hostId, 1);
    return reply;
  }

  // ── Sends that may have run ────────────────────────────

  /** The host's uncertain sends for its current pairing: what and where, never their parameters. */
  uncertain(caller: RemoteHostsCaller, hostId: string): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const host = controller.paired().find(entry => entry.hostId === hostId);
    if (!host) return refuse("not-paired");
    const sends: RemoteUncertainSendView[] = controller.uncertainSendViews(hostId);
    // Named with the pairing it was read under: a window that has since seen a Forget and a new pairing drops it.
    return { ok: true, result: { sends, unreadable: controller.unreadableNotices().length, pairing: pairingRevision(host) } };
  }

  private uncertainOf(hostId: string, operationId: string) {
    return this.current()?.uncertainSendViews(hostId).find(send => send.operationId === operationId);
  }

  /**
   * Asks the host what it recorded for an uncertain send of this session's
   * pairing. Read-only on the host; a send restored after a restart kept no
   * parameters, so it can't be asked about. The answer is an outcome: once
   * access changed or lapsed, only whether it settled is handed back.
   */
  async checkStatus(caller: RemoteHostsCaller, hostId: string, operationId: string): Promise<RemoteCallResult> {
    if (!this.refusal(caller) && !this.uncertainOf(hostId, operationId)) return refuse("unknown-operation");
    return this.on(caller, hostId, undefined, "change", async session => ({ ...(await session.statusOf(operationId)), operationId }));
  }

  /** Sends an `unconfirmed` send again, under its original id and exactly its original request; nothing else is ever resent. */
  async retry(caller: RemoteHostsCaller, hostId: string, operationId: string, ask?: GithubDialog): Promise<RemoteCallResult & { operationId?: string }> {
    if (!this.refusal(caller) && !this.uncertainOf(hostId, operationId)) return refuse("unknown-operation");
    return this.on(caller, hostId, undefined, "change", session => session.retry(operationId, ask));
  }

  /** The owner has seen an uncertain send of this host and dismisses it; nothing is sent. */
  dismiss(caller: RemoteHostsCaller, hostId: string, operationId: string): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    if (!this.uncertainOf(hostId, operationId)) return refuse("unknown-operation");
    try {
      return controller.dismissUncertain(operationId) ? { ok: true } : refuse("unknown-operation");
    } catch {
      // The notice could not be removed: the send stays listed, so dismissing it can be tried again.
      return refuse("notice-unavailable");
    }
  }

  // ── Add a Mac ──────────────────────────────────────────

  /** The pairing `pairingId` if the caller is the owner's document that started it under the current generation. */
  private pairingOf(caller: RemoteHostsCaller, pairingId: string): PairingRun | null {
    const run = this.pairings.get(pairingId);
    if (!run || run.ended || run.generation !== this.generation || run.contents !== caller.contents || run.document !== caller.document) return null;
    return run;
  }

  /**
   * Whether work for `caller` begun under `generation` may still act: the
   * same generation, the same owner document under the account session main
   * holds now, and no revalidation running. Checked by the controller before
   * it opens a carrier and before each signature, after any wait.
   */
  private mayActFor(caller: RemoteHostsCaller, generation: number): () => boolean {
    return () => this.generation === generation && this.owns(caller) && this.suspension === null;
  }

  private progress(pairingId: string, run: PairingRun, progress: RemotePairingProgress): void {
    if (this.pairings.get(pairingId) !== run || run.generation !== this.generation) return;
    run.progress = progress;
    run.unsent = !this.emitFrom(run.generation, { kind: "pairing", pairingId, progress });
  }

  /**
   * After a revalidation said yes: each pairing's latest step that it held
   * reaches the document that started it, under the same generation and
   * owner, and a settled run is retired only once its outcome was delivered.
   */
  private deliverHeldPairings(): void {
    for (const [pairingId, run] of [...this.pairings]) {
      if (!run.unsent || run.generation !== this.generation) continue;
      const owner = this.owner;
      if (!owner || owner.contents !== run.contents || owner.document !== run.document) continue;
      if (!this.emitFrom(run.generation, { kind: "pairing", pairingId, progress: run.progress })) return;
      run.unsent = false;
      if (run.ended) this.pairings.delete(pairingId);
    }
  }

  /**
   * The public half of the owner's dedicated controller SSH identity, for
   * the `authorized_keys` line the host owner adds. Never the private key.
   */
  sshIdentity(caller: RemoteHostsCaller, identityFile: string): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    if (!this.current() || !this.deps.readSshIdentity) return refuse("not-available");
    const read = this.deps.readSshIdentity(identityFile);
    return read.ok ? { ok: true, result: read.identity } : refuse(read.reason);
  }

  /**
   * The host's SSH keys, fetched for the owner to compare with what the host
   * shows. Nothing is pinned here: only the key the owner confirms and passes
   * to {@link startPairing} becomes the pairing's pin.
   */
  async scanSshHost(caller: RemoteHostsCaller, target: { host: string; port: number }): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    if (this.localOnly) return refuse("entitlement-unknown");
    if (!this.current() || !this.deps.scanSshHost) return refuse("not-available");
    const generation = this.generation;
    let scanned: SshScanResult;
    try {
      scanned = await this.deps.scanSshHost(target);
    } catch {
      scanned = { ok: false, reason: "scan-failed" };
    }
    // A revalidation that started meanwhile decides first: nothing is handed back before a matching yes.
    while (this.suspension && this.generation === generation) await this.suspension.settled;
    if (this.generation !== generation || !this.owns(caller)) return refuse("feature-off");
    return scanned.ok ? { ok: true, result: { keys: scanned.keys } } : refuse(scanned.reason);
  }

  /**
   * Starts an Add a Mac pairing for the owner's document and returns its id
   * at once; its steps reach that document as `pairing` events. It ends when
   * the host decides, the owner cancels, or the admission ends (gate-off,
   * account or session change, reload, closed window), which stops it at
   * whatever step it is.
   */
  startPairing(caller: RemoteHostsCaller, request: PairRequest): RemoteCallResult & { pairingId?: string } {
    const refused = this.refusal(caller);
    if (refused) return refused;
    if (this.localOnly) return refuse("entitlement-unknown");
    const controller = this.current();
    if (!controller) return refuse("not-available");
    if ("discover" in request) {
      const profileId = controller.discoverLocalProfile();
      if (!profileId) return refuse("profile-required");
      request = { carrier: "local", profileId, controllerName: request.controllerName };
    }
    const pairingId = randomUUID();
    const run: PairingRun = {
      contents: caller.contents, document: caller.document, generation: this.generation,
      stop: new AbortController(), progress: { step: "connecting" }, answer: null, unsent: false, ended: false,
    };
    this.pairings.set(pairingId, run);
    const asks = (progress: RemotePairingProgress) => new Promise<boolean>(resolve => {
      if (run.stop.signal.aborted) return resolve(false);
      run.answer = go => {
        run.answer = null;
        resolve(go);
      };
      this.progress(pairingId, run, progress);
    });
    const confirmation: Omit<RelayConfirmation, "controllerName"> = {
      signal: run.stop.signal,
      mayAct: this.mayActFor(caller, run.generation),
      confirmCode: view => asks({ step: "confirm-code", code: codeOf(view) }),
      confirmConnected: expiresAt => asks({ step: "confirm-connected", expiresAt }),
      onWaiting: view => this.progress(pairingId, run, { step: "waiting", code: codeOf(view) }),
    };
    const named = async () => ({ ...confirmation, controllerName: pairingName(await (this.deps.deviceName ?? computerName)()) });
    const pairs = (input: RelayConfirmation, given: Pick<RelayPairInput, "invitation" | "source" | "label" | "pendingAlias">) => controller.pairRelay({ ...given, ...input, replace: async hostId => {
      // Anything less than the host's own word or Zeros' may pass: its messages wait here and its turns run on.
      const { state, cause } = controller.status(hostId).reading ?? {};
      return (state === "access-revoked" || state === "access-expired" || cause === "not-a-member" || this.hasNoAccess(hostId) || this.endedForGood(hostId) || await this.removedAtZeros(hostId)) && this.forgetPairing(caller, hostId).ok;
    } });
    const own = async (machineId: string): Promise<PairOutcome> => {
      const input = await named();
      const asked = await this.deps.ownComputers?.()?.invitation(machineId, input.controllerName, run.stop.signal, () => this.progress(pairingId, run, { step: "run-setup" }));
      if (!asked?.ok) return asked ?? { ok: false, reason: "not-available" };
      this.progress(pairingId, run, { step: "connecting" });
      const paired = await pairs(input, { invitation: asked.invitation, source: "copied-text", label: asked.name });
      if (!paired.ok || run.generation !== this.generation) return paired;
      // Setup there waits for the Yes, but not for ever. Then it has taken this device off again.
      const { hostId } = paired.host, reply = await this.connect(caller, hostId), { state, cause = "" } = controller.status(hostId).reading ?? {};
      return !reply.ok && (state === "access-revoked" || ACCESS_GONE.has(cause)) && this.forgetPairing(caller, hostId).ok ? { ok: false, reason: "not-seen" } : paired;
    };
    const outcome = "ssh" in request
      ? controller.pair({ ...confirmation, controllerName: request.controllerName, ssh: { ...request.ssh }, sshPin: { ...request.sshPin } })
      : request.carrier === "local" ? controller.pair({ ...confirmation, controllerName: request.controllerName, carrier: "local", profileId: request.profileId })
      : "resume" in request ? named().then(input => controller.resumeRelay(request.resume, input))
      : "machineId" in request ? own(request.machineId)
      : named().then(input => pairs(input, request));
    void outcome.catch((): PairOutcome => ({ ok: false, reason: "failed" })).then(outcome => this.pairingEnded(pairingId, run, outcome));
    return { ok: true, pairingId };
  }

  private pairingEnded(pairingId: string, run: PairingRun, outcome: PairOutcome): void {
    if (this.pairings.get(pairingId) !== run || run.generation !== this.generation) return;
    if (outcome.ok) {
      // Adding a computer counts as pressing Connect. The one on this computer has its own rule (keepLocal).
      this.setReconnects(outcome.host.hostId, true);
      this.justAdded = { hostId: outcome.host.hostId, generation: run.generation };
      const view = this.views().find(host => host.hostId === outcome.host.hostId);
      this.progress(pairingId, run, view ? { step: "approved", host: view } : { step: "failed", reason: "not-paired" });
      this.publish();
      void this.registerDevice(outcome.host.hostId);
      this.comeBack(outcome.host.hostId, 0);
    } else {
      this.progress(pairingId, run, {
        step: "failed", reason: outcome.reason,
        ...(outcome.reading ? { state: outcome.reading.state } : {}),
        ...(outcome.pending === undefined ? {} : { pending: outcome.pending }),
      });
    }
    run.answer = null;
    // An outcome a revalidation held stays until a matching yes delivers it; the window can also read it meanwhile.
    if (run.unsent) run.ended = true;
    else this.pairings.delete(pairingId);
  }

  /**
   * The owner's answer to the code: go on (the confirmation is signed and
   * sent) or cancel. Only the document that started the pairing may answer,
   * and not while the account's authorization is being read again.
   */
  answerPairing(caller: RemoteHostsCaller, pairingId: string, go: boolean): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const run = this.pairingOf(caller, pairingId);
    if (!run) return refuse("not-found");
    if (!run.answer) return refuse("not-asked");
    run.answer(go);
    return { ok: true };
  }

  /**
   * Cancels a pairing at any step by stopping its run; the host is told
   * whenever it can be. It never abandons the pairing: once the confirmation
   * left, the host may already have approved, so its verdict still decides,
   * and a verdict that never comes leaves the pairing pending to recover.
   */
  cancelPairing(caller: RemoteHostsCaller, pairingId: string): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const run = this.pairingOf(caller, pairingId);
    if (!run) return refuse("not-found");
    run.answer?.(false);
    run.stop.abort();
    return { ok: true };
  }

  /** This document's pairings in progress with their last step (and any settled one whose outcome has not reached it yet), and the pairings whose verdict was lost. */
  pairingState(caller: RemoteHostsCaller): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const active = [...this.pairings].filter(([, run]) => run.contents === caller.contents && run.document === caller.document)
      .map(([pairingId, run]) => ({ pairingId, progress: run.progress }));
    return { ok: true, result: { active, pending: [...controller.pendingPairings(), ...controller.pendingRelayPairings()] } };
  }

  /** Completes a pairing whose verdict was lost, with the controller id the host owner reads on the host. */
  async recoverPairing(caller: RemoteHostsCaller, alias: string, controllerId: string): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    if (this.localOnly) return refuse("entitlement-unknown");
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const generation = this.generation;
    const outcome = await controller.recoverPairing(alias, controllerId, { mayAct: this.mayActFor(caller, generation) });
    // Held like any other result until a revalidation that started meanwhile says yes; a host already completed stays paired either way.
    while (this.suspension && this.generation === generation) await this.suspension.settled;
    if (this.generation !== generation || !this.owns(caller)) return refuse("feature-off");
    if (!outcome.ok) {
      return { ok: false, reason: outcome.reason, ...(outcome.pending === undefined ? {} : { result: { pending: outcome.pending } }) };
    }
    this.publish();
    return { ok: true, result: { host: this.views().find(host => host.hostId === outcome.host.hostId) ?? null } };
  }

  /** Ends a pairing that will not be recovered: its record, pin and key. */
  abandonPairing(caller: RemoteHostsCaller, alias: string): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    return controller.abandonPairing(alias) ? { ok: true } : refuse("not-pending");
  }

  /** The person removes a computer. The files that wait here for it go too. */
  forget(caller: RemoteHostsCaller, hostId: string, pairing?: string): RemoteCallResult {
    const reply = this.forgetPairing(caller, hostId, pairing);
    if (reply.ok) this.current()?.clearFiles(hostId);
    return reply;
  }

  /** Forgets a paired host: its record, SSH pin and device key. The window hears the new host list. */
  private forgetPairing(caller: RemoteHostsCaller, hostId: string, pairing?: string): RemoteCallResult {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const forgotten = controller.paired().find(host => host.hostId === hostId);
    if (!forgotten) return refuse("not-paired");
    if (pairing !== undefined && pairingRevision(forgotten) !== pairing) return refuse("binding-changed");
    this.sessions.get(hostId)?.close();
    this.sessions.delete(hostId);
    this.draftStreams.delete(hostId);
    if (this.owner) this.deps.registrations?.forget(forgotten, { account: this.owner.account, session: this.owner.session });
    this.tries.get(hostId)?.stop.abort();
    this.tries.delete(hostId);
    this.outages.delete(hostId);
    controller.forget(hostId);
    this.history.forgot(hostId);
    this.deps.notices?.lost(hostId);
    this.publish();
    return { ok: true };
  }
}
