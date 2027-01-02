import type { RemoteChatFocus } from "@zeros/protocol/remote-agents";
import { scriptResults } from "./remote-panel-scripts";
import { z } from "zod";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import {
  answersRemoteHistory, REMOTE_HISTORY_CHAT_LIMIT, remoteHistoryResults, remoteTranscriptPrefix,
  RemoteAgentsListParamsSchema, RemoteAgentsListResultSchema, type RemoteAgentsList,
  RemoteMessageSearchParamsSchema, RemoteMessageSearchResultSchema, answersRemoteSearch,
} from "@zeros/protocol/remote-agents";
import {
  applyRemoteStream, hostBusy, runningTurn, withoutWorkspaces, workspaceActivity, RemoteChatRowSchema, RemoteTranscriptEntrySchema, RemoteWorkspaceRowSchema,
  type RemoteActivity, type RemoteHostContent, type RemoteTranscriptEntry,
} from "./remote-host-stream";
import { RemoteHistoryChangesResultSchema, RemoteHistoryResultSchema, type RemoteHistoryEvent } from "@zeros/protocol/remote-history";
import { ATTACHMENT_READS, type DeviceFileAction, type MessageFile } from "../../../../shared/remote-attachment-contract";
import { answersRefList, answersStashPage, checkoutReadResults, checkoutReads } from "../../../../shared/remote-checkout-contract";
import { REMOTE_CHAT_AGENT_READ, RemoteChatAgentSchema } from "@zeros/protocol/remote-chat-agent";
import { RemoteChatQueueSchema, RemoteWorkspaceAccessSchema, type RemoteWorkspaceAccess } from "@zeros/protocol/remote-authority";
import {
  remoteArchivedList, RemoteWorkspaceArchiveResultSchema, RemoteWorkspaceRestoreResultSchema,
  type RemoteArchivedWorkspace, type RemoteWorkspaceArchiveParamsSchema, type RemoteWorkspaceArchiveResult, type RemoteWorkspaceRestoreResult,
} from "@zeros/protocol/remote-archive";
import { parseCloudScopedId } from "./cloud-workspace-key";
import type { HandoutCard, HandoutElsewhere, HandoutGoOn, HandoutPressed } from "../../../../shared/agent-handout";
import { terminalQuery, terminalView, type TerminalQuery } from "../../../../shared/remote-terminal-contract";
import {
  parseRemoteScopedId, parseRemoteWorkspaceKey, remoteOperationCapability, remoteScopedId, remoteTargetForValue, remoteWorkspaceKey,
  type RemoteDestination, type RemoteWorkspaceTarget,
} from "@zeros/protocol/remote-host";
import type { LocalWorkspaceStatus } from "@zeros/protocol/local-orchestration";
import { HOST_AGENT_CHANGES, HOST_AGENT_READS } from "@zeros/protocol/remote-host-agents";
import { HOST_SPACES_READS } from "@zeros/protocol/remote-host-spaces";
import { PREVIEW_SERVER_READS, type PreviewServer } from "@zeros/protocol/remote-previews";
import { HOST_GITHUB_READS } from "@zeros/protocol/remote-host-github";
import type { RemoteAutomation } from "@zeros/protocol/agent-handover";
import { HOST_APPROVAL_CHANGES, HOST_APPROVAL_READS, type HostApproval } from "@zeros/protocol/remote-host-approvals";
import { HOST_AUTOMATION_CHANGES, HOST_AUTOMATION_READS, type HostAutomation } from "@zeros/protocol/remote-host-automation";
import { HOST_UPDATE_CHANGES, HOST_UPDATE_READS } from "@zeros/protocol/remote-host-update";
import { hostOffers, listsHostRead, RemoteHostUpdate, takesRevision } from "./remote-host-update";
import { namesRemote, remoteIdentityValues } from "./cloud-runtime-wire";
import { PendingPanelChange, panelFailure, RemoteRefusedError, remoteUnavailableError, remoteUnsupportedError } from "./remote-unavailable";
import { reviewedStatus, remotePanelAction, type PanelActions } from "./remote-panel-actions";
import { remotePanelRequest } from "./remote-panel-requests";
import { RemoteTerminals } from "./remote-terminals";
import { RemoteAgentLists } from "./remote-agent-lists";
import { RemoteHostAgents } from "./remote-host-agents";
import type { RemoteDraftAction } from "./remote-chat-drafts";
import { RemoteChatAgents, withCompaction } from "./remote-chat-agents";
import { RemoteChatQueues, type RemotePromptAction } from "./remote-chat-queues";
import { withoutSettings, type RemoteMenus } from "./remote-menus";
import { RemoteSavedChats, savedMessages, type RemoteSavedPage } from "./remote-saved-chats";
import { RemoteAttachments, type FileMoved } from "./remote-attachments";
import { recallSources } from "../../features/remote-hosts/remote-file-sources";
import { RemoteMessageFiles } from "./remote-message-files";
import { RemoteStoredHistory, storesHistory } from "./remote-stored-history";
import { RemoteTranscripts, chatPrefix, transcriptPrefix, type RemoteChatEvent } from "./remote-transcripts";
import { rewindRemoteChat, type RewindRights } from "./remote-rewinds";
import { RemoteRewoundSchema } from "@zeros/protocol/remote-rewinds";
import { RemoteWorkspaceRows, type NamedWorkspace, type RemoteRepositorySource } from "./remote-workspace-rows";
import { RemoteWorkspaceConnection } from "./remote-workspace-connection";
import { notifyRemoteRouter, remoteRouter, type RemoteRouter, type RemoteWireRecord } from "./remote-router";

/**
 * The remote router claims every request naming a remote host. What the
 * shared panels ask is translated (remote-panel-requests.ts); remote-aware
 * callers use typed, qualified identities. Each dispatches only while the internal
 * feature is active, for a host main reports as paired, connected and
 * granted; a reply that lands after main turned the feature off or this
 * bridge closed is dropped. A read is also bound to the host's connection
 * and grant as main reported them when it was sent: once main reports that
 * host disconnected, reconnected, regranted or gone, the read's content is
 * dropped. An operation's or answer's outcome is still handed back then,
 * since it happened on the host, but only the outcome: whatever content it
 * carried (a created workspace's id to open) is dropped. A read whose host
 * grant lapsed by the time it lands is refused. Replies are never cached,
 * except a chat's transcript while its events keep it current.
 */

/** A paired host as main reports it (see electron/remote-hosts/service.ts). */
export interface RemoteHostView {
  hostId: string;
  name: string;
  hostKeyFingerprint: string;
  carrier?: "relay" | "ssh" | "local";
  sshKeyFingerprint: string | null;
  lastSeen: number | null;
  repositoryLabels: Record<string, string>;
  connected: boolean;
  state: string | null;
  cause?: string;
  recovering?: true;
  /** With `relay-allowance-used`: when a Connect dials again. */
  retryAt?: number;
  grant: { repositories: Record<string, string[]>; expiresAt?: number };
  /** This pairing of the host, opaque; a Forget and a new pairing of the same host give another. */
  pairing: string;
  /** Its chats are kept on this device. */
  savesHistory?: true;
  /** Its organization doesn't let its chats be kept on this device. */
  historyProhibited?: true;
  /** The organization the computer belongs to, once known. Null: nobody's but its owner's. */
  organizationId?: string | null;
  /** It could not check for too long who may use it: nothing of it is shown until it answers. */
  expired?: true;
  /** Nobody confirmed this person there within its limit: not even the names of its workspaces may be shown. */
  unconfirmed?: true;
  /** Its organization gives this person no access any more. */
  noAccess?: true;
  takenOff?: true;
  /** With `takenOff`: that computer ended it itself, or it left the person's account. */
  endedBy?: "computer" | "account";
  /** The app connects it by itself at the next start. */
  reconnects?: true;
  /** It isn't connected because Zeros has paused everybody's connections. */
  paused?: true;
}

export type RemoteHostsMessage =
  | { kind: "focus"; hostId: string; stream: string; chats: RemoteChatFocus }
  | { kind: "hosts"; enabled: boolean; hosts: RemoteHostView[] }
  | { kind: "event"; hostId: string; stream: string; seq: number; order: unknown; event: unknown }
  | { kind: "sync"; hostId: string; stream: string; seq: number; mode: "replayed" | "resynced"; snapshot: unknown; requests: readonly unknown[] }
  /** A request no longer waits: answered here, on another device or on that computer. */
  | { kind: "answered"; hostId: string; stream: string; requestId: string }
  /** Everything that agents there now ask this person to let them hand on. */
  | { kind: "handouts"; cards: readonly HandoutCard[]; elsewhere: readonly HandoutElsewhere[]; goOn?: readonly HandoutGoOn[] }
  /** What is held of these workspaces is no longer valid. The removed ones can't be seen any more. */
  | { kind: "access"; hostId: string; changed: readonly string[]; removed: readonly string[]; listed?: readonly string[] }
  /** An administrator took this person's access there, or added them again: each said once. */
  | { kind: "access-ended"; hostId: string }
  | { kind: "access-back"; hostId: string }
  /** This Mac lost one of the person's own computers, said once. */
  | { kind: "computer-ended"; hostId: string; by: "computer" | "account" }
  /** What this device keeps for one chat, for {@link RemoteChatQueues}. */
  | { kind: "prompts"; hostId: string; workspaceId: string; chatId: string; prompts: readonly unknown[]; failed: readonly unknown[]; problem?: string; deviceId: string }
  /** How far a file of a message box is on its way, for {@link RemoteAttachments}. */
  | { kind: "file" } & FileMoved
  /** An Add a Mac step, for the pairing client (remote-host-pairing.ts); this bridge ignores it. */
  | { kind: "pairing"; pairingId: string; progress: unknown };

type CallResult = { ok: boolean; started?: false; reason?: string; error?: { code: string; message: string }; result?: unknown; operationId?: string };

/** A status lookup's receipt states: whether the host claimed, finished or failed the send, never what it returned. */
const RECEIPT_STATES = new Set(["unconfirmed", "accepted", "unknown", "outcome-unknown", "succeeded", "failed"]);

/**
 * Whether it happened, its id to follow an uncertain one up and (for a status
 * lookup) its receipt state, so a settled send still reads as succeeded or
 * failed; nothing the host returned with it.
 */
const minimalOutcome = (result: CallResult): CallResult => {
  const state = typeof result.result === "object" && result.result !== null ? (result.result as { state?: unknown }).state : undefined;
  return {
    ok: result.ok,
    ...(result.started === false ? { started: false } : {}),
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.operationId === undefined ? {} : { operationId: result.operationId }),
    ...(typeof state === "string" && RECEIPT_STATES.has(state) ? { result: { state } } : {}),
  };
};

/** A change the host itself refused ends as `failed`, with why beside it. */
const refusedBy = ({ reason, error }: CallResult) => new RemoteRefusedError(reason === "failed" ? error?.code ?? reason : reason ?? "refused");

/** What the sidebar and the tabs show of a saved chat before its computer answers. */
export interface RemoteSavedNames {
  workspace: Pick<RemoteWorkspaceView, "title" | "branch" | "repository">;
  chat: Pick<RemoteChatView, "title" | "agentId" | "updatedAt">;
  github: string | null;
}
type HistoryChat = { hostId: string; workspaceId: string; chatId: string };
/** What this device keeps to read without a connection. `accessRevision` and `bindingGeneration` say what a page was read under. */
export type RemoteHistoryAction =
  | { do: "keep"; on: boolean }
  | { do: "clear" }
  | { do: "state" }
  | { do: "list" }
  | { do: "workspaces" }
  | { do: "names"; hostId: string; workspaces: NamedWorkspace[] }
  | ({ do: "read" } & HistoryChat)
  | ({ do: "save"; accessRevision: string; bindingGeneration: number; page: RemoteSavedPage; names?: RemoteSavedNames } & HistoryChat);

