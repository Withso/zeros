import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { ACCOUNT_STREAM_DELTA_FEATURE, ACCOUNT_STREAM_LIVE_FEATURE, ACCOUNT_STREAM_RENEW_FEATURE, ACCOUNT_STREAM_REAUTH_FEATURE, ACCOUNT_STREAM_REAUTH_REFUSED, ACCOUNT_STREAM_TOPICS_FEATURE, ACCOUNT_STREAM_DELTA_LIMITS, ACCOUNT_STREAM_LIMITS, ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL,
  AccountStreamClientFrameSchema, type AccountStreamChatRevision, type AccountStreamClientFrame, type AccountStreamDelta,
  type AccountStreamServerFrame, type AccountStreamTopicEnd, type AccountStreamTopicName, type AccountStreamTopicRequest } from "./account-stream-contract.js";
import { authorizationHint } from "./execution/authorization-cache.js";
import { CLOUD_V2_HISTORY_CHANNEL } from "./history-notices.js";
import { CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, parsePromptReceiptNotice } from "./prompt-receipts.js";
import { CLOUD_V2_LIVE_CHANNEL, parseLiveNotice } from "./chat-live.js";
import type { DeployDrain } from "./deploy-drain.js";
import type { DeliveryProof } from "../postgres-notifications.js";

/** What the history read (`history`) and the prompt receipt read (`receipts`) answer for one person and workspace. */
export type AccountStreamGrant = { organizationId: string; history: boolean; receipts: boolean;
  /** The team history route answers, which names each user row's sender; the creator route does not. */
  senders?: boolean; planBoundary?: number };
export type AccountStreamRead = {
  /** This socket's own stored session, identity and account are current. */
  session: boolean;
  /** Workspaces either read answers; absent ones are refused. */
  workspaces: Map<string, AccountStreamGrant>;
  /** Wall ms when the socket's provider session ends, if it has an end: no proof of it outlives that. */
  sessionEndsAt?: number | null;
  /** With a baseline only: each admitted workspace's chats, null where the answer's limit is reached. */
  chats?: Map<string, AccountStreamChatRevision[] | null>;
};
export interface AccountStreamAuthority {
  /** One transaction: the socket's session and every named workspace, with their chats when a baseline is asked for. */
  /** `baseline.live`: name the chats' live states (live-v1). */
  read(user: AuthedUser, workspaceIds: readonly string[], baseline?: { chats: number; live?: boolean }): Promise<AccountStreamRead>;
  /** reauth-v1: whether each socket's session still holds, as `read` answers `session`, in one statement. Without it
   * the stream reads them one at a time. */
  sessions?(users: readonly AuthedUser[]): Promise<boolean[]>;
  /** Shadow wakes only: the current facts that refuse this person or workspace, for a mismatch's log line. */
  diagnose?(user: AuthedUser, workspaceId: string | null): Promise<string[]>;
}
/** A committed change that may end access, as its notification names it. */
export type AccountStreamScope = { all: true } | { userId: string } | { organizationId: string } | { workspaceId: string };
export type AccountStreamDeps = {
  /** The API's own authentication of the upgrade request: a person, or the HTTP status that refuses them. */
  authenticate(request: IncomingMessage): Promise<{ user: AuthedUser } | { status: number }>;
  authority: AccountStreamAuthority;
  /** Milliseconds on a clock that never steps back: proof ages and rate windows. */
  monotonic?: () => number;
  /** Wall time, for the token's end only. */
  now?: () => number;
  log?: (line: string) => void;
  limits?: Partial<typeof ACCOUNT_STREAM_LIMITS>;
  /** delta-v1, present only while its flag is on: one statement answering as `messages.since` would, null where that
   * read would not answer with rows (a resync, or no such chat), or `too_large` where the changed payloads alone exceed
   * the frame limit. It reads no access: the stream's proofs do. */
  delta?: { read(workspaceId: string, chatId: string, fromRevision: number, senders: boolean): Promise<AccountStreamDelta | "too_large" | null> };
  deltaLimits?: Partial<typeof ACCOUNT_STREAM_DELTA_LIMITS>;
  /** live-v1, while its flag is on: the replica also LISTENs on CLOUD_V2_LIVE_CHANNEL. */
  live?: boolean;
  /** renew-v1, while its flag is on: the upgrade's own bearer authentication, for an `Authorization` value built from
   * a `renew` frame's token. */
  renew?(authorization: string): Promise<{ user: AuthedUser } | { status: number }>;
  /** reauth-v1 (CLOUD_V2_ACCOUNT_STREAM_REAUTH), while its flag is on: the same bearer verification, which may serve this
   * process's kept session verdict (AUTH_SESSION_VERDICTS), for a `reauthenticate` frame's token. With it the replica
   * LISTENs on zeros_sign_in, and every hint naming a person re-reads each of that person's open sockets' sessions. */
  reauth?(authorization: string): Promise<{ user: AuthedUser } | { status: number }>;
  /** Wake coverage (CLOUD_V2_ACCOUNT_STREAM_WAKES). off: today's 5 s window. shadow: still the 5 s window, and the
   * stream also listens on ACCOUNT_STREAM_WAKE_CHANNELS and, for every recheck the longer proof would have skipped,
   * compares the real answer with what it would have released, counting hits, loads and mismatches. on: a proof no
   * wake has named releases for ACCOUNT_STREAM_PROOF_MAX_AGE_MS, and until the provider session's end. */
  wakes?: "off" | "shadow" | "on";
  /** topics-v1 (CLOUD_V2_ACCOUNT_STREAM_TOPICS), present only while its flag is on: the topics this replica serves. A
   * topic absent here ends `unavailable` on subscribe, and the client reads that stream from its own route. */
  topics?: { [Name in AccountStreamTopicName]?: AccountStreamTopic<Extract<AccountStreamTopicRequest, { topic: Name }>> };
  /** Tests only: the backoff bounds after a failed session batch (default SESSION_RETRY_MS). */
  sessionRetryMs?: { min: number; max: number };
  /** CLOUD_V2_DEPLOY_DRAIN: at SIGTERM each socket closes 1012 at its own point in the drain's window, and a socket
   * admitted once it has started closes at once. */
  drain?: DeployDrain;
};

/** topics-v1: what a topic's server side may do on one socket. */
export type AccountStreamTopicSink = {
  /** The socket's person as last verified: the upgrade's, or its latest reauthentication's. */
  user(): AuthedUser;
  /** One event of the topic's route, unchanged; `offset` where the route numbers its events. */
  message(event: string, data: unknown, offset?: number): void;
  /** Ends the topic on this socket, which stays open. */
  end(code: AccountStreamTopicEnd): void;
  /** Aborted if the topic ends before `open` answers (the socket closed, or the client unsubscribed), with the socket's
   * stop as its reason where it has one. An open writes nothing after it. */
  signal?: AbortSignal;
};
/** topics-v1: one topic's server side. `open` answers a subscribe with the route's `ready` data and how to stop, or why
 * it cannot be served now. Messages sent before it answers are delivered after `topic.subscribed`, in order. */
export interface AccountStreamTopic<Request extends AccountStreamTopicRequest = AccountStreamTopicRequest> {
  /** `stop("token_end")`: the socket ended for its token (4002, or a refused reauthentication), and its client reopens.
   * `stop("revoked")`: the socket was refused its session (4001). `stop("deploy_drain")`: a deploy's drain closed the
   * socket (1012), and its client reopens on another replica. `stop("missed_pong")`: the socket was terminated after it
   * answered no ping (a lost network or a suspended Mac), not closed by its client. */
  open(request: Request, sink: AccountStreamTopicSink): Promise<{ ready: Record<string, unknown>; features?: string[]; stop(reason?: AccountStreamTopicStop): void }
    | { ended: AccountStreamTopicEnd }>;
}
/** topics-v1: one topic on one socket, from its subscribe until it ends. */
export type AccountStreamTopicStop = "token_end" | "revoked" | "deploy_drain" | "missed_pong";
type OpenTopic = { stop: (reason?: AccountStreamTopicStop) => void; opened: boolean; early: Array<{ event: string; data: unknown; offset?: number }>;
  /** Until `open` answers: aborted by the topic's end. */
  pending?: AbortController | undefined };

/** The relay's legacy authority window (relay.ts LEGACY_AUTHORITY_WINDOW_MS). */
export const ACCOUNT_STREAM_AUTHORITY_WINDOW_MS = 5_000;
/** The LISTEN channels the stream needs on the replica's shared session. */
export const ACCOUNT_STREAM_CHANNELS = [CLOUD_V2_HISTORY_CHANNEL, CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, "zeros_security_event", "zeros_cloud_v2_authorization"];
/** A2: the channels that announce the read's other inputs (account-stream-authority.ts ACCOUNT_STREAM_INPUTS), listened
 * to only while wakes are not off. Payloads: `u:<user>` on zeros_sign_in, a bare user id on the scope channel. */
