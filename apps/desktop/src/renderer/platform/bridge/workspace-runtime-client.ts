import { decodeStoredAgentMessage } from "@zeros/protocol/agent-messages";
import { CloudCacheKnownSchema, type CloudCacheKnown } from "../../../../shared/cloud-chat-cache";
import { subscribeWorkspaceAccessEnded, workspaceAccessEnded } from "../team-sharing-registry";
import type { CloudHistoryReadOptions } from "../cloud-v2";
import { WorkspaceScopeSchema, workspaceScopeKey, type WorkspaceScope, type WorkspaceTranscriptWindow } from "@zeros/protocol/workspace-client";
import { readDesktopTranscript, type TranscriptAuthority } from "./workspace-transcript-attachment";
import type { BridgeMessage } from "./messages";
import type { CloudPromptReceiptFrame, CloudPromptReceiptStreamFrame } from "@zeros/protocol/cloud-v2-prompts";
import { CloudWorkspaceReadOnlyError } from "../cloud-workspace-read-only";
import { cloudRetryAfterMs, retryableCloudRequest } from "../cloud-request-retry";
import { RuntimeClient, runtimeExecutionKey, type ConnectionStatus } from "./ws-client";
import { CloudRuntimeAccessError } from "./cloud-runtime-access-error";
import { routeCloudRead } from "./direct-reads";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import type { CloudWorkspaceWakeIntent } from "../../state/cloud-workspace-wake";
import { relativeWorkspaceFilePath } from "../workspace-file-path";
import {
  cloudScopedId,
  cloudWorkspaceKey,
  isCloudOwnedSlug,
  parseCloudWorkspaceKey,
  parseCloudScopedId,
  type CloudWorkspaceTarget,
} from "./cloud-workspace-key";
import {
  cloudIncoming,
  cloudOutgoing,
  cloudRequestTarget,
  isCloudDesignEngineRequest,
  record,
  assertNoRemoteIdentity,
  remoteUnavailableError,
  isRemoteUnavailableError,
  requestIdentityValues,
  type CloudRuntimeScope,
  type WireRecord,
} from "./cloud-runtime-wire";
import { isRemoteDestinationValue, parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { onRemoteRouterChange, remoteRouter } from "./remote-router";

type Message = Partial<BridgeMessage> & { type: string };
const MAX_CLOUD_CONNECTIONS = 16;
const MAX_RETIRED_SNAPSHOTS = 64;
/** Peer open may reuse a confirmed, uninvalidated list for the catalog poll interval; lifecycle polling keeps its own cadence. */
export const WARM_LIST_REUSE_MS = 60_000;
/** The selection warm at launch can reuse the initial list; later polls still revalidate it. */
const PASSIVE_WARM_REUSE_MS = 5_000;
/** Renderer-only refresh ownership; never sent to an engine. */
export type ChatSnapshotRefresh = "all" | "local" | "retained" | readonly string[];
type RequestOptions = Exclude<
  Parameters<RuntimeClient["request"]>[1],
  number | undefined
> & { historyCurrent?: () => boolean; historyScope?: string; historyPayloads?: Map<string, string> };

/** A shared read can outlive its first caller. Ordinary history reads also authorize quiet retries. */
class HistoryReaders {
  private guards?: Set<() => boolean>;

  constructor(current?: () => boolean, readonly scope?: string) {
    if (current) this.guards = new Set([current]);
  }

  prerequisite(): HistoryReaders {
    return new HistoryReaders(this.guards ? this.current : undefined);
  }

  join(other: HistoryReaders): void {
    if (this === other || !this.guards) return;
    if (!other.guards) this.guards = undefined;
    else for (const guard of other.guards) this.guards.add(guard);
  }

  current = (): boolean => {
    if (!this.guards) return true;
    for (const guard of this.guards) {
      try { if (guard()) return true; } catch { /* unavailable scope */ }
      this.guards.delete(guard);
    }
    return false;
  };
}

/** A window part's budget, well below the relay's 4 MiB output queue (which holds replies while it rechecks access)
 * and the 16 MiB frame, so a slow link still makes progress on each part. */
const WINDOW_PART_BYTES = 1024 * 1024;
/** How long one bounded window read may take across all its parts. */
const WINDOW_READ_MS = 60_000;

/** The relay could not serve a bounded read (the worker is between connections): read the mirror over HTTP. */
class BoundedHistoryUnavailable extends Error {}
class HistoryOperationMismatch extends Error {}

export interface CloudPeer {
  client: RuntimeClient;
  scope: CloudRuntimeScope;
  release: () => void;
  runtimeId?: string;
  /** Use native admission's generation, not a catalog update that can race its reply. */
  generation?: number;
}
export interface WorkspaceRuntimeOptions {
  /** A live directory for qualified chat IDs. Omit for older clients, return "legacy" for an
   * unsupported lane, or null for lost membership. A refused read never changes lanes. */
  transcriptAuthority?: (qualifiedChatId: string) => TranscriptAuthority | "legacy" | null;
  open: (target: CloudWorkspaceTarget, options?: { signal: AbortSignal; wake?: boolean; reason?: "interaction"; wakeIntent?: CloudWorkspaceWakeIntent; dialNow?: AbortSignal }) => Promise<CloudPeer>;
  /** Account/catalog epoch and generation; never a credential or admission. */
  identity?: (target: CloudWorkspaceTarget) => string;
  /** The control plane refused a connection because the workspace is not running (its catalog row is stale). */
  notRunning?: (target: CloudWorkspaceTarget) => void;
  /** The workspace row's confirmed revision (version and status). A refusal is held only while it is unchanged: a newer
   * row (stopped, or woken by another Mac) ends the hold. */
  revision?: (target: CloudWorkspaceTarget) => string | undefined;
  /** Explicit wake ownership follows replacements and in-progress rollbacks.
   * Undefined revokes run access; passive connections remain exact-generation. */
  wakeOwner?: (target: CloudWorkspaceTarget) => WakeOwner | undefined;
  workspaces: () => readonly WireRecord[];
  /** Complete catalog confirmation includes an authoritative empty list. */
  workspacesConfirmed?: () => boolean;
  canAccess?: (target: CloudWorkspaceTarget) => boolean;
  /** A teammate's read-only workspace uses history and events, never a worker connection or wake. */
  readOnly?: (target: CloudWorkspaceTarget) => boolean;
  /** A relay socket can outlive its worker. Reuse it only while the worker is
   * running; background requests must not wake it through that old socket. */
  canReuseForWork?: (target: CloudWorkspaceTarget) => boolean;
  /** Protect connections needed by visible or live work; opening peers are
   * always protected independently of this optional routing policy. */
  liveWork?: (target: CloudWorkspaceTarget) => boolean;
  manage?: (target: CloudWorkspaceTarget, op: string, params?: WireRecord) => Promise<WireRecord>;
  /** The mirror returns native rows; apply the same workspace scoping as for worker replies. */
  readHistory?: (target: CloudWorkspaceTarget, op: string, params: WireRecord, options?: CloudHistoryReadOptions) => Promise<WireRecord>;
  cloudTranscriptScope?: (target: CloudWorkspaceTarget & { id: string }, binding: unknown) => WorkspaceScope | null;
  /** The workspace's native checkout path, used to scope mirror rows before a
   * worker has confirmed it in this session. */
  historyRoot?: (target: CloudWorkspaceTarget) => string | undefined;
  /** Direct reads: whether this workspace may open (and keep) its read socket now, as its revision; undefined when it
   * may not. Without this option every request goes over the relay. */
  directReads?: (target: CloudWorkspaceTarget) => string | undefined;
  /** direct-design-engine-v1: a cloud checkout's Design requests and capabilities, from its VM's direct Design socket.
   * Without this option a cloud Design request fails; it is never sent over the relay. */
  designEngine?: {
    request(message: WireRecord, options: number | RequestOptions): Promise<WireRecord>;
    capabilities(key: string): ReadonlySet<string> | undefined;
  };
}
interface WakeOwner { account: string; generation: number; stopVersion: number; lifecyclePending?: boolean; retargetVersion?: number }
/** A reader's request that needs the worker is refused here, never sent (the control plane would answer 409 workspace_read_only). */
export { CloudWorkspaceReadOnlyError } from "../cloud-workspace-read-only";
class CloudAdmissionGenerationChangedError extends Error {
  constructor(readonly generation: number) { super("Cloud workspace generation changed during admission"); }
}
/** A Cloud peer frame naming a remote host is dropped, never emitted as Cloud. */
function dropRemoteFrame(handle: () => void): void {
  try {
    handle();
  } catch (error) {
    if (!isRemoteUnavailableError(error)) throw error;
  }
}

/** The Local engine never owns a remote workspace; a row naming one, by any
 * identity or by placement, is dropped rather than shown as Local. */
function withoutRemoteRows(result: WireRecord): WireRecord {
  const keep = (row: unknown) => {
    const value = record(row);
    return !isRemoteDestinationValue(row) && value.placement !== "remote" &&
      ![value.path, value.repoSlug, value.parentWorkspaceId, value.mainRepoRoot, value.worktreePath].some(isRemoteDestinationValue) &&
      !requestIdentityValues(value).some(isRemoteDestinationValue);
  };
  const out = { ...result };
  for (const key of ["chats", "chatDeletions", "workspaces", "projects"])
    if (Array.isArray(out[key])) out[key] = (out[key] as unknown[]).filter(keep);
  return out;
}

function cloudHistoryReadError(response: BridgeMessage, invalidResponseMessage: string): Error {
  if (response.type !== "WORKSPACE_ERROR") return new Error(invalidResponseMessage);
  return Object.assign(new Error(response.message), {
    name: "WorkspaceOpError",
    code: response.code,
    ...(response.remediation !== undefined ? { remediation: response.remediation } : {}),
  });
}
interface ChatDelta { after: number; chats: WireRecord[]; chatDeletions: unknown[]; feed?: ChatFeed }
const MAX_CHAT_DELTAS = 256;
/** Pause before re-reading a chat list whose reply could not be trusted. It grows each round so repeated
 * untrusted replies back off instead of reading the whole list back to back. */
const CHAT_LIST_RETRY_MS = 250;
/** Catch-up rounds in one repair; an open gap after them is retried by a paced successor. */
const CHAT_REPAIR_ROUNDS = 10;
/** Successors back off from CHAT_LIST_RETRY_MS to this, then keep that rate while the gap stays open. */
const CHAT_REPAIR_MAX_MS = 30_000;
/** A worker's chat change number (SessionStore.chatFeed): `sequence` within one worker run, `epoch`. */
interface ChatFeed { epoch: string; sequence: number }
function chatFeed(value: unknown): ChatFeed | undefined {
  const feed = record(value);
  return typeof feed.epoch === "string" && feed.epoch && Number.isSafeInteger(feed.sequence) && Number(feed.sequence) >= 0
    ? { epoch: feed.epoch, sequence: Number(feed.sequence) } : undefined;
}

/** Where a cloud DB_CHANGED came from, for sync diagnostics: a worker
 * notification (`at` when it arrived), one whose rows were applied at once
 * (`at` when applied), this client publishing a read it finished, or a
 * teammate-view event for the control plane's copy, which starts no read. */
type ChatChangeSource = "notify" | "delta" | "read" | "mirror";
function chatChange(source: ChatChangeSource, at?: number): { chatChangeSource: ChatChangeSource; chatChangeAt?: number } {
  return at === undefined ? { chatChangeSource: source } : { chatChangeSource: source, chatChangeAt: at };
}

/** A chats.list snapshot with change-notification rows applied over it, in arrival order. */
function overlayChatDeltas(snapshot: WireRecord, deltas: readonly ChatDelta[]): WireRecord {
  if (!deltas.length) return snapshot;
  const byId = new Map<unknown, WireRecord>((Array.isArray(snapshot.chats) ? snapshot.chats : []).map(row => [record(row).id, record(row)]));
  const deleted = new Set<unknown>(Array.isArray(snapshot.chatDeletions) ? snapshot.chatDeletions : []);
  for (const delta of deltas) {
    for (const row of delta.chats) { byId.set(row.id, row); deleted.delete(row.id); }
    for (const id of delta.chatDeletions) { byId.delete(id); deleted.add(id); }
  }
  return { ...snapshot, chats: [...byId.values()].sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0)),
    chatDeletions: [...deleted] };
}

/** Chat and transcript operations that only read; the rest change history. */
const HISTORY_READ_OPS: ReadonlySet<string> = new Set(["chats.list", "chats.changes", "chats.titleSeeds", "chats.summariesForFolder",
  "messages.window", "messages.windowOlder", "messages.changes", "messages.search", "messages.since"]);

const safeJson = (text: string | undefined): unknown => { try { return JSON.parse(text ?? ""); } catch { return undefined; } };

export type CloudPromptReceiptEvent = { organizationId: string; workspaceId: string; frame: CloudPromptReceiptFrame | CloudPromptReceiptStreamFrame };
/** Not a bridge message type: the receipt subscription's slot in a peer's unsubscribers. */
const PROMPT_RECEIPTS = "\0prompt-receipts";

interface PeerEntry extends CloudPeer {
  /** An older worker's whole-list repair: at most one in flight, and one more if notices arrived meanwhile. */
  legacyListRead?: Promise<void>;
  legacyListDirty?: boolean;
  unsubscribers: Map<string, () => void>;
  stopStatus: () => void;
  snapshot: WireRecord;
  hasChatSnapshot: boolean;
  retired: boolean;
  opening: boolean;
  lastUsed: number;
  epoch: number;
  identity: string;
  snapshotRevision: number;
  /** The revision of the read `snapshot` came from. */
  appliedSnapshotRevision?: number;
  /** Rows from change notifications, tagged with the newest read revision started before each
   * arrived; a read reply re-applies the ones it may predate. */
  chatDeltas?: ChatDelta[];
  /** The newest `after` among deltas dropped past MAX_CHAT_DELTAS: a read at or below it may predate rows it can no longer re-apply. */
  droppedChatDeltaAfter?: number;
  /** performance.now() when the read behind `snapshot` started; diagnostics only. */
  snapshotReadAt?: number;
  /** `snapshot` holds every numbered chat change up to this one, with no gap. */
  chatFeed?: ChatFeed;
  /** Numbered changes received past a gap after `chatFeed`, in arrival order; a catch-up re-applies the newer ones. */
  chatFeedAhead?: ChatDelta[];
  /** The newest numbered change dropped from `chatFeedAhead` past its bound: a reply before it cannot re-apply it. */
  chatFeedDropped?: ChatFeed;
  /** When this copy last took in a read or change (`chatAcceptSequence`), to order it against the mirror. */
  acceptedAt?: number;
  /** This admission completed its own read: from then on its copy, not an earlier one, is the live source. */
  ownRead?: boolean;
  /** Reconnects seen, and the latest one a catch-up round started after has completed for: until it has, the copy
   * (and open transcripts) may lack changes made while away. */
  chatReconnects?: number;
  chatResyncedThrough?: number;
  /** The latest reconnect whose catch-up published a refresh. */
  chatPublishedThrough?: number;
  chatCatchUp?: Promise<void>;
  /** A paced successor for a catch-up that ended with the gap still open. */
  chatRepairTimer?: ReturnType<typeof setTimeout>;
  /** Successors scheduled since the copy was last whole, for the backoff. */
  chatRepairAttempts?: number;
  /** The wake that opened this peer. Its worker is the one that wake started. */
  wakeOwner?: WakeOwner;
}
interface LocalListEntry {
  result?: WireRecord;
  epoch: number;
  kind: "chats" | "workspaces";
  mutation: number;
  confirmedMutation?: number;
  pending?: Promise<void>;
  pendingEpoch?: number;
  error?: unknown;
}
interface OpeningPeer {
  promise: Promise<PeerEntry>;
  identity: string;
  target: CloudWorkspaceTarget;
  controller: AbortController;
  wake: boolean;
  consumers: number;
  owner?: WakeOwner;
  /** A passive open's: an explicit open that joins it aborts this, ending its wait for a start or stop to finish. */
  dialNow?: AbortController;
}
/** How long background reads stop asking for a workspace the control plane said is not running. */
const NOT_RUNNING_HOLD_MS = 30_000;
const notRunningRefusal = (error: unknown) =>
  (error as { status?: unknown } | null)?.status === 409 && (error as { code?: unknown }).code === "cloud_workspace_not_running";