/** The main-process commands, by literal name (the preload allowlist reads these call sites). */
export interface RemoteHostCommands {
  list(): Promise<{ enabled: boolean; revalidating?: boolean; hosts: RemoteHostView[] }>;
  connect(hostId: string): Promise<CallResult>;
  disconnect(hostId: string): Promise<CallResult>;
  /** A workspace's scope, which main reads from the host and its own session. */
  open(hostId: string, workspaceId: string): Promise<CallResult>;
  /** What the host supports; `not-available` from one that keeps no such list. */
  operations(hostId: string): Promise<CallResult>;
  read(hostId: string, operation: string, destination: RemoteDestination | undefined, params: Record<string, unknown>): Promise<CallResult>;
  operate(hostId: string, operation: string, destination: RemoteDestination, params: Record<string, unknown>): Promise<CallResult>;
  /** This device's own messages for a chat. Connected or not. */
  prompts(chat: { hostId: string; workspaceId: string; chatId: string }, action: RemotePromptAction | RemoteDraftAction): Promise<CallResult>;
  /** The files of the message boxes, which main keeps and sends. Connected or not. */
  files(place: RemoteWorkspaceTarget, action: DeviceFileAction): Promise<CallResult>;
  history(action: RemoteHistoryAction): Promise<CallResult>;
  answer(hostId: string, answer: unknown, response: unknown): Promise<CallResult>;
  handout(askId: string, yes: boolean, always?: boolean): Promise<CallResult>;
  pending(hostId: string): Promise<CallResult>;
  /** Makes the host's connection again from a fresh snapshot: only for a host the owner connected. */
  resync(hostId: string): Promise<CallResult>;
  uncertain(hostId: string): Promise<CallResult>;
  checkStatus(hostId: string, operationId: string): Promise<CallResult>;
  retry(hostId: string, operationId: string): Promise<CallResult>;
  dismiss(hostId: string, operationId: string): Promise<CallResult>;
}

export interface RemoteHostBridgeDeps {
  commands: RemoteHostCommands;
  hostsChanged?(hosts: Iterable<RemoteHostView>): void;
  chatStarted?(chatKey: string): void;
  /** An agent there ended its turn by itself, not by a Stop. */
  chatFinished?(chatKey: string, ending: "failed" | "done"): void;
  /** What the menus of the computers had last. */
  menus?: RemoteMenus;
  /** The effective internal gate, read at every dispatch. */
  active: () => boolean;
  now?: () => number;
}

/** While a turn runs, its chat is shown again at most this often. */
const TURN_REREAD_MS = 1_000;
/** A tool that ended may have changed files, which a host doesn't say. */
const FILES_REREAD_MS = 1_000;
/** How often a computer that is still at it is asked again. */
const FOLLOW_MS = 3_000;
/** Each look at them asks the other computer several things. */
const FILES_EVERY_MS = 5_000;
const BACKGROUND_FILES_MS = 15_000;

/**
 * The one remote workspace a request is for. Every identity in the envelope
 * must name it: a Local or Cloud id beside it, a second remote workspace, or
 * a malformed remote value refuses the whole request.
 */
function chatTarget(chatKey: string): { target: RemoteWorkspaceTarget; chatId: string } {
  let chat: ReturnType<typeof parseRemoteScopedId>;
  try {
    chat = parseRemoteScopedId(chatKey);
  } catch {
    throw remoteUnavailableError();
  }
  if (!chat || !uuid.safeParse(chat.id).success) throw remoteUnavailableError();
  return { target: { hostId: chat.hostId, workspaceId: chat.workspaceId }, chatId: chat.id };
}

export function remoteRequestTarget(message: RemoteWireRecord): RemoteWorkspaceTarget {
  let target: RemoteWorkspaceTarget | null = null;
  for (const value of remoteIdentityValues(message)) {
    if (value === undefined || value === null) continue;
    let next: RemoteWorkspaceTarget | null;
    try {
      next = remoteTargetForValue(value);
    } catch {
      throw remoteUnavailableError();
    }
    if (!next) throw remoteUnavailableError();
    if (target && (target.hostId !== next.hostId || target.workspaceId !== next.workspaceId)) throw remoteUnavailableError();
    target = next;
  }
  if (!target) throw remoteUnavailableError();
  return target;
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const time = z.number().nonnegative().finite();
const count = z.number().int().nonnegative().safe();
export const RemoteDestinationViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("repository"), hostId: uuid, repositoryId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("workspace"), hostId: uuid, workspaceId: uuid }).strict(),
]);
/** What main lets the window know of a send whose result never arrived: never its parameters. */
const UncertainSendSchema = z.object({
  operationId: uuid,
  operation: z.string().min(1),
  status: z.enum(["sent", "unconfirmed", "accepted", "unknown", "outcome-unknown", "may-have-run"]),
  sentAt: time,
  destination: RemoteDestinationViewSchema.nullable(),
}).strict();
const UncertainListSchema = z.object({ sends: z.array(UncertainSendSchema), unreadable: count, pairing: z.string().min(1) }).strict();
export type RemoteUncertainSend = z.infer<typeof UncertainSendSchema>;
export type RemoteUncertainStatus = RemoteUncertainSend["status"];

const OfflineChatsSchema = z.object({ on: z.boolean(), count, bytes: count }).strict();
export type OfflineChats = z.infer<typeof OfflineChatsSchema>;

type RemoteAccessSummary = NonNullable<z.infer<typeof RemoteWorkspaceRowSchema>["access"]>;

const READ_RESULTS = {
  ...scriptResults,
  ...remoteHistoryResults,
  ...checkoutReadResults,
  PTY_LIST: terminalView,
  "agents.list": RemoteAgentsListResultSchema,
  "previews.servers": PREVIEW_SERVER_READS["previews.servers"].result,
  "hostApprovals.list": HOST_APPROVAL_READS["hostApprovals.list"].result,
  "hostAutomation.show": HOST_AUTOMATION_READS["hostAutomation.show"].result,
  "hostUpdate.show": HOST_UPDATE_READS["hostUpdate.show"].result,
  "hostSpaces.show": HOST_SPACES_READS["hostSpaces.show"].result,
  "hostGithub.projects": HOST_GITHUB_READS["hostGithub.projects"].result,
  "hostAgents.list": HOST_AGENT_READS["hostAgents.list"].result,
  "hostAgents.signInState": HOST_AGENT_READS["hostAgents.signInState"].result,
  "hostAgents.terminal": HOST_AGENT_READS["hostAgents.terminal"].result,
  "chats.queue": RemoteChatQueueSchema,
  "chats.agent": RemoteChatAgentSchema,
  "chats.attachments": ATTACHMENT_READS["chats.attachments"].result,
  "chats.attachment": ATTACHMENT_READS["chats.attachment"].result,
  "chats.history": RemoteHistoryResultSchema,
  "chats.historyChanges": RemoteHistoryChangesResultSchema,
  "workspace.list": z.strictObject({ workspaces: z.array(RemoteWorkspaceRowSchema.extend({ mayArchive: z.boolean().optional() })), ...remoteArchivedList }),
  "workspace.get": RemoteWorkspaceRowSchema,
  "workspace.access": RemoteWorkspaceAccessSchema,
  "chats.list": z.object({ chats: z.array(RemoteChatRowSchema) }).strict(),
  "git.diff": z.object({
    // Null for a binary file: the host counts no lines in it.
    files: z.array(z.object({ path: z.string().min(1), additions: count.nullable(), deletions: count.nullable() }).strict()),
    patch: z.string(),
    truncated: z.boolean(),
  }).strict(),
  "messages.search": RemoteMessageSearchResultSchema,
  "messages.window": z.object({
    chatId: uuid, entries: z.array(RemoteTranscriptEntrySchema), hasOlder: z.boolean(), unrecorded: count.optional(), rewound: RemoteRewoundSchema.optional(),
  }).strict(),
} as const;
type RemoteRead = keyof typeof READ_RESULTS;

/**
 * A workspace on a host, named by its qualified identity. It has no native
 * path: nothing here can be handed to Local or Cloud as a folder.
 */
export type RemoteChange = "workspace.rename" | "workspace.setStatus" | "workspace.archive" | "workspace.restore" | "chats.rename" | "PTY_CREATE";

export interface RemoteWorkspaceView {
  /** `remote://<host>/<workspace>`. */
  key: string;
  hostId: string;
  workspaceId: string;
  branch: string;
  title: string | null;
  status: string;
  repository: { repositoryId: string; name: string };
  /** Whose it is and who may see it, on a computer with a list of people. Only a list says it. */
  access?: Pick<RemoteAccessSummary, "owner" | "visibility">;
  /** Whether this person may archive it, where the computer can. Only a list says it. */
  mayArchive?: boolean;
}
export interface RemoteWorkspaceListing { workspaces: RemoteWorkspaceView[]; archived?: RemoteArchivedWorkspace[] }

/** The workspace's uncommitted changes against HEAD, as the host bounds them. Not the Local diff shape: there are no hunks. */
export interface RemoteDiffView {
  key: string;
  /** Line counts are null for a binary file. */
  files: Array<{ path: string; additions: number | null; deletions: number | null }>;
  patch: string;
  truncated: boolean;
}

export interface RemoteChatView {
  /** `remote:<host>:<workspace>:<chat>`. */
  key: string;
  chatId: string;
  title: string | null;
  agentId: string | null;
  updatedAt: number;
}

export type { RemoteTranscriptEntry };

/** One page of the host-owned transcript of a chat, newest last. */
export interface RemoteMessagesWindow {
  key: string;
  entries: RemoteTranscriptEntry[];
  hasOlder: boolean;
  unrecorded?: number;
}

export { RemoteRefusedError };

const targetOf = (value: string): RemoteWorkspaceTarget | null => {
  try { return remoteTargetForValue(value); } catch { return null; }
};

const workspaceTarget = (key: string): RemoteWorkspaceTarget => {
  let parsed: ReturnType<typeof parseRemoteWorkspaceKey>;
  try {
    parsed = parseRemoteWorkspaceKey(key);
  } catch {
    throw remoteUnavailableError();
  }
  // The whole workspace: a path inside it is never a read target here.
  if (!parsed || parsed.relativePath !== "") throw remoteUnavailableError();
  return { hostId: parsed.hostId, workspaceId: parsed.workspaceId };
};

/** The same connection and grant, as main reported them. */
function sameAccess(before: RemoteHostView | undefined, after: RemoteHostView | undefined): boolean {
  if (!before || !after) return before === after;
  if (before.pairing !== after.pairing || before.carrier !== after.carrier) return false;
  if (before.connected !== after.connected || before.expired !== after.expired || before.grant.expiresAt !== after.grant.expiresAt) return false;
  const a = Object.entries(before.grant.repositories);
  const b = after.grant.repositories;
  return a.length === Object.keys(b).length &&
    a.every(([repositoryId, capabilities]) => {
      const other = b[repositoryId];
      return !!other && other.length === capabilities.length && capabilities.every((capability, index) => other[index] === capability);
    });
}

const workspaceView = (hostId: string, row: z.infer<typeof RemoteWorkspaceRowSchema> & { mayArchive?: boolean }): RemoteWorkspaceView => ({
  key: remoteWorkspaceKey({ hostId, workspaceId: row.workspaceId }),
  hostId, workspaceId: row.workspaceId, branch: row.branch, title: row.title, status: row.status,
  repository: { repositoryId: row.repository.repositoryId, name: row.repository.name },
  ...(row.access && { access: { owner: row.access.owner, visibility: row.access.visibility } }),
  ...(row.mayArchive !== undefined && { mayArchive: row.mayArchive }),
});

const historyRequest = z.discriminatedUnion("op", [
  z.strictObject({
    type: z.literal("WORKSPACE_REQUEST"), op: z.literal("chats.titleSeeds"),
    params: z.strictObject({ chatIds: z.array(z.string()).min(1).max(REMOTE_HISTORY_CHAT_LIMIT), workspaceId: z.string().optional() }),
  }),
  z.strictObject({
    type: z.literal("WORKSPACE_REQUEST"), op: z.literal("chats.summariesForFolder"),
    params: z.strictObject({ folder: z.string(), excludeChatId: z.string().optional() }),
  }),
]);

const promptWatchers = new Set<() => void>();
const promptsMoved = () => { for (const watcher of [...promptWatchers]) watcher(); };
/** Called when what an agent asks this person, on any paired computer, may have changed. */
export function watchRemotePrompts(watcher: () => void): () => void {
  promptWatchers.add(watcher);
  return () => { promptWatchers.delete(watcher); };
}

const endsTool = ({ update }: RemoteChatEvent) => !!update && "status" in update && (update.status === "completed" || update.status === "failed");

const activityWatchers = new Set<() => void>();
const activityMoved = () => { for (const watcher of [...activityWatchers]) watcher(); };
/** Called when what agents do on any paired computer may have changed. */
export function watchRemoteActivity(watcher: () => void): () => void {
  activityWatchers.add(watcher);
  promptWatchers.add(watcher);
  return () => {
    activityWatchers.delete(watcher);
    promptWatchers.delete(watcher);
  };
}