export const ACCOUNT_STREAM_WAKE_CHANNELS = ["zeros_sign_in", "zeros_security_stream_scope"];
/** The channels a replica's stream LISTENs on for its flags: reauth-v1 needs zeros_sign_in, which wakes already add. */
export function accountStreamChannels(flags: { live: boolean; wakes: "off" | "shadow" | "on"; reauth: boolean }): string[] {
  return [...ACCOUNT_STREAM_CHANNELS, ...flags.live ? [CLOUD_V2_LIVE_CHANNEL] : [],
    ...flags.wakes !== "off" ? ACCOUNT_STREAM_WAKE_CHANNELS : flags.reauth ? ["zeros_sign_in"] : []];
}
/** A2: how long a proof no wake has named may release notices; only clock edges with no write wait this long. */
export const ACCOUNT_STREAM_PROOF_MAX_AGE_MS = 60_000;
/** A token renewal is a clean reconnect before the token ends, as the account events stream does. */
const TOKEN_END_MARGIN_MS = 2_000;
/** reauth-v1: sockets per session batch, and the jittered backoff after a failed one. */
const SESSION_BATCH = 250;
const SESSION_RETRY_MS = { min: 1_000, max: 30_000 };
/** The replica's LISTEN subscription for the stream. reauth-v1 adds deliveryProof: a reauthenticated socket relies on its
 * sign-in hints, so a session that is up but no longer hearing counts as lost once its proof lapses (paused, then every
 * socket's session read again on regaining it), bounding a missed revocation by the proof window as the kept verdicts are. */
export function accountStreamSubscription(stream: Pick<AccountStream, "notifications" | "notice">,
  flags: Parameters<typeof accountStreamChannels>[0], proof: DeliveryProof) {
  return {
    channels: accountStreamChannels(flags),
    ...(flags.reauth ? { deliveryProof: proof } : {}),
    onReady: () => stream.notifications(true),
    onDisconnect: () => stream.notifications(false),
    onNotification: (notice: { channel: string; payload?: string | undefined }) => stream.notice(notice.channel, notice.payload),
  };
}

/** renew-v1: `expiring` goes this long before the close, so a client has time to refresh its token first. */
const RENEW_LEAD_MS = 60_000;
const HEARTBEAT_MS = 30_000;
const CENSUS_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
const BASELINE_ATTEMPTS = 3;
/** Upgrades authenticating at once on one replica; beyond it a 503 that does no work. */
const UPGRADES_IN_FLIGHT = 64;
/** Beyond this many wakes overlapping reads in flight, every such read is treated as overlapped. */
const WAKE_LOG_LIMIT = 4_096;
const HistoryNoticeSchema = z.object({ workspaceId: z.string().uuid(), chatId: z.string().min(1).max(256),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }).strict();
type Notice = Extract<AccountStreamServerFrame, { type: "messages" | "receipt" | "live" }>;
type AckEntry = { workspaceId: string; history: boolean; receipts: boolean; chats: AccountStreamChatRevision[] | null };

/** An authority read: when it started, and the wake count then. `at` is -Infinity once a wake names it. */
/** `read`: when the read began (A2 shadow; never -Infinity). `ends`: the session proof's provider session end, wall ms or
 * null for none; absent on a proof that came from authentication rather than the authority read. */
type Proof = { planBoundary?: number; at: number; wake: number; read?: number; ends?: number | null };
type Standing = Proof & AccountStreamGrant;
type Stream = {
  ws: WebSocket; user: AuthedUser; person: Person;
  followed: Set<string>;
  /** Being answered by a subscribe read: their notices wait for its answer. */
  pending: Set<string>;
  session: Proof;
  /** Emptied whenever `generation` or the LISTEN generation moves: what was queued before is superseded. */
  queue: Notice[];
  /** Advanced by a resync: a baseline read across it is read again. */
  generation: number;
  reading: boolean; scheduled: boolean; behind: boolean; alive: boolean; dropped?: boolean;
  /** live-v1: set by a subscribe that asked for live states; without it no live notice is queued for this socket. */
  live: boolean;
  /** When each workspace last had a notice: a re-read covers recent ones as well as those waiting. */
  active: Map<string, number>;
  requests: Promise<void>; requestTimes: number[];
  tokenTimer?: ReturnType<typeof setTimeout> | undefined;
  renewTimer?: ReturnType<typeof setTimeout> | undefined;
  watches: Map<string, Watch>;
  /** Workspaces with a watched change waiting for its read: their later notices wait behind it, in order. */
  awaiting: Map<string, number>;
  /** topics-v1: the topics open or opening on this socket. */
  topics: Map<AccountStreamTopicName, OpenTopic>;
  /** topics-v1: a `topic.ended` the socket could not take while behind, sent once it drains. */
  owedEnds?: Map<AccountStreamTopicName, AccountStreamTopicEnd>;
  /** CLOUD_V2_DEPLOY_DRAIN: leaves the deploy drain once the socket has closed. */
  drained?: (() => void) | undefined;
  /** topics-v1: frames received so far, and the receipt number of each topic's latest unsubscribe: a subscribe received
   * before it is skipped, as its client has left the topic. */
  received?: number;
  unsubscribed?: Map<AccountStreamTopicName, number>;
  /** Why the socket was closed, for its topics: its token's end (4002, 4004) or a deploy's drain, whose client reopens,
   * or its session (4001). */
  closedFor?: AccountStreamTopicStop;
  /** Watched changes back in the queue with their read's answer; null sends the plain notice. */
  resolved: WeakMap<Notice, DeltaRead | null>;
  deltaSent: Array<{ at: number; bytes: number }>;
};
/** A watched chat; `position` is the history revision the client stores, as far as the stream knows. `senders` and
 * `organizationId` follow the person's current standing: the projection it reads and the organization it began under. */
type Watch = { workspaceId: string; chatId: string; position: number; senders: boolean; organizationId: string };
/** A watched change waiting for its chat's delta read. */
type Waiting = { stream: Stream; notice: Extract<Notice, { type: "messages" }>; generation: number };
/** One per watched (workspace, chat, senders projection) on this replica, while it has a watcher, and after its last
 * watcher only until its read in flight ends and the spacing after it passes. `head`: the revision the last delta read
 * reached; a watcher below it is behind the chain. `late`: its read outlived the deadline and is still running. */
type Reader = { key: string; workspaceId: string; chatId: string; senders: boolean; head: number; watchers: Set<Stream>;
  waiting: Waiting[]; reading: boolean; late: boolean; started: number; timer?: ReturnType<typeof setTimeout> | undefined };
type DeltaFrame = Extract<AccountStreamServerFrame, { type: "delta" }>;
/** One read's answer, shared by its watchers; each frame is serialized once per organization it names. */
type DeltaRead = { workspaceId: string; chatId: string; delta: AccountStreamDelta; senders: boolean; from: number;
  frames: Map<string, { frame: DeltaFrame; text: string; bytes: number }> };
/** Workspace standing is shared by a person's streams; each stream proves its own session. */
type Person = { id: string; streams: Set<Stream>; workspaces: Map<string, Standing> };