interface RefusedAdmission {
  target: CloudWorkspaceTarget;
  identity: string;
  error: CloudRuntimeAccessError;
}

// Unscoped host operations stay Local; cloud requests carry their owner so focus changes cannot redirect them.
export class WorkspaceRuntimeClient extends RuntimeClient {
  private readonly peers = new Map<string, PeerEntry>();
  private readonly opening = new Map<string, OpeningPeer>();
  private readonly refusedAdmissions = new Map<string, RefusedAdmission>();
  /** A passive connection refused as not running: background reads reuse the refusal instead of each asking again. */
  private readonly notRunningHolds = new Map<string, { identity: string; revision: string | undefined; until: number; error: unknown }>();
  private readonly speculative = new Map<string, ReturnType<typeof setTimeout>>();
  private ongoingOpens = 0;
  private peerUseSequence = 0;
  private readonly historyIntents = new Map<string, number>();
  /** chats.list keys invalidated by a change event and not yet re-read: they must not supply historyCache. */
  private readonly unconfirmedLists = new Set<string>();
  private listInvalidations = 0;
  private readonly routedHandlers = new Map<
    string,
    Set<(message: BridgeMessage) => void>
  >();
  private readonly workspacePromptReceiptListeners = new Set<(event: CloudPromptReceiptEvent) => void>();
  private accountEpoch = 0;
  private workspaceStatusListeners = new Map<string, Set<() => void>>();
  private closed = false;
  /** The exact history key keeps its last confirmed data and next retry deadline. */
  private readonly historyRetries = new Map<string, { timer?: ReturnType<typeof setTimeout>; failures: number; error: unknown; readers: HistoryReaders }>();
  /** Per list key: chats whose transcript changed after the list was read (mark number), so the list's revision for
   * them no longer proves the transcript; a list read started after the mark clears it. */
  private readonly staleChatRevisions = new Map<string, Map<string, number>>();
  private revisionMarks = 0;
  private readonly history = new KeyedAsyncCache<WireRecord>({
    maxEntries: 64, maxWeight: 24 * 1024 * 1024,
    weightOf: value => JSON.stringify(value).length * 2,
  });
  private readonly historyWorkspaces = new Map<string, CloudWorkspaceTarget>();
  private readonly confirmedRoots = new Map<string, string>();
  private readonly historyWarmups = new Map<string, { flight: Promise<WireRecord>; readers: HistoryReaders }>();
  private readonly historyReaders = new Map<string, HistoryReaders>();
  private readonly historySources = new WeakMap<object, "worker" | "control-plane">();
  /** Orders accepted chat lists across a workspace's worker copies and its mirror; see confirmedCloudChats. */
  private chatAcceptSequence = 0;
  private readonly mirrorAcceptedAt = new Map<string, number>();

  /** Provenance belongs to this renderer's router, never a response field. */
  historySource(snapshot: object): "worker" | "control-plane" | undefined {
    return this.historySources.get(snapshot);
  }
  get supportsPassiveHistory(): boolean { return !!this.routing.readHistory; }

  private transcriptLifetime = new AbortController();
  private readonly localPages = new Map<string, { signal: AbortSignal; page: Promise<WorkspaceTranscriptWindow> }>();

  async localTranscriptPage(key: string, signal: AbortSignal, read: () => Promise<WorkspaceTranscriptWindow>) {
    const pending = this.localPages.get(key);
    if (pending?.signal === signal) return pending.page;
    const page = read();
    this.localPages.set(key, { signal, page });
    try { return await page; }
    finally { if (this.localPages.get(key)?.page === page) this.localPages.delete(key); }
  }

  private readonly localScopes = new Map<string, WorkspaceScope>();
  private localLifetime = new AbortController();

  private retireLocalScopes() {
    this.localScopes.clear();
    const old = this.localLifetime;
    this.localLifetime = new AbortController();
    old.abort();
  }

  private localMetadata(message: Message) {
    const { op, params } = message as WireRecord;
    if (this.executionIdentity.kind !== "local" || (op !== "chats.list" && op !== "chats.upsert" && op !== "chats.bulkUpsert")) return message;
    return { ...message, params: { ...record(params), localTranscript: true } } as Message;
  }

  private acceptLocalScopes(response: BridgeMessage, op: string, chats?: unknown[]) {
    if (this.routing.transcriptAuthority || response.type !== "WORKSPACE_RESPONSE" || response.op !== op) return;
    const { localTranscripts, chats: listed } = record(response.result);
    const rows = chats ?? listed;
    // A missing receipt cannot downgrade an already scoped read after writer loss.
    if (!Array.isArray(localTranscripts) || !Array.isArray(rows)) return;
    const expected = new Set(rows.map(row => record(row).id));
    const accepted = new Map<string, WorkspaceScope>();
    for (const value of localTranscripts) {
      const scope = WorkspaceScopeSchema.safeParse(value).data;
      if (scope?.placement !== "local" || !expected.has(scope.chatId) || accepted.has(scope.chatId)) return;
      accepted.set(scope.chatId, scope);
    }
    if (!chats) this.localScopes.clear();
    else for (const id of expected) if (typeof id === "string") this.localScopes.delete(id);
    for (const [id, scope] of accepted) this.localScopes.set(id, scope);
  }

  private async localChatWrite(message: Message, options: number | RequestOptions, chats: unknown[]) {
    const signal = this.localLifetime.signal;
    const response = await super.request(this.localMetadata(message), options);
    if (!signal.aborted) this.acceptLocalScopes(response, String((message as WireRecord).op), chats);
    return response;
  }

  private stopCloudAccess?: () => void;
  private readonly cloudReadLifetimes = new WeakMap<WireRecord, AbortController>();

  private watchCloudAccess() {
    if (!this.routing.cloudTranscriptScope || this.stopCloudAccess) return;
    this.stopCloudAccess = subscribeWorkspaceAccessEnded(target => {
      if (!workspaceAccessEnded(target)) return;
      const list = this.history.peekSnapshot(this.historyKey(target, "chats.list", {})).data;
      if (list) this.cloudReadLifetimes.get(list)?.abort();
      const key = cloudWorkspaceKey(target);
      this.historyWorkspaces.delete(key);
      for (const cached of this.history.keys()) if (cached.startsWith(`${key}\0`)) this.history.forget(cached);
    });
  }

  private cloudTranscriptAccess(chatId: string): TranscriptAuthority | "legacy" {
    const resolve = this.routing.cloudTranscriptScope;
    const target = resolve && parseCloudScopedId(chatId);
    if (!target || !resolve) return "legacy";
    if (workspaceAccessEnded(target)) throw new Error("Cloud transcript access ended");
    if (!WorkspaceScopeSchema.options.some(schema => schema.shape.placement.value === "cloud" &&
        schema.shape.chatId.safeParse(target.id).success)) return "legacy";
    const listKey = this.historyKey(target, "chats.list", {});
    const list = () => this.history.peekSnapshot(listKey).data;
    const contains = (snapshot: WireRecord) => Array.isArray(snapshot.chats) &&
      snapshot.chats.some(row => record(row).id === chatId) &&
      !(Array.isArray(snapshot.chatDeletions) && snapshot.chatDeletions.includes(chatId));
    const initial = list();
    if (!initial?.transcriptOwner || !contains(initial)) return "legacy";
    const lifetime = this.cloudReadLifetimes.get(initial) ?? new AbortController();
    this.cloudReadLifetimes.set(initial, lifetime);
    return { signal: lifetime.signal, scope: () => {
      const live = list();
      if (lifetime.signal.aborted || !live?.transcriptOwner || this.historySource(live) !== "control-plane" || !contains(live)) return null;
      const peer = this.peers.get(cloudWorkspaceKey(target));
      if (peer && !peer.retired && peer.ownRead && !contains(peer.snapshot)) return null;
      // Counts as a use: many older pages must not push out the list they need.
      this.history.getSnapshot(listKey);
      return resolve(target, live.transcriptOwner);
    } };
  }

  transcriptAccess(chatId: string) {
    const signal = this.transcriptLifetime.signal;
    const authority: TranscriptAuthority | "legacy" | null = this.routing.transcriptAuthority
      ? this.routing.transcriptAuthority(chatId)
      : this.localScopes.has(chatId)
        ? { scope: () => this.localScopes.get(chatId) ?? null, signal: this.localLifetime.signal }
        : this.cloudTranscriptAccess(chatId);
    if (!authority || this.closed || signal.aborted) throw new Error("Transcript access is unavailable");
    return { signal, authority };
  }

  retireTranscriptReads(): void {
    this.retireLocalScopes();
    this.localPages.clear();
    const previous = this.transcriptLifetime;
    this.transcriptLifetime = new AbortController();
    previous.abort();
  }

  private localEpoch = 0;
  private readonly localLists = new Map<string, LocalListEntry>();
  private readonly cloudRepositorySlugs = new Set<string>();
  private sawCloudCatalog = false;
  private readonly stopRemote: () => void;
  private readonly stopLocalStatus: () => void;
  private readonly stopLocalChanges: () => void;

  constructor(private readonly routing: WorkspaceRuntimeOptions) {
    super({ kind: "local" });
    this.stopRemote = onRemoteRouterChange(frame => { if (frame && typeof frame.type === "string") this.emit(frame.type, frame); });
    this.stopLocalStatus = super.onStatusChange(() => { this.localEpoch++; this.retireLocalScopes(); });
    // Only transport events invalidate Local lists; renderer publications must not invalidate themselves.
    this.stopLocalChanges = super.on("DB_CHANGED", message => {
      const { kinds } = message as unknown as WireRecord;
      if (!Array.isArray(kinds) || kinds.includes("messages") || kinds.includes("chats")) this.localPages.clear();
      for (const entry of this.localLists.values())
        if (!Array.isArray(kinds) || kinds.includes(entry.kind)) entry.mutation++;
    });
  }

  /** Explicit Local navigation waits for fresh Local metadata; a warm cloud catalog is not a substitute. */
  async requestLocalMetadata(op: "project.list" | "workspace.list" | "chats.list"): Promise<BridgeMessage> {
    if (this.executionIdentity.kind !== "local") {
      throw new Error("Local navigation requires the Local engine.");
    }
    const signal = this.localLifetime.signal;
    const response = await super.request(this.localMetadata({ type: "WORKSPACE_REQUEST", op }), 10_000);
    if (op === "chats.list" && !signal.aborted) this.acceptLocalScopes(response, op);
    if (response.type !== "WORKSPACE_RESPONSE") return response;
    const wire = response as unknown as WireRecord;
    return { ...response, result: withoutRemoteRows(record(wire.result)) } as unknown as BridgeMessage;
  }

  /** Per workspace: the current admission's copy once it has read it; otherwise whichever was accepted last, a
   * retired or still-loading worker copy or the control plane's mirror. Revalidation keeps the last accepted one. */
  private confirmedCloudChats(): Map<string, WireRecord> {
    const allowed = (target: CloudWorkspaceTarget) => !this.routing.canAccess || this.routing.canAccess(target);
    const mirror = (key: string): { data: WireRecord; at: number } | undefined => {
      const target = this.routing.readHistory ? this.historyWorkspaces.get(key) : undefined;
      if (!target || !allowed(target)) return undefined;
      const listKey = this.historyKey(target, "chats.list", {}), data = this.history.peekSnapshot(listKey).data;
      return data ? { data, at: this.mirrorAcceptedAt.get(listKey) ?? 0 } : undefined;
    };
    const confirmed = new Map<string, WireRecord>();
    for (const entry of this.peers.values()) {
      if (!entry.hasChatSnapshot || !allowed(entry.scope)) continue;
      const key = cloudWorkspaceKey(entry.scope), mirrored = !entry.retired && entry.ownRead ? undefined : mirror(key);
      confirmed.set(key, mirrored && mirrored.at > (entry.acceptedAt ?? 0) ? mirrored.data : entry.snapshot);
    }
    for (const key of this.historyWorkspaces.keys()) {
      if (confirmed.has(key)) continue;
      const mirrored = mirror(key);
      if (mirrored) confirmed.set(key, mirrored.data);
    }
    return confirmed;
  }

  private acceptChats(entry: PeerEntry, ownRead = false): void {
    entry.acceptedAt = ++this.chatAcceptSequence;
    if (ownRead) entry.ownRead = true;
  }

  /** Revalidate Local without making another backend wait for its transport.
   * A failed read retains the exact-key snapshot and never confirms emptiness. */
  private localList(message: Message, options: number | RequestOptions, refresh = true): LocalListEntry {
    const wire = message as unknown as WireRecord;
    const key = JSON.stringify([wire.op, Object.entries(record(wire.params)).sort(([a], [b]) => a.localeCompare(b))]);
    const entry: LocalListEntry = this.localLists.get(key) ?? {
      epoch: -1, kind: wire.op === "chats.list" ? "chats" : "workspaces", mutation: 0,
    };
    this.localLists.delete(key);
    this.localLists.set(key, entry);
    if (!refresh) return entry;
    if (entry.pending && entry.pendingEpoch === this.localEpoch) return entry;
    const epoch = this.localEpoch;
    entry.pendingEpoch = epoch;
    const flight = (async () => {
      // One flight owns the slot until the latest mutation is read; each flight can queue just one successor.
      while (epoch === this.localEpoch && !this.closed) {
        const mutation = entry.mutation;
        try {
          const signal = this.localLifetime.signal;
          const response = await super.request(this.localMetadata(message), options);
          if (epoch !== this.localEpoch || this.closed) return;
          if (mutation !== entry.mutation) continue;
          const { localTranscripts: _scopes, ...result } = record((response as unknown as WireRecord).result);
          if (response.type !== "WORKSPACE_RESPONSE" || !Array.isArray(result[entry.kind]))
            throw new Error("Could not read the Local workspace snapshot");
          if (!signal.aborted && entry.kind === "chats") this.acceptLocalScopes(response, "chats.list");
          const changed = JSON.stringify(entry.result) !== JSON.stringify(result);
          if (changed) entry.result = result;
          const becameReady = entry.epoch !== epoch || entry.error !== undefined || entry.confirmedMutation !== mutation;
          entry.epoch = epoch;
          entry.confirmedMutation = mutation;
          entry.error = undefined;
          if (changed || becameReady) this.emit("DB_CHANGED", {
            type: "DB_CHANGED", kinds: [entry.kind], snapshotPublication: true,
          });
        } catch (error) {
          if (epoch !== this.localEpoch || this.closed) return;
          if (mutation !== entry.mutation) continue;
          entry.error = error;
        }
        if (mutation === entry.mutation) return;
      }
    })().finally(() => {
      if (entry.pending === flight) entry.pending = undefined;
      for (const [oldKey, old] of this.localLists) {
        if (this.localLists.size <= 64) break;
        if (oldKey !== key && !old.pending) this.localLists.delete(oldKey);
      }
    });
    entry.pending = flight;
    return entry;
  }