export class RemoteHostBridge implements RemoteRouter {
  private hosts = new Map<string, RemoteHostView>();
  private enabled = false;
  private readonly focused = new Map<string, Set<string>>();
  private readonly streams = new Map<string, RemoteHostContent>();
  private readonly recovering = new Map<string, Promise<unknown>>();
  /**
   * Moved on whenever main reports the feature off or this bridge is closed:
   * a reply to a request sent before that is dropped, never handed back.
   */
  private epoch = 0;
  private closed = false;
  /** Computers whose connection dropped and that the app connects again by itself: what is shown of them stays. */
  private readonly kept = new Map<string, number>();
  private readonly listingOwner = crypto.randomUUID();
  /** Moved on by every report: a host list asked for before a newer report is older than it. */
  private reports = 0;
  /** Each host's connection and grant revision, moved on whenever main reports either changed, or the host gone. */
  private readonly revisions = new Map<string, number>();
  /** Likewise for one workspace, by its key, when the host says who may see it changed. */
  private readonly workspaceRevisions = new Map<string, number>();
  private readonly panelState = new WeakMap<RemoteWorkspaceConnection, Pick<PanelActions, "publication" | "logs">>();
  private readonly connections = new Map<string, { hostId: string; connection: RemoteWorkspaceConnection }>();
  private readonly rereads = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dirtyFiles = new Set<string>();
  private readonly filePolls = new Map<string, ReturnType<typeof setInterval>>();
  private readonly looks = new Map<string, { at: number; waiting?: ReturnType<typeof setTimeout> }>();
  private handouts: readonly HandoutCard[] = [];
  private handoutsElsewhere: readonly HandoutElsewhere[] = [];
  private goingOn: readonly HandoutGoOn[] = [];

  readonly hostAgents = new RemoteHostAgents({
    connected: hostId => this.connectedHost(hostId),
    catalog: hostId => this.deps.commands.operations(hostId),
    read: async (hostId, operation, params) => (await this.prepareRead(operation, hostId, { kind: "host", hostId }, params))() as never,
    change: async (hostId, operation, params) => {
      const answer = await this.operate({ kind: "host", hostId }, operation, params);
      if (!answer.ok) throw refusedBy(answer);
      // Access changed meanwhile: it happened, but what it returned was dropped.
      if (answer.result === undefined) throw new RemoteRefusedError("host-changed");
      return answer.result as never;
    },
  });
  readonly hostUpdate = new RemoteHostUpdate({
    catalog: hostId => this.deps.commands.operations(hostId),
    show: async (hostId, details) => (await this.prepareRead("hostUpdate.show", hostId, { kind: "host", hostId }, details ? { includeBlockers: true } : {}))(),
    change: async (hostId, operation) => {
      const answer = await this.operate({ kind: "host", hostId }, operation, {});
      if (!answer.ok) throw refusedBy(answer);
    },
  });
  /** What an organization's computer says of closed spaces: `ready`, or what is missing there. Null: it is from before there were any. */
  async hostSpaces(hostId: string): Promise<string | null> {
    if (!listsHostRead(await this.deps.commands.operations(hostId), "hostSpaces.show")) return null;
    return (await this.prepareRead("hostSpaces.show", hostId, { kind: "host", hostId }))().state;
  }
  /** The GitHub project of each repository where a new workspace can go on with a branch: only on a person's own computer. By repository. */
  async githubProjects(hostId: string): Promise<Readonly<Record<string, string>>> {
    const listed = await this.deps.commands.operations(hostId);
    if (this.hosts.get(hostId)?.organizationId !== null || !takesRevision(listed, "workspace.create", 2) || !listsHostRead(listed, "hostGithub.projects")) return {};
    const { repositories } = (await this.prepareRead("hostGithub.projects", hostId, { kind: "host", hostId }))();
    return Object.fromEntries(repositories.map(row => [row.repositoryId, row.project]));
  }
  /** What agents from elsewhere may start on a computer, by this person's own choice. */
  readonly hostAutomation = {
    /** "none": it takes no such work, or none that this person may give it. */
    show: async (hostId: string): Promise<HostAutomation | "none"> => {
      if (!listsHostRead(await this.deps.commands.operations(hostId), "hostAutomation.show")) return "none";
      const read = await this.prepareRead("hostAutomation.show", hostId, { kind: "host", hostId });
      try { return read(); }
      catch (error) {
        if (error instanceof RemoteRefusedError && error.reason === "capability-not-granted") return "none";
        throw error;
      }
    },
    set: async (hostId: string, setting: RemoteAutomation): Promise<void> => {
      const answer = await this.operate({ kind: "host", hostId }, "hostAutomation.set", { setting });
      if (!answer.ok) throw refusedBy(answer);
    },
  };
  /** What this person allowed their agents on a computer for longer than once. */
  readonly hostApprovals = {
    /** Empty as well for a computer that keeps nothing of the kind. */
    list: async (hostId: string): Promise<HostApproval[]> => {
      if (!listsHostRead(await this.deps.commands.operations(hostId), "hostApprovals.list")) return [];
      const read = await this.prepareRead("hostApprovals.list", hostId, { kind: "host", hostId });
      try { return read().approvals; }
      catch (error) {
        if (error instanceof RemoteRefusedError && error.reason === "capability-not-granted") return [];
        throw error;
      }
    },
    remove: async (hostId: string, approvalId: string): Promise<void> => {
      const answer = await this.operate({ kind: "host", hostId }, "hostApprovals.remove", { approvalId });
      if (!answer.ok) throw refusedBy(answer);
    },
  };
  readonly terminals = new RemoteTerminals(this);
  /** Which files a message came with. */
  private readonly messageFiles = new RemoteMessageFiles();
  /** The files of the message boxes. */
  readonly attachments = new RemoteAttachments({
    connected: hostId => this.connectedHost(hostId),
    name: hostId => this.hosts.get(hostId)?.name,
    // A box's folder says more than its workspace, and main takes nothing else.
    files: async ({ hostId, workspaceId }, action) => {
      const { epoch } = this, answer = await this.deps.commands.files({ hostId, workspaceId }, action);
      if (!answer.ok || !this.live() || this.epoch !== epoch) throw new RemoteRefusedError(answer.ok ? "feature-off" : answer.reason ?? "refused");
      return answer.result;
    },
    has: async (target, attachmentId) => {
      try {
        (await this.prepareRead("chats.attachment", target.hostId, { kind: "workspace", ...target }, { attachmentId, offset: 0, maxBytes: 1 }))();
        return true;
      } catch (error) {
        if (error instanceof RemoteRefusedError && error.reason === "failed") return false;
        throw error;
      }
    },
  });
  private readonly transcripts = new RemoteTranscripts({
    follows: hostId => this.streams.has(hostId),
    hidden: (hostId, key) => this.focused.get(hostId)?.has(key) === false,
    now: () => this.deps.now?.() ?? Date.now(), files: this.messageFiles,
  });
  private readonly stored = new RemoteStoredHistory({ follows: hostId => this.streams.has(hostId), files: this.messageFiles });
  /** What was taken back here, by the number that undoes it. */
  private readonly rewound = new Map<string, { chatKey: string; messages: number }>();
  private readonly saved = new RemoteSavedChats(async (chatKey, page) => {
    const { target, chatId } = chatTarget(chatKey);
    const scope = await this.connection(target).scope();
    if ("reason" in scope || !this.live()) return false;
    const { accessRevision, bindingGeneration } = scope;
    const names = await this.namesOf(target, chatId).catch(() => undefined);
    return (await this.deps.commands.history({ do: "save", ...target, chatId, accessRevision, bindingGeneration, page, ...(names && { names }) })).ok;
  });
  private readonly names = new Map<string, Promise<{ workspace: RemoteWorkspaceView; chats: RemoteChatView[]; github: string | null }>>();
  readonly rows = new RemoteWorkspaceRows({
    hosts: () => this.live() ? this.hosts.values() : [],
    connected: hostId => this.connectedHost(hostId),
    list: (hostId, archived) => this.listed(hostId, archived),
    offers: async hostId => {
      const listed = await this.deps.commands.operations(hostId), operations = hostOffers(listed), pairing = this.hosts.get(hostId)?.pairing;
      if (pairing !== undefined && this.deps.menus?.keepPages(pairing, operations.has("previews.open"))) notifyRemoteRouter();
      return { operations, archiveDetails: takesRevision(listed, "workspace.archive", 2), runsCommands: takesRevision(listed, "PTY_CREATE", 2) };
    },
    source: row => this.sourceOf(row.key),
    updatedAt: (hostId, workspaceId) => Math.max(0, ...(this.content(hostId)?.workspaces[workspaceId]?.chats ?? []).map(chat => chat.updatedAt)),
    saved: () => [...this.hosts.values()].some(host => host.savesHistory) ? this.history({ do: "list" }, result => result) : Promise.resolve(null),
    names: () => [...this.hosts.values()].some(host => host.carrier !== "local") ? this.history({ do: "workspaces" }, result => result) : Promise.resolve(null),
    keep: (hostId, workspaces) => { if (this.hosts.get(hostId)?.carrier !== "local") void this.history({ do: "names", hostId, workspaces }, () => true); },
    now: () => this.deps.now?.() ?? Date.now(),
  });
  private pairingOf(chatKey: string): string { return this.hosts.get(chatTarget(chatKey).target.hostId)?.pairing ?? ""; }
  readonly agentLists = new RemoteAgentLists({
    connected: hostId => this.connectedHost(hostId),
    read: async hostId => {
      const operations = await this.deps.commands.operations(hostId), sets = takesRevision(operations, "agents.list", 2);
      const list = await this.agents(hostId, { models: true, ...(sets && { speeds: true as const }) });
      return sets ? list : withoutSettings(list);
    },
    last: hostId => this.deps.menus?.agents(this.hosts.get(hostId)?.pairing ?? ""),
    keep: (hostId, list) => { const host = this.hosts.get(hostId); if (host) this.deps.menus?.keepAgents(host.pairing, list); },
  });
  /** Whether pages that run there open here, as that computer said last. It says so each time it connects. Undefined: no such computer is known yet. */
  opensPages(value: unknown): boolean | undefined {
    let target: RemoteWorkspaceTarget | null = null;
    try { target = remoteTargetForValue(value); } catch { /* Malformed: no host. */ }
    if (!target) return false;
    const host = this.hosts.get(target.hostId);
    return host && !!this.deps.menus?.pages(host.pairing);
  }
  /** What runs in a workspace there and answers as a page does. */
  async previewServers(folder: string): Promise<readonly PreviewServer[]> {
    const target = workspaceTarget(folder);
    return (await this.prepareRead("previews.servers", target.hostId, { kind: "workspace", ...target }))().servers;
  }
  /** Whether that computer takes files with a message, as it said last. */
  takesFiles(hostId: string): boolean { return !!this.deps.menus?.files(this.hosts.get(hostId)?.pairing ?? ""); }
  /** As it says now. Throws where it gave no answer, which isn't a no. */
  async readTakesFiles(hostId: string): Promise<boolean> {
    const pairing = this.hosts.get(hostId)?.pairing, listed = await this.deps.commands.operations(hostId);
    if (!listed.ok && listed.reason !== "not-available") throw new RemoteRefusedError(listed.reason ?? "refused");
    if (pairing === undefined || !listed.ok) return this.takesFiles(hostId);
    const files = takesRevision(listed, "chats.attach", 1);
    this.deps.menus?.keepFiles(pairing, files);
    return files;
  }
  readonly queues = new RemoteChatQueues({
    hostOf: chatKey => chatTarget(chatKey).target.hostId,
    connected: hostId => this.connectedHost(hostId),
    prompts: async (chatKey, action) => {
      const { target, chatId } = chatTarget(chatKey), { epoch } = this;
      // Main keeps prompts for a workspace it has opened. A draft needs none.
      if (action.do !== "draft" && action.do !== "keep-draft" && this.hosts.get(target.hostId)?.connected) await this.connection(target).scope();
      const answer = await this.deps.commands.prompts({ ...target, chatId }, action);
      if (!answer.ok || !this.live() || this.epoch !== epoch) throw new RemoteRefusedError(answer.ok ? "feature-off" : answer.reason ?? "refused");
      return answer.result;
    },
    lookUp: (chatKey, files) => recallSources(this.attachments, chatTarget(chatKey).target, files),
    files: async (chatKey, operationIds) => {
      const { target } = chatTarget(chatKey);
      return this.messageFiles.of(this.panelHost(remoteWorkspaceKey(target)), operationIds);
    },
    waiting: async chatKey => {
      const { target, chatId } = chatTarget(chatKey);
      const connection = this.connection(target), takes = async (revision: number, operation = "chats.queue") => { const asked = await connection.supports(operation, revision); return "supported" in asked && asked.supported; };
      const [choice, effort, reason, whole, change, hold, steer] = await Promise.all([takes(2), takes(3), takes(4), takes(5), takes(4, "AGENT_PROMPT"), takes(2, "AGENT_UNQUEUE"), takes(2, "AGENT_STEER")]);
      const queue = (await this.prepareRead("chats.queue", target.hostId, { kind: "workspace", ...target },
        { chatId, ...(choice && { includeChoice: true }), ...(effort && { includeEffort: true }), ...(reason && { includeReason: true }) }))();
      return queue.chatId === chatId ? { ...queue, can: [...(whole && change && hold ? ["change" as const] : []), ...(steer ? ["steer" as const] : [])] } : null;
    },
    whole: async (chatKey, operationId) => {
      const { target, chatId } = chatTarget(chatKey);
      const { whole } = (await this.prepareRead("chats.queue", target.hostId, { kind: "workspace", ...target }, { chatId, whole: operationId }))();
      return whole?.operationId === operationId ? whole.text : null;
    },
    keepBack: async (chatKey, operationId, hold) => {
      const { target, chatId } = chatTarget(chatKey);
      const answer = await this.operate({ kind: "workspace", ...target }, "AGENT_UNQUEUE", { chatId, operationId, hold });
      if (!answer.ok) throw refusedBy(answer);
      return (answer.result as { held?: unknown }).held === true;
    },
    resume: async chatKey => {
      const { target, chatId } = chatTarget(chatKey);
      const answer = await this.operate({ kind: "workspace", ...target }, "AGENT_RESUME_QUEUE", { chatId });
      if (!answer.ok) throw refusedBy(answer);
      return answer.result;
    },
    lastChoice: chatKey => this.deps.menus?.choice(this.pairingOf(chatKey), chatTarget(chatKey).chatId),
    keepChoice: (chatKey, choice) => { const pairing = this.pairingOf(chatKey); if (pairing) this.deps.menus?.keepChoice(pairing, chatTarget(chatKey).chatId, choice); },
    turn: chatKey => {
      const { target, chatId } = chatTarget(chatKey);
      return runningTurn(this.content(target.hostId), chatId);
    },
    stop: async (chatKey, turnId, before) => {
      const { target, chatId } = chatTarget(chatKey);
      // Known since the connection began, so Stop waits for nothing. An earlier host would refuse the whole Stop.
      const asked = before.length ? await this.connection(target).supports("AGENT_CANCEL", 2) : null;
      const names = asked && "supported" in asked && asked.supported;
      const answer = await this.operate({ kind: "workspace", ...target }, "AGENT_CANCEL", { chatId, turnId, ...(names && { before: before.slice(0, 32) }) });
      if (!answer.ok) throw refusedBy(answer);
    },
    choose: async (chatKey, change) => {
      const { target, chatId } = chatTarget(chatKey);
      const answer = await this.operate({ kind: "workspace", ...target }, "modeId" in change ? "AGENT_SET_MODE" : "AGENT_SET_MODEL", { chatId, ...change });
      if (!answer.ok) throw refusedBy(answer);
    },
  });