export class AccountStream {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false,
    handleProtocols: protocols => protocols.has(ACCOUNT_STREAM_PROTOCOL) ? ACCOUNT_STREAM_PROTOCOL : false });
  private readonly limits: typeof ACCOUNT_STREAM_LIMITS;
  private readonly people = new Map<string, Person>();
  private readonly admissions = new Map<string, number[]>();
  private readonly followers = new Map<string, Set<Stream>>();
  /** `connections` is the minute's peak; `dropped` the streams ended for a missed pong, which the peak never shows. */
  private readonly census = { connections: 0, notices: 0, rechecks: 0, rechecksShared: 0, people: 0, resyncs: 0, renewals: 0, renewRefusals: 0, dropped: 0,
    reauths: 0, sessionChecks: 0, sessionReads: 0, sessionFailures: 0,
    topicSubscribes: 0, topicUnavailable: 0, topicLost: 0 };
  /** reauth-v1 refusals by reason; never a token or a session id. */
  private readonly reauthRefusals = new Map<string, number>();
  /** Shadow: rechecks the longer proof would have skipped (hits) or still needed (loads); skipped answers narrower than
   * what was held, by a change that should have woken the stream (mismatches) or a clock edge the age limit bounds (aged).
   * On: notices the longer proof released that the 5 s window would have held for a recheck (extended). */
  private readonly wakeCensus = { hits: 0, loads: 0, mismatches: 0, aged: 0, extended: 0 };
  private readonly deltaCensus = { watches: 0, reads: 0, deltas: 0, bytes: 0, skippedSize: 0, skippedPressure: 0, notApplicable: 0, timedOut: 0 };
  private readonly deltaLimits: typeof ACCOUNT_STREAM_DELTA_LIMITS;
  private readonly readers = new Map<string, Reader>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private readonly reporting: ReturnType<typeof setInterval>;
  /** Wakes so far, and those that overlapped a read still in flight. */
  private wakes = 0;
  private wakeLog: Array<{ wake: number; scope: AccountStreamScope }> = [];
  private readonly reads = new Map<object, number>();
  /** Advanced whenever the LISTEN session is lost or established. */
  private listener = 0;
  private healthy = false;
  private closed = false;
  private upgrading = 0;
  /** reauth-v1: sockets a sign-in hint named, waiting for the one session batch in flight or its retry. */
  private readonly sessionQueue = new Set<Stream>();
  private sessionDraining = false;
  private sessionRetry: ReturnType<typeof setTimeout> | undefined;
  private sessionFailureStreak = 0;

  constructor(private readonly deps: AccountStreamDeps) {
    this.limits = { ...ACCOUNT_STREAM_LIMITS, ...deps.limits };
    this.deltaLimits = { ...ACCOUNT_STREAM_DELTA_LIMITS, ...deps.deltaLimits };
    this.heartbeat = setInterval(() => this.ping(), HEARTBEAT_MS); this.heartbeat.unref?.();
    this.reporting = setInterval(() => this.report(), CENSUS_MS); this.reporting.unref?.();
  }

  private now(): number { return this.deps.monotonic?.() ?? performance.now(); }
  private wall(): number { return this.deps.now?.() ?? Date.now(); }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (new URL(request.url ?? "/", "http://stream").pathname !== ACCOUNT_STREAM_PATH) return false;
    void this.admit(request, socket, head);
    return true;
  }

  /** The LISTEN session's state. false: notices and wakes may be lost from now on; true: complete again from here. */
  notifications(healthy: boolean): void {
    if (this.healthy === healthy) return;
    this.healthy = healthy;
    this.listener++;
    // A lost wake cannot be told apart from none: every proof is read again.
    this.wake({ all: true });
    // reauth-v1: a sign-in hint may have been lost too; every socket's session is read again.
    if (healthy && this.deps.reauth) this.verifySessions(undefined);
    for (const stream of this.streams()) {
      if (healthy) this.resync(stream);
      else stream.queue = [];
      if (!healthy) this.send(stream, { type: "state", state: "paused" });
    }
  }

  /** A notification on the shared LISTEN session. Reads nothing. */
  notice(channel: string, payload: string | undefined): void {
    if (this.closed) return;
    if (channel === "zeros_security_event") { this.wake({ all: true }); return; }
    if (channel === "zeros_sign_in" || channel === "zeros_security_stream_scope") {
      // reauth-v1: a reauthenticated socket outlives the token it was opened with, so a committed change to a person's
      // sign-in (a revoked session, a deactivated account) closes their sockets now rather than at the next renewal.
      if (channel === "zeros_sign_in" && this.deps.reauth && payload !== "")
        this.verifySessions(/^u:([0-9a-f-]{36})$/.exec(payload ?? "")?.[1]);
      if ((this.deps.wakes ?? "off") === "off") return;
      // An empty sign-in payload is a row with no person (an unbound session, a browser session): no stream's session
      // proof rests on one, since the read requires the session bound to the account. Anything unreadable names everyone.
      if (channel === "zeros_sign_in" && payload === "") return;
      const id = channel === "zeros_sign_in" ? /^u:([0-9a-f-]{36})$/.exec(payload ?? "")?.[1] : /^[0-9a-f-]{36}$/.test(payload ?? "") ? payload : undefined;
      this.wake(id ? { userId: id } : { all: true });
      return;
    }
    if (channel === "zeros_cloud_v2_authorization") {
      const hint = authorizationHint(channel, payload);
      this.wake(hint === "flush" || hint === "ignore" ? { all: true } : hint as AccountStreamScope);
      return;
    }
    if (!payload || payload.length > 8_000) return;
    if (channel === CLOUD_V2_LIVE_CHANNEL) {
      if (!this.deps.live) return;
      const parsed = parseLiveNotice(payload);
      // The transition is for push; a client reads the state.
      if (parsed && this.followers.has(parsed.workspaceId)) this.deliver({ type: "live", workspaceId: parsed.workspaceId, chatId: parsed.chatId,
        revision: parsed.revision, state: parsed.state, ...(parsed.turn ? { turn: parsed.turn } : {}) });
    } else if (channel === CLOUD_V2_PROMPT_RECEIPTS_CHANNEL) {
      const parsed = parsePromptReceiptNotice(payload, id => this.followers.has(id));
      if (parsed) this.deliver({ type: "receipt", workspaceId: parsed.workspaceId, frame: parsed.frame });
    } else if (channel === CLOUD_V2_HISTORY_CHANNEL) {
      let value: unknown;
      try { value = JSON.parse(payload); } catch { return; }
      const workspaceId = (value as { workspaceId?: unknown } | null)?.workspaceId;
      if (typeof workspaceId !== "string" || !this.followers.has(workspaceId)) return;
      const parsed = HistoryNoticeSchema.safeParse(value);
      if (parsed.success) this.deliver({ type: "messages", ...parsed.data });
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat); clearInterval(this.reporting);
    for (const reader of this.readers.values()) clearTimeout(reader.timer);
    clearTimeout(this.sessionRetry);
    this.report();
    // A replica that stops is a deploy's drain to its topics: each client reopens on another replica.
    for (const stream of this.streams()) { stream.closedFor = "deploy_drain"; stream.ws.close(1012, "restarting"); }
    this.server.close();
  }

  private *streams(): Iterable<Stream> {
    for (const person of this.people.values()) yield* person.streams;
  }

  private wake(scope: AccountStreamScope): void {
    this.wakes++;
    if (this.reads.size) {
      this.wakeLog.push({ wake: this.wakes, scope });
      if (this.wakeLog.length > WAKE_LOG_LIMIT) this.wakeLog = [{ wake: this.wakes, scope: { all: true } }];
    }
    for (const person of this.people.values()) {
      if (names(scope, person.id)) for (const stream of person.streams) stream.session.at = -Infinity;
      for (const [workspaceId, standing] of person.workspaces) {
        if (names(scope, person.id, workspaceId, standing.organizationId)) standing.at = -Infinity;
      }
    }
  }

  /**
   * Runs one authority read. It stays registered, keeping the wakes that land
   * meanwhile, until `done()`: call `woken` in the same synchronous step that
   * installs the answer, then `done()`.
   */
  private async read<T>(run: () => Promise<T>) {
    const now = this.now(), token = {}, proof: Proof = { at: now, wake: this.wakes, read: now };
    this.reads.set(token, proof.wake);
    let answer: T;
    try { answer = await run(); } catch (error) { this.settle(token); throw error; }
    const woken = (userId: string, workspaceId?: string, organizationId?: string) => {
      if (this.wakes === proof.wake) return false;
      const logged = this.wakeLog.filter(entry => entry.wake > proof.wake);
      // A compacted log no longer names what overlapped: assume everything did.
      if (logged[0]?.wake !== proof.wake + 1) return true;
      return logged.some(entry => names(entry.scope, userId, workspaceId, organizationId));
    };
    return { answer, proof, woken, done: () => this.settle(token) };
  }

  private settle(token: object): void {
    if (!this.reads.delete(token)) return;
    const oldest = Math.min(...this.reads.values());
    this.wakeLog = this.reads.size ? this.wakeLog.filter(entry => entry.wake > oldest) : [];
  }

  /**
   * Whether a proof may release a notice now: the read behind it started at
   * most 5 s ago and no wake has named it since (the relay's legacy rule).
   *
   * Wakes come from `zeros_security_event` and `zeros_cloud_v2_authorization`
   * (0287, widened by 0297 to every write ACCOUNT_STREAM_INPUTS names) and, unless
   * wakes are off, ACCOUNT_STREAM_WAKE_CHANNELS. Only clock edges end access with
   * no write: a seat hold period starting, Personal Pro's `valid_until` passing
   * and the provider session's end, which the session proof carries as `ends`.
   */
  private fresh(proof: Proof | undefined): boolean {
    return !!proof && this.now() - proof.at <= ACCOUNT_STREAM_AUTHORITY_WINDOW_MS &&
      (proof.planBoundary === undefined || this.wall() < proof.planBoundary);
  }

  /** Whether the longer proof releases (wakes on) or would (shadow). A proof without `read` or, for a session, without
   * `ends` came from authentication rather than the authority read, and proves nothing past the window. */
  private lasting(proof: Proof | undefined, session = false): boolean {
    if (!proof || proof.at === -Infinity || proof.read === undefined || session && proof.ends === undefined) return false;
    if (proof.planBoundary !== undefined && this.wall() >= proof.planBoundary) return false;
    return this.now() - proof.read <= ACCOUNT_STREAM_PROOF_MAX_AGE_MS && (proof.ends == null || this.wall() < proof.ends);
  }

  /** The rule that releases a notice or delta now: the 5 s window, or with wakes on the longer proof too. The window
   * still applies with wakes on: a read whose session end has already passed on this clock (the database's runs behind)
   * would otherwise never release and be read again at once, forever. */
  private releasable(proof: Proof | undefined, session = false): boolean {
    return this.fresh(proof) || this.deps.wakes === "on" && this.lasting(proof, session);
  }

  private async admit(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const refuse = (status: number) => { if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} ${STATUS[status] ?? "Refused"}\r\nConnection: close\r\n\r\n`); };
    const offered = String(request.headers["sec-websocket-protocol"] ?? "").split(",").map(value => value.trim());
    const key = request.headers["sec-websocket-key"];
    // Malformed upgrades cost nothing: they are refused before authentication reads anything.
    if (this.closed || request.method !== "GET" || String(request.headers.upgrade ?? "").toLowerCase() !== "websocket" ||
      typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key) || request.headers["sec-websocket-version"] !== "13" ||
      !offered.includes(ACCOUNT_STREAM_PROTOCOL)) return refuse(400);
    if (this.upgrading >= UPGRADES_IN_FLIGHT) return refuse(503);
    this.upgrading++;
    try { await this.authenticated(request, socket, head, refuse); } finally { this.upgrading--; }
  }

  private async authenticated(request: IncomingMessage, socket: Duplex, head: Buffer, refuse: (status: number) => void): Promise<void> {
    let read: Awaited<ReturnType<typeof this.read<{ user: AuthedUser } | { status: number }>>>;
    try {
      // The authenticator resolves the stored session and its client kind: that is this socket's first proof.
      read = await this.read(() => this.deps.authenticate(request));
    } catch { return refuse(503); }
    const { answer: result, proof, woken, done } = read;
    const session = "status" in result || !woken(result.user.id) ? proof : { at: -Infinity, wake: proof.wake };
    done();
    if (this.deps.drain?.draining) return refuse(503);
    if ("status" in result) return refuse(result.status);
    const user = result.user, now = this.now();
    const recent = (this.admissions.get(user.id) ?? []).filter(at => now - at < RATE_WINDOW_MS);
    if (recent.length >= this.limits.admissionsPerMinute) return refuse(429);
    recent.push(now); this.admissions.set(user.id, recent);
    for (const [id, times] of this.admissions) if (!times.some(at => now - at < RATE_WINDOW_MS)) this.admissions.delete(id);
    const person = this.people.get(user.id) ?? { id: user.id, streams: new Set(), workspaces: new Map() };
    if (this.closed || person.streams.size >= this.limits.connectionsPerPerson) return refuse(429);
    this.server.handleUpgrade(request, socket, head, ws => this.attach(ws, user, person, session));
  }

  private attach(ws: WebSocket, user: AuthedUser, person: Person, session: Proof): void {
    if (this.closed || this.deps.drain?.draining) { ws.close(1012, "restarting"); return; }
    if (person.streams.size >= this.limits.connectionsPerPerson) { ws.close(4029, "too_many_streams"); return; }
    this.people.set(person.id, person);
    const stream: Stream = { ws, user, person, followed: new Set(), pending: new Set(), session, queue: [], generation: 0,
      reading: false, scheduled: false, behind: false, alive: true, live: false, active: new Map(), requests: Promise.resolve(), requestTimes: [],
      watches: new Map(), awaiting: new Map(), resolved: new WeakMap(), deltaSent: [], topics: new Map() };
    person.streams.add(stream);
    stream.drained = this.deps.drain?.enroll(() => { stream.closedFor = "deploy_drain"; ws.close(1012, "restarting"); });
    this.census.connections = Math.max(this.census.connections, this.connections());
    this.census.people = Math.max(this.census.people, this.streamingPeople());
    this.expiry(stream);
    ws.on("pong", () => { stream.alive = true; });
    ws.on("error", () => {});
    ws.on("close", () => this.detach(stream));
    ws.on("message", (data, binary) => {
      const frame = binary ? null : parse(data);
      // An unadvertised reauthenticate or topic frame is refused as older servers refuse an unknown frame.
      if (!frame || frame.type === "reauthenticate" && !this.deps.reauth || frame.type.startsWith("topic.") && !this.deps.topics) {
        ws.close(4003, "invalid_frame"); return;
      }
      const now = this.now();
      stream.requestTimes = stream.requestTimes.filter(at => now - at < RATE_WINDOW_MS);
      if (stream.requestTimes.length >= this.limits.requestsPerMinute) { ws.close(4029, "rate_limited"); return; }
      stream.requestTimes.push(now);
      // An unsubscribe also stops its topic's open at once, and any subscribe still queued before it, not after them:
      // either would write for a client that left.
      const received = stream.received = (stream.received ?? 0) + 1;
      if (frame.type === "topic.unsubscribe") {
        (stream.unsubscribed ??= new Map()).set(frame.topic, received);
        stream.topics.get(frame.topic)?.pending?.abort();
      }
      // One request at a time per stream, in order.
      stream.requests = stream.requests.then(() => this.request(stream, frame, received)).catch(() => ws.close(1011, "stream_unavailable"));
    });
    this.send(stream, { type: "ready", state: this.healthy ? "live" : "paused", limits: this.limits,
      ...(this.deps.delta || this.deps.live || this.deps.renew || this.deps.reauth || this.deps.topics ? { features: [...(this.deps.delta ? [ACCOUNT_STREAM_DELTA_FEATURE] : []),
        ...(this.deps.live ? [ACCOUNT_STREAM_LIVE_FEATURE] : []), ...(this.deps.renew ? [ACCOUNT_STREAM_RENEW_FEATURE] : []),
        ...(this.deps.reauth ? [ACCOUNT_STREAM_REAUTH_FEATURE] : []), ...(this.deps.topics ? [ACCOUNT_STREAM_TOPICS_FEATURE] : [])] } : {}) });
  }

  /** The socket closes 4002 just before its token ends; with renew-v1 the client is told a minute earlier. */
  private expiry(stream: Stream): void {
    clearTimeout(stream.tokenTimer); clearTimeout(stream.renewTimer);
    stream.tokenTimer = stream.renewTimer = undefined;
    const end = stream.user.authentication.tokenExpiresAt;
    if (!end) return;
    const closesAt = end * 1000 - TOKEN_END_MARGIN_MS, left = closesAt - this.wall();
    stream.tokenTimer = setTimeout(() => { stream.closedFor = "token_end"; stream.ws.close(4002, "token_expired"); }, Math.max(0, left));
    stream.tokenTimer.unref?.();
    if (!this.deps.renew && !this.deps.reauth) return;
    // Deferred even when already due, so `ready` always goes first.
    stream.renewTimer = setTimeout(() => this.send(stream, { type: "expiring", closesAt }), Math.max(0, left - RENEW_LEAD_MS));
    stream.renewTimer.unref?.();
  }

  /**
   * renew-v1. The token is verified by the upgrade's own authenticator (signature, stored session, account state) and
   * kept only for that call. It extends this socket only for the same account and the same stored session, and only to
   * a later end; anything else, including a failed read, closes as the expiry would.
   */
  private async renew(stream: Stream, frame: Extract<AccountStreamClientFrame, { type: "renew" }>): Promise<void> {
    const refuse = () => { this.census.renewRefusals++; stream.closedFor = "token_end"; stream.ws.close(4002, "token_expired"); };
    if (!this.deps.renew) { refuse(); return; }
    const authenticate = this.deps.renew;
    let read: Awaited<ReturnType<typeof this.read<{ user: AuthedUser } | { status: number }>>>;
    try { read = await this.read(() => authenticate(`Bearer ${frame.token}`)); } catch { refuse(); return; }
    const { answer, proof, woken, done } = read;
    try {
      const current = stream.user.authentication, next = "user" in answer ? answer.user : undefined;
      if (!next || next.id !== stream.user.id || !current.sessionId || next.authentication.sessionId !== current.sessionId ||
        !next.authentication.tokenExpiresAt || next.authentication.tokenExpiresAt <= (current.tokenExpiresAt ?? 0)) { refuse(); return; }
      if (stream.ws.readyState !== WebSocket.OPEN) return;
      stream.user = next;
      stream.session = woken(next.id) ? { at: -Infinity, wake: proof.wake } : proof;
      this.expiry(stream);
      this.census.renewals++;
      this.send(stream, { type: "renewed", id: frame.id, closesAt: next.authentication.tokenExpiresAt * 1000 - TOKEN_END_MARGIN_MS });
    } finally { done(); }
  }

  /**
   * reauth-v1, as Conductor's `reauthenticate`: the token is verified as the upgrade's bearer (signature, expiry and
   * claims always; the stored session and account from this process's kept verdict where AUTH_SESSION_VERDICTS has one,
   * else read) and kept only for that call. It extends this socket only for the same account, identity, stored session
   * and client, and only to a later end. Any refusal or failure closes ACCOUNT_STREAM_REAUTH_REFUSED, and the client
   * signs in again through its full reconnect. The socket's session proof is not renewed by it: notices past the
   * authority window still read the session. A committed sign-in change closes it through its hint; a deaf LISTEN
   * session loses deliveryProof within its window (composition.ts), and regaining it reads every socket's session.
   */
  private async reauthenticate(stream: Stream, frame: Extract<AccountStreamClientFrame, { type: "reauthenticate" }>): Promise<void> {
    const refuse = (reason: string) => {
      this.reauthRefusals.set(reason, (this.reauthRefusals.get(reason) ?? 0) + 1);
      stream.closedFor = "token_end";
      stream.ws.close(ACCOUNT_STREAM_REAUTH_REFUSED.code, ACCOUNT_STREAM_REAUTH_REFUSED.reason);
    };
    const verify = this.deps.reauth;
    if (!verify) return;
    let answer: { user: AuthedUser } | { status: number };
    try { answer = await verify(`Bearer ${frame.token}`); } catch { refuse("unavailable"); return; }
    if (!("user" in answer)) { refuse(`status_${answer.status}`); return; }
    const current = stream.user, next = answer.user;
    if (next.id !== current.id || next.identity.provider !== current.identity.provider || next.identity.subject !== current.identity.subject) {
      refuse("account"); return;
    }
    if (!current.authentication.sessionId || next.authentication.sessionId !== current.authentication.sessionId ||
      next.authentication.clientKind !== current.authentication.clientKind) { refuse("session"); return; }
    if (!next.authentication.tokenExpiresAt || next.authentication.tokenExpiresAt <= (current.authentication.tokenExpiresAt ?? 0)) {
      refuse("expiry"); return;
    }
    if (stream.ws.readyState !== WebSocket.OPEN) return;
    stream.user = next;
    this.expiry(stream);
    this.census.reauths++;
    this.send(stream, { type: "reauthenticated", id: frame.id, closesAt: next.authentication.tokenExpiresAt * 1000 - TOKEN_END_MARGIN_MS });
  }

  /** reauth-v1: queue the sessions of one person's sockets (undefined: everyone's) for a read, after a sign-in hint. */
  private verifySessions(userId: string | undefined): void {
    const people = userId ? [this.people.get(userId)] : [...this.people.values()];
    for (const person of people) for (const stream of person?.streams ?? []) this.sessionQueue.add(stream);
    this.drainSessions();
  }

  /**
   * One batch of at most SESSION_BATCH sockets in flight, so a hint naming everyone (a regained LISTEN session, an
   * unreadable payload) holds one pooled connection for a few statements, not one read per socket at once. A socket a
   * hint names during its read is queued again and read after it. A refused session closes 4001. A failed batch stays
   * queued and is retried after a jittered backoff rather than closed: closing would turn a pool timeout into a
   * reconnect storm, and each socket's next reauthenticate or token end still bounds it.
   */
  private drainSessions(): void {
    if (this.sessionDraining || this.sessionRetry || this.closed || !this.sessionQueue.size) return;
    this.sessionDraining = true;
    void (async () => {
      try {
        while (this.sessionQueue.size && !this.closed) {
          const batch: Stream[] = [];
          for (const stream of this.sessionQueue) {
            if (batch.length >= SESSION_BATCH) break;
            this.sessionQueue.delete(stream);
            if (stream.ws.readyState === WebSocket.OPEN) batch.push(stream);
          }
          if (!batch.length) continue;
          this.census.sessionReads++; this.census.sessionChecks += batch.length;
          let live: boolean[];
          try { live = await this.readSessions(batch.map(stream => stream.user)); } catch {
            this.census.sessionFailures++;
            for (const stream of batch) if (stream.ws.readyState === WebSocket.OPEN) this.sessionQueue.add(stream);
            this.retrySessions();
            return;
          }
          this.sessionFailureStreak = 0;
          batch.forEach((stream, index) => { if (live[index] !== true) this.closeRevoked(stream); });
        }
      } finally { this.sessionDraining = false; }
    })();
  }

  private async readSessions(users: AuthedUser[]): Promise<boolean[]> {
    const authority = this.deps.authority;
    if (authority.sessions) return authority.sessions(users);
    const live: boolean[] = [];
    for (const user of users) live.push((await authority.read(user, [])).session);
    return live;
  }

  private retrySessions(): void {
    const { min, max } = this.deps.sessionRetryMs ?? SESSION_RETRY_MS;
    const ceiling = Math.min(max, min * 2 ** this.sessionFailureStreak++);
    this.sessionRetry = setTimeout(() => { this.sessionRetry = undefined; this.drainSessions(); }, ceiling / 2 + Math.random() * ceiling / 2);
    this.sessionRetry.unref?.();
  }

  /**
   * topics-v1: opens each named topic this replica serves, answering `topic.subscribed` with the route's `ready`, or
   * `topic.ended` (`unavailable` for one it does not serve now). A topic already open on this socket is left as it is:
   * its earlier subscribe answered it. A topic's messages reach the socket only after its `topic.subscribed`.
   */
  private async subscribeTopics(stream: Stream, frame: Extract<AccountStreamClientFrame, { type: "topic.subscribe" }>, received = 0): Promise<void> {
    for (const request of frame.topics) {
      const name = request.topic;
      if (stream.topics.has(name) || (stream.unsubscribed?.get(name) ?? 0) > received) continue;
      stream.owedEnds?.delete(name);
      this.census.topicSubscribes++;
      const topic = this.deps.topics?.[name] as AccountStreamTopic | undefined;
      if (!topic) { this.census.topicUnavailable++; this.send(stream, { type: "topic.ended", id: frame.id, topic: name, code: "unavailable" }); continue; }
      const open: OpenTopic = { stop: () => {}, opened: false, early: [], pending: new AbortController() };
      stream.topics.set(name, open);
      const current = () => stream.topics.get(name) === open;
      const sink: AccountStreamTopicSink = {
        user: () => stream.user,
        message: (event, data, offset) => {
          if (!current()) return;
          if (!open.opened) { open.early.push({ event, data, ...(offset === undefined ? {} : { offset }) }); return; }
          this.topicMessage(stream, name, open, { event, data, ...(offset === undefined ? {} : { offset }) });
        },
        end: code => { if (current()) this.endTopic(stream, name, open, code); },
        signal: open.pending!.signal,
      };
      let answer: Awaited<ReturnType<AccountStreamTopic["open"]>>;
      try { answer = await topic.open(request, sink); } catch { answer = { ended: "unavailable" }; }
      open.pending = undefined;
      if (!current() || stream.ws.readyState !== WebSocket.OPEN) { if ("stop" in answer) answer.stop(stream.closedFor); continue; }
      if ("ended" in answer) { this.endTopic(stream, name, open, answer.ended, frame.id); continue; }
      open.stop = answer.stop;
      open.opened = true;
      if (!this.send(stream, { type: "topic.subscribed", id: frame.id, topic: name, ready: answer.ready,
        ...(answer.features?.length ? { features: answer.features } : {}) })) { this.lostTopic(stream, name, open); continue; }
      for (const early of open.early.splice(0)) if (!this.topicMessage(stream, name, open, early)) break;
    }
  }

  private topicMessage(stream: Stream, name: AccountStreamTopicName, open: OpenTopic, message: { event: string; data: unknown; offset?: number }): boolean {
    if (this.send(stream, { type: "topic.message", topic: name, ...message })) return true;
    this.lostTopic(stream, name, open);
    return false;
  }

  /** A frame the socket could not take is lost to the topic's subscription: it ends, so the client subscribes again from
   * the last offset it holds instead of reading on past a gap. */
  private lostTopic(stream: Stream, name: AccountStreamTopicName, open: OpenTopic): void {
    if (stream.topics.get(name) !== open || stream.ws.readyState !== WebSocket.OPEN) return;
    this.census.topicLost++;
    this.endTopic(stream, name, open, "signals_unhealthy");
  }

  /** Sent now, or owed until the socket drains: a client never waits on a topic that ended without telling it. */
  private sendTopicEnd(stream: Stream, name: AccountStreamTopicName, code: AccountStreamTopicEnd, id?: string): void {
    if (stream.ws.readyState !== WebSocket.OPEN) return;
    if (!this.send(stream, { type: "topic.ended", topic: name, code, ...(id ? { id } : {}) })) (stream.owedEnds ??= new Map()).set(name, code);
  }

  /** The session is refused: each open topic ends `revoked` first, so its client acts on the revocation itself rather
   * than on a lost socket, then the socket closes 4001. */
  private closeRevoked(stream: Stream): void {
    // Each topic stops as revoked: a device stream skips the close write its refused session could not make.
    stream.closedFor = "revoked";
    for (const [name, open] of [...stream.topics]) this.endTopic(stream, name, open, "revoked");
    stream.ws.close(4001, "access_revoked");
  }

  private endTopic(stream: Stream, name: AccountStreamTopicName, open: OpenTopic, code: AccountStreamTopicEnd, id?: string): void {
    stream.topics.delete(name);
    open.early = [];
    open.pending?.abort(stream.closedFor);
    try { open.stop(stream.closedFor); } catch { /* the topic is ended either way */ }
    if (code === "unavailable") this.census.topicUnavailable++;
    this.sendTopicEnd(stream, name, code, id);
  }

  private async request(stream: Stream, frame: AccountStreamClientFrame, received?: number): Promise<void> {
    switch (frame.type) {
      case "subscribe":
        if (frame.live && this.deps.live) stream.live = true;
        return this.subscribe(stream, frame.id, frame.workspaces);
      case "unsubscribe": return this.unsubscribe(stream, frame.id, frame.workspaces);
      case "watch": this.watch(stream, frame); return;
      case "renew": return this.renew(stream, frame);
      case "reauthenticate": return this.reauthenticate(stream, frame);
      case "topic.subscribe": return this.subscribeTopics(stream, frame, received);
      case "topic.unsubscribe": {
        const open = stream.topics.get(frame.topic);
        if (open) this.endTopic(stream, frame.topic, open, "unsubscribed", frame.id);
        return;
      }
      case "unwatch":
        this.unwatch(stream, frame.workspaceId.toLowerCase(), frame.chatId);
        this.send(stream, { type: "unwatched", id: frame.id });
        return;
    }
  }

  /** Refused, never held, where the stream may not be sent the chat's changes now: the same facts a subscribe answer
   * already told this client. */
  private watch(stream: Stream, frame: Extract<AccountStreamClientFrame, { type: "watch" }>): void {
    const workspaceId = frame.workspaceId.toLowerCase(), key = watchKey(workspaceId, frame.chatId);
    const standing = stream.person.workspaces.get(workspaceId), existing = stream.watches.get(key);
    const refused = !this.deps.delta || !stream.followed.has(workspaceId) || !standing?.history ||
      !existing && stream.watches.size >= this.deltaLimits.watchesPerConnection;
    if (!refused) {
      if (existing) existing.position = frame.revision;
      else {
        const watch: Watch = { workspaceId, chatId: frame.chatId, position: frame.revision, senders: standing.senders === true,
          organizationId: standing.organizationId };
        stream.watches.set(key, watch);
        this.join(stream, watch);
        this.deltaCensus.watches = Math.max(this.deltaCensus.watches, this.deltaState().watches);
      }
    }
    this.send(stream, { type: "watched", id: frame.id, workspaceId, chatId: frame.chatId, state: refused ? "refused" : "on" });
  }

  private unwatch(stream: Stream, workspaceId: string, chatId: string): void {
    const key = watchKey(workspaceId, chatId), watch = stream.watches.get(key);
    if (!watch) return;
    stream.watches.delete(key);
    this.leave(stream, watch);
  }

  private join(stream: Stream, watch: Watch): void {
    const key = readerKey(watch);
    let reader = this.readers.get(key);
    if (!reader) {
      reader = { key, workspaceId: watch.workspaceId, chatId: watch.chatId, senders: watch.senders, head: -1, watchers: new Set(),
        waiting: [], reading: false, late: false, started: -Infinity };
      this.readers.set(key, reader);
    } else if (!reader.watchers.size) { clearTimeout(reader.timer); reader.timer = undefined; }
    reader.watchers.add(stream);
  }

  /** After its last watcher, a reader keeps no position and nothing waiting (that goes out as plain notices); it keeps
   * its read in flight and its spacing, so viewers coming and going cannot start the chat's reads any faster. */
  private leave(stream: Stream, watch: Watch): void {
    const reader = this.readers.get(readerKey(watch));
    if (!reader?.watchers.delete(stream) || reader.watchers.size) return;
    clearTimeout(reader.timer); reader.timer = undefined;
    reader.head = -1;
    const waiting = reader.waiting;
    reader.waiting = [];
    for (const entry of waiting) this.resolve(entry, null);
    this.retire(reader);
  }

  private retire(reader: Reader): void {
    if (reader.watchers.size || reader.reading || this.readers.get(reader.key) !== reader) return;
    const left = reader.started + this.deltaLimits.deltaSpacingMs - this.now();
    if (left <= 0) { this.readers.delete(reader.key); return; }
    reader.timer = setTimeout(() => { reader.timer = undefined; this.retire(reader); }, left);
  }

  private detach(stream: Stream): void {
    clearTimeout(stream.tokenTimer); clearTimeout(stream.renewTimer);
    stream.drained?.();
    this.sessionQueue.delete(stream);
    for (const open of stream.topics.values()) { open.pending?.abort(stream.closedFor); try { open.stop(stream.closedFor); } catch { /* closing either way */ } }
    stream.topics.clear();
    const person = stream.person;
    person.streams.delete(stream);
    for (const workspaceId of [...stream.followed, ...stream.pending]) this.unfollow(stream, workspaceId);
    if (!person.streams.size && this.people.get(person.id) === person) this.people.delete(person.id);
  }

  private follow(stream: Stream, workspaceId: string): void {
    const set = this.followers.get(workspaceId) ?? new Set<Stream>();
    set.add(stream); this.followers.set(workspaceId, set);
  }

  private unfollow(stream: Stream, workspaceId: string): void {
    stream.followed.delete(workspaceId); stream.pending.delete(workspaceId); stream.active.delete(workspaceId);
    for (const watch of [...stream.watches.values()]) if (watch.workspaceId === workspaceId) this.unwatch(stream, workspaceId, watch.chatId);
    const set = this.followers.get(workspaceId);
    set?.delete(stream);
    if (set && !set.size) this.followers.delete(workspaceId);
    if (![...stream.person.streams].some(other => other.followed.has(workspaceId) || other.pending.has(workspaceId))) stream.person.workspaces.delete(workspaceId);
  }

  private async subscribe(stream: Stream, id: string, requested: readonly string[]): Promise<void> {
    if (stream.ws.readyState !== WebSocket.OPEN) return;
    const ids = [...new Set(requested.map(value => value.toLowerCase()))];
    const known = ids.filter(workspaceId => stream.followed.has(workspaceId)), added = ids.filter(workspaceId => !stream.followed.has(workspaceId));
    const room = Math.max(0, this.limits.workspacesPerConnection - stream.followed.size);
    const asked = [...known, ...added.slice(0, room)], refused = added.slice(room);
    let answered = false;
    try {
      for (let attempt = 0; !answered; attempt++) {
        if (attempt === BASELINE_ATTEMPTS || stream.ws.readyState !== WebSocket.OPEN) { stream.ws.close(1013, "resubscribe"); return; }
        const listener = this.listener, generation = stream.generation;
        // Every asked workspace, already-followed ones included, holds its notices until this answer's final page;
        // followed before the read starts, so a change committed after its snapshot waits for the answer.
        for (const workspaceId of asked) { stream.pending.add(workspaceId); this.follow(stream, workspaceId); }
        const { answer, proof, woken, done } = await this.read(() => this.deps.authority.read(stream.user, asked, { chats: this.limits.ackChats, ...(stream.live ? { live: true } : {}) }));
        try {
          if (stream.ws.readyState !== WebSocket.OPEN) return;
          if (!answer.session) { this.closeRevoked(stream); return; }
          // The client subscribes again after a resync to what it wants then: this request follows nothing.
          if (generation !== stream.generation) { this.send(stream, { type: "subscribed", id, workspaces: [], refused: [], more: false }); return; }
          // An answer older than the window, a lost LISTEN session or a wake during the read: its baseline
          // may be stale or miss a change, so read it again.
          if (!this.fresh(proof) || listener !== this.listener || woken(stream.person.id) ||
            asked.some(workspaceId => {
              const grant = answer.workspaces.get(workspaceId);
              return woken(stream.person.id, workspaceId, grant?.organizationId) || (grant?.planBoundary ?? Infinity) <= this.wall();
            })) continue;
          stream.session = { ...proof, ends: answer.sessionEndsAt ?? null };
          const entries: AckEntry[] = [];
          for (const workspaceId of asked) {
            const grant = answer.workspaces.get(workspaceId);
            stream.pending.delete(workspaceId);
            // A refusal is final for the person: their other streams stop following it too.
            if (!grant) { refused.push(workspaceId); this.unfollow(stream, workspaceId); this.remove(stream.person, workspaceId); continue; }
            stream.followed.add(workspaceId);
            this.stand(stream.person, workspaceId, { ...grant, ...proof }, stream);
            entries.push({ workspaceId, history: grant.history, receipts: grant.receipts, chats: answer.chats?.get(workspaceId) ?? null });
          }
          const pagesOut = pages(entries, this.limits.ackPageChats);
          pagesOut.forEach((workspaces, index) => {
            const last = index === pagesOut.length - 1;
            this.send(stream, { type: "subscribed", id, workspaces, refused: last ? refused : [], more: !last });
          });
          answered = true;
        } finally { done(); }
      }
    } finally {
      // Whatever ended this request, nothing it asked for stays pending, and nothing unanswered stays followed.
      for (const workspaceId of asked) {
        if (!stream.pending.delete(workspaceId)) continue;
        if (!stream.followed.has(workspaceId) || stream.ws.readyState !== WebSocket.OPEN) this.unfollow(stream, workspaceId);
      }
    }
    this.pump(stream);
  }

  private async unsubscribe(stream: Stream, id: string, workspaceIds: readonly string[]): Promise<void> {
    for (const workspaceId of workspaceIds) this.unfollow(stream, workspaceId.toLowerCase());
    stream.queue = stream.queue.filter(notice => stream.followed.has(notice.workspaceId) || stream.pending.has(notice.workspaceId));
    this.send(stream, { type: "unsubscribed", id });
  }

  private deliver(notice: Notice): void {
    const streams = this.followers.get(notice.workspaceId);
    if (!streams) return;
    for (const stream of streams) {
      if (notice.type === "live" && !stream.live) continue;
      stream.active.set(notice.workspaceId, this.now());
      if (!stream.queue.length && !stream.reading && !stream.pending.has(notice.workspaceId) && !stream.awaiting.has(notice.workspaceId) &&
        this.release(stream, notice) !== "hold") continue;
      if (stream.queue.length >= this.limits.queuedNotices) { this.resync(stream); continue; }
      stream.queue.push(notice);
      this.schedule(stream);
    }
  }

  /** Sends the notice under fresh proofs, drops it where the person may not read it, or holds it for a read. */
  private release(stream: Stream, notice: Notice): "sent" | "dropped" | "hold" {
    const standing = stream.person.workspaces.get(notice.workspaceId);
    if (!standing || !this.releasable(stream.session, true) || !this.releasable(standing)) return "hold";
    if (this.deps.wakes === "on" && !(this.fresh(stream.session) && this.fresh(standing))) this.wakeCensus.extended++;
    if (!(notice.type === "messages" ? standing.history : standing.receipts)) return "dropped";
    if (notice.type === "live" && notice.turn?.userId && standing.senders !== true) {
      const { userId: _userId, ...turn } = notice.turn;
      if (this.send(stream, { ...notice, turn })) this.census.notices++;
      return "sent";
    }
    if (notice.type === "messages") {
      const watch = stream.watches.get(watchKey(notice.workspaceId, notice.chatId));
      // A delta this watcher was sent already covers the change.
      if (watch && watch.position >= notice.revision) return "dropped";
      if (watch && !stream.resolved.has(notice)) {
        const reader = this.readers.get(readerKey(watch))!;
        // A read past its deadline is still running: changes meanwhile go out as plain notices rather than wait.
        if (!reader.late) { this.await(stream, reader, notice); return "sent"; }
      }
      const read = stream.resolved.get(notice);
      stream.resolved.delete(notice);
      if (read && watch && this.sendDelta(stream, watch, standing, notice, read)) return "sent";
    }
    if (this.send(stream, notice)) this.census.notices++;
    return "sent";
  }

  /** The change takes its notice's place in the workspace's order until its chat's read answers. */
  private await(stream: Stream, reader: Reader, notice: Extract<Notice, { type: "messages" }>): void {
    stream.awaiting.set(notice.workspaceId, (stream.awaiting.get(notice.workspaceId) ?? 0) + 1);
    reader.waiting.push({ stream, notice, generation: stream.generation });
    this.readSoon(reader);
  }

  /** At most one read in flight per reader; what arrives meanwhile waits for one follow-up read, spaced from the last. */
  private readSoon(reader: Reader): void {
    if (reader.reading || reader.timer) return;
    reader.timer = setTimeout(() => { reader.timer = undefined; void this.readDelta(reader); },
      Math.max(0, reader.started + this.deltaLimits.deltaSpacingMs - this.now()));
  }

  /** Whether a stream may not take a frame of `bytes` now: unsent bytes or its rolling minute's budget. */
  private pressed(stream: Stream, bytes: number): boolean {
    const now = this.now();
    stream.deltaSent = stream.deltaSent.filter(sent => now - sent.at < RATE_WINDOW_MS);
    const spent = stream.deltaSent.reduce((sum, sent) => sum + sent.bytes, 0);
    return stream.ws.bufferedAmount > this.deltaLimits.deltaBufferedBytes || spent + bytes > this.deltaLimits.deltaBytesPerMinute;
  }

  /** One read from the highest position a waiting watcher holds at or past the chain's head, among watchers this reader
   * serves that could take content now; no read when none does. Its watchers wait at most the read deadline. */
  private async readDelta(reader: Reader): Promise<void> {
    const batch = reader.waiting;
    reader.waiting = [];
    let from = -1;
    for (const { stream, notice } of batch) {
      const watch = stream.watches.get(watchKey(reader.workspaceId, reader.chatId));
      if (!watch || readerKey(watch) !== reader.key || this.pressed(stream, 1)) continue;
      if (watch.position < notice.revision && watch.position >= reader.head && watch.position > from) from = watch.position;
    }
    let read: DeltaRead | null = null;
    if (from >= 0) {
      reader.reading = true; reader.started = this.now();
      this.deltaCensus.reads++;
      const answer = this.deps.delta!.read(reader.workspaceId, reader.chatId, from, reader.senders).catch(() => null);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const first = await Promise.race([answer,
        new Promise<"late">(resolve => { deadline = setTimeout(() => resolve("late"), this.deltaLimits.deltaReadTimeoutMs); })]);
      clearTimeout(deadline);
      if (first === "late") {
        // Everything waiting goes out as plain notices now; the reader stays busy until the statement's own timeout
        // ends it, so a slow database never gets a second read of the chat meanwhile.
        this.deltaCensus.timedOut++;
        reader.late = true;
        const waiting = [...batch, ...reader.waiting];
        reader.waiting = [];
        for (const entry of waiting) this.resolve(entry, null);
        await answer;
        reader.late = false; reader.reading = false;
        this.next(reader);
        return;
      }
      reader.reading = false;
      if (first === "too_large") this.deltaCensus.skippedSize++;
      else if (!first || first.fromRevision !== from) this.deltaCensus.notApplicable++;
      else {
        if (reader.watchers.size) reader.head = Math.max(reader.head, first.revision);
        read = { workspaceId: reader.workspaceId, chatId: reader.chatId, delta: first, senders: reader.senders, from, frames: new Map() };
      }
    }
    for (const entry of batch) this.resolve(entry, read);
    this.next(reader);
  }

  private next(reader: Reader): void {
    if (this.readers.get(reader.key) !== reader) return;
    if (!reader.watchers.size) this.retire(reader);
    else if (reader.waiting.length) this.readSoon(reader);
  }

  /** Puts a watched change back at the front of its workspace's order with its read's answer: it is sent, as the delta
   * or the plain notice, only when the stream's own order and proofs release it. */
  private resolve(entry: Waiting, read: DeltaRead | null): void {
    const { stream, notice } = entry;
    // A resync superseded the change, as it supersedes everything queued.
    if (entry.generation !== stream.generation) return;
    const left = (stream.awaiting.get(notice.workspaceId) ?? 1) - 1;
    if (left) stream.awaiting.set(notice.workspaceId, left); else stream.awaiting.delete(notice.workspaceId);
    if (stream.ws.readyState !== WebSocket.OPEN || !stream.followed.has(notice.workspaceId)) { this.pump(stream); return; }
    const standing = stream.person.workspaces.get(notice.workspaceId);
    // A proof that lapsed during the read sends the plain notice, after the hold and re-check.
    stream.resolved.set(notice, read && standing && this.releasable(stream.session, true) && this.releasable(standing) ? read : null);
    stream.queue.unshift(notice);
    this.pump(stream);
  }

  /** The delta where the read is what this stream may be sent now: the senders projection its grant answers, from the
   * revision it stores, through the change, within the size and pressure limits. False sends the plain notice. */
  private sendDelta(stream: Stream, watch: Watch, standing: Standing, notice: Extract<Notice, { type: "messages" }>, read: DeltaRead): boolean {
    if (read.senders !== (standing.senders === true) || watch.position !== read.from || read.delta.revision < notice.revision) return false;
    let shared = read.frames.get(standing.organizationId);
    if (!shared) {
      const frame: DeltaFrame = { type: "delta", workspaceId: read.workspaceId, chatId: read.chatId, organizationId: standing.organizationId, delta: read.delta };
      const text = JSON.stringify(frame);
      shared = { frame, text, bytes: Buffer.byteLength(text) };
      read.frames.set(standing.organizationId, shared);
    }
    if (shared.bytes > this.deltaLimits.deltaBytes) { this.deltaCensus.skippedSize++; return false; }
    if (this.pressed(stream, shared.bytes)) { this.deltaCensus.skippedPressure++; return false; }
    if (this.send(stream, shared.frame, shared.text)) {
      this.census.notices++; this.deltaCensus.deltas++; this.deltaCensus.bytes += shared.bytes;
      stream.deltaSent.push({ at: this.now(), bytes: shared.bytes });
      watch.position = read.delta.revision;
    }
    return true;
  }

  /** Notices that arrive together (one LISTEN read) share one re-read. */
  private schedule(stream: Stream): void {
    if (stream.scheduled) return;
    stream.scheduled = true;
    setImmediate(() => { stream.scheduled = false; this.pump(stream); });
  }

  /** Sends what waits, in order per workspace; re-reads once for the session and every workspace still held. */
  private pump(stream: Stream): void {
    if (stream.reading || stream.ws.readyState !== WebSocket.OPEN) return;
    const held = new Set<string>(), keep: Notice[] = [];
    for (const notice of stream.queue) {
      const workspaceId = notice.workspaceId;
      if (stream.pending.has(workspaceId) || stream.awaiting.has(workspaceId)) { keep.push(notice); continue; }
      if (!stream.followed.has(workspaceId)) continue;
      if (held.has(workspaceId) || this.release(stream, notice) === "hold") { held.add(workspaceId); keep.push(notice); }
    }
    stream.queue = keep;
    if (!held.size) return;
    const queued = [...held];
    // Workspaces with notices this window are read too, so a steady flow costs one read per window.
    const now = this.now();
    for (const [workspaceId, at] of stream.active) {
      if (now - at > ACCOUNT_STREAM_AUTHORITY_WINDOW_MS) stream.active.delete(workspaceId);
      else if (stream.followed.has(workspaceId) && !this.releasable(stream.person.workspaces.get(workspaceId))) held.add(workspaceId);
    }
    let shadow: Map<string, Standing> | undefined;
    if (this.deps.wakes === "shadow") {
      if (this.lasting(stream.session, true) && queued.every(id => this.lasting(stream.person.workspaces.get(id)))) {
        this.wakeCensus.hits++;
        shadow = new Map(queued.map(id => [id, { ...stream.person.workspaces.get(id)! }]));
      } else this.wakeCensus.loads++;
    }
    void this.recheck(stream, [...held], shadow);
  }

  /** A2 shadow: a recheck the longer proof would have skipped must answer at least what was held, unless a wake
   * overlapping the read already names the change. Anything narrower is a coverage gap, logged with what refuses it. */
  private compareShadow(stream: Stream, before: Map<string, Standing>, answer: AccountStreamRead,
    woken: (userId: string, workspaceId?: string, organizationId?: string) => boolean): void {
    const person = stream.person, session = stream.session;
    const narrowed: { workspaceId: string | null; read: number }[] = [];
    // A refused session answers no workspaces: the session alone is the narrowing.
    if (!answer.session) { if (!woken(person.id)) narrowed.push({ workspaceId: null, read: session.read ?? 0 }); }
    else for (const [workspaceId, held] of before) {
      const grant = answer.workspaces.get(workspaceId);
      if (woken(person.id, workspaceId, held.organizationId)) continue;
      if (!grant || grant.organizationId !== held.organizationId || held.history && !grant.history ||
        held.receipts && !grant.receipts || held.senders === true && grant.senders !== true) {
        narrowed.push({ workspaceId, read: Math.min(held.read ?? 0, session.read ?? 0) });
      }
    }
    const now = this.now();
    for (const { workspaceId, read } of narrowed) {
      const kind = workspaceId ? "workspace" : "session", age = Math.round(now - read);
      const settle = (inputs: string[]) => {
        // Seat holds and Pro ends are billing clock edges with no write: the age limit bounds them (approved, not a gap).
        const aged = inputs.length > 0 && inputs.every(input => input === "hold" || input === "pro");
        if (aged) this.wakeCensus.aged++; else this.wakeCensus.mismatches++;
        this.deps.log?.(`[account-stream] shadow ${aged ? "aged" : "mismatch"} kind=${kind} age_ms=${age} inputs=${inputs.join(",") || "unknown"}`);
      };
      const diagnose = this.deps.authority.diagnose;
      if (!diagnose) { settle([]); continue; }
      diagnose.call(this.deps.authority, stream.user, workspaceId).then(settle, () => settle([]));
    }
  }

  private async recheck(stream: Stream, ids: string[], shadow?: Map<string, Standing>): Promise<void> {
    stream.reading = true;
    const person = stream.person;
    try {
      this.census.rechecks++;
      // A person's other open streams re-check their own sessions: this counts what one shared read per person would save.
      if ([...person.streams].some(other => other !== stream && other.ws.readyState === WebSocket.OPEN)) this.census.rechecksShared++;
      const { answer, proof, woken, done } = await this.read(() => this.deps.authority.read(stream.user, ids));
      try {
        if (shadow) this.compareShadow(stream, shadow, answer, woken);
        if (stream.ws.readyState !== WebSocket.OPEN) return;
        // A refusal is final whatever overlapped it; an answer a wake overlapped proves nothing.
        if (!answer.session) { this.closeRevoked(stream); return; }
        // An answer already older than the window proves nothing either, and reading again could repeat forever.
        if (!this.fresh(proof)) { stream.ws.close(1013, "verification_unavailable"); return; }
        if (!woken(person.id)) stream.session = { ...proof, ends: answer.sessionEndsAt ?? null };
        for (const workspaceId of ids) {
          const grant = answer.workspaces.get(workspaceId);
          if (!grant) { this.remove(person, workspaceId); continue; }
          if (!person.workspaces.has(workspaceId)) continue;
          this.stand(person, workspaceId, { ...grant, ...(woken(person.id, workspaceId, grant.organizationId)
            ? { at: -Infinity, wake: proof.wake } : proof) });
        }
      } finally { done(); }
    } catch {
      // Standing could not be read: nothing waiting is sent, and the stream reconnects to resume.
      stream.ws.close(1013, "verification_unavailable");
      return;
    } finally { stream.reading = false; }
    this.pump(stream);
  }

  /** Installs a workspace's standing. Clients prove chats by the grants an answer named, so a narrower grant resyncs
   * every stream of the person that was answered with the wider one (`answered` already carries the new grant). */
  private stand(person: Person, workspaceId: string, standing: Standing, answered?: Stream): void {
    const before = person.workspaces.get(workspaceId);
    person.workspaces.set(workspaceId, standing);
    // A watch follows the standing: it ends without history or with a move to another organization, and reads the
    // senders projection the grant answers now. A read under the old projection is not sent (sendDelta).
    for (const stream of person.streams) for (const watch of [...stream.watches.values()]) {
      if (watch.workspaceId !== workspaceId) continue;
      if (!standing.history || watch.organizationId !== standing.organizationId) this.unwatch(stream, workspaceId, watch.chatId);
      else if (watch.senders !== (standing.senders === true)) {
        this.leave(stream, watch);
        watch.senders = standing.senders === true;
        this.join(stream, watch);
      }
    }
    if (!before || (!before.history || standing.history) && (!before.receipts || standing.receipts)) return;
    for (const stream of person.streams) if (stream !== answered && stream.followed.has(workspaceId)) this.resync(stream);
  }

  /** Access to the workspace ended for this person: every stream of theirs stops following it. */
  private remove(person: Person, workspaceId: string): void {
    for (const stream of person.streams) {
      if (!stream.followed.has(workspaceId)) continue;
      this.unfollow(stream, workspaceId);
      stream.queue = stream.queue.filter(notice => notice.workspaceId !== workspaceId);
      this.send(stream, { type: "removed", workspaceId });
    }
    person.workspaces.delete(workspaceId);
  }

  /** The stream follows nothing from here: a workspace the client no longer asks for cannot hold a place at the cap. */
  private resync(stream: Stream): void {
    stream.generation++;
    stream.queue = []; stream.awaiting.clear();
    for (const workspaceId of [...stream.followed]) this.unfollow(stream, workspaceId);
    this.census.resyncs++;
    this.send(stream, { type: "state", state: "resync" });
  }

  /** Whether the frame was handed to the socket. A reader too slow for the limit is resynced, never buffered further. */
  private send(stream: Stream, frame: AccountStreamServerFrame, text?: string): boolean {
    const ws = stream.ws;
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (stream.behind) {
      if (ws.bufferedAmount > this.limits.bufferedBytes / 4) return false;
      stream.behind = false;
      // What it missed is lost either way; while the LISTEN session is down, completeness cannot be promised yet.
      if (this.healthy) this.resync(stream);
      else { stream.generation++; stream.queue = []; this.send(stream, { type: "state", state: "paused" }); }
      const owed = [...stream.owedEnds ?? []];
      stream.owedEnds?.clear();
      for (const [topic, code] of owed) this.sendTopicEnd(stream, topic, code);
      if (frame.type === "messages" || frame.type === "receipt" || frame.type === "live" || frame.type === "delta" || frame.type === "state") return false;
    }
    if (ws.bufferedAmount > this.limits.bufferedBytes) { stream.behind = true; return false; }
    ws.send(text ?? JSON.stringify(frame), error => { if (error) ws.terminate(); });
    return true;
  }

  private ping(): void {
    for (const stream of this.streams()) {
      if (!stream.alive) {
        // Counted once: it stays registered until its close event.
        if (!stream.dropped) { stream.dropped = true; this.census.dropped++; }
        // A socket already closing (its close handshake unanswered) keeps the reason that close gave, or none.
        if (stream.ws.readyState === WebSocket.OPEN) stream.closedFor ??= "missed_pong";
        stream.ws.terminate(); continue;
      }
      stream.alive = false;
      stream.ws.ping();
      // A drained slow reader is told to resync without waiting for its next notice.
      if (stream.behind && stream.ws.bufferedAmount <= this.limits.bufferedBytes / 4) this.send(stream, { type: "state", state: "paused" });
    }
  }

  private connections(): number {
    let count = 0;
    for (const person of this.people.values()) count += person.streams.size;
    return count;
  }

  /** Watches and readers held now, readers past their last watcher included. */
  deltaState(): { watches: number; readers: number } {
    let watches = 0;
    for (const stream of this.streams()) watches += stream.watches.size;
    return { watches, readers: this.readers.size };
  }

  /** People with an open stream on this replica. */
  private streamingPeople(): number {
    let count = 0;
    for (const person of this.people.values()) if ([...person.streams].some(stream => stream.ws.readyState === WebSocket.OPEN)) count++;
    return count;
  }

  private report(): void {
    const { connections, notices, rechecks, rechecksShared, resyncs, renewals, renewRefusals, dropped } = this.census;
    const open = this.connections(), delta = this.deltaCensus;
    let live = 0;
    for (const stream of this.streams()) if (stream.ws.readyState === WebSocket.OPEN) live++;
    const people = this.streamingPeople();
    const watching = Math.max(delta.watches, this.deltaState().watches);
    const deltaPart = this.deps.delta ? ` watches=${watching} delta_reads=${delta.reads} deltas=${delta.deltas} delta_bytes=${delta.bytes}` +
      ` delta_skipped_size=${delta.skippedSize} delta_skipped_pressure=${delta.skippedPressure} delta_not_applicable=${delta.notApplicable}` +
      ` delta_timed_out=${delta.timedOut}` : "";
    const renewPart = this.deps.renew ? ` renewals=${renewals} renew_refusals=${renewRefusals}` : "";
    const refusals = [...this.reauthRefusals].map(([reason, count]) => `${reason}:${count}`).join(",");
    const reauthPart = this.deps.reauth ? ` reauths=${this.census.reauths} reauth_refusals=${refusals || "0"} session_checks=${this.census.sessionChecks}` +
      ` session_reads=${this.census.sessionReads} session_failures=${this.census.sessionFailures}` : "";
    const topicPart = this.deps.topics ? ` topic_subscribes=${this.census.topicSubscribes} topic_unavailable=${this.census.topicUnavailable} topic_lost=${this.census.topicLost}` : "";
    const wake = this.wakeCensus;
    const wakePart = this.deps.wakes === "shadow" ? ` wakes=shadow hits=${wake.hits} loads=${wake.loads} mismatches=${wake.mismatches} aged=${wake.aged}`
      : this.deps.wakes === "on" ? ` wakes=on extended=${wake.extended}` : "";
    // open and dropped go last: readers of the earlier fields are unchanged.
    if (connections || notices || rechecks || resyncs || dropped || this.deps.delta && (watching || delta.reads))
      this.deps.log?.(`[account-stream] minute connections=${Math.max(connections, open)} notices=${notices} rechecks=${rechecks} resyncs=${resyncs}${deltaPart}${renewPart}${wakePart} people=${Math.max(this.census.people, people)} rechecks_shared=${rechecksShared} open=${live} dropped=${dropped}${reauthPart}${topicPart}`);
    this.census.connections = open; this.census.people = people; this.census.notices = 0; this.census.rechecks = 0; this.census.rechecksShared = 0; this.census.resyncs = 0;
    this.census.renewals = 0; this.census.renewRefusals = 0; this.census.dropped = 0;
    this.census.reauths = 0; this.census.sessionChecks = 0; this.census.sessionReads = 0; this.census.sessionFailures = 0;
    this.census.topicSubscribes = 0; this.census.topicUnavailable = 0; this.census.topicLost = 0;
    this.reauthRefusals.clear();
    Object.assign(this.wakeCensus, { hits: 0, loads: 0, mismatches: 0, aged: 0, extended: 0 });
    Object.assign(this.deltaCensus, { watches: this.deltaState().watches, reads: 0, deltas: 0, bytes: 0, skippedSize: 0, skippedPressure: 0, notApplicable: 0, timedOut: 0 });
  }
}

const STATUS: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 429: "Too Many Requests", 503: "Service Unavailable" };

const watchKey = (workspaceId: string, chatId: string) => `${workspaceId}\0${chatId}`;
const readerKey = (watch: Watch) => `${watchKey(watch.workspaceId, watch.chatId)}\0${watch.senders ? 1 : 0}`;

function names(scope: AccountStreamScope, userId: string, workspaceId?: string, organizationId?: string): boolean {
  if ("all" in scope) return true;
  if ("userId" in scope) return scope.userId === userId;
  if ("organizationId" in scope) return !!organizationId && scope.organizationId === organizationId;
  return !!workspaceId && scope.workspaceId === workspaceId;
}

/** Splits an answer into frames of at most `size` chats; a workspace's chats may continue on the next frame. Always one frame or more. */
function pages(entries: AckEntry[], size: number): AckEntry[][] {
  const result: AckEntry[][] = [];
  let page: AckEntry[] = [], count = 0;
  for (const entry of entries) {
    if (!entry.chats) { page.push(entry); continue; }
    let chats = entry.chats;
    do {
      if (count === size) { result.push(page); page = []; count = 0; }
      const part = chats.slice(0, size - count);
      page.push({ ...entry, chats: part });
      count += part.length; chats = chats.slice(part.length);
    } while (chats.length);
  }
  result.push(page);
  return result;
}

function parse(data: RawData) {
  try {
    const text = Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8");
    const parsed = AccountStreamClientFrameSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}