  private async aggregateList(message: Message, options: number | RequestOptions, refresh: ChatSnapshotRefresh = "all"): Promise<BridgeMessage> {
    const wire = message as unknown as WireRecord;
    const params = record(wire.params);
    const epoch = this.accountEpoch;
    const localEpoch = this.localEpoch;
    const catalogRows = this.routing.workspaces();
    if (catalogRows.length) this.sawCloudCatalog = true;
    // Legacy opaque slugs need remembered ownership; production slugs encode their backend.
    for (const row of catalogRows) if (typeof row.repoSlug === "string") {
      this.cloudRepositorySlugs.delete(row.repoSlug);
      this.cloudRepositorySlugs.add(row.repoSlug);
    }
    while (this.cloudRepositorySlugs.size > 128)
      this.cloudRepositorySlugs.delete(this.cloudRepositorySlugs.values().next().value!);
    const catalogConfirmed = this.routing.workspacesConfirmed?.() ?? this.sawCloudCatalog;
    const cloudRows = () => this.routing.workspaces().filter(row =>
      (!params.repoSlug || row.repoSlug === params.repoSlug) &&
      (!params.status || row.status === params.status) &&
      (params.archived === undefined || Boolean(row.archivedAt) === params.archived));
    // A confirmed cloud listing never asks Local about an organization-owned repository.
    const cloudOnly = wire.op === "workspace.list" && typeof params.repoSlug === "string" &&
      (isCloudOwnedSlug(params.repoSlug) || this.cloudRepositorySlugs.has(params.repoSlug));
    if (cloudOnly && !catalogConfirmed && !catalogRows.some(row => row.repoSlug === params.repoSlug))
      throw new Error("Cloud workspace catalog is not confirmed");
    const refreshLocal = refresh === "all" || refresh === "local";
    const local = cloudOnly ? undefined : this.localList(message, options, refreshLocal);
    const cloudRefresh = wire.op === "chats.list" && !this.routing.readHistory
      ? [...this.peers.values()].filter(entry => !entry.retired &&
          (refresh === "all" || (Array.isArray(refresh) && refresh.includes(cloudWorkspaceKey(entry.scope)))))
        .map(async entry => {
          const before = entry.snapshot;
          await this.readChats(entry);
          if (entry.snapshot !== before) this.changed(cloudWorkspaceKey(entry.scope), ["chats"]);
        }) : [];
    const hasCloud = () => wire.op === "chats.list" ? this.confirmedCloudChats().size > 0 :
      (!params.repoSlug && catalogConfirmed) || cloudRows().length > 0;
    // Publish confirmed cloud data without waiting for a cold Local transport.
    if (!hasCloud() && !cloudOnly) {
      // Local-only reads preserve their awaited refresh contract. If cold
      // cloud peers are also loading, publish the first confirmed backend.
      await Promise.any([
        ...(refreshLocal && local?.pending ? [local.pending.then(() => {
          if (!local?.result) throw local?.error;
        })] : []),
        ...cloudRefresh.map(async read => {
          await read;
          if (!hasCloud()) throw new Error("Cloud history is still cold");
        }),
      ]).catch(() => {});
    } else {
      void Promise.allSettled(cloudRefresh);
      await Promise.resolve();
    }
    if (epoch !== this.accountEpoch || this.closed)
      throw Object.assign(new Error("Cloud account changed while loading conversations"), { code: "WORKSPACE_READ_SUPERSEDED" });
    // Local startup or reconnect is an ownership cancellation, not provider failure; independently confirmed cloud data may still publish.
    if (local && localEpoch !== this.localEpoch && !hasCloud())
      throw Object.assign(new Error("Local engine changed while loading the workspace snapshot"), { code: "WORKSPACE_READ_SUPERSEDED" });
    if (!local?.result && !hasCloud() && !cloudOnly)
      throw local?.error ?? new Error("No confirmed workspace snapshot is available");
    const result = withoutRemoteRows(local?.result ?? {});
    const confirmedLocal = !!local?.result && local.epoch === this.localEpoch &&
      local.confirmedMutation === local.mutation && !local.error;
    // A retained list is not a new confirmation; preserve newer consumer mutation receipts by surfacing failure.
    if (!confirmedLocal && !hasCloud() && !cloudOnly)
      throw local?.error ?? new Error("Local workspace snapshot is not confirmed");
    if (wire.op === "workspace.list") return {
      type: "WORKSPACE_RESPONSE", op: wire.op, result: {
        ...result, confirmedLocalWorkspaces: confirmedLocal,
        confirmedCloudWorkspaces: cloudOnly || catalogConfirmed,
        workspaces: [...(Array.isArray(result.workspaces) ? result.workspaces : []), ...cloudRows()],
      },
    } as unknown as BridgeMessage;
    const confirmed = this.confirmedCloudChats();
    const snapshots = [...confirmed.values()];
    const cloudReadAt = Object.fromEntries([...this.peers.values()].flatMap(entry => {
      const key = cloudWorkspaceKey(entry.scope);
      return confirmed.get(key) === entry.snapshot && entry.snapshotReadAt !== undefined ? [[key, entry.snapshotReadAt]] : [];
    }));
    return {
      type: "WORKSPACE_RESPONSE", op: wire.op, result: {
        ...result, confirmedLocalChats: confirmedLocal,
        confirmedCloudWorkspaces: [...confirmed.keys()], cloudReadAt,
        chats: [...(Array.isArray(result.chats) ? result.chats : []),
          ...snapshots.flatMap(s => Array.isArray(s.chats) ? s.chats : [])],
        chatDeletions: [...(Array.isArray(result.chatDeletions) ? result.chatDeletions : []),
          ...snapshots.flatMap(s => Array.isArray(s.chatDeletions) ? s.chatDeletions : [])],
      },
    } as unknown as BridgeMessage;
  }

  async chatSnapshot(refresh: ChatSnapshotRefresh): Promise<WireRecord> {
    const response = await this.aggregateList({ type: "WORKSPACE_REQUEST", op: "chats.list" } as Message, 10_000, refresh);
    return record((response as unknown as WireRecord).result);
  }

  async warmWorkspace(target: CloudWorkspaceTarget, options?: { intent: boolean }): Promise<void> {
    const key = cloudWorkspaceKey(target);
    if (options?.intent) this.rememberHistoryIntent(target);
    if (options?.intent && !this.peers.has(key) && !this.opening.has(key)) {
      // Speculation is capped and cannot evict selected or executing peers; a click synchronously promotes its pending connection.
      while (this.speculative.size >= 4) this.discardSpeculative(this.speculative.keys().next().value!);
      this.speculative.set(key, setTimeout(() => this.discardSpeculative(key), 15_000));
    } else if (!options?.intent) this.claimPeer(key);
    await this.peer(target);
  }

  /** Resolve a tool's literal path through an already-admitted owner. Hover
   * never opens a connection or wakes a VM to discover its filesystem root. */
  fileReferencePath(cwd: string, path: string): string | null {
    try {
      // Nothing here knows where a remote checkout is, so only a path inside it names a file.
      if (isRemoteDestinationValue(cwd))
        return remoteRouter() && parseRemoteWorkspaceKey(cwd) && !/^[~/]/.test(path) ? relativeWorkspaceFilePath(cwd, path) : null;
      const target = parseCloudWorkspaceKey(cwd);
      if (!target) return relativeWorkspaceFilePath(cwd, path);
      const peer = this.peers.get(cloudWorkspaceKey(target));
      const root = peer && !peer.retired && peer.identity === this.identity(target) &&
        this.routing.canAccess?.(target) !== false ? peer.scope.root : undefined;
      return relativeWorkspaceFilePath(cwd, path, root);
    } catch { return null; }
  }

  /** Explicit navigation and message preparation share one wake/admission.
   * Each caller owns cancellation; a navigation away cannot cancel a send. */
  async openWorkspace(target: CloudWorkspaceTarget, options?: { signal?: AbortSignal; reason?: "interaction"; wakeIntent?: CloudWorkspaceWakeIntent }): Promise<void> {
    const controller = new AbortController();
    const cancel = () => controller.abort(options?.signal?.reason);
    options?.signal?.addEventListener("abort", cancel, { once: true });
    if (options?.signal?.aborted) cancel();
    // Native admission and retargeting share one end-to-end intent budget.
    const safety = setTimeout(() => controller.abort(new Error("The cloud workspace is still starting after fifteen minutes. Try again when it is ready.")), 15 * 60_000);
    try { await this.openWorkspaceIntent(target, { signal: controller.signal, reason: options?.reason,
      wakeIntent: options?.wakeIntent ?? { id: crypto.randomUUID() } }); }
    finally { clearTimeout(safety); options?.signal?.removeEventListener("abort", cancel); }
  }

  private async openWorkspaceIntent(target: CloudWorkspaceTarget, options: { signal: AbortSignal; reason?: "interaction"; wakeIntent: CloudWorkspaceWakeIntent }): Promise<void> {
    const cancelled = () => options.signal.reason instanceof Error && options.signal.reason.name !== "AbortError"
      ? options.signal.reason : new Error("Cloud workspace open cancelled");
    const key = cloudWorkspaceKey(target);
    const identity = this.identity(target);
    const pending = this.opening.get(key);
    const requestedOwner = this.routing.wakeOwner?.(target);
    const owner = pending?.wake && pending.owner && requestedOwner &&
      pending.owner.account === requestedOwner.account && pending.owner.stopVersion === requestedOwner.stopVersion
      ? pending.owner : requestedOwner;
    const epoch = this.accountEpoch;
    const current = () => epoch === this.accountEpoch && (owner
      ? this.continuesWake(target, owner) : identity === this.identity(target));
    this.claimPeer(key);
    const open = () => {
      if (options.signal.aborted) return Promise.reject(cancelled());
      if (!current()) return Promise.reject(new Error("Cloud account changed while connecting"));
      const promise = this.peer(target, true, options.reason, owner, options.wakeIntent);
      const flight = this.opening.get(key);
      if (flight) flight.consumers++;
      return new Promise<PeerEntry>((resolve, reject) => {
        let settled = false;
        const finish = (cancelled: boolean) => {
          if (settled) return false;
          settled = true;
          options?.signal?.removeEventListener("abort", abort);
          if (flight && --flight.consumers === 0 && cancelled) {
            flight.controller.abort();
            if (this.opening.get(key) === flight) this.opening.delete(key);
            this.workspaceStatusChanged(key);
          }
          return true;
        };
        const abort = () => {
          if (finish(true)) reject(cancelled());
        };
        options?.signal?.addEventListener("abort", abort, { once: true });
        if (options?.signal?.aborted) abort();
        promise.then(value => { if (finish(false)) resolve(value); }, error => { if (finish(false)) reject(error); });
      });
    };
    if (pending?.identity === identity && !pending.wake) {
      // Even a successful passive attachment did not serialize with capture.
      // Await it, then prepare explicitly; never retry a submitted command.
      try { await open(); }
      catch (error) {
        if (options?.signal?.aborted || !current()) throw error;
      }
    }
    let generation = owner?.generation;
    let retargetVersion = owner?.retargetVersion ?? 0;
    let retiredAdmission: number | undefined;
    for (;;) {
      try { await open(); return; }
      catch (error) {
        const next = this.routing.wakeOwner?.(target);
        // Retarget only undispatched intent after a replacement or rollback; never replay a submitted command.
        const admitted = error instanceof CloudAdmissionGenerationChangedError ? error.generation : undefined;
        // N -> N+1 -> N can finish at the original number while a late N+1
        // admission arrives. Retire it and re-admit; bound duplicate stale replies.
        if (options?.signal?.aborted || !current() || !this.continuesWake(target, owner) || !next || generation === undefined ||
            next.generation === generation && (owner?.retargetVersion ?? 0) === retargetVersion &&
              (admitted === undefined || admitted === next.generation || admitted === retiredAdmission)) throw error;
        retiredAdmission = admitted;
        generation = next.generation;
        retargetVersion = owner?.retargetVersion ?? 0;
      }
    }
  }

  async warmHistoryWorkspace(target: CloudWorkspaceTarget, options?: { intent: boolean }): Promise<void> {
    if (!this.routing.readHistory) return;
    if (options?.intent) this.rememberHistoryIntent(target);
    await this.warmHistorySnapshot(target, PASSIVE_WARM_REUSE_MS);
  }

  /** Reader events invalidate mirrored history without opening a worker connection. */
  refreshHistoryWorkspace(target: CloudWorkspaceTarget): void {
    if (!this.routing.readHistory) return;
    this.invalidateHistory(target);
    this.changed(cloudWorkspaceKey(target), ["chats", "messages"], chatChange("mirror"));
  }

  private rememberHistoryIntent(target: CloudWorkspaceTarget): void {
    const now = performance.now();
    for (const [key, expires] of this.historyIntents) if (expires < now) this.historyIntents.delete(key);
    const key = this.historyKey(target, "chats.list", {});
    this.historyIntents.delete(key);
    this.historyIntents.set(key, now + 15_000);
    while (this.historyIntents.size > 32) this.historyIntents.delete(this.historyIntents.keys().next().value!);
  }

  private identity(target: CloudWorkspaceTarget): string {
    return `${this.accountEpoch}:${this.routing.identity?.(target) ?? ""}`;
  }

  /** Long-lived file sources and transfers fence each chunk against the exact
   * account/placement/generation captured at admission, including A → B → A. */
  workspaceExecutionKey(cwd: string): string {
    if (isRemoteDestinationValue(cwd)) throw remoteUnavailableError();
    const target = parseCloudWorkspaceKey(cwd);
    return target ? `${cloudWorkspaceKey(target)}:${this.identity(target)}` : runtimeExecutionKey(this.executionIdentity);
  }

  workspaceAccessKey(cwd: string): string {
    if (isRemoteDestinationValue(cwd)) return JSON.stringify(["remote", remoteRouter()?.accessKey(cwd) ?? null]);
    const target = parseCloudWorkspaceKey(cwd);
    if (!target) return runtimeExecutionKey(this.executionIdentity);
    const owner = this.routing.wakeOwner?.(target);
    return JSON.stringify([cloudWorkspaceKey(target), this.accountEpoch, owner?.account, owner?.stopVersion, this.routing.canAccess?.(target)]);
  }

  private warmHistorySnapshot(target: CloudWorkspaceTarget, reuseMs = 0, readers = new HistoryReaders()): Promise<WireRecord> {
    const key = cloudWorkspaceKey(target);
    const historyKey = this.historyKey(target, "chats.list", {});
    const pending = this.historyWarmups.get(historyKey);
    if (pending) {
      pending.readers.join(readers);
      return pending.flight;
    }
    if (this.historyWarmups.size >= 32) return Promise.reject(new Error("Too many cloud history reads"));
    const before = this.history.peekSnapshot(historyKey).data;
    // An invalidation forces a re-read even inside the confirmed list's reuse window.
    const reuse = this.unconfirmedLists.has(historyKey) ? 0 : reuseMs;
    const flight = this.readHistory(target, "chats.list", {}, reuse, readers).then(snapshot => {
      // Polling unchanged catalog data must not invalidate retained workspace surfaces.
      if (snapshot !== before && this.history.peekSnapshot(historyKey).data === snapshot)
        this.changed(key, ["chats", "messages"]);
      return snapshot;
    }).finally(() => {
      if (this.historyWarmups.get(historyKey)?.flight === flight) this.historyWarmups.delete(historyKey);
    });
    this.historyWarmups.set(historyKey, { flight, readers });
    return flight;
  }

  private mirrorScope(target: CloudWorkspaceTarget): CloudRuntimeScope {
    const root = this.confirmedRoots.get(cloudWorkspaceKey(target)) ?? this.routing.historyRoot?.(target);
    if (!root?.startsWith("/")) throw new Error("Cloud history is unavailable for this workspace");
    // A v2 worker reports its control-plane workspace ID as the native row ID.
    return { ...target, root, engineWorkspaceId: target.workspaceId };
  }

  async chatHistoryRevision(chatId: string): Promise<CloudCacheKnown | undefined> {
    const target = parseCloudScopedId(chatId);
    return target ? (await this.knownHistoryReady(target, "messages.window", { chatId }))?.known : undefined;
  }

  /** At launch all restored chats join one workspace list read; on failure use the normal transcript read. */
  private async knownHistoryReady(target: CloudWorkspaceTarget, op: string, params: WireRecord, readers?: HistoryReaders): Promise<CloudHistoryReadOptions | undefined> {
    if (op !== "messages.window" || params.before !== undefined || typeof params.chatId !== "string" || !this.routing.readHistory) return undefined;
    const listKey = this.historyKey(target, "chats.list", {});
    if (!this.history.peekSnapshot(listKey).data || this.unconfirmedLists.has(listKey))
      await this.warmHistorySnapshot(target, 0, readers?.prerequisite()).catch(() => undefined);
    return this.knownHistory(target, op, params);
  }