  readonly chatAgents = new RemoteChatAgents({
    hostOf: chatKey => chatTarget(chatKey).target.hostId,
    connected: hostId => this.connectedHost(hostId),
    read: async chatKey => {
      const { target, chatId } = chatTarget(chatKey), connection = this.connection(target);
      const [asked, compacts] = await Promise.all([connection.supports(REMOTE_CHAT_AGENT_READ, 1), connection.supports(REMOTE_CHAT_AGENT_READ, 2)]);
      if ("reason" in asked) throw new RemoteRefusedError(asked.reason);
      if (!asked.supported) return null;
      const includeCompaction = "supported" in compacts && compacts.supported;
      try {
        return (await this.prepareRead(REMOTE_CHAT_AGENT_READ, target.hostId, { kind: "workspace", ...target }, { chatId, ...(includeCompaction && { includeCompaction }) }))();
      } catch (error) {
        if (error instanceof RemoteRefusedError && (error.reason === "capability-not-granted" || error.reason === "not-available")) return null;
        throw error;
      }
    },
    compact: async (chatKey, turnId) => {
      const { target, chatId } = chatTarget(chatKey);
      const answer = await this.operate({ kind: "workspace", ...target }, "AGENT_COMPACT", { chatId, turnId });
      if (!answer.ok) throw refusedBy(answer);
    },
    compactionMoved: chatKey => { const { target, chatId } = chatTarget(chatKey); this.messagesMoved(target, chatId); },
  });

  constructor(private readonly deps: RemoteHostBridgeDeps) {}

  /** Null where its computer can't take anything back, or not for this person. */
  async rewindRights(chatKey: string): Promise<RewindRights | null> {
    const { target } = chatTarget(chatKey), host = this.panelHost(remoteWorkspaceKey(target));
    if (!await host.supports("chats.rewind", 1) || !await host.supports("AGENT_PROMPT", 5)) return null;
    const [scope, { may, sharing }] = await Promise.all([this.connection(target).scope(), host.access()]);
    if ("reason" in scope || !may.agents) return null;
    return { accountId: scope.accountId, deviceId: scope.deviceId, owner: sharing?.owner.accountId === scope.accountId };
  }

  /** Goes on from an earlier message of a chat there, once its agent has stopped. `prompt` is sent in that message's place, with `files`. */
  async rewind(chatKey: string, messageId: string, prompt?: string, files: readonly MessageFile[] = []): Promise<string | null> {
    const { target, chatId } = chatTarget(chatKey), host = this.panelHost(remoteWorkspaceKey(target)), destination = { kind: "workspace" as const, ...target };
    const edit = prompt !== undefined, shown = this.transcripts.held(chatKey) ?? [];
    // Left out where neither has any as far as this window knows: then its computer keeps what that message came with.
    const names = !!files.length || shown.some(message => message.id === messageId && message.kind === "text" && !!message.attachments?.length);
    if (!await host.supports("chats.rewind", 1) || (edit && !await host.supports("AGENT_PROMPT", 5))) throw remoteUnsupportedError("chats.rewind");
    const rewindId = await rewindRemoteChat({
      prefix: await transcriptPrefix(host, chatId), shown,
      running: () => runningTurn(this.content(target.hostId), chatId) !== null,
      stop: () => this.queues.stop(chatKey),
      send: async (operation, at) => {
        const answer = await this.operate(destination, operation, edit ? { chatId, prompt, rewinds: at, ...(names && { attachments: files.map(file => file.attachmentId) }) } : { chatId, at });
        if (answer.ok) return answer.result;
        const lost = answer.operationId && (answer.reason === "uncertain" || answer.reason === "outcome-unknown");
        const status = lost ? (await this.checkStatus(target.hostId, answer.operationId!).catch(() => undefined))?.result as { state?: string; result?: unknown } | undefined : undefined;
        if (status?.state === "succeeded") return status.result;
        if (edit && status?.state === "running") return { state: "started", turnId: (status as { turnId?: unknown }).turnId };
        if (edit && status?.state === "queued") return { state: "queued", ahead: 0 };
        throw new RemoteRefusedError((answer.error as { code?: string } | undefined)?.code ?? answer.reason ?? "refused");
      },
    }, messageId, edit).finally(() => { this.transcripts.receive(target.hostId, { workspaceId: target.workspaceId, chatId, kind: "rewound" }); this.messagesMoved(target, chatId); });
    if (rewindId) {
      this.rewound.set(rewindId, { chatKey, messages: shown.length - shown.findIndex(message => message.id === messageId) });
      if (this.rewound.size > 16) this.rewound.delete(this.rewound.keys().next().value!);
    }
    return rewindId && remoteScopedId(target, rewindId);
  }

  /** How many messages came back. */
  async undoRewind(resetId: string): Promise<number> {
    const rewindId = parseRemoteScopedId(resetId)?.id ?? "", taken = this.rewound.get(rewindId);
    if (!taken) throw remoteUnavailableError();
    const { target, chatId } = chatTarget(taken.chatKey);
    const { state } = await this.panelHost(remoteWorkspaceKey(target)).change("chats.undoRewind", { chatId, rewindId }) as { state: string };
    if (state !== "undone") throw new Error(state === "working" ? "The agent is working again." : "This chat was continued since.");
    return taken.messages;
  }

  /** Of a workspace, or of one chat by its id. Null also for a computer that can't be reached: nobody can say what it does. */
  activity(key: string): RemoteActivity {
    let target: RemoteWorkspaceTarget, chatId: string | undefined;
    try {
      const chat = parseRemoteScopedId(key);
      target = chat ?? workspaceTarget(key);
      chatId = chat?.id;
    } catch { return null; }
    const content = this.content(target.hostId);
    if (!content || !this.connectedHost(target.hostId)) return null;
    const activity = workspaceActivity(content, target.workspaceId, chatId), asked = this.askedBeside(target);
    return activity !== "input" && (chatId === undefined ? asked.length > 0 : asked.includes(chatId)) ? "approval" : activity;
  }

  /** The chats of a workspace that wait for the person, by their ids. None for a computer that can't be reached: nobody could answer there. */
  waitingChats(key: string): string[] {
    const target = workspaceTarget(key), content = this.content(target.hostId);
    if (!content || !this.connectedHost(target.hostId)) return [];
    const asked = Object.values(content.prompts).flatMap(({ workspaceId, chatId }) => workspaceId === target.workspaceId ? [chatId] : []);
    return [...new Set([...asked, ...this.askedBeside(target)])].map(chatId => remoteScopedId(target, chatId));
  }

  /** The chats of a workspace there that ask outside of their turn: to hand work on, or to go on without the person. */
  private askedBeside({ hostId, workspaceId }: RemoteWorkspaceTarget): string[] {
    return [...this.handouts.map(({ hostId, draft: { from } }) => ({ hostId, workspaceId: from.workspaceId, chatId: from.chatId })), ...this.goingOn]
      .flatMap(ask => ask.hostId === hostId && ask.workspaceId === workspaceId ? [ask.chatId] : []);
  }

  /** What an agent in that chat asks to hand to another computer. */
  handout(chatKey: string): HandoutCard | null {
    const remote = parseRemoteScopedId(chatKey), at = remote ?? parseCloudScopedId(chatKey);
    if (!at || (remote && !this.connectedHost(remote.hostId))) return null;
    return this.handouts.find(({ hostId, draft: { from } }) => hostId === (remote?.hostId ?? null) && from.workspaceId === at.workspaceId && from.chatId === at.id) ?? null;
  }

  /** The computer on whose behalf a chat in Cloud waits for another of the person's devices. */
  handoutElsewhere(chatKey: string): string | null {
    const at = parseCloudScopedId(chatKey);
    return at && this.handoutsElsewhere.find(({ workspaceId, chatId }) => workspaceId === at.workspaceId && chatId === at.id)?.computer || null;
  }

  /** That chat has gone on often without the person, and asks whether it may again. `pressHandout` takes the answer. */
  goOn(chatKey: string): HandoutGoOn | null {
    const remote = parseRemoteScopedId(chatKey), at = remote ?? parseCloudScopedId(chatKey);
    if (!at || (remote && !this.connectedHost(remote.hostId))) return null;
    return this.goingOn.find(({ hostId, workspaceId, chatId }) => hostId === remote?.hostId && workspaceId === at.workspaceId && chatId === at.id) ?? null;
  }

  /** Every chat in Cloud that waits for this person so. `askId`: null for one that another device answers. */
  cloudHandouts(): { workspaceId: string; chatId: string; askId: string | null }[] {
    return [...this.handouts.flatMap(({ hostId, askId, draft: { from: { workspaceId, chatId } } }) => hostId === null ? [{ workspaceId, chatId, askId }] : []),
      ...this.handoutsElsewhere.map(({ workspaceId, chatId }) => ({ workspaceId, chatId, askId: null })), ...this.goingOn.flatMap(({ hostId, workspaceId, chatId, askId }) => hostId === undefined ? [{ workspaceId, chatId, askId }] : [])];
  }

  /** With what the person pressed on that card. */
  async pressHandout(askId: string, yes: boolean, always = false): Promise<HandoutPressed> {
    const answer = await this.deps.commands.handout(askId, yes, always).catch(() => null);
    return answer?.ok ? answer.result as HandoutPressed : "again";
  }

  /** The computers where an agent works or waits for this person, or did when the connection ended. */
  busyHosts(): string[] {
    return [...this.streams].filter(([hostId, content]) => this.live() && this.hosts.get(hostId)?.expired !== true && hostBusy(content)).map(([hostId]) => hostId);
  }

  private connectedHost(hostId: string): boolean {
    const host = this.hosts.get(hostId);
    return this.live() && !!host?.connected && !host.expired;
  }

  private async sourceOf(key: string): Promise<RemoteRepositorySource> {
    const target = workspaceTarget(key);
    const { github, sharing } = (await this.prepareRead("workspace.access", target.hostId, { kind: "workspace", ...target }))();
    return { github, projectId: sharing?.projectId ?? null };
  }

  /** Read once until a turn ends there, or the connection or access moves. */
  private async namesOf(target: RemoteWorkspaceTarget, chatId: string): Promise<RemoteSavedNames | undefined> {
    const key = remoteWorkspaceKey(target);
    const read = () => {
      const names = Promise.all([this.workspace(key), this.chats(key), this.sourceOf(key).catch(() => ({ github: null }))])
        .then(([workspace, chats, { github }]) => ({ workspace, chats, github }));
      this.names.set(key, names);
      names.catch(() => { if (this.names.get(key) === names) this.names.delete(key); });
      return names;
    };
    const held = this.names.get(key), named = await (held ?? read());
    const of = ({ chats }: typeof named) => chats.find(row => row.chatId === chatId);
    const { workspace, github, chats } = of(named) || !held ? named : await read(), chat = of({ workspace, github, chats });
    return chat && {
      workspace: { title: workspace.title, branch: workspace.branch, repository: workspace.repository },
      chat: { title: chat.title, agentId: chat.agentId, updatedAt: chat.updatedAt }, github,
    };
  }

  private forgetNames(hostId: string, workspaceId?: string): void {
    for (const key of this.names.keys()) {
      const target = workspaceTarget(key);
      if (target.hostId === hostId && (workspaceId === undefined || target.workspaceId === workspaceId)) this.names.delete(key);
    }
  }

  content(hostId: string): RemoteHostContent | null {
    const host = this.hosts.get(hostId);
    if (!this.live() || !host || !(host.connected || this.kept.has(hostId)) || host.expired ||
        (host.grant.expiresAt !== undefined && host.grant.expiresAt <= (this.deps.now?.() ?? Date.now()))) return null;
    return this.streams.get(hostId) ?? null;
  }

  private receive(message: Extract<RemoteHostsMessage, { kind: "sync" | "event" }>): void {
    const { hostId } = message;
    if (!this.live() || !this.hosts.has(hostId)) return;
    const { content, outcome } = applyRemoteStream(this.streams.get(hostId) ?? null, message);
    if (outcome.kind === "resync") {
      this.unfollow(hostId);
      this.recover(hostId);
    } else if (content) {
      const before = this.streams.get(hostId);
      this.streams.set(hostId, content);
      if (before?.prompts !== content.prompts) promptsMoved();
      const turnId = message.kind === "event" ? (message.event as RemoteChatEvent).turnId : undefined;
      // Not for each word an agent writes.
      if (!turnId || before?.live[turnId]?.done !== content.live[turnId]?.done) activityMoved();
      const turn = turnId ? content.live[turnId] : undefined;
      if (turn && turnId && !before?.live[turnId]?.done && before?.live[turnId]?.done !== turn.done) {
        const key = remoteScopedId({ hostId, workspaceId: turn.workspaceId }, turn.chatId);
        if (!turn.done) this.deps.chatStarted?.(key);
        else if (turn.done !== "cancelled") this.deps.chatFinished?.(key, turn.done === "end_turn" ? "done" : "failed");
      }
      if (outcome.kind !== "applied") return;
      // The host sends a snapshot instead of what this window missed.
      if (message.kind === "sync") {
        this.focused.delete(hostId);
        this.watchBackgroundFiles();
        if (message.mode === "resynced") {
          this.transcripts.forget(hostId);
          this.forgetNames(hostId);
        } else this.transcripts.replayed(hostId);
        // Its cursors were the earlier connection's.
        this.stored.forget(hostId);
        this.queues.changed(hostId);
        this.chatAgents.changed(hostId);
        this.reread(hostId);
        void this.rows.refresh(hostId);
      } else {
        const event = message.event as RemoteChatEvent | RemoteHistoryEvent;
        if (event.kind === "history") {
          const told = event as RemoteHistoryEvent;
          if (this.stored.receive(hostId, told)) this.messagesMoved({ hostId, workspaceId: told.workspaceId }, told.chatId);
          return;
        }
        if (event.kind === "done" || event.kind === "message") this.rows.worked(hostId, event.workspaceId);
        this.transcripts.receive(hostId, event);
        const chatKey = remoteScopedId({ hostId, workspaceId: event.workspaceId }, event.chatId);
        // A Mac records the reason outside Local's change cursor. Reread the
        // opening prompt even if none of its stored text changed.
        if (event.kind === "done" && event.interruption) this.stored.forgetChat(chatKey);
        this.queues.event(chatKey, event);
        this.chatAgents.event(chatKey, event.kind);
        this.changed(hostId, event);
        if (turnId && before?.live[turnId]?.done !== content.live[turnId]?.done) this.watchBackgroundFiles();
      }
    }
  }

  private answered({ hostId, stream, requestId }: Extract<RemoteHostsMessage, { kind: "answered" }>): void {
    const content = this.streams.get(hostId);
    if (content?.stream !== stream || !content.prompts[requestId]) return;
    this.streams.set(hostId, { ...content, prompts: Object.fromEntries(Object.entries(content.prompts).filter(([id]) => id !== requestId)) });
    promptsMoved();
  }

  private recover(hostId: string): void {
    if (this.recovering.has(hostId)) return;
    // Main may still be publishing Connect. It waits for that attempt and never dials a disconnected host.
    const pending = this.deps.commands.resync(hostId).catch(() => {}).finally(() => {
      if (this.recovering.get(hostId) === pending) this.recovering.delete(hostId);
    });
    this.recovering.set(hostId, pending);
  }

  private unfollow(hostId: string): void {
    this.kept.delete(hostId);
    this.forgetNames(hostId);
    this.focused.delete(hostId);
    this.streams.delete(hostId);
    for (const key of this.dirtyFiles) if (parseRemoteWorkspaceKey(key)?.hostId === hostId) this.dirtyFiles.delete(key);
    this.watchBackgroundFiles();
    this.saved.forget(`remote:${hostId}:`);
    promptsMoved();
    this.transcripts.forget(hostId);
    this.messageFiles.forget(hostId);
    this.stored.forget(hostId);
  }

  /** Whether chats are kept on this device, and what is. */
  async offlineChats(): Promise<OfflineChats | null> {
    return this.history({ do: "state" }, answer => OfflineChatsSchema.safeParse(answer).data ?? null);
  }

  /** Off also removes what was kept. */
  async keepChats(on: boolean): Promise<boolean> {
    const done = !!await this.history({ do: "keep", on }, () => true);
    void this.rows.refreshSaved();
    return done;
  }

  async clearSavedChats(): Promise<boolean> {
    const done = !!await this.history({ do: "clear" }, () => true);
    void this.rows.refreshSaved();
    return done;
  }

  private async history<T>(action: RemoteHistoryAction, take: (result: unknown) => T): Promise<T | null> {
    if (!this.live()) return null;
    const { epoch } = this;
    const answer = await this.deps.commands.history(action).catch(() => null);
    return answer?.ok && this.live() && this.epoch === epoch ? take(answer.result) : null;
  }

  /** A chat as this device last saw it. Null when nothing is kept of it, or it may not be shown now. */
  async savedMessages(chatKey: string): Promise<AgentMessage[] | null> {
    const { target, chatId } = chatTarget(chatKey);
    const host = this.hosts.get(target.hostId);
    const held = this.kept.has(target.hostId) && this.content(target.hostId) ? this.stored.held(chatKey) ?? this.transcripts.held(chatKey) : null;
    if (held) return held;
    if (!this.live() || !host?.savesHistory || host.expired) return null;
    const deliver = await this.prepareReply(() => this.deps.commands.history({ do: "read", ...target, chatId }), target.hostId, "read", target.workspaceId);
    const answer = deliver();
    return answer.ok ? savedMessages(answer.result) : null;
  }

  private changed(hostId: string, event: RemoteChatEvent): void {
    const { workspaceId, chatId, kind, state } = event;
    // Nothing of these is in the transcript.
    if (kind === "queue" || (kind === "message" && state !== "running")) return;
    const target = { hostId, workspaceId };
    const chat = remoteScopedId(target, chatId);
    if (endsTool(event)) this.filesMoved(target);
    // Its host says itself when what it stored of the turn changed.
    if (kind !== "done" && this.stored.holds(hostId, { workspaceId, chatId })) return;
    const messages = () => this.messagesMoved(target, chatId);
    const waiting = this.rereads.get(chat);
    if (kind !== "done") {
      if (waiting === undefined) this.rereads.set(chat, setTimeout(messages, TURN_REREAD_MS));
      return;
    }
    clearTimeout(waiting);
    this.forgetNames(hostId, workspaceId);
    messages();
    this.lookAtFiles(remoteWorkspaceKey(target));
  }

  /** Offscreen tools send no completion events. Check only visible workspaces with unseen work. */
  private watchBackgroundFiles(): void {
    const active = new Set<string>();
    for (const [hostId, shown] of this.focused) {
      const content = this.streams.get(hostId);
      if (!content || !this.connectedHost(hostId)) continue;
      const consider = (workspaceId: string, chatId: string) => {
        const target = { hostId, workspaceId };
        if (shown.has(remoteScopedId(target, chatId))) return;
        if (this.shownWorkspace(target)) active.add(remoteWorkspaceKey(target));
        else this.dirtyFiles.add(remoteWorkspaceKey(target));
      };
      for (const turn of Object.values(content.live)) if (!turn.done) consider(turn.workspaceId, turn.chatId);
      for (const [chatId, window] of Object.entries(content.transcripts))
        if (runningTurn(content, chatId)) consider(window.workspaceId, chatId);
    }
    for (const [key, timer] of this.filePolls) if (!active.has(key)) {
      clearInterval(timer);
      this.filePolls.delete(key);
    }
    for (const key of active) if (!this.filePolls.has(key))
      this.filePolls.set(key, setInterval(() => this.lookAtFiles(key), BACKGROUND_FILES_MS));
  }

  private shownWorkspace({ hostId, workspaceId }: RemoteWorkspaceTarget): boolean {
    const shown = this.focused.get(hostId);
    return !shown || [...shown].some(chat => chat.startsWith(chatPrefix(hostId, workspaceId)));
  }

  private filesMoved(target: RemoteWorkspaceTarget): void {
    const key = remoteWorkspaceKey(target), look = this.looks.get(key), now = Date.now();
    if (look?.waiting !== undefined) return;
    const wait = Math.max(FILES_REREAD_MS, look ? look.at + FILES_EVERY_MS - now : 0);
    this.looks.set(key, { at: look?.at ?? 0, waiting: setTimeout(() => this.lookAtFiles(key), wait) });
  }

  private lookAtFiles(key: string): void {
    clearTimeout(this.looks.get(key)?.waiting);
    if (!this.shownWorkspace(parseRemoteWorkspaceKey(key)!)) {
      this.looks.delete(key);
      this.dirtyFiles.add(key);
      return;
    }
    this.dirtyFiles.delete(key);
    this.looks.set(key, { at: Date.now() });
    notifyRemoteRouter({ type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds: [key] });
  }

  private messagesMoved(target: RemoteWorkspaceTarget, chatId: string): void {
    const chat = remoteScopedId(target, chatId);
    clearTimeout(this.rereads.get(chat));
    this.rereads.delete(chat);
    if (this.focused.get(target.hostId)?.has(chat) === false) return;
    notifyRemoteRouter({ type: "DB_CHANGED", kinds: ["messages"], workspaceId: remoteWorkspaceKey(target), chatIds: [chat] });
  }