  /** Confirmed list revisions let the local cache reuse or continue a transcript; older mirrors omit them and use the normal read. */
  private knownHistory(target: CloudWorkspaceTarget, op: string, params: WireRecord): CloudHistoryReadOptions | undefined {
    if (op !== "messages.window" || params.before !== undefined || typeof params.chatId !== "string") return undefined;
    const listKey = this.historyKey(target, "chats.list", {});
    // An invalidated list can still paint but cannot prove transcript revisions until re-read. A revision the account
    // stream announced still bounds the read from below.
    if (this.unconfirmedLists.has(listKey) || this.staleChatRevisions.get(listKey)?.has(params.chatId)) {
      const atLeast = this.streamRevisions.get(cloudWorkspaceKey(target))?.get(params.chatId);
      return atLeast === undefined ? undefined : { atLeast };
    }
    const chats = this.history.peekSnapshot(listKey).data?.chats;
    const row = Array.isArray(chats) ? chats.find(chat => record(chat).id === params.chatId) : undefined;
    const known = CloudCacheKnownSchema.safeParse(record(row).historyCache);
    return known.success ? { known: known.data } : undefined;
  }

  private historyKey(target: CloudWorkspaceTarget, op: string, params: WireRecord, scope?: string): string {
    const base = `${cloudWorkspaceKey(target)}\0${this.identity(target)}\0${op}\0${JSON.stringify(params)}`;
    return scope ? `${base}\0scope:${scope}` : base;
  }
  /** `reuseMs`: a passive warm accepts a confirmed snapshot this old (an invalidation still forces a re-read). */
  private async readHistory(target: CloudWorkspaceTarget, op: string, params: WireRecord, reuseMs = 0,
    caller = new HistoryReaders()): Promise<WireRecord> {
    this.watchCloudAccess();
    const epoch = this.accountEpoch, listGeneration = this.listInvalidations, marks = this.revisionMarks;
    const identity = this.identity(target);
    const assertAccess = () => {
      if (this.closed || epoch !== this.accountEpoch || identity !== this.identity(target) || (this.routing.canAccess && !this.routing.canAccess(target)))
        throw new Error("Cloud history access changed");
    };
    assertAccess();
    const key = cloudWorkspaceKey(target);
    const attached = this.peers.get(key);
    // Separate worker and mirror cache keys so a late mirror reply cannot overwrite live streamed history.
    const peer = attached && attached.identity === identity && !attached.retired && attached.client.status === "connected"
      ? attached : undefined;
    const rows = op === "chats.list" ? "chats" : op === "messages.search" ? "hits" : "messages";
    const cacheKey = this.historyKey(target, op, params, caller.scope) + (peer ? `\0runtime:${peer.runtimeId}` : "");
    // Serve the confirmed transcript during the quiet retry window.
    const retry = this.historyRetries.get(cacheKey);
    if (retry?.timer) {
      retry.readers.join(caller);
      const kept = this.history.peekSnapshot(cacheKey).data;
      if (kept) return kept;
      throw retry.error;
    }
    let snapshot: WireRecord;
    // A mirror list this call fetched; it orders against worker copies only if the cache published this fetch, and is
    // stamped in the same step as that publication so no worker acceptance can fall in between.
    let fetched: WireRecord | undefined;
    const stampMirror = () => {
      if (!fetched) return;
      // Once this mirror list is the one shown, it covers chats whose transcripts changed before this read started;
      // until then the older list stays unproven for them.
      const listKey = this.historyKey(target, op, params), stale = this.staleChatRevisions.get(listKey);
      if (stale) { for (const [chatId, mark] of stale) if (mark <= marks) stale.delete(chatId); if (!stale.size) this.staleChatRevisions.delete(listKey); }
      this.mirrorAcceptedAt.delete(cacheKey);
      this.mirrorAcceptedAt.set(cacheKey, ++this.chatAcceptSequence);
      while (this.mirrorAcceptedAt.size > 128) this.mirrorAcceptedAt.delete(this.mirrorAcceptedAt.keys().next().value!);
    };
    const readers = this.historyReaders.get(cacheKey) ?? caller;
    readers.join(caller);
    this.historyReaders.set(cacheKey, readers);
    const wanted = readers.current;
    const beforeRead = () => {
      assertAccess();
      if (!wanted()) throw new Error("Cloud history access changed");
    };
    try { snapshot = await this.history.load(cacheKey, async () => {
      beforeRead();
      let result: WireRecord;
      let fromMirror = false;
      const readMirror = async () => {
        const scope = this.mirrorScope(target);
        const native = record(cloudOutgoing(scope, { type: "WORKSPACE_REQUEST", op, params }).params);
        const known = await this.knownHistoryReady(target, op, params, readers);
        beforeRead();
        const options = this.routing.cloudTranscriptScope && readers.scope ? { ...known, beforePublish: beforeRead } : known;
        const reply = await (options ? this.routing.readHistory!(target, op, native, options) : this.routing.readHistory!(target, op, native));
        return record(cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op, result: reply }).result);
      };
      if (peer) {
        this.assertCurrent(peer);
        const patched = op === "messages.window" && params.before === undefined
          ? await this.windowChanges(peer, params, this.history.peekSnapshot(cacheKey).data, wanted) : undefined;
        if (patched) result = patched;
        else {
          let response: BridgeMessage | undefined;
          try {
            response = await this.readNativeHistory(peer, cloudOutgoing(peer.scope, {
              type: "WORKSPACE_REQUEST", op, params,
            }) as Message, { historyCurrent: wanted });
          } catch (error) {
            // The worker is between connections and the relay cannot send this in parts: read the mirror.
            if (!(error instanceof BoundedHistoryUnavailable) || !this.routing.readHistory) throw error;
          }
          if (response) {
            this.assertCurrent(peer);
            if (response.type !== "WORKSPACE_RESPONSE" || !Array.isArray(record(record(response).result)[rows]))
              throw cloudHistoryReadError(response, "Could not read the current cloud transcript");
            result = record(cloudIncoming(peer.scope, response as unknown as WireRecord).result);
          } else { result = await readMirror(); fromMirror = true; }
        }
      } else { result = await readMirror(); fromMirror = true; }
      beforeRead();
      if (op === "chats.list" && "chatFeed" in result) {
        // A change number differs on every read; it must not make an unchanged list look new.
        const { chatFeed: _feed, ...listed } = result;
        result = listed;
      }
      this.historySources.set(result, fromMirror ? "control-plane" : "worker");
      if (op === "chats.list") {
        const previous = this.history.peekSnapshot(this.historyKey(target, op, params)).data;
        const kept = previous && JSON.stringify(previous) === JSON.stringify(result) ? previous : result;
        if (!peer) {
          // A list refresh must not strand the previous list's readers on revocation.
          const lifetime = previous && this.cloudReadLifetimes.get(previous);
          if (lifetime) this.cloudReadLifetimes.set(kept, lifetime);
          fetched = kept;
        }
        return kept;
      }
      return result;
    }, { maxAgeMs: Math.max(reuseMs, (this.historyIntents.get(cacheKey) ?? -1) >= performance.now() ? 15_000 : 1000),
      onCommit: stampMirror }); }
    catch (error) {
      assertAccess();
      if (!caller.current()) throw error;
      const confirmed = this.history.peekSnapshot(cacheKey).data;
      if (!retryableCloudRequest(error) || (!confirmed && op !== "chats.list")) {
        this.historyRetries.delete(cacheKey);
        throw error;
      }
      this.retryHistoryQuietly(cacheKey, error, readers, async () => {
        assertAccess();
        if (!wanted()) {
          this.historyRetries.delete(cacheKey);
          return;
        }
        if (op === "chats.list" && !peer) return this.warmHistorySnapshot(target, 0, readers);
        const fresh = await this.readHistory(target, op, params, 0, readers);
        if (fresh !== confirmed && op === "messages.window" && typeof params.chatId === "string")
          this.changed(key, ["messages"], { ...chatChange("read"), chatIds: [params.chatId] });
        return fresh;
      });
      if (!confirmed) throw error;
      return confirmed;
    } finally {
      if (this.historyReaders.get(cacheKey) === readers) this.historyReaders.delete(cacheKey);
    }
    if (!this.historyRetries.get(cacheKey)?.timer) this.historyRetries.delete(cacheKey);
    assertAccess();
    // Prefer an already-connected worker after a late mirror reply; passive reads never open or wake one.
    const currentPeer = this.peers.get(key);
    if (!peer && currentPeer && currentPeer.identity === identity && !currentPeer.retired &&
        currentPeer.client.status === "connected")
      return this.readHistory(target, op, params, 0, caller);
    if (op === "chats.list") {
      // Only a list read started after the latest invalidation can confirm it.
      if (listGeneration === this.listInvalidations) this.unconfirmedLists.delete(this.historyKey(target, op, params));

      this.historyWorkspaces.delete(key);
      this.historyWorkspaces.set(key, target);
      while (this.historyWorkspaces.size > 32) this.historyWorkspaces.delete(this.historyWorkspaces.keys().next().value!);
    }
    return snapshot;
  }

  /** A latest-window read whose worker numbers transcript changes asks only for what changed since the window it
   * holds. The worker names the exact rows of the window it would return now; this rebuilds it from held rows and
   * the changed ones. Undefined means read the whole window: nothing held, a reset (rows removed, another worker
   * run, a forgotten change), a failed request, or a row this copy cannot supply. */
  private async windowChanges(peer: PeerEntry, params: WireRecord, previous: WireRecord | undefined,
    historyCurrent: () => boolean): Promise<WireRecord | undefined> {
    const feed = chatFeed(previous?.messageFeed);
    if (!previous || !feed || !Array.isArray(previous.messages)) return undefined;
    let response: BridgeMessage;
    try {
      response = await this.readNativeHistory(peer, cloudOutgoing(peer.scope, { type: "WORKSPACE_REQUEST", op: "messages.changes",
        // Bounded like a window part: a larger delta resets, and the window is then read in parts.
        params: { chatId: params.chatId, epoch: feed.epoch, after: feed.sequence, maxBytes: WINDOW_PART_BYTES,
          ...(params.limit !== undefined ? { limit: params.limit } : {}) } }) as Message, { historyCurrent });
    } catch (error) {
      if (error instanceof HistoryOperationMismatch) throw error;
      return undefined;
    }
    this.assertCurrent(peer);
    if (response.type !== "WORKSPACE_RESPONSE") return undefined;
    const changes = record(cloudIncoming(peer.scope, response as unknown as WireRecord).result);
    const next = chatFeed(changes.messageFeed);
    if (changes.reset === true || !next || next.epoch !== feed.epoch || next.sequence < feed.sequence) return undefined;
    // History state follows the current reply's negotiation, including its absence.
    const { turnOpening: heldOpening, historyState: _heldHistory, ...rest } = previous;
    const history = changes.historyState ? { historyState: changes.historyState } : {};
    if (changes.unchanged === true) return { ...rest, ...(heldOpening ? { turnOpening: heldOpening } : {}), messageFeed: next, ...history };
    if (!Array.isArray(changes.ids) || !Array.isArray(changes.messages)) return undefined;
    const rows = new Map<unknown, unknown>([...previous.messages, ...(heldOpening ? [heldOpening] : [])].map(row => [record(row).msgId, row]));
    for (const row of changes.messages) rows.set(record(row).msgId, row);
    const messages: unknown[] = [];
    for (const id of changes.ids) {
      const row = rows.get(id);
      if (row === undefined) return undefined;
      messages.push(row);
    }
    let turnOpening: unknown;
    if (typeof changes.turnOpeningId === "string") {
      turnOpening = changes.turnOpening ?? rows.get(changes.turnOpeningId);
      if (turnOpening === undefined) return undefined;
    }
    return { ...rest, messages, messageFeed: next, ...(turnOpening !== undefined ? { turnOpening } : {}), ...history };
  }

  private retryHistoryQuietly(cacheKey: string, error: unknown, readers: HistoryReaders, read: () => Promise<unknown>): void {
    const entry = this.historyRetries.get(cacheKey) ?? { failures: 0, error, readers };
    if (entry.timer) { entry.readers.join(readers); return; }
    entry.readers = readers;
    const ceiling = Math.min(300_000, 30_000 * 2 ** entry.failures);
    entry.failures += 1;
    entry.error = error;
    const delay = Math.max(cloudRetryAfterMs(error), Math.round(ceiling / 2 + Math.random() * (ceiling / 2)));
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (!this.closed) void read().catch(() => {});
    }, Math.min(2_147_483_647, delay));
    this.historyRetries.delete(cacheKey);
    this.historyRetries.set(cacheKey, entry);
    while (this.historyRetries.size > 64) {
      const [oldest, value] = this.historyRetries.entries().next().value!;
      clearTimeout(value.timer); this.historyRetries.delete(oldest);
    }
  }

  /** A deleted chat's transcript reads, worker and mirror alike, are forgotten with their quiet retries: nothing
   * kept for a temporary outage can show it again. Searches, which can hold any chat, are invalidated. */
  private forgetChatHistory(target: CloudWorkspaceTarget, chatIds: ReadonlySet<string>): void {
    const prefix = `${cloudWorkspaceKey(target)}\0`;
    const forget = (key: string) => {
      if (!key.startsWith(prefix)) return false;
      const [, , op, params] = key.split("\0");
      if (op === "messages.search") { this.history.invalidate(key); return false; }
      return !!op?.startsWith("messages.") && chatIds.has(String(record(safeJson(params)).chatId));
    };
    for (const key of this.history.keys()) if (forget(key)) this.history.forget(key);
    for (const [key, retry] of this.historyRetries) if (forget(key)) { clearTimeout(retry.timer); this.historyRetries.delete(key); }
  }

  /** account-stream-v1: per workspace, the highest history revision announced for each chat. Trusted only while the
   * stream follows that workspace (`retainStreamRevisions`); a read with one is answered by the cache once it holds it. */
  private readonly streamRevisions = new Map<string, Map<string, number>>();
  /** A chat's history advanced: reads of it go stale. An open view re-reads once; a background chat is only marked. */
  historyNotice(target: CloudWorkspaceTarget, chatId: string, revision: number): void {
    // The stream names the workspace-local chat; cached reads are keyed by the scoped ID, as worker notices are.
    const key = cloudWorkspaceKey(target), scoped = cloudScopedId(target, chatId), chats = this.streamRevisions.get(key) ?? new Map<string, number>();
    chats.set(scoped, Math.max(chats.get(scoped) ?? 0, revision));
    while (chats.size > 1024) chats.delete(chats.keys().next().value!);
    this.streamRevisions.set(key, chats);
    // While the relay is up its own notices drive the live window; only the mirror copy, read when it drops, goes stale.
    // Worker and mirror revisions are never compared.
    const peer = this.peers.get(key), relayed = !!peer && !peer.retired && peer.client.status === "connected";
    this.invalidateHistory(target, { kinds: ["messages"], chatIds: [scoped], ...(relayed ? { mirrorOnly: true } : {}) });
  }
  retainStreamRevisions(keep: (target: CloudWorkspaceTarget) => boolean): void {
    for (const key of [...this.streamRevisions.keys()]) {
      const target = parseCloudWorkspaceKey(key);
      if (!target || !keep(target)) this.streamRevisions.delete(key);
    }
  }

  /** Drops cached history reads of a workspace. A worker notice names what changed (`kinds`, and `chatIds` for
   * transcripts): only reads that depend on it go, so another chat's transcript, older pages of other chats and a
   * notice about agents or code review leave them alone. Without a scope, every read goes. */
  private invalidateHistory(target: CloudWorkspaceTarget, scope?: { kinds: readonly string[]; chatIds?: readonly string[]; mirrorOnly?: boolean }): void {
    const prefix = `${cloudWorkspaceKey(target)}\0`;
    const list = !scope || scope.kinds.includes("chats") || scope.kinds.includes("workspaces");
    const messages = !scope || scope.kinds.includes("messages");
    const chats = scope?.chatIds ? new Set(scope.chatIds) : undefined;
    for (const key of this.history.keys()) {
      if (!key.startsWith(prefix) || scope?.mirrorOnly && key.includes("\0runtime:")) continue;
      const [, , op, params] = key.split("\0");
      const affected = op === "chats.list" ? list
        // A search can match any chat; a window belongs to one.
        : op === "messages.search" ? messages
        : op?.startsWith("messages.") ? messages && (!chats || chats.has(String(record(safeJson(params)).chatId)))
        : !scope;
      if (affected) this.history.invalidate(key);
    }
    if (messages && chats && !list) {
      // The list stays usable, but its revision no longer proves these chats' transcripts.
      const listKey = this.historyKey(target, "chats.list", {}), mark = ++this.revisionMarks;
      const stale = this.staleChatRevisions.get(listKey) ?? new Map<string, number>();
      for (const chatId of chats) stale.set(chatId, mark);
      this.staleChatRevisions.set(listKey, stale);
      while (stale.size > 1024) stale.delete(stale.keys().next().value!);
    }
    if (!list) return;
    this.listInvalidations++;
    // Invalidation markers live as long as their retained snapshots, never shorter.
    const listKey = this.historyKey(target, "chats.list", {});
    if (this.history.peekSnapshot(listKey).data !== undefined) this.unconfirmedLists.add(listKey);
    for (const marker of this.unconfirmedLists) if (this.history.peekSnapshot(marker).data === undefined) this.unconfirmedLists.delete(marker);
  }

  hasChatSnapshot(folder: string): boolean {
    const target = parseCloudWorkspaceKey(folder);
    const entry = target ? this.peers.get(cloudWorkspaceKey(target)) : undefined;
    if (entry?.hasChatSnapshot) entry.lastUsed = ++this.peerUseSequence;
    return !!target && (this.history.peekSnapshot(this.historyKey(target, "chats.list", {})).data !== undefined ||
      entry?.hasChatSnapshot === true);
  }

  /** Only the current connected worker can prove native transcript lineage, not the mirror or disk cache. */
  hasCloudNativeTranscript(chatId: string, executionId: string | null | undefined, limit: number): boolean {
    const target = parseCloudScopedId(chatId);
    if (!target || this.closed || this.routing.canAccess && !this.routing.canAccess(target)) return false;
    const entry = this.peers.get(cloudWorkspaceKey(target));
    if (!entry || entry.retired || entry.identity !== this.identity(target) || entry.client.status !== "connected") return false;
    void executionId;
    try {
      const { authority } = this.transcriptAccess(chatId);
      const scope = authority === "legacy" ? undefined : authority.scope();
      if (authority !== "legacy" && (!scope || authority.signal.aborted)) return false;
      const key = this.historyKey(target, "messages.window", { chatId, limit }, scope ? workspaceScopeKey(scope) : undefined);
      return this.history.peekSnapshot(key + `\0runtime:${entry.runtimeId}`).data !== undefined;
    } catch { return false; }
  }

  /** One workspace's live connection pushes prompt receipt status (prompt-receipts-v1 negotiated and live). */
  promptReceiptsLiveForWorkspace(folder?: string | null): boolean {
    const target = parseCloudWorkspaceKey(folder);
    const entry = target ? this.peers.get(cloudWorkspaceKey(target)) : undefined;
    return !!entry && !entry.retired && entry.epoch === this.accountEpoch && entry.client.promptReceiptsLive;
  }

  /** The workspace's live receipt stream (see RuntimeClient.promptReceiptStream), or undefined. */
  promptReceiptStreamForWorkspace(folder?: string | null): number | undefined {
    return this.promptReceiptsLiveForWorkspace(folder) ? this.peers.get(cloudWorkspaceKey(parseCloudWorkspaceKey(folder)!))!.client.promptReceiptStream : undefined;
  }

  onCloudPromptReceipts(listener: (event: CloudPromptReceiptEvent) => void): () => void {
    this.workspacePromptReceiptListeners.add(listener);
    return () => { this.workspacePromptReceiptListeners.delete(listener); };
  }

  statusForWorkspace(folder?: string | null): ConnectionStatus {
    if (isRemoteDestinationValue(folder)) return remoteRouter()?.connected(folder) ? "connected" : "disconnected";
    const target = parseCloudWorkspaceKey(folder);
    if (!target) return this.status;
    const key = cloudWorkspaceKey(target);
    if (this.opening.has(key)) return "connecting";
    const entry = this.peers.get(key);
    return entry && !entry.retired ? entry.client.status : "disconnected";
  }

  /** Somebody asked this app for the workspace's machine and it isn't connected yet; a passive attach doesn't count. */
  isWakingWorkspace(folder: string): boolean {
    const target = parseCloudWorkspaceKey(folder);
    return !!target && this.opening.get(cloudWorkspaceKey(target))?.wake === true;
  }

  private passivePeer(target: CloudWorkspaceTarget): PeerEntry | null {
    const entry = this.peers.get(cloudWorkspaceKey(target));
    if (this.closed || !entry || entry.retired || entry.epoch !== this.accountEpoch ||
        entry.identity !== this.identity(target) || entry.client.status !== "connected" ||
        this.routing.canAccess?.(target) === false) return null;
    const execution = entry.client.executionIdentity;
    if (execution && (execution.kind !== "cloud" || execution.organizationId !== target.organizationId ||
        execution.workspaceId !== target.workspaceId ||
        entry.generation !== undefined && entry.generation !== execution.generation)) return null;
    return entry;
  }

  private designEngine(message: WireRecord, options: number | RequestOptions): Promise<WireRecord> {
    if (!this.routing.designEngine) return Promise.reject(new Error("Design requires a direct workspace connection."));
    return this.routing.designEngine.request(message, options);
  }

  override supportsEngineCapability(capability: string, workspaceId?: string): boolean {
    if (isRemoteDestinationValue(workspaceId)) return false;
    const target = parseCloudWorkspaceKey(workspaceId);
    if (!target) return super.supportsEngineCapability(capability);
    // A cloud checkout's Design capabilities are its VM's Design socket's, not the relay's.
    if (capability.startsWith("design.")) return this.routing.designEngine?.capabilities(workspaceId!)?.has(capability) === true;
    return this.passivePeer(target)?.client.supportsEngineCapability(capability) === true;
  }

  override async requestConnected<T extends BridgeMessage = BridgeMessage>(
    message: Message,
    options: number | RequestOptions = 5000,
  ): Promise<T> {
    const routed = remoteRouter();
    if (routed?.claims(message as unknown as WireRecord)) return await routed.request(message as unknown as WireRecord) as unknown as T;
    assertNoRemoteIdentity(message as unknown as WireRecord);
    if (isCloudDesignEngineRequest(message as unknown as WireRecord)) return await this.designEngine(message as unknown as WireRecord, options) as unknown as T;
    const target = cloudRequestTarget(message as unknown as WireRecord);
    if (!target) return super.requestConnected<T>(message, options);
    const entry = this.passivePeer(target);
    if (!entry) throw new Error("Cloud workspace is disconnected");
    const execution = JSON.stringify(entry.client.executionIdentity);
    const native = cloudOutgoing(entry.scope, message as unknown as WireRecord);
    const response = await this.cloudRead(target, entry, native, options, () => entry.client.requestConnected(native as Message, options));
    if (this.passivePeer(target) !== entry || JSON.stringify(entry.client.executionIdentity) !== execution)
      throw new Error("Cloud connection changed while the request was running");
    return cloudIncoming(entry.scope, response as unknown as WireRecord) as unknown as T;
  }

  /** Renderer-only shell continuity. Admission IDs change on reconnect; only
   * a different engine instance proves that the old PTY registry was reset. */
  cloudEngineInstanceId(folder: string): string | undefined {
    const target = parseCloudWorkspaceKey(folder);
    if (!target) return undefined;
    const entry = this.peers.get(cloudWorkspaceKey(target));
    if (!entry || entry.retired || entry.identity !== this.identity(target)) return undefined;
    const identity = entry.client.executionIdentity;
    // Workers announce their process; older ones only have the workspace.
    return identity?.kind === "cloud" ? entry.client.engineInstanceId ?? identity.engineInstanceId : undefined;
  }

  /** A connected cloud peer's scope, so a terminal on this Mac's direct socket translates its frames as the relay does. */
  cloudTerminalScope(folder: string): CloudRuntimeScope | undefined {
    const target = parseCloudWorkspaceKey(folder);
    if (!target) return undefined;
    const entry = this.peers.get(cloudWorkspaceKey(target));
    if (!entry || entry.retired || entry.identity !== this.identity(target) || entry.epoch !== this.accountEpoch ||
        entry.client.status !== "connected" || (this.routing.canAccess && !this.routing.canAccess(target))) return undefined;
    return entry.scope;
  }

  onWorkspaceStatusChange(folder: string, listener: () => void): () => void {
    if (isRemoteDestinationValue(folder)) return onRemoteRouterChange(frame => { if (!frame) listener(); });
    const target = parseCloudWorkspaceKey(folder);
    if (!target) return this.onStatusChange(listener);
    const key = cloudWorkspaceKey(target);
    const listeners = this.workspaceStatusListeners.get(key) ?? new Set();
    listeners.add(listener);
    this.workspaceStatusListeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.workspaceStatusListeners.delete(key);
    };
  }

  private workspaceStatusChanged(key: string): void {
    for (const listener of this.workspaceStatusListeners.get(key) ?? [])
      listener();
  }

  private emit(type: string, message: WireRecord): void {
    for (const handler of this.routedHandlers.get(type) ?? [])
      handler(message as unknown as BridgeMessage);
  }

  private attach(entry: PeerEntry, type: string): void {
    if (entry.retired || entry.unsubscribers.has(type)) return;
    entry.unsubscribers.set(
      type,
      entry.client.on(type, (message) => dropRemoteFrame(() => {
        if (
          entry.retired ||
          entry.identity !== this.identity(entry.scope) ||
          entry.epoch !== this.accountEpoch ||
          this.peers.get(cloudWorkspaceKey(entry.scope)) !== entry
        )
          return;
        if (this.routing.canAccess && !this.routing.canAccess(entry.scope))
          return;
        let wire = message as unknown as WireRecord;
        if (type === "DB_CHANGED") {
          // Taken before any read below starts, so that read can show this change.
          const notifiedAt = performance.now();
          const kinds = Array.isArray(wire.kinds) ? wire.kinds.filter((kind): kind is string => typeof kind === "string") : undefined;
          const named = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string").map(id => cloudScopedId(entry.scope, id)) : [];
          // A deleted chat's transcript is gone too: its windows and searches depend on the deletion.
          const deleted = named(wire.chatDeletions), chatIds = [...named(wire.chatIds), ...deleted];
          this.invalidateHistory(entry.scope, kinds ? { kinds: deleted.length ? [...kinds, "messages"] : kinds, ...(chatIds.length ? { chatIds } : {}) } : undefined);
          const { chats, chatDeletions, chatFeed: rawFeed, ...rest } = wire;
          const feed = chatFeed(rawFeed);
          // A late notice the copy already covered (a catch-up got there first) changes nothing to trace.
          const covered = !!feed && entry.chatFeed?.epoch === feed.epoch && feed.sequence <= entry.chatFeed.sequence;
          const appliedAt = this.applyChatDelta(entry, chats, chatDeletions, feed);
          this.settleChatRepair(entry);
          // Native rows stay inside this client; listeners re-read the scoped snapshot.
          wire = { ...rest, ...chatChange(appliedAt === null ? "notify" : "delta", appliedAt ?? notifiedAt),
            // The change's worker number, so each Mac can log when it painted it (see ChatPaintTrace).
            ...(feed && appliedAt !== null && !covered ? { chatChangeFeed: feed } : {}) };
          // The delta paints at once. A numbered change in order needs nothing more; a gap asks for what
          // was missed. An unnumbered change (an older worker) still reads the whole list to repair the rest.
          if (this.routing.readHistory && Array.isArray(wire.kinds) && wire.kinds.includes("chats")) {
            // A paced repair already waiting covers this notice too; it must not be bypassed by ordinary traffic.
            if (feed && entry.hasChatSnapshot) { if ((!this.chatFeedCurrent(entry) || this.chatRepairNeeded(entry)) && !entry.chatRepairTimer) this.catchUpChats(entry); }
            else this.repairLegacyList(entry);
          }
        }
        // Scope engine-wide exits to this peer so the same provider's other conversations survive.
        if (
          type === "AGENT_AGENT_EXITED" &&
          !wire.sessionId &&
          !wire.executionId
        )
          return;
        this.emit(type, cloudIncoming(entry.scope, wire));
      })),
    );
  }

  /** Replaces a worker's chat list. A chat it no longer lists (a tombstone, or a row a repair dropped) takes its
   * cached transcript windows and searches with it, however the list learned of it: a notice, a numbered catch-up
   * or a whole-list read. */
  private setChatSnapshot(entry: PeerEntry, next: WireRecord): void {
    const ids = (snapshot: WireRecord) => new Set(((snapshot.chats as WireRecord[] | undefined) ?? []).map(row => String(row.id)));
    const before = ids(entry.snapshot), after = ids(next);
    const known = new Set(((entry.snapshot.chatDeletions as unknown[] | undefined) ?? []).map(String));
    const gone = [...before].filter(id => !after.has(id));
    for (const id of (next.chatDeletions as unknown[] | undefined) ?? []) if (!known.has(String(id))) gone.push(String(id));
    entry.snapshot = next;
    if (gone.length) this.forgetChatHistory(entry.scope, new Set(gone));
  }

  /** A worker change notification can carry the changed rows exactly as
   * chats.list returns them. Patch the confirmed copy at once so the list does
   * not wait for a re-read; reads still in flight keep their other rows and get
   * these rows re-applied over their reply. Returns when it was applied, or null
   * when there was nothing to apply. */
  private applyChatDelta(entry: PeerEntry, chats: unknown, chatDeletions: unknown, feed?: ChatFeed): number | null {
    const rows = Array.isArray(chats) ? chats : [], deletions = Array.isArray(chatDeletions) ? chatDeletions : [];
    if (!entry.hasChatSnapshot || (!rows.length && !deletions.length)) return null;
    // Already in the copy (a catch-up or list read covered it): re-applying would undo anything newer.
    if (feed && entry.chatFeed?.epoch === feed.epoch && feed.sequence <= entry.chatFeed.sequence) {
      entry.snapshotReadAt = performance.now();
      return entry.snapshotReadAt;
    }
    let delta: WireRecord;
    try {
      delta = record(cloudIncoming(entry.scope, { type: "WORKSPACE_RESPONSE", op: "chats.list",
        result: { chats: rows, chatDeletions: deletions } } as WireRecord).result);
    } catch { return null; }
    const mapped: ChatDelta = { after: entry.snapshotRevision,
      chats: Array.isArray(delta.chats) ? delta.chats.map(record) : [],
      chatDeletions: Array.isArray(delta.chatDeletions) ? delta.chatDeletions : [], ...(feed ? { feed } : {}) };
    if (mapped.chats.some(row => typeof row.id !== "string")) return null;
    if (feed) {
      const appliedAt = performance.now();
      this.setChatSnapshot(entry, overlayChatDeltas(entry.snapshot, [mapped]));
      entry.snapshotReadAt = appliedAt;
      // Before this admission's own first read, an early push is kept for that read, not a reason to prefer the
      // copy it inherited over a newer mirror.
      if (entry.ownRead) this.acceptChats(entry);
      (entry.chatFeedAhead ??= []).push(mapped);
      this.advanceChatFeed(entry);
      // Past the bound a reply can no longer re-apply every newer change: read the whole list, and only trust
      // a reply at or after the newest dropped change.
      if (entry.chatFeedAhead!.length > MAX_CHAT_DELTAS) {
        entry.chatFeed = undefined;
        for (const dropped of entry.chatFeedAhead!.splice(0, entry.chatFeedAhead!.length - MAX_CHAT_DELTAS))
          if (!entry.chatFeedDropped || dropped.feed!.epoch !== entry.chatFeedDropped.epoch || dropped.feed!.sequence > entry.chatFeedDropped.sequence)
            entry.chatFeedDropped = dropped.feed!;
      }
      return appliedAt;
    }
    const deltas = entry.chatDeltas ??= [];
    deltas.push(mapped);
    if (deltas.length > MAX_CHAT_DELTAS) for (const dropped of deltas.splice(0, deltas.length - MAX_CHAT_DELTAS))
      entry.droppedChatDeltaAfter = Math.max(entry.droppedChatDeltaAfter ?? -1, dropped.after);
    const appliedAt = performance.now();
    this.setChatSnapshot(entry, overlayChatDeltas(entry.snapshot, [mapped]));
    entry.snapshotReadAt = appliedAt;
    if (entry.ownRead) this.acceptChats(entry);
    return appliedAt;
  }

  /** Moves `chatFeed` through numbered changes that now follow it without a gap. */
  private advanceChatFeed(entry: PeerEntry): void {
    let feed = entry.chatFeed;
    const ahead = entry.chatFeedAhead;
    if (!feed || !ahead?.length) return;
    for (let next; (next = ahead.find(delta => delta.feed!.epoch === feed!.epoch && delta.feed!.sequence === feed!.sequence + 1));) feed = next.feed!;
    entry.chatFeed = feed;
    entry.chatFeedAhead = ahead.filter(delta => delta.feed!.epoch !== feed!.epoch || delta.feed!.sequence > feed!.sequence);
  }

  private chatFeedCurrent(entry: PeerEntry): boolean {
    return !!entry.chatFeed && !entry.chatFeedAhead?.length;
  }

  /** Numbered changes are waiting past a gap, a dropped one is not yet covered by a trusted reply, or a
   * reconnect's catch-up has not yet succeeded. */
  private chatRepairNeeded(entry: PeerEntry): boolean {
    return !!entry.chatFeedAhead?.length || !!entry.chatFeedDropped || (entry.chatReconnects ?? 0) > (entry.chatResyncedThrough ?? 0);
  }

  /** However the gap closed (a reply or the missing notice itself), a whole copy needs no waiting repair. */
  private settleChatRepair(entry: PeerEntry): void {
    if (this.chatRepairNeeded(entry)) return;
    clearTimeout(entry.chatRepairTimer);
    entry.chatRepairTimer = undefined;
    entry.chatRepairAttempts = 0;
  }

  /** A repair that failed or ran out of rounds with the gap open gets one paced successor, backing off to
   * CHAT_REPAIR_MAX_MS, so a quiet, still-connected Mac converges without another change or reconnect. */
  private scheduleChatRepair(entry: PeerEntry): void {
    if (entry.retired || entry.chatRepairTimer || entry.chatCatchUp || !this.chatRepairNeeded(entry)) return;
    const attempt = entry.chatRepairAttempts = (entry.chatRepairAttempts ?? 0) + 1;
    entry.chatRepairTimer = setTimeout(() => {
      entry.chatRepairTimer = undefined;
      if (!entry.retired && entry.client.status === "connected" && this.chatRepairNeeded(entry)) void this.catchUpChats(entry).catch(() => {});
    }, Math.min(CHAT_LIST_RETRY_MS * 2 ** (attempt - 1), CHAT_REPAIR_MAX_MS));
  }

  private chatReplyTrusted(entry: PeerEntry, feed: ChatFeed): boolean {
    const dropped = entry.chatFeedDropped;
    return !dropped || dropped.epoch !== feed.epoch || feed.sequence >= dropped.sequence;
  }

  /** The numbered changes a reply at `feed` may predate, oldest first. */
  private chatFeedNewer(entry: PeerEntry, feed: ChatFeed): ChatDelta[] {
    return (entry.chatFeedAhead ?? []).filter(delta => delta.feed!.epoch === feed.epoch && delta.feed!.sequence > feed.sequence)
      .sort((a, b) => a.feed!.sequence - b.feed!.sequence);
  }

  /** Fetches only the chat changes after this copy's last number; the whole list when the worker cannot say
   * (another run, an older runtime, or a number it no longer remembers). Shared while one is running. */
  private catchUpChats(entry: PeerEntry): Promise<void> {
    if (entry.chatCatchUp) return entry.chatCatchUp;
    const key = cloudWorkspaceKey(entry.scope);
    const flight = (async () => {
      // Changes can keep arriving past a new gap while one catch-up runs; each round must move the number
      // forward, and a stalled or long one ends in whole-list reads, complete as of a reply it can trust.
      for (let round = 0; round < CHAT_REPAIR_ROUNDS; round++) {
        const reconnects = entry.chatReconnects ?? 0;
        const before = entry.snapshot, feed = round < 8 ? entry.chatFeed : undefined;
        let full = !feed;
        if (!feed) await this.readChats(entry);
        else {
          const readAt = performance.now();
          const response = await this.readNativeHistory(entry, { type: "WORKSPACE_REQUEST", op: "chats.changes",
            params: { epoch: feed.epoch, after: feed.sequence } } as Message);
          this.assertCurrent(entry);
          const result = response.type === "WORKSPACE_RESPONSE" ? record(cloudIncoming(entry.scope, response as unknown as WireRecord).result) : undefined;
          const replied = chatFeed(result?.chatFeed);
          const stale = replied && entry.chatFeed?.epoch === replied.epoch && replied.sequence <= entry.chatFeed.sequence;
          if (!result || !replied || result.reset === true || replied.epoch !== feed.epoch || !Array.isArray(result.chats) ||
              !this.chatReplyTrusted(entry, replied)) {
            full = true;
            await this.readChats(entry);
          } else if (!stale) {
            const newer = this.chatFeedNewer(entry, replied);
            const patch: ChatDelta = { after: entry.snapshotRevision, chats: result.chats.map(record),
              chatDeletions: Array.isArray(result.chatDeletions) ? result.chatDeletions : [] };
            const next = overlayChatDeltas(entry.snapshot, [patch, ...newer]);
            if (JSON.stringify(next) !== JSON.stringify(entry.snapshot)) this.setChatSnapshot(entry, next);
            entry.chatFeed = replied;
            entry.chatFeedAhead = newer;
            entry.chatFeedDropped = undefined;
            entry.snapshotReadAt = readAt;
            if (entry.ownRead) this.acceptChats(entry);
            this.advanceChatFeed(entry);
          }
        }
        // A completed round that started after the latest reconnect has what that reconnect missed. Transcripts may
        // have changed while away too, even with the list unchanged: drop their cached reads and tell them once.
        // Only the round for the latest reconnect publishes that refresh; an earlier one is already superseded.
        if (reconnects > (entry.chatResyncedThrough ?? 0)) entry.chatResyncedThrough = reconnects;
        if (reconnects === (entry.chatReconnects ?? 0) && reconnects > (entry.chatPublishedThrough ?? 0)) {
          entry.chatPublishedThrough = reconnects;
          this.invalidateHistory(entry.scope);
          this.changed(key);
        } else if (entry.snapshot !== before) this.changed(key, ["chats"]);
        // Done once nothing numbered waits past a gap; a whole-list read can still leave one when changes
        // arrived after its snapshot but before its reply, so that continues incrementally.
        if (!this.chatRepairNeeded(entry)) return;
        // A whole-list reply it could not trust is retried by the paced successor, never back to back.
        if (full && entry.chatFeedDropped) return;
      }
    })().finally(() => {
      if (entry.chatCatchUp !== flight) return;
      entry.chatCatchUp = undefined;
      if (this.chatRepairNeeded(entry)) this.scheduleChatRepair(entry);
      else this.settleChatRepair(entry);
    });
    entry.chatCatchUp = flight;
    void flight.catch(() => {});
    return flight;
  }

  private peer(target: CloudWorkspaceTarget, wake = false, reason?: "interaction", intentOwner?: WakeOwner, wakeIntent?: CloudWorkspaceWakeIntent): Promise<PeerEntry> {
    if (this.routing.readOnly?.(target))
      return Promise.reject(new CloudWorkspaceReadOnlyError());
    if (this.routing.canAccess && !this.routing.canAccess(target))
      return Promise.reject(
        new Error(
          "Cloud workspace access has not been confirmed for this account",
        ),
      );
    const key = cloudWorkspaceKey(target);
    let identity = this.identity(target);
    const owner = wake ? intentOwner ?? this.routing.wakeOwner?.(target) : undefined;
    const pending = this.opening.get(key);
    if (pending && (pending.identity === identity || pending.wake && this.continuesWake(target, pending.owner))) {
      if (wake) pending.dialNow?.abort();
      return pending.promise;
    }
    if (pending) {
      pending.controller.abort();
      this.opening.delete(key);
    }
    const existing = this.peers.get(key);
    const connected = existing && existing.identity === identity && !existing.retired && existing.client.status === "connected";
    // The worker from this wake can be ready before its catalog changes from starting.
    const ownWake = connected && !!existing.wakeOwner && this.routing.wakeOwner?.(target)?.lifecyclePending === true &&
      this.continuesWake(target, existing.wakeOwner);
    if (connected && (ownWake || (this.routing.canReuseForWork ? this.routing.canReuseForWork(target) : !wake))) {
      existing.lastUsed = ++this.peerUseSequence;
      return Promise.resolve(existing);
    }
    if (this.closed)
      return Promise.reject(new Error("Workspace connections are closed"));
    // Passive reads cannot renew refused admission; explicit work or an authority identity change can.
    const refused = this.refusedAdmissions.get(key);
    if (refused?.identity !== identity) this.refusedAdmissions.delete(key);
    else if (!wake) return Promise.reject(refused.error);
    const hold = this.notRunningHolds.get(key);
    if (hold && !wake && hold.identity === identity && hold.revision === this.routing.revision?.(target) && Date.now() < hold.until)
      return Promise.reject(hold.error);
    if (hold) this.notRunningHolds.delete(key);
    // Keep admission charged through native settlement and hydration, even if a caller cancels.
    const live = [...this.peers.values()].filter(entry => !entry.retired && !entry.opening && entry !== existing);
    const atCapacity = live.length + this.ongoingOpens >= MAX_CLOUD_CONNECTIONS;
    const evicted = atCapacity ? live.filter(entry => !this.routing.liveWork?.(entry.scope))
      .sort((a, b) => a.lastUsed - b.lastUsed)[0] : undefined;
    if (this.ongoingOpens >= MAX_CLOUD_CONNECTIONS || atCapacity && !evicted)
      return Promise.reject(
        new Error(
          "All 16 cloud workspace connections are in use. Wait for one to finish connecting or become idle, then try again.",
        ),
      );
    this.ongoingOpens++;
    if (evicted) this.retirePeer(evicted);
    // Fresh work retires old admission without discarding its confirmed snapshot or replaying uncertain requests.
    if (existing) this.retirePeer(existing);
    const epoch = this.accountEpoch;
    const controller = new AbortController();
    const dialNow = wake ? undefined : new AbortController();
    const rememberRefusal = (error: unknown) => {
      if (!(error instanceof CloudRuntimeAccessError) || error.category === "transient" ||
          epoch !== this.accountEpoch || identity !== this.identity(target) || controller.signal.aborted ||
          this.closed || this.routing.canAccess?.(target) === false) return;
      this.refusedAdmissions.delete(key);
      this.refusedAdmissions.set(key, { target, identity, error });
      while (this.refusedAdmissions.size > 128)
        this.refusedAdmissions.delete(this.refusedAdmissions.keys().next().value!);
    };
    // Publish durable history before admission settles and reuse this exact read for initial hydration.
    const history = this.routing.readHistory ? this.warmHistorySnapshot(target, WARM_LIST_REUSE_MS) : undefined;
    void history?.catch(() => {});
    let opening: Promise<CloudPeer>;
    let admitted: PeerEntry | undefined;
    // The row this attempt saw: a refusal is held only if no newer row arrived while it was in flight.
    const startRevision = this.routing.revision?.(target);
    try {
      opening = this.routing.open(target, { signal: controller.signal,
        ...(wake ? { wake: true, wakeIntent, ...(reason ? { reason } : {}) } : { dialNow: dialNow!.signal }) });
    }
    catch (error) {
      this.ongoingOpens--;
      if (evicted) this.workspaceStatusChanged(cloudWorkspaceKey(evicted.scope));
      rememberRefusal(error);
      return Promise.reject(error);
    }
    const flight = opening
      .catch(error => {
        if (this.opening.get(key)?.promise === flight) {
          rememberRefusal(error);
          if (!wake && notRunningRefusal(error) && epoch === this.accountEpoch && !this.closed &&
              this.routing.revision?.(target) === startRevision) {
            this.notRunningHolds.delete(key);
            this.notRunningHolds.set(key, { identity, revision: startRevision, until: Date.now() + NOT_RUNNING_HOLD_MS, error });
            while (this.notRunningHolds.size > 128) this.notRunningHolds.delete(this.notRunningHolds.keys().next().value!);
            try { this.routing.notRunning?.(target); } catch { /* the catalog re-read is best effort */ }
          }
        }
        throw error;
      })
      .then(async (opened) => {
        if (owner && opened.generation !== undefined && opened.generation !== this.routing.wakeOwner?.(target)?.generation) {
          opened.release();
          throw new CloudAdmissionGenerationChangedError(opened.generation);
        }
        if (wake && this.continuesWake(target, owner)) identity = this.identity(target);
        if (
          epoch !== this.accountEpoch ||
          (owner && !this.continuesWake(target, owner)) ||
          controller.signal.aborted || identity !== this.identity(target) ||
          this.closed ||
          (this.routing.canAccess && !this.routing.canAccess(target))
        ) {
          opened.release();
          throw new Error("Cloud account changed while connecting");
        }
        if (cloudWorkspaceKey(opened.scope) !== key) {
          opened.release();
          throw new Error("Cloud connection returned a different workspace");
        }
        const entry: PeerEntry = {
          ...opened,
          epoch,
          identity,
          snapshotRevision: 0,
          unsubscribers: new Map(),
          stopStatus: () => {},
          snapshot: existing?.snapshot ?? { chats: [], chatDeletions: [] },
          hasChatSnapshot: existing?.hasChatSnapshot ?? false,
          ...(existing?.acceptedAt !== undefined ? { acceptedAt: existing.acceptedAt } : {}),
          retired: false,
          opening: true,
          lastUsed: ++this.peerUseSequence,
          ...(owner ? { wakeOwner: owner } : {}),
        };
        admitted = entry;
        this.peers.set(key, entry);
        this.confirmedRoots.delete(key);
        this.confirmedRoots.set(key, entry.scope.root);
        while (this.confirmedRoots.size > 64) this.confirmedRoots.delete(this.confirmedRoots.keys().next().value!);
        for (const type of this.routedHandlers.keys()) this.attach(entry, type);
        // A peer transport without receipt support never pushes.
        if (typeof entry.client.onPromptReceipts === "function") entry.unsubscribers.set(PROMPT_RECEIPTS, entry.client.onPromptReceipts(frame => {
          if (entry.retired || entry.identity !== this.identity(entry.scope) || entry.epoch !== this.accountEpoch ||
              this.peers.get(key) !== entry || (this.routing.canAccess && !this.routing.canAccess(entry.scope))) return;
          for (const listener of this.workspacePromptReceiptListeners)
            listener({ organizationId: entry.scope.organizationId, workspaceId: entry.scope.workspaceId, frame });
        }));
        entry.stopStatus = entry.client.onStatusChange((status) => {
          if (!entry.retired && status === "disconnected" && entry.client.lastRejection) this.retirePeer(entry);
          this.workspaceStatusChanged(key);
          if (entry.retired || status !== "connected" || epoch !== this.accountEpoch) return;
          // Numbered changes resume from the last one this copy holds; otherwise read the whole list. Until a round
          // started after this reconnect succeeds, the copy may lack changes made while away.
          entry.chatReconnects = (entry.chatReconnects ?? 0) + 1;
          clearTimeout(entry.chatRepairTimer);
          entry.chatRepairTimer = undefined;
          entry.chatRepairAttempts = 0;
          // A catch-up already running continues past this reconnect (its next round, or its paced successor if
          // the dropped connection fails it), so only an idle peer starts one.
          if (!entry.chatCatchUp) void this.catchUpChats(entry).catch(() => {});
        });
        // Read before first-attach writes so a stale boot cache cannot recreate a deletion or overwrite a newer title.
        try {
          await this.readChats(entry, history);
          if (controller.signal.aborted || epoch !== this.accountEpoch || identity !== this.identity(target))
            throw new Error("Cloud connection cancelled or changed while connecting");
          this.assertCurrent(entry);
        } catch (error) {
          if (this.peers.get(key) === entry) {
            this.retirePeer(entry);
            if (!entry.hasChatSnapshot) this.peers.delete(key);
            this.workspaceStatusChanged(key);
          }
          throw error;
        }
        if (epoch !== this.accountEpoch)
          throw new Error("Cloud account changed while connecting");
        this.refusedAdmissions.delete(key);
        this.notRunningHolds.delete(key);
        this.changed(key);
        this.workspaceStatusChanged(key);
        return entry;
      })
      .finally(() => {
        this.ongoingOpens--;
        if (admitted) admitted.opening = false;
        if (this.opening.get(key)?.promise === flight) this.opening.delete(key);
        this.workspaceStatusChanged(key);
      });
    this.opening.set(key, { promise: flight, identity, target, controller, wake, consumers: 0, owner, ...(dialNow ? { dialNow } : {}) });
    if (evicted) this.workspaceStatusChanged(cloudWorkspaceKey(evicted.scope));
    this.workspaceStatusChanged(key);
    return flight;
  }

  /** Publishes this client's own copy changing. By default that is a finished
   * read: any change it shows was already reported by its own notification. */
  private changed(key: string, kinds = ["chats", "messages", "workspaces", "git", "files"],
    change: ReturnType<typeof chatChange> & { chatIds?: string[] } = chatChange("read")): void {
    this.emit("DB_CHANGED", {
      type: "DB_CHANGED",
      kinds,
      workspaceId: key,
      workspaceIds: [key],
      cloudWorkspace: key,
      ...change,
    });
  }

  /** An older worker's unnumbered notice reads the whole list again. A burst shares one read in flight and at
   * most one after it, and the result republishes the list only. */
  private repairLegacyList(entry: PeerEntry): void {
    if (entry.legacyListRead) { entry.legacyListDirty = true; return; }
    entry.legacyListRead = this.readChats(entry).then(() => this.changed(cloudWorkspaceKey(entry.scope), ["chats"]), () => {})
      .finally(() => {
        entry.legacyListRead = undefined;
        if (!entry.legacyListDirty || entry.retired) return;
        entry.legacyListDirty = false;
        this.repairLegacyList(entry);
      });
  }

  private async readChats(entry: PeerEntry, warming?: Promise<WireRecord>): Promise<WireRecord> {
    this.assertCurrent(entry);
    const revision = ++entry.snapshotRevision, readAt = performance.now();
    let snapshot: WireRecord;
    if (entry.client.status !== "connected" && this.routing.readHistory) {
      snapshot = await (warming ?? this.readHistory(entry.scope, "chats.list", {}));
    } else {
      const response = await this.readNativeHistory(entry, {
        type: "WORKSPACE_REQUEST",
        op: "chats.list",
        params: {},
      } as Message);
      if (response.type !== "WORKSPACE_RESPONSE" ||
          !Array.isArray(record(record(response).result).chats))
        throw cloudHistoryReadError(response, "Could not read cloud conversations");
      if (entry.epoch !== this.accountEpoch)
        throw new Error("Cloud account changed");
      snapshot = record(cloudIncoming(entry.scope, response as unknown as WireRecord).result);
    }
    this.assertCurrent(entry);
    const { chatFeed: rawFeed, ...listed } = snapshot;
    snapshot = listed;
    const feed = chatFeed(rawFeed);
    if (feed) {
      const current = entry.chatFeed;
      if (entry.hasChatSnapshot && current?.epoch === feed.epoch && feed.sequence <= current.sequence) {
        // An equal revision confirms the retained rows. An older reply cannot refresh their timestamp.
        if (feed.sequence === current.sequence)
          entry.snapshotReadAt = Math.max(entry.snapshotReadAt ?? readAt, readAt);
        this.acceptChats(entry, true);
        return entry.snapshot;
      }
      if (!this.chatReplyTrusted(entry, feed)) {
        // It may predate a change no longer kept to re-apply over it: the shared, bounded catch-up reads again.
        void this.catchUpChats(entry);
        return entry.snapshot;
      }
      const newer = this.chatFeedNewer(entry, feed);
      snapshot = overlayChatDeltas(snapshot, newer);
      entry.appliedSnapshotRevision = Math.max(revision, entry.appliedSnapshotRevision ?? 0);
      entry.chatDeltas = (entry.chatDeltas ?? []).filter(delta => delta.after >= revision);
      if (JSON.stringify(entry.snapshot) !== JSON.stringify(snapshot)) this.setChatSnapshot(entry, snapshot);
      entry.hasChatSnapshot = true;
      this.acceptChats(entry, true);
      entry.snapshotReadAt = readAt;
      entry.chatFeed = feed;
      entry.chatFeedAhead = newer;
      entry.chatFeedDropped = undefined;
      this.advanceChatFeed(entry);
      return entry.snapshot;
    }
    // An unnumbered reply (an older runtime) says nothing about numbers seen before.
    entry.chatFeed = entry.chatFeedDropped = undefined;
    entry.chatFeedAhead = undefined;
    // A read that started later than the one shown is at least as new. Apply
    // it even when a still newer read is in flight: under continuous changes a
    // newer read always exists, and waiting for the newest would never refresh.
    if (revision <= (entry.droppedChatDeltaAfter ?? -1) && revision > (entry.appliedSnapshotRevision ?? 0)) {
      // This reply may be older than a delta no longer kept to re-apply over it: read again instead.
      this.repairLegacyList(entry);
      return entry.snapshot;
    }
    if (revision > (entry.appliedSnapshotRevision ?? 0)) {
      entry.appliedSnapshotRevision = revision;
      // Rows a notification delivered after this read started may be newer than the reply's.
      const later = (entry.chatDeltas ?? []).filter(delta => delta.after >= revision);
      entry.chatDeltas = later;
      snapshot = overlayChatDeltas(snapshot, later);
      if (JSON.stringify(entry.snapshot) !== JSON.stringify(snapshot)) this.setChatSnapshot(entry, snapshot);
      entry.hasChatSnapshot = true;
      this.acceptChats(entry, true);
      entry.snapshotReadAt = readAt;
    }
    return entry.snapshot;
  }

  private assertCurrent(entry: PeerEntry): void {
    if (entry.retired || entry.identity !== this.identity(entry.scope) || this.peers.get(cloudWorkspaceKey(entry.scope)) !== entry)
      throw new Error("Cloud connection changed while the request was running");
  }

  /** A worker history read. A window read asks for parts of at most WINDOW_PART_BYTES and joins them (a row too
   * large for a part arrives in pieces), so a window of any size arrives whole; a worker that predates parts
   * answers in one. Rows that change mid-read start it over, a bounded number of times. */
  private async readNativeHistory(entry: PeerEntry, message: Message, options: number | RequestOptions = 5000): Promise<BridgeMessage> {
    const wire = message as unknown as WireRecord;
    if (wire.type !== "WORKSPACE_REQUEST" || (wire.op !== "messages.window" && wire.op !== "messages.windowOlder"))
      return this.readNativeOnce(entry, message, options);
    return this.readWindow(entry, message, options);
  }

  // Both transports fill oversized rows before exposing the page. Only a
  // Cloud worker supplies continuations for the rest of the same window.
  private async readWindow(entry: PeerEntry | null, message: Message, options: number | RequestOptions) {
    const wire = message as unknown as WireRecord;
    const params = record(wire.params), deadline = performance.now() + WINDOW_READ_MS;
    // The deadline cancels a part still waiting for a transport slot or in flight, and no reply is taken after it.
    const expiry = new AbortController(), expiring = setTimeout(() => expiry.abort(), WINDOW_READ_MS);
    const given = typeof options === "number" ? { timeoutMs: options } : options;
    const signal = given.signal ? AbortSignal.any([given.signal, expiry.signal]) : expiry.signal;
    try { return await this.readBoundedWindow(entry, message, wire, params, deadline, { ...given, signal }); }
    finally { clearTimeout(expiring); }
  }

  private async readBoundedWindow(entry: PeerEntry | null, message: Message, wire: WireRecord, params: WireRecord, deadline: number,
    options: RequestOptions): Promise<BridgeMessage> {
    let raw: BridgeMessage | undefined;
    const request = async (op: string, values: WireRecord): Promise<WireRecord | BridgeMessage> => {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error("Could not read the current transcript in time");
      // Each part has at most what is left of the whole read's time.
      const bounded = { ...options, timeoutMs: Math.min(options.timeoutMs ?? 5000, remaining) };
      const response = raw = entry
        ? await this.readNativeOnce(entry, { type: "WORKSPACE_REQUEST", op, params: { ...values, maxBytes: WINDOW_PART_BYTES } } as unknown as Message, bounded, deadline)
        : await this.readLocalPage(op === wire.op ? message : { type: "WORKSPACE_REQUEST", op, params: values } as Message, bounded);
      if (performance.now() > deadline) throw new Error("Could not read the current transcript in time");
      if (response.type === "WORKSPACE_ERROR" && (response as unknown as WireRecord).code === "history_too_large") throw new BoundedHistoryUnavailable();
      return response.type === "WORKSPACE_RESPONSE" ? record(record(response).result) : response;
    };
    const isReply = (value: WireRecord | BridgeMessage): value is WireRecord => !("type" in value && typeof value.type === "string");
    for (let attempt = 0; attempt < 3; attempt++) {
      options.historyPayloads?.clear();
      const first = await request(String(wire.op), params);
      if (!isReply(first)) return first;
      if (!first.continuation && !first.at) return raw!;
      const parts: unknown[][] = [Array.isArray(first.messages) ? first.messages : []];
      let next = first.continuation === undefined ? undefined : record(first.continuation), restarted = false;
      const at = record(first.at ?? first.continuation);
      while (next) {
        const part = await request("messages.windowPart", { chatId: params.chatId, ...next });
        if (!isReply(part)) return part;
        if (part.reset === true) { restarted = true; break; }
        const following = part.continuation === undefined ? undefined : record(part.continuation);
        // Each part moves toward the start of the same range, or the read cannot finish.
        if (!Array.isArray(part.messages) || (following && (following.start !== next.start || Number(following.end) >= Number(next.end))))
          throw new Error("Could not read the current transcript");
        parts.unshift(part.messages);
        next = following;
      }
      if (restarted) continue;
      // A row sent without its payload arrives in pieces.
      const fill = async (value: unknown): Promise<unknown> => {
        const row = record(value);
        if (typeof row.payloadLength !== "number") return value;
        let payload = "";
        for (;;) {
          const piece = await request("messages.rowPart", { chatId: params.chatId, msgId: row.msgId, offset: payload.length, epoch: at.epoch, after: at.after });
          if (!isReply(piece)) throw new Error("Could not read the current transcript");
          if (piece.reset === true) return undefined;
          if (typeof piece.chunk !== "string" || (!piece.chunk && piece.done !== true) || payload.length + piece.chunk.length > row.payloadLength)
            throw new Error("Could not read the current transcript");
          payload += piece.chunk;
          if (piece.done === true) break;
        }
        if (payload.length !== row.payloadLength) return undefined;
        const { payloadLength: _length, ...rest } = row;
        if (options.historyPayloads && typeof row.msgId === "string") {
          options.historyPayloads.set(row.msgId, payload);
          return { ...rest, payload: "" };
        }
        return { ...rest, payload };
      };
      const messages: unknown[] = [];
      for (const value of parts.flat()) messages.push(await fill(value));
      const turnOpening = first.turnOpening === undefined ? undefined : await fill(first.turnOpening);
      if (messages.includes(undefined) || (first.turnOpening !== undefined && turnOpening === undefined)) continue;
      const { continuation: _continuation, at: _at, ...whole } = first;
      return { type: "WORKSPACE_RESPONSE", op: wire.op, result: { ...whole, messages, ...(turnOpening !== undefined ? { turnOpening } : {}) } } as unknown as BridgeMessage;
    }
    throw new Error("Could not read the current transcript");
  }

  /** `until`: an absolute deadline (performance.now) that also bounds conflict retries and their backoff. */
  private async readNativeOnce(entry: PeerEntry, message: Message, options: number | RequestOptions = 5000, until = Number.POSITIVE_INFINITY): Promise<BridgeMessage> {
    const op = (message as WireRecord).op;
    const deadline = Math.min(performance.now() + 8_000, until);
    const { historyCurrent, ...requestOptions } = typeof options === "number" ? { timeoutMs: options } : options;
    const current = () => {
      this.assertCurrent(entry);
      if (this.closed || entry.epoch !== this.accountEpoch || this.routing.canAccess?.(entry.scope) === false || historyCurrent?.() === false)
        throw new Error("Cloud history access changed");
      requestOptions.signal?.throwIfAborted();
    };
    for (let attempt = 0; ; attempt++) {
      current();
      const remainingMs = deadline - performance.now();
      const perAttemptMs = requestOptions.timeoutMs === undefined ? 5000
        : requestOptions.timeoutMs > 0 ? requestOptions.timeoutMs : remainingMs;
      const response = await entry.client.request(message, { ...requestOptions,
        timeoutMs: Math.max(1, Math.min(perAttemptMs, remainingMs)),
      });
      current();
      // Older replies can omit the operation. Assembly replaces it with the requested one, so check each part here.
      if ((response.type === "WORKSPACE_RESPONSE" || response.type === "WORKSPACE_ERROR") &&
          response.op !== undefined && response.op !== op)
        throw new HistoryOperationMismatch("Cloud history reply named a different operation.");
      if (response.type !== "WORKSPACE_ERROR" || response.op !== op || response.code !== "command_conflict") return response;
      const delay = (1000 + 500 * attempt) * (0.9 + Math.random() * 0.2);
      if (attempt === 4 || performance.now() + delay >= deadline) return response;
      await new Promise<void>((resolve, reject) => {
        const signal = requestOptions.signal;
        const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(new Error("Cloud history read canceled")); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, delay);
        signal?.addEventListener("abort", abort, { once: true });
      });
      if (performance.now() >= deadline) { current(); return response; }
    }
  }

  /** Every cloud worker request passes here once translated; routeCloudRead decides whether a file or Git read skips
   * the relay. */
  private cloudRead(target: CloudWorkspaceTarget, entry: PeerEntry, native: WireRecord, options: number | RequestOptions,
    relay: () => Promise<BridgeMessage>): Promise<BridgeMessage> {
    const gate = this.routing.directReads;
    if (!gate) return relay();
    return routeCloudRead({ workspaceId: target.workspaceId, native, options, relay, dialRevision: gate(target),
      relayInstanceId: entry.client.status === "connected" ? entry.client.engineInstanceId : undefined });
  }

  /** The checkpoint rail's prompt index is read from the control plane's mirror only, so listing a stopped
   * workspace's prompts never opens or wakes its worker (which does not answer this read). */
  private async readPromptIndex(target: CloudWorkspaceTarget, params: WireRecord): Promise<WireRecord> {
    const read = this.routing.readHistory;
    if (!read) throw new Error("Cloud history is unavailable for this workspace");
    const epoch = this.accountEpoch, identity = this.identity(target);
    const assertAccess = () => {
      if (this.closed || epoch !== this.accountEpoch || identity !== this.identity(target) || (this.routing.canAccess && !this.routing.canAccess(target)))
        throw new Error("Cloud history access changed");
    };
    assertAccess();
    const op = "messages.prompts", scope = this.mirrorScope(target);
    const reply = await read(target, op, record(cloudOutgoing(scope, { type: "WORKSPACE_REQUEST", op, params }).params));
    assertAccess();
    return record(cloudIncoming(scope, { type: "WORKSPACE_RESPONSE", op, result: reply }).result);
  }

  private async cloudRequest(
    target: CloudWorkspaceTarget,
    message: Message,
    options: number | RequestOptions,
  ): Promise<BridgeMessage> {
    if (message.type === "WORKSPACE_REQUEST" && (message as unknown as WireRecord).op === "messages.prompts")
      return { type: "WORKSPACE_RESPONSE", op: "messages.prompts",
        result: await this.readPromptIndex(target, record((message as unknown as WireRecord).params)) } as unknown as BridgeMessage;
    if (this.routing.readHistory && message.type === "WORKSPACE_REQUEST") {
      const wire = message as unknown as WireRecord;
      if (["chats.list", "messages.window", "messages.windowOlder", "messages.search"].includes(String(wire.op)))
        return { type: "WORKSPACE_RESPONSE", op: wire.op,
          result: await this.readHistory(target, String(wire.op), wire.op === "chats.list" ? {} : record(wire.params),
            0, new HistoryReaders(typeof options === "number" ? undefined : options.historyCurrent,
              typeof options === "number" ? undefined : options.historyScope)),
        } as unknown as BridgeMessage;
    }
    this.claimPeer(cloudWorkspaceKey(target));
    const passive = typeof options !== "number" && options.historyCurrent;
    if (passive && this.routing.readOnly?.(target)) throw new CloudWorkspaceReadOnlyError();
    const entry = passive ? this.peers.get(cloudWorkspaceKey(target)) : await this.peer(target);
    if (!entry || (passive && (!passive() || entry.retired || entry.client.status !== "connected")))
      throw new Error("Cloud history is unavailable for this workspace");
    if (entry.epoch !== this.accountEpoch)
      throw new Error("Cloud account changed before dispatch");
    this.assertCurrent(entry);
    const native = cloudOutgoing(entry.scope, message as unknown as WireRecord);
    const historyRead = native.type === "WORKSPACE_REQUEST" &&
      ["chats.list", "messages.window", "messages.windowOlder", "messages.search"].includes(String(native.op));
    const response = historyRead
      ? await this.readNativeHistory(entry, native as Message, options)
      : await this.cloudRead(target, entry, native, options, () => entry.client.request(native as Message, options));
    if (message.type === "WORKSPACE_REQUEST") {
      const op = String((message as unknown as WireRecord).op);
      // Only a change to history drops cached reads; a read (a folder's summaries, title seeds, changes) changes nothing.
      if ((op.startsWith("chats.") || op.startsWith("messages.")) && !HISTORY_READ_OPS.has(op)) this.invalidateHistory(target);
    }
    if (entry.epoch !== this.accountEpoch)
      throw new Error("Cloud account changed before the response arrived");
    this.assertCurrent(entry);
    const incoming = cloudIncoming(entry.scope, response as unknown as WireRecord);
    if (historyRead) this.historySources.set(record(incoming.result), "worker");
    return incoming as unknown as BridgeMessage;
  }

  /** The worker keeps one live turn per chat and reattaches it on load, so
   * there is no separate command receipt to recover: Retry is a new attempt. */
  async recoverCloudPrompt(chatId: string, _turnId: string, _agentId: string): Promise<BridgeMessage | null> {
    if (!parseCloudScopedId(chatId)) throw new Error("Cloud command owner is unavailable");
    return null;
  }

  override async request<T extends BridgeMessage = BridgeMessage>(
    message: Message,
    options: number | RequestOptions = 5000,
  ): Promise<T> {
    const wire = message as unknown as WireRecord;
    // A request naming a remote host anywhere goes to the host or fails there:
    // it never reaches Local credential preparation or a Cloud peer.
    const routed = remoteRouter();
    if (routed?.claims(wire)) return await routed.request(wire) as unknown as T;
    // The whole envelope, every batch row included, is checked before any
    // grouping, so a remote row cannot ride along with a valid Local or Cloud batch.
    assertNoRemoteIdentity(wire);
    // A cloud checkout's Design is served by its VM's own Design engine on the direct Design socket, never the relay.
    if (isCloudDesignEngineRequest(wire)) return await this.designEngine(wire, options) as unknown as T;
    const params = record(wire.params);
    if (
      wire.type === "WORKSPACE_REQUEST" &&
      wire.op === "chats.bulkUpsert" &&
      Array.isArray(params.chats)
    ) {
      const groups = new Map<
        string,
        { target: CloudWorkspaceTarget | null; rows: unknown[] }
      >();
      for (const chat of params.chats) {
        const target = cloudRequestTarget({ params: { chat } });
        const key = target ? cloudWorkspaceKey(target) : "local";
        const group = groups.get(key) ?? { target, rows: [] };
        group.rows.push(chat);
        groups.set(key, group);
      }
      // Settle exact owners independently so a refused cloud write cannot block a Local save.
      const results = await Promise.allSettled(
        [...groups.values()].map(async ({ target, rows }) => {
          if (target) {
            const entry = await this.peer(target);
            const deleted = new Set(
              (entry.snapshot.chatDeletions as string[]) ?? [],
            );
            const confirmed = new Map(
              ((entry.snapshot.chats as WireRecord[]) ?? []).map((row) => [
                row.id,
                row,
              ]),
            );
            rows = rows.filter((value) => {
              const row = record(value);
              const prior = confirmed.get(row.id);
              return (
                !deleted.has(String(row.id)) &&
                (!prior || Number(row.updatedAt) >= Number(prior.updatedAt))
              );
            });
          }
          const batch = {
            ...message,
            params: { ...params, chats: rows },
          } as Message;
          const response = target
            ? await this.cloudRequest(target, batch, options)
            : await this.localChatWrite(batch, options, rows);
          if (response.type === "WORKSPACE_ERROR")
            throw new Error("Could not save workspace conversations");
        }),
      );
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      return {
        type: "WORKSPACE_RESPONSE",
        op: wire.op,
        result: { ok: true },
      } as unknown as T;
    }
    const target = cloudRequestTarget(wire);
    if (
      target &&
      wire.type === "WORKSPACE_REQUEST" &&
      [
        "workspace.archive",
        "workspace.delete",
        "workspace.restore",
        "workspace.recover",
      ].includes(String(wire.op))
    ) {
      if (!this.routing.manage)
        throw new Error("Cloud workspace management is unavailable");
      if (wire.op === "workspace.archive") {
        const params = record(wire.params);
        const merged = params.mergedPullRequest;
        const generation = this.identity(target);
        if (this.routing.canReuseForWork?.(target)) {
          const response = await this.cloudRequest(target, { ...message, op: "workspace.get", params: { ...params, archiveCheck: true } } as Message, options);
          if (response.type !== "WORKSPACE_RESPONSE" || generation !== this.identity(target)) throw new Error("Cloud archive check failed.");
          const checked = record(record(record(response).result).archiveCheck);
          if (merged && checked.eligible !== true) {
            if (checked.reason === "busy") throw Object.assign(new Error("Workspace processes are still active."), {
              code: "VALIDATION_FAILED", context: { archiveInUse: true },
            });
            throw new Error("The workspace is not eligible for automatic archive.");
          }
          if (typeof checked.confirmation === "string") throw Object.assign(new Error("The workspace has unpublished commits."), {
            code: "VALIDATION_FAILED", context: { unpushedHead: checked.confirmation },
          });
        } else if (merged) throw new Error("Automatic archive requires a running workspace.");
      }
      return {
        type: "WORKSPACE_RESPONSE",
        op: wire.op,
        result: await this.routing.manage(target, String(wire.op), record(wire.params)),
      } as unknown as T;
    }
    if (target) return (await this.cloudRequest(target, message, options)) as T;
    if (wire.type === "WORKSPACE_REQUEST" && ["chats.list", "workspace.list"].includes(String(wire.op)))
      return await this.aggregateList(message, options) as T;
    if (wire.type === "WORKSPACE_REQUEST" && wire.op === "project.list") {
      const response = await super.request<T>(message, options);
      if (response.type !== "WORKSPACE_RESPONSE") return response;
      return { ...response, result: withoutRemoteRows(record((response as unknown as WireRecord).result)) } as unknown as T;
    }
    if (wire.type === "WORKSPACE_REQUEST" && wire.op === "chats.upsert")
      return await this.localChatWrite(message, options, [params.chat]) as T;
    if (wire.type === "WORKSPACE_REQUEST" && (wire.op === "messages.window" || wire.op === "messages.windowOlder"))
      return await this.readWindow(null, message, options) as T;
    return super.request<T>(message, options);
  }

  /** Recover one live result through the ordinary scoped, revision-checked window reader. */
  async readLocalTool(chatId: string, toolCallId: string, cancelled?: AbortSignal) {
    if (this.executionIdentity.kind !== "local" || isRemoteDestinationValue(chatId) || parseCloudScopedId(chatId) || remoteRouter()?.claims({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId } }))
      throw new Error("Expected a Local tool");
    const msgId = `tool-${toolCallId}`;
    const { window } = await readDesktopTranscript(this, chatId, 1, { localToolId: msgId }, WINDOW_READ_MS, async options => {
      const response = await this.readWindow(null, { type: "WORKSPACE_REQUEST", op: "messages.window",
        params: { chatId, localToolId: msgId, limit: 1 } }, options);
      if (response.type !== "WORKSPACE_RESPONSE") throw new Error("Local result unavailable");
      return record(response.result);
    }, cancelled);
    const rows = window.messages;
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.msgId !== msgId) throw new Error("Missing tool result");
    const message = decodeStoredAgentMessage(rows[0], "local");
    if (message.kind !== "tool" || message.toolCallId !== toolCallId) throw new Error("Invalid tool result");
    return message;
  }

  private async readLocalPage(message: Message, options: RequestOptions): Promise<BridgeMessage> {
    const wire = message as unknown as WireRecord;
    const params = record(wire.params);
    if (options.historyCurrent && !options.historyCurrent()) throw new Error("Local transcript access changed");
    const scope = this.localScopes.get(String(params.chatId));
    if (!scope || !options.historyScope) return super.request(message, options);
    if (workspaceScopeKey(scope) !== options.historyScope || !options.historyCurrent)
      throw new Error("Local transcript access changed");
    const response = await super.request({ ...message, params: { ...params, localTranscript: scope.accessRevision } } as Message, options);
    if (response.type !== "WORKSPACE_RESPONSE" || response.op !== wire.op || !options.historyCurrent())
      throw new Error("Local transcript access changed");
    const { localTranscript, ...result } = record(response.result);
    if (localTranscript !== scope.accessRevision) throw new Error("Local transcript access changed");
    return { ...response, result };
  }

  override send(message: Message): boolean | void {
    // Fire-and-forget has no remote form yet: a remote message is refused, never sent Local or Cloud.
    if (remoteRouter()?.claims(message as unknown as WireRecord)) throw remoteUnavailableError();
    assertNoRemoteIdentity(message as unknown as WireRecord);
    const target = cloudRequestTarget(message as unknown as WireRecord);
    if (!target) return super.send(message);
    const entry = this.peers.get(cloudWorkspaceKey(target));
    if (this.routing.canAccess && !this.routing.canAccess(target))
      throw new Error("Cloud workspace access changed");
    // Decisions and Stop must never open or replay into another generation.
    if (!entry || entry.client.status !== "connected")
      throw new Error(
        "Cloud workspace is disconnected; reconnect before sending this action",
      );
    this.assertCurrent(entry);
    if (message.type === "AGENT_CANCEL") throw new Error("Cloud Stop requires an acknowledged request");
    return entry.client.send(cloudOutgoing(entry.scope, message as unknown as WireRecord) as Message);
  }

  override on(
    type: string,
    handler: (message: BridgeMessage) => void,
  ): () => void {
    const offLocal = super.on(type, handler);
    const set = this.routedHandlers.get(type) ?? new Set();
    set.add(handler);
    this.routedHandlers.set(type, set);
    for (const entry of this.peers.values()) this.attach(entry, type);
    return () => {
      offLocal();
      set.delete(handler);
      if (set.size > 0) return;
      this.routedHandlers.delete(type);
      for (const entry of this.peers.values()) {
        entry.unsubscribers.get(type)?.();
        entry.unsubscribers.delete(type);
      }
    };
  }

  private retirePeer(entry: PeerEntry): void {
    if (entry.retired) return;
    entry.retired = true;
    clearTimeout(entry.chatRepairTimer);
    entry.chatRepairTimer = undefined;
    entry.stopStatus();
    for (const off of entry.unsubscribers.values()) off();
    entry.unsubscribers.clear();
    entry.release();
    const retired = [...this.peers].filter(([, peer]) => peer.retired)
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
    for (const [key] of retired.slice(0, Math.max(0, retired.length - MAX_RETIRED_SNAPSHOTS))) this.peers.delete(key);
  }

  private removePeer(key: string, entry: PeerEntry): void {
    if (this.peers.get(key) !== entry) return;
    this.peers.delete(key);
    this.retirePeer(entry);
    this.workspaceStatusChanged(key);
  }

  clearCloudConnections(): void {
    this.accountEpoch++;
    this.retireTranscriptReads();
    this.cloudRepositorySlugs.clear();
    this.sawCloudCatalog = false;
    for (const pending of this.opening.values()) pending.controller.abort();
    for (const timer of this.speculative.values()) clearTimeout(timer);
    this.speculative.clear();
    for (const [key, entry] of this.peers) this.removePeer(key, entry);
    this.opening.clear();
    this.refusedAdmissions.clear();
    this.notRunningHolds.clear();
    this.historyWarmups.clear();
    for (const entry of this.historyRetries.values()) clearTimeout(entry.timer);
    this.historyRetries.clear();
    this.historyIntents.clear();
    for (const key of this.history.keys()) this.history.forget(key);
    this.historyWorkspaces.clear();
    this.confirmedRoots.clear();
  }

  pruneCloudConnections(): void {
    for (const [key, refused] of this.refusedAdmissions)
      if (refused.identity !== this.identity(refused.target) || this.routing.canAccess?.(refused.target) === false)
        this.refusedAdmissions.delete(key);
    for (const [key, pending] of this.opening) {
      if ((pending.owner ? this.continuesWake(pending.target, pending.owner) : pending.identity === this.identity(pending.target)) &&
          (!this.routing.canAccess || this.routing.canAccess(pending.target))) continue;
      pending.controller.abort();
      this.opening.delete(key);
      this.claimPeer(key);
      this.workspaceStatusChanged(key);
    }
    for (const [key, entry] of this.peers)
      if (this.routing.canAccess && !this.routing.canAccess(entry.scope))
        this.removePeer(key, entry);
      else if (entry.identity !== this.identity(entry.scope)) this.retirePeer(entry);
    for (const [key, target] of this.historyWorkspaces) if (this.routing.canAccess && !this.routing.canAccess(target)) {
      this.historyWorkspaces.delete(key);
      for (const cached of this.history.keys()) if (cached.startsWith(`${key}\0`)) this.history.forget(cached);
    }
  }

  private continuesWake(target: CloudWorkspaceTarget, owner: WakeOwner | undefined): boolean {
    const current = this.routing.wakeOwner?.(target);
    if (!owner || !current || current.account !== owner.account || current.stopVersion !== owner.stopVersion ||
        current.generation < owner.generation && !current.lifecyclePending) return false;
    // Share observed retargets across waiters: an upgrade and rollback can end at the original generation.
    if (owner.generation !== current.generation) owner.retargetVersion = (owner.retargetVersion ?? 0) + 1;
    owner.generation = current.generation;
    return true;
  }

  private claimPeer(key: string): void {
    clearTimeout(this.speculative.get(key));
    this.speculative.delete(key);
  }

  private discardSpeculative(key: string): void {
    this.claimPeer(key);
    const pending = this.opening.get(key);
    pending?.controller.abort();
    if (pending) this.opening.delete(key);
    const peer = this.peers.get(key);
    if (peer) this.removePeer(key, peer);
  }

  cancelSpeculativeWarmups(): void {
    for (const key of this.speculative.keys()) this.discardSpeculative(key);
  }

  override signalOwnerSignedOut(): void {
    this.clearCloudConnections();
    super.signalOwnerSignedOut();
  }
  override dispose(): void {
    this.closed = true;
    for (const entry of this.historyRetries.values()) clearTimeout(entry.timer);
    this.historyRetries.clear();
    this.stopCloudAccess?.();
    this.stopRemote();
    this.stopLocalStatus();
    this.stopLocalChanges();
    this.clearCloudConnections();
    super.dispose();
  }
}