  private accessMoved({ hostId, changed, removed, listed = [] }: Extract<RemoteHostsMessage, { kind: "access" }>): void {
    if (!this.live() || !this.hosts.has(hostId)) return;
    const content = this.streams.get(hostId);
    if (content) this.streams.set(hostId, withoutWorkspaces(content, changed, removed));
    for (const workspaceId of [...changed, ...removed]) {
      const key = remoteWorkspaceKey({ hostId, workspaceId });
      this.workspaceRevisions.set(key, (this.workspaceRevisions.get(key) ?? 0) + 1);
      this.transcripts.forget(hostId, workspaceId);
      this.stored.forget(hostId, workspaceId);
      this.forgetNames(hostId, workspaceId);
      this.saved.forget(`remote:${hostId}:${workspaceId}:`);
      this.connections.get(key)?.connection.close();
      if (removed.includes(workspaceId)) {
        this.dirtyFiles.delete(key);
        this.connections.delete(key);
        this.terminals.accessChanged(hostId, false, workspaceId);
      } else if (this.connections.has(key) && this.connectedHost(hostId)) this.rereadWorkspace(key);
    }
    for (const workspaceId of listed) {
      this.forgetNames(hostId, workspaceId);
      const key = remoteWorkspaceKey({ hostId, workspaceId });
      if (this.connections.has(key)) notifyRemoteRouter({ type: "DB_CHANGED", kinds: ["workspaces"], workspaceIds: [key] });
    }
    this.watchBackgroundFiles();
    this.rows.access(hostId, removed);
    if (changed.length || removed.length) notifyRemoteRouter();
    promptsMoved();
  }

  private rereadWorkspace(key: string): void {
    notifyRemoteRouter({ type: "DB_CHANGED", kinds: ["workspaces", "messages"], workspaceId: key, workspaceIds: [key] });
  }

  /** Everything the window has opened on this host may have changed. */
  private reread(hostId: string): void {
    for (const [key, held] of this.connections)
      if (held.hostId === hostId) this.rereadWorkspace(key);
  }

  apply(message: RemoteHostsMessage): void {
    if (this.closed || message.kind === "pairing") return;
    if (message.kind === "prompts") {
      const { kind: _, hostId, workspaceId, chatId, ...device } = message;
      if (this.live() && this.hosts.has(hostId)) this.queues.device(remoteScopedId({ hostId, workspaceId }, chatId), device);
      return;
    }
    if (message.kind === "file") {
      if (this.live() && this.hosts.has(message.hostId)) this.attachments.told(message);
      return;
    }
    if (message.kind === "focus") {
      const { hostId, stream, chats } = message;
      if (!this.live() || this.streams.get(hostId)?.stream !== stream) return;
      const previous = this.focused.get(hostId);
      if (chats) this.focused.set(hostId, new Set(chats.map(({ workspaceId, chatId }) => remoteScopedId({ hostId, workspaceId }, chatId))));
      else this.focused.delete(hostId);
      for (const key of this.dirtyFiles) {
        const target = parseRemoteWorkspaceKey(key)!;
        if (target.hostId === hostId && this.shownWorkspace(target)) this.lookAtFiles(key);
      }
      this.watchBackgroundFiles();
      if (!chats) {
        if (previous) this.stored.reveal(hostId, previous);
        this.reread(hostId);
        return;
      }
      if (previous) this.stored.reveal(hostId, previous, this.focused.get(hostId));
      if (previous) for (const { workspaceId, chatId } of chats) {
        const target = { hostId, workspaceId };
        if (!previous.has(remoteScopedId(target, chatId))) this.messagesMoved(target, chatId);
      }
      return;
    }
    if (message.kind === "access") return this.accessMoved(message);
    if (message.kind === "answered") return this.answered(message);
    if (message.kind === "handouts") {
      this.handouts = message.cards;
      this.handoutsElsewhere = message.elsewhere;
      this.goingOn = message.goOn ?? [];
      return promptsMoved();
    }
    if (message.kind === "access-ended" || message.kind === "access-back" || message.kind === "computer-ended") return;
    if (message.kind !== "hosts") return this.receive(message);
    this.reports += 1;
    if (!message.enabled) {
      this.epoch += 1;
      this.goingOn = [];
      this.handouts = [];
      this.handoutsElsewhere = [];
      this.queues.drafts.clear();
      this.attachments.clear();
    }
    const changed: string[] = [], back: string[] = [];
    const next = new Map(message.enabled ? message.hosts.map(host => [host.hostId, host]) : []);
    for (const hostId of new Set([...this.hosts.keys(), ...next.keys()])) {
      const before = this.hosts.get(hostId);
      const after = next.get(hostId);
      if (sameAccess(before, after)) {
        if (this.kept.has(hostId) && (!after?.reconnects || after.unconfirmed)) this.unfollow(hostId);
        // What is open now is kept too, not only what is read next.
        if (after?.savesHistory && !before?.savesHistory && after.connected) back.push(hostId);
        continue;
      }
      const previousRevision = this.revisions.get(hostId) ?? 0;
      this.revisions.set(hostId, previousRevision + 1);
      changed.push(hostId);
      if (after?.connected) back.push(hostId);
      for (const held of this.connections.values()) if (held.hostId === hostId) held.connection.close();
      // Its answer can come after that sync, which stays valid.
      if (before?.expired && after && sameAccess({ ...before, expired: undefined }, after)) {
        if (after.connected && !this.streams.has(hostId)) this.recover(hostId);
        continue;
      }
      // Main delivers the initial sync before announcing the connected session.
      if (before && !before.connected && after?.connected && before.pairing === after.pairing && before.carrier === after.carrier) {
        this.kept.delete(hostId);
        continue;
      }
      if (before?.connected && after?.reconnects && !after.unconfirmed && this.streams.has(hostId) && sameAccess({ ...before, connected: after.connected }, after)) {
        this.kept.set(hostId, previousRevision);
        continue;
      }
      this.unfollow(hostId);
      this.recovering.delete(hostId);
    }
    // None is part of the access, and each can come later.
    const rowsMoved = [...this.hosts.values()].some(host => {
      const { savesHistory, organizationId, unconfirmed } = next.get(host.hostId) ?? {};
      return savesHistory !== host.savesHistory || organizationId !== host.organizationId || unconfirmed !== host.unconfirmed;
    });
    this.enabled = message.enabled;
    this.hosts = next;
    if (message.enabled) this.deps.menus?.retain([...next.values()].filter(host => !host.noAccess && !host.takenOff && host.state !== "access-revoked").map(host => host.pairing));
    this.deps.hostsChanged?.(next.values());
    notifyRemoteRouter();
    promptsMoved();
    for (const hostId of changed) this.terminals.accessChanged(hostId, next.has(hostId));
    for (const hostId of changed) {
      this.queues.changed(hostId);
      this.chatAgents.changed(hostId);
      if (next.has(hostId)) this.agentLists.changed(hostId);
      else { this.agentLists.forget(hostId); this.chatAgents.forget(hostId); }
    }
    this.watchBackgroundFiles();
    for (const hostId of back) {
      this.reread(hostId);
      this.attachments.connected(hostId);
    }
    if (changed.length || rowsMoved) this.rows.hostsChanged(changed);
  }

  /** This gate-on period ended: nothing more is sent or handed back. */
  close(): void {
    this.closed = true;
    this.epoch += 1;
    this.enabled = false;
    this.hosts = new Map();
    this.deps.hostsChanged?.([]);
    this.focused.clear();
    this.watchBackgroundFiles();
    this.streams.clear();
    this.kept.clear();
    this.transcripts.forget();
    this.messageFiles.forget();
    this.attachments.clear();
    this.stored.forget();
    this.saved.forget();
    this.names.clear();
    this.rows.hostsChanged([]);
    this.recovering.clear();
    for (const held of this.connections.values()) held.connection.close();
    this.connections.clear();
    this.terminals.close();
    for (const waiting of this.rereads.values()) clearTimeout(waiting);
    this.rereads.clear();
    for (const { waiting } of this.looks.values()) clearTimeout(waiting);
    this.looks.clear();
    this.dirtyFiles.clear();
    notifyRemoteRouter();
    promptsMoved();
  }

  private live(): boolean {
    return !this.closed && this.deps.active() && this.enabled;
  }

  private revision(hostId: string, workspaceId?: string): string {
    const host = this.revisions.get(hostId) ?? 0;
    return workspaceId === undefined ? `${host}` : `${host}/${this.workspaceRevisions.get(remoteWorkspaceKey({ hostId, workspaceId })) ?? 0}`;
  }

  // A pairing or grant can change between the IPC reply and the caller resuming.
  // Deliver after the last await. A completed write keeps its outcome alone if access changed.
  private async prepareReply(
    call: () => Promise<CallResult>, hostId: string, kind: "read" | "change", workspaceId?: string,
  ): Promise<() => CallResult> {
    const epoch = this.epoch;
    const revision = this.revision(hostId, workspaceId);
    const result = await call();
    return () => {
      if (epoch !== this.epoch || !this.live()) throw remoteUnavailableError();
      const changed = this.revision(hostId, workspaceId) !== revision;
      const expiresAt = this.hosts.get(hostId)?.grant.expiresAt;
      const expired = expiresAt !== undefined && expiresAt <= (this.deps.now?.() ?? Date.now());
      if (kind === "change") return changed || expired ? minimalOutcome(result) : result;
      if (changed) throw new RemoteRefusedError("host-changed");
      if (expired) throw new RemoteRefusedError("expired");
      return result;
    };
  }

  async refresh(): Promise<void> {
    if (this.closed) return;
    const reports = this.reports;
    const listed = await this.deps.commands.list();
    // A list asked for before any later report (an off report, a disconnect, a revocation) or a close is older than it.
    if (reports !== this.reports || this.closed) return;
    // Main is reading the owner's role again: the list is unknown, not empty, so the last confirmed one and the epoch stay.
    if (listed.revalidating) return;
    this.apply({ kind: "hosts", enabled: listed.enabled, hosts: listed.hosts });
  }

  host(hostId: string): RemoteHostView | undefined {
    return this.hosts.get(hostId);
  }

  /** Whether this device has that computer. Undefined until the app knows which ones it has. */
  has(hostId: string): boolean | undefined {
    return this.live() ? this.hosts.has(hostId) : undefined;
  }

  claims(message: RemoteWireRecord): boolean {
    return remoteIdentityValues(message).some(namesRemote);
  }

  connected(value: unknown): boolean {
    try {
      const target = remoteTargetForValue(value);
      return target !== null && !!this.dispatchable(target.hostId);
    } catch {
      return false;
    }
  }

  /** Only a temporary disconnect with the very same grant can retain the old names. */
  fileListKey(folder: string): string | undefined {
    let hostId: string;
    try { hostId = workspaceTarget(folder).hostId; } catch { return; }
    const host = this.hosts.get(hostId);
    if (!host || host.noAccess || host.takenOff || host.unconfirmed || host.state === "access-revoked") return;
    const held = this.kept.get(hostId);
    if (!this.connected(folder) && (held === undefined || !this.content(hostId))) return;
    return JSON.stringify([this.listingOwner, this.epoch, folder, held ?? this.revisions.get(hostId), this.workspaceRevisions.get(folder)]);
  }

  accessKey(value: unknown): string {
    let target: RemoteWorkspaceTarget | null = null;
    try { target = remoteTargetForValue(value); } catch { /* Malformed: no host. */ }
    return JSON.stringify([this.epoch, target?.hostId, target && this.revision(target.hostId, target.workspaceId), this.connected(value)]);
  }

  /** Paired, connected and granted, with the gate active; otherwise the request fails closed. */
  private dispatchable(hostId: string): RemoteHostView {
    const host = this.reachable(hostId);
    if (!Object.values(host.grant.repositories).some(capabilities => capabilities.length > 0)) throw remoteUnavailableError();
    return host;
  }

  /** The same without a repository, which a new computer doesn't have yet: enough to ask about its own agents, and nothing else. */
  private reachable(hostId: string): RemoteHostView {
    if (!this.live()) throw remoteUnavailableError();
    const host = this.hosts.get(hostId);
    if (!host || !host.connected || host.expired) throw remoteUnavailableError();
    const now = this.deps.now?.() ?? Date.now();
    if (host.grant.expiresAt !== undefined && host.grant.expiresAt <= now) throw remoteUnavailableError();
    return host;
  }

  /** The owner's explicit Connect. Main also connects again by itself what they left connected. */
  async connect(hostId: string): Promise<CallResult> {
    if (!this.live() || !this.hosts.has(hostId)) throw remoteUnavailableError();
    const epoch = this.epoch;
    const deliver = await this.prepareReply(() => this.deps.commands.connect(hostId), hostId, "change");
    if (epoch !== this.epoch || !this.live()) throw remoteUnavailableError();
    await this.refresh();
    return deliver();
  }

  /** Main publishes the host as not connected before it answers, which ends what is open there. */
  async disconnect(hostId: string): Promise<CallResult> {
    if (!this.live() || !this.hosts.has(hostId)) throw remoteUnavailableError();
    return minimalOutcome(await this.deps.commands.disconnect(hostId));
  }

  private connection(target: RemoteWorkspaceTarget): RemoteWorkspaceConnection {
    const key = remoteWorkspaceKey(target);
    const held = this.connections.get(key)?.connection;
    if (held && !held.ended) return held;
    const connection = new RemoteWorkspaceConnection(this.deps.commands, target, () => this.live(), held?.close());
    this.connections.set(key, { hostId: target.hostId, connection });
    return connection;
  }

  panelHost(key: string): PanelActions {
    const target = workspaceTarget(key);
    this.dispatchable(target.hostId);
    const connection = this.connection(target);
    const destination = { kind: "workspace" as const, ...target };
    const revision = this.revision(target.hostId, target.workspaceId);
    const current = () => {
      this.dispatchable(target.hostId);
      if (connection.ended || this.revision(target.hostId, target.workspaceId) !== revision) throw remoteUnavailableError();
    };
    const state = this.panelState.get(connection) ?? { publication: {}, logs: new Map() };
    this.panelState.set(connection, state);
    const pending = (operationId: string) => new PendingPanelChange(operationId, async () => {
      current();
      const result = await this.checkStatus(target.hostId, operationId);
      current();
      return result.ok ? (result.result as { state: string }).state : "uncertain";
    }, async () => {
      current();
      if (!(await this.dismiss(target.hostId, operationId)).ok) throw remoteUnavailableError();
    });
    const panel: PanelActions = {
      target, ...state,
      chatAgentId: chatId => this.content(target.hostId)?.workspaces[target.workspaceId]?.chats.find(chat => chat.chatId === chatId)?.agentId,
      rewind: (chatKey, messageId) => this.rewind(chatKey, messageId),
      undoRewind: resetId => this.undoRewind(resetId),
      access: async () => {
        current();
        const access = (await this.prepareRead("workspace.access", target.hostId, destination))();
        if (access.workspaceId !== target.workspaceId) throw remoteUnavailableError();
        return access;
      },
      checkPending: async operation => {
        current();
        const { sends } = await this.uncertain(target.hostId);
        current();
        const previous = sends.find(send => send.operation === operation && send.destination?.kind === "workspace" &&
          send.destination.hostId === target.hostId && send.destination.workspaceId === target.workspaceId);
        if (previous) throw pending(previous.operationId);
      },
      change: async (operation, params) => {
        if (operation === "git.push" || operation === "git.merge" || operation === "git.discard" || operation === "git.clean") await panel.checkPending(operation);
        current();
        const result = await this.operate(destination, operation, params);
        if (!result.ok && result.operationId && (result.reason === "uncertain" || result.reason === "outcome-unknown")) {
          current();
          const checked = await this.checkStatus(target.hostId, result.operationId).catch(() => undefined);
          current();
          const status = checked?.result as { state?: string; result?: unknown } | undefined;
          if (checked?.ok && status?.state === "succeeded") return status.result;
          if (checked?.ok && status?.state === "failed") throw panelFailure("failed");
          throw pending(result.operationId);
        }
        if (!result.ok) throw panelFailure(refusedBy(result).reason, this.hosts.get(target.hostId)?.name);
        current();
        return result.result;
      },
      read: async <T>(operation: string, params?: Record<string, unknown>) => {
        current();
        return (await this.prepareRead(operation as RemoteRead, target.hostId, destination, params))() as T;
      },
      terminals: ids => this.terminals.named(target, ids),
      latest: async chatId => {
        const window = await storesHistory(panel) ? await this.stored.latest(panel, chatId) : { messages: await this.transcripts.latest(panel, chatId) };
        if (this.hosts.get(target.hostId)?.savesHistory) this.saved.keep(remoteScopedId(target, chatId), window.messages);
        return { ...window, messages: withCompaction(window.messages, this.chatAgents.view(remoteScopedId(target, chatId))) };
      },
      withFiles: messages => this.messageFiles.on(panel, messages),
      sentFile: attachmentId => this.attachments.source(attachmentId),
      keptFile: (attachmentId, offset, maxBytes) => this.attachments.read(target, attachmentId, offset, maxBytes),
      supports: async (operation, revision) => {
        current();
        const answer = await connection.supports(operation, revision);
        if ("reason" in answer) throw new RemoteRefusedError(answer.reason);
        return answer.supported;
      },
      bindingGeneration: async () => {
        const scope = await this.connection(target).scope();
        if ("reason" in scope) throw new RemoteRefusedError(scope.reason);
        return scope.bindingGeneration;
      },
    };
    return panel;
  }

  private async panel(message: RemoteWireRecord): Promise<RemoteWireRecord> {
    const target = remoteRequestTarget(message);
    const { workspaceId } = message.type === "WORKSPACE_REQUEST" ? (message.params ?? {}) as { workspaceId?: string } : message;
    if (workspaceId !== undefined) workspaceTarget(workspaceId as string);
    const action = remotePanelAction(message);
    const answer = action ?? remotePanelRequest(message);
    if (!answer) throw remoteUnsupportedError(String(message.op ?? message.type));
    const host = this.panelHost(remoteWorkspaceKey(target));
    if (action) {
      try { return await action(host); }
      catch (error) {
        if (error instanceof RemoteRefusedError) throw panelFailure(error.reason, this.hosts.get(target.hostId)?.name);
        throw error;
      }
    }
    const deliver = await this.prepareReply(async () => ({ ok: true, result: await answer(host) }), target.hostId, "read", target.workspaceId);
    const response = deliver().result as RemoteWireRecord;
    if (message.op === "git.status" && response.result && typeof response.result === "object") reviewedStatus.set(response.result, host);
    return response;
  }

  async request(message: RemoteWireRecord): Promise<RemoteWireRecord> {
    const parsed = historyRequest.safeParse(message);
    if (!parsed.success) return this.panel(message);
    const { type, op, params } = parsed.data;
    const target = remoteRequestTarget({ type, op, params });
    const folder = remoteWorkspaceKey(target);
    const destination = { kind: "workspace" as const, ...target };
    const chatId = (key: string) => {
      const chat = parseRemoteScopedId(key);
      if (!chat || !uuid.safeParse(chat.id).success || remoteScopedId(target, chat.id) !== key) throw remoteUnavailableError();
      return chat.id;
    };
    if (op === "chats.titleSeeds") {
      if (params.workspaceId !== undefined && params.workspaceId !== folder) throw remoteUnavailableError();
      const request = { chatIds: [...new Set(params.chatIds.map(chatId))] };
      const deliver = await this.prepareRead(op, target.hostId, destination, request);
      const result = deliver();
      if (!answersRemoteHistory(result, target.workspaceId, request)) throw new RemoteRefusedError("invalid-response");
      const seeds = result.seeds.map(row => ({
        chatId: remoteScopedId(target, row.chatId), prompt: row.prompt, answered: row.answered,
        messageId: remoteTranscriptPrefix(target.hostId, target.workspaceId, result.bindingGeneration, row.chatId) + row.seq,
      }));
      return { type: "WORKSPACE_RESPONSE", op, result: { seeds } };
    }
    if (params.folder !== folder) throw remoteUnavailableError();
    const request = params.excludeChatId === undefined ? {} : { excludeChatId: chatId(params.excludeChatId) };
    const deliver = await this.prepareRead(op, target.hostId, destination, request);
    const result = deliver();
    if (!answersRemoteHistory(result, target.workspaceId, request)) throw new RemoteRefusedError("invalid-response");
    const summaries = result.summaries.map(row => ({
      ...row, chatId: remoteScopedId(target, row.chatId), folder, agentName: null, summaryAt: 0,
    }));
    return { type: "WORKSPACE_RESPONSE", op, result: { summaries } };
  }

  private async prepareRead<R extends RemoteRead>(
    operation: R, hostId: string, destination: RemoteDestination | undefined, params: Record<string, unknown> = {},
  ): Promise<() => z.infer<(typeof READ_RESULTS)[R]>> {
    if (Object.hasOwn(HOST_AGENT_READS, operation) || Object.hasOwn(HOST_UPDATE_READS, operation) || Object.hasOwn(HOST_SPACES_READS, operation) || Object.hasOwn(HOST_GITHUB_READS, operation) || Object.hasOwn(HOST_AUTOMATION_READS, operation) || Object.hasOwn(HOST_APPROVAL_READS, operation)) this.reachable(hostId);
    else this.dispatchable(hostId);
    const deliver = await this.prepareReply(() => destination?.kind === "workspace"
      ? this.connection(destination).read(operation, params)
      : this.deps.commands.read(hostId, operation, destination, params), hostId, "read", destination?.kind === "workspace" ? destination.workspaceId : undefined);
    return () => {
      const result = deliver();
      if (!result.ok) throw result.error?.code === "no-space" ? refusedBy(result) : new RemoteRefusedError(result.reason ?? "refused");
      const parsed = READ_RESULTS[operation].safeParse(result.result);
      if (!parsed.success) throw new RemoteRefusedError("invalid-response");
      return parsed.data as z.infer<(typeof READ_RESULTS)[R]>;
    };
  }

  async checkout<K extends keyof typeof checkoutReads>(
    key: string, operation: K, params: z.input<(typeof checkoutReads)[K]>,
  ): Promise<z.infer<(typeof checkoutReadResults)[K]>> {
    const target = workspaceTarget(key);
    if (!Object.hasOwn(checkoutReads, operation)) throw new RemoteRefusedError("invalid-params");
    const request = checkoutReads[operation].safeParse(params);
    if (!request.success) throw new RemoteRefusedError("invalid-params");
    const deliver = await this.prepareRead(operation, target.hostId, { kind: "workspace", ...target }, request.data);
    const reply = deliver();
    if (((operation === "git.branches" || operation === "git.tagList") && !answersRefList(request.data, reply)) ||
        (operation === "git.stashList" && (!("stashes" in reply) || !answersStashPage(request.data, reply))) ||
        ("path" in request.data && (!("path" in reply) || reply.path !== request.data.path)) ||
        ("sha" in request.data && (!("sha" in reply) || reply.sha !== request.data.sha)))
      throw new RemoteRefusedError("invalid-response");
    return reply as z.infer<(typeof checkoutReadResults)[K]>;
  }

  async terminal(key: string, params: TerminalQuery) {
    const target = workspaceTarget(key);
    const query = terminalQuery.safeParse(params);
    if (!query.success) throw new RemoteRefusedError("invalid-params");
    const deliver = await this.prepareRead("PTY_LIST", target.hostId, { kind: "workspace", ...target }, query.data);
    const result = deliver();
    if ("terminalId" in query.data ? !("terminalId" in result) || result.terminalId !== query.data.terminalId : !("terminals" in result))
      throw new RemoteRefusedError("invalid-response");
    return result;
  }

  /** Each answer also says which programs that computer still brings, where it can: without that an agent it only has to fetch looks missing. */
  async agents(hostId: string, params: Omit<z.input<typeof RemoteAgentsListParamsSchema>, "coming"> = {}): Promise<RemoteAgentsList> {
    const comes = takesRevision(await this.deps.commands.operations(hostId), "agents.list", 3);
    const query = RemoteAgentsListParamsSchema.safeParse({ ...params, ...(comes && { coming: true }) });
    if (!query.success) throw new RemoteRefusedError("invalid-params");
    const deliver = await this.prepareRead("agents.list", hostId, undefined, query.data);
    return deliver();
  }

  async workspaces(hostId: string): Promise<RemoteWorkspaceView[]> {
    return (await this.listed(hostId, false)).workspaces;
  }

  /** `archived`: those too, from a computer that can archive. */
  private async listed(hostId: string, archived: boolean): Promise<RemoteWorkspaceListing> {
    const deliver = await this.prepareRead("workspace.list", hostId, undefined, archived ? { archived } : {});
    const listed = deliver();
    return { workspaces: listed.workspaces.map(row => workspaceView(hostId, row)), ...(listed.archived && { archived: listed.archived }) };
  }

  async workspace(key: string): Promise<RemoteWorkspaceView> {
    const target = workspaceTarget(key);
    const deliver = await this.prepareRead("workspace.get", target.hostId, { kind: "workspace", ...target });
    const row = deliver();
    if (row.workspaceId !== target.workspaceId) throw new RemoteRefusedError("invalid-response");
    return workspaceView(target.hostId, row);
  }

  /** Who sees this workspace, and who its owner could share it with. Anyone else is refused `owner-required`. */
  async sharing(key: string): Promise<RemoteWorkspaceAccess> {
    const target = workspaceTarget(key);
    this.dispatchable(target.hostId);
    const asked = await this.connection(target).supports("workspace.access", 2);
    if ("reason" in asked) throw new RemoteRefusedError(asked.reason);
    if (!asked.supported) throw remoteUnsupportedError("workspace.access");
    const access = (await this.prepareRead("workspace.access", target.hostId, { kind: "workspace", ...target }, { candidates: true }))();
    if (access.workspaceId !== target.workspaceId || !access.candidates || !access.sharing) throw new RemoteRefusedError("invalid-response");
    return access;
  }

  async share(key: string, change: { visibility: "private" | "shared" | "project"; accounts: readonly string[]; expectedRevision: number }): Promise<void> {
    const answer = await this.operate({ kind: "workspace", ...workspaceTarget(key) }, "workspace.share", { ...change, accounts: [...change.accounts] });
    if (!answer.ok) throw refusedBy(answer);
  }

  /** Whether this person may do that there. Null: their rights, or that computer's version of Zeros, don't allow it. */
  mayChange(destination: string, operation: RemoteChange): "yes" | "not-connected" | null {
    const target = targetOf(destination), host = target && this.hosts.get(target.hostId);
    if (!this.live() || !host || host.expired) return null;
    const { hostId, workspaceId } = target;
    // An older host would open an ordinary terminal and leave the command out.
    if (operation === "PTY_CREATE" && !this.rows.runsCommands(hostId)) return null;
    const repositoryId = this.rows.offered(hostId, workspaceId, operation), needed = remoteOperationCapability(operation);
    if (!repositoryId || !needed || !host.grant.repositories[repositoryId]?.includes(needed)) return null;
    return this.connectedHost(hostId) ? "yes" : "not-connected";
  }

  async renameWorkspace(key: string, title: string): Promise<void> {
    const target = workspaceTarget(key);
    const answer = await this.operate({ kind: "workspace", ...target }, "workspace.rename", { title });
    if (!answer.ok) throw refusedBy(answer);
    this.rows.renamed(target.hostId, target.workspaceId, title);
  }

  /** Where the work there stands, as somebody says it. */
  async setWorkspaceStatus(key: string, status: LocalWorkspaceStatus): Promise<void> {
    const target = workspaceTarget(key);
    const answer = await this.operate({ kind: "workspace", ...target }, "workspace.setStatus", { status });
    if (!answer.ok) throw refusedBy(answer);
    this.rows.took(target.hostId, target.workspaceId, { status });
  }

  /** Or what that computer asks before it stops or loses anything there. */
  async archiveWorkspace(key: string, params: z.infer<typeof RemoteWorkspaceArchiveParamsSchema>, allowUnchecked = false): Promise<RemoteWorkspaceArchiveResult | null> {
    const target = workspaceTarget(key);
    const details = this.rows.archiveDetails(target.hostId) ??
      takesRevision(await this.deps.commands.operations(target.hostId), "workspace.archive", 2);
    // Never send a check-only request to a host that might treat it as Archive.
    if (!details && (!allowUnchecked || params.checkOnly)) return null;
    const left = params.checkOnly ? undefined : this.rows.leaving(target.hostId, target.workspaceId);
    let archivedAt: number | null = null;
    try {
      const result = await this.followed(target, "workspace.archive", details ? { ...params, details: true } : params, RemoteWorkspaceArchiveResultSchema);
      if ("archivedAt" in result) archivedAt = result.archivedAt;
      return result;
    } finally { left?.(archivedAt); }
  }

  async restoreWorkspace(key: string): Promise<RemoteWorkspaceRestoreResult> {
    const target = workspaceTarget(key);
    const listed = await this.deps.commands.operations(target.hostId).catch(() => ({ ok: false }));
    const includeSetup = ["workspace.restore", "workspace.setupInfo", "workspace.rerunSetup"].every(op => takesRevision(listed, op, 2));
    const result = await this.followed(target, "workspace.restore", includeSetup ? { includeSetup: true } : {}, RemoteWorkspaceRestoreResultSchema);
    this.rows.restored(target.hostId, target.workspaceId, result.branch);
    return result;
  }

  /**
   * A computer that takes longer than a request waits goes on by itself, and is asked how it went.
   * Neither goes over the workspace's own connection, which an archived one doesn't have, nor by its
   * access: that ends with the archive, before the answer.
   */
  private async followed<S extends z.ZodType>(target: RemoteWorkspaceTarget, operation: string, params: Record<string, unknown>, answers: S): Promise<z.infer<S>> {
    const { hostId } = target;
    const read = (result: unknown): z.infer<S> => {
      // What it did there stays. This device just doesn't have its words any more.
      if (result === undefined) throw new RemoteRefusedError("host-changed");
      const parsed = answers.safeParse(result);
      if (!parsed.success) throw new RemoteRefusedError("invalid-response");
      return parsed.data;
    };
    this.dispatchable(hostId);
    const sent = (await this.prepareReply(() => this.deps.commands.operate(hostId, operation, { kind: "workspace", ...target }, params), hostId, "change"))();
    if (sent.ok) return read(sent.result);
    if (sent.reason !== "uncertain" || !sent.operationId) throw refusedBy(sent);
    for (;;) {
      const asked = await this.checkStatus(hostId, sent.operationId).catch(() => undefined);
      const status = asked?.ok ? asked.result as { state: string; result?: unknown; error?: CallResult["error"] } : undefined;
      if (status?.state === "succeeded") return read(status.result);
      if (status?.state === "failed") throw refusedBy({ ok: false, reason: "failed", error: status.error });
      if (status?.state !== "accepted") throw refusedBy(sent);
      await new Promise(resolve => setTimeout(resolve, FOLLOW_MS));
    }
  }

  async renameChat(chatKey: string, title: string): Promise<void> {
    const { target, chatId } = chatTarget(chatKey);
    const answer = await this.operate({ kind: "workspace", ...target }, "chats.rename", { chatId, title });
    if (!answer.ok) throw refusedBy(answer);
  }

  async diff(key: string): Promise<RemoteDiffView> {
    const target = workspaceTarget(key);
    const deliver = await this.prepareRead("git.diff", target.hostId, { kind: "workspace", ...target });
    const diff = deliver();
    return { key: remoteWorkspaceKey(target), files: diff.files, patch: diff.patch, truncated: diff.truncated };
  }

  async chats(key: string): Promise<RemoteChatView[]> {
    const target = workspaceTarget(key);
    const deliver = await this.prepareRead("chats.list", target.hostId, { kind: "workspace", ...target });
    const listed = deliver();
    return listed.chats.map(chat => ({ key: remoteScopedId(target, chat.chatId), ...chat }));
  }

  async searchMessages(key: string, query: string, limit?: number) {
    const target = workspaceTarget(key);
    const request = RemoteMessageSearchParamsSchema.safeParse({ query, ...(limit === undefined ? {} : { limit }) });
    if (!request.success) throw new RemoteRefusedError("invalid-params");
    const deliver = await this.prepareRead("messages.search", target.hostId, { kind: "workspace", ...target }, request.data);
    const result = deliver();
    if (!answersRemoteSearch(result, target.workspaceId, limit)) throw new RemoteRefusedError("invalid-response");
    return {
      key: remoteWorkspaceKey(target), bindingGeneration: result.bindingGeneration,
      incomplete: result.incomplete, truncated: result.truncated,
      hits: result.hits.map(({ chatId, ...hit }) => ({ key: remoteScopedId(target, chatId), ...hit })),
    };
  }

  /** A chat named by its qualified id: the host, workspace and chat it belongs to come from the id alone. */
  async messages(chatKey: string, page: { before?: number; limit?: number } = {}): Promise<RemoteMessagesWindow> {
    const { target, chatId } = chatTarget(chatKey);
    const params = { chatId, ...(page.before === undefined ? {} : { before: page.before }), ...(page.limit === undefined ? {} : { limit: page.limit }) };
    const deliver = await this.prepareRead("messages.window", target.hostId, { kind: "workspace", ...target }, params);
    const window = deliver();
    if (window.chatId !== chatId) throw new RemoteRefusedError("invalid-response");
    return {
      key: remoteScopedId(target, chatId), entries: window.entries, hasOlder: window.hasOlder,
      ...(window.unrecorded === undefined ? {} : { unrecorded: window.unrecorded }),
    };
  }

  /** For remote-aware callers: one host operation, with the same checks. */
  async operate(destination: RemoteDestination, operation: string, params: Record<string, unknown> = {}): Promise<CallResult> {
    if (Object.hasOwn(HOST_AGENT_CHANGES, operation) || Object.hasOwn(HOST_UPDATE_CHANGES, operation) || Object.hasOwn(HOST_AUTOMATION_CHANGES, operation) || Object.hasOwn(HOST_APPROVAL_CHANGES, operation)) this.reachable(destination.hostId);
    else this.dispatchable(destination.hostId);
    const deliver = await this.prepareReply(() => destination.kind === "workspace"
      ? this.connection(destination).operate(operation, params)
      : this.deps.commands.operate(destination.hostId, operation, destination, params), destination.hostId, "change",
    destination.kind === "workspace" ? destination.workspaceId : undefined);
    if (operation === "workspace.create") void this.rows.refresh(destination.hostId);
    return deliver();
  }

  async answer(hostId: string, answer: { destination: { hostId: string } }, response: unknown): Promise<CallResult> {
    this.dispatchable(hostId);
    if (answer.destination.hostId !== hostId) throw remoteUnavailableError();
    const deliver = await this.prepareReply(() => this.deps.commands.answer(hostId, answer, response), hostId, "change");
    return deliver();
  }

  async pending(hostId: string): Promise<CallResult> {
    this.dispatchable(hostId);
    const deliver = await this.prepareReply(() => this.deps.commands.pending(hostId), hostId, "read");
    return deliver();
  }

  /** The window missed part of this host's stream: main reconnects it from a fresh snapshot. */
  async resync(hostId: string): Promise<CallResult> {
    this.dispatchable(hostId);
    const epoch = this.epoch;
    const deliver = await this.prepareReply(() => this.deps.commands.resync(hostId), hostId, "change");
    if (epoch !== this.epoch || !this.live()) throw remoteUnavailableError();
    await this.refresh();
    return deliver();
  }

  /**
   * The host's uncertain sends for its current pairing, kept in main. Listed
   * for any paired host, connected or not: a notice outlives its connection.
   */
  async uncertain(hostId: string): Promise<{ sends: RemoteUncertainSend[]; unreadable: number }> {
    const pairing = this.hosts.get(hostId)?.pairing;
    if (!this.live() || pairing === undefined) throw remoteUnavailableError();
    const epoch = this.epoch;
    const result = await this.deps.commands.uncertain(hostId);
    if (epoch !== this.epoch || !this.live()) throw remoteUnavailableError();
    if (!result.ok) throw new RemoteRefusedError(result.reason ?? "refused");
    const parsed = UncertainListSchema.safeParse(result.result);
    if (!parsed.success) throw new RemoteRefusedError("invalid-response");
    // Read under the pairing it was asked for, and that pairing is still the host's: a Forget and a new pairing meanwhile make it another host's list.
    if (parsed.data.pairing !== pairing || this.hosts.get(hostId)?.pairing !== pairing) throw new RemoteRefusedError("host-changed");
    return { sends: parsed.data.sends, unreadable: parsed.data.unreadable };
  }

  /** Asks the host what it recorded for an uncertain send; an outcome, so only that is kept once access changed. */
  async checkStatus(hostId: string, operationId: string): Promise<CallResult> {
    this.dispatchable(hostId);
    const deliver = await this.prepareReply(() => this.deps.commands.checkStatus(hostId, operationId), hostId, "change");
    return deliver();
  }

  /** Resends an unconfirmed send under its original id; main refuses anything else. */
  async retry(hostId: string, operationId: string): Promise<CallResult> {
    this.dispatchable(hostId);
    const deliver = await this.prepareReply(() => this.deps.commands.retry(hostId, operationId), hostId, "change");
    return deliver();
  }

  /** Dismisses a notice: nothing is sent to the host, so no connection is needed. */
  async dismiss(hostId: string, operationId: string): Promise<CallResult> {
    if (!this.live() || !this.hosts.has(hostId)) throw remoteUnavailableError();
    const epoch = this.epoch;
    const result = await this.deps.commands.dismiss(hostId, operationId);
    if (epoch !== this.epoch || !this.live()) throw remoteUnavailableError();
    return result;
  }
}

/** The installed bridge while remote workspaces are on, for remote-aware callers; null otherwise. */
export function activeRemoteHostBridge(): RemoteHostBridge | null {
  const router = remoteRouter();
  return router instanceof RemoteHostBridge ? router : null;
}
