import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import type { AuthedUser } from "../auth.js";
import { ACCOUNT_STREAM_LIMITS, ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, AccountStreamClientFrameSchema,
  type AccountStreamChatRevision, type AccountStreamServerFrame } from "./account-stream-contract.js";
import { authorizationHint } from "./execution/authorization-cache.js";
import { CLOUD_V2_HISTORY_CHANNEL } from "./history-notices.js";
import { CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, parsePromptReceiptNotice } from "./prompt-receipts.js";

/** What the history read (`history`) and the prompt receipt read (`receipts`) answer for one person and workspace. */
export type AccountStreamGrant = { organizationId: string; history: boolean; receipts: boolean };
export type AccountStreamRead = {
  /** This socket's own stored session, identity and account are current. */
  session: boolean;
  /** Workspaces either read answers; absent ones are refused. */
  workspaces: Map<string, AccountStreamGrant>;
  /** With a baseline only: each admitted workspace's chats, null where the answer's limit is reached. */
  chats?: Map<string, AccountStreamChatRevision[] | null>;
};
export interface AccountStreamAuthority {
  /** One transaction: the socket's session and every named workspace, with their chats when a baseline is asked for. */
  read(user: AuthedUser, workspaceIds: readonly string[], baseline?: { chats: number }): Promise<AccountStreamRead>;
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
};

/** The relay's legacy authority window (relay.ts LEGACY_AUTHORITY_WINDOW_MS). */
export const ACCOUNT_STREAM_AUTHORITY_WINDOW_MS = 5_000;
/** The LISTEN channels the stream needs on the replica's shared session. */
export const ACCOUNT_STREAM_CHANNELS = [CLOUD_V2_HISTORY_CHANNEL, CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, "zeros_security_event", "zeros_cloud_v2_authorization"];
/** A token renewal is a clean reconnect before the token ends, as the account events stream does. */
const TOKEN_END_MARGIN_MS = 2_000;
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
type Notice = Extract<AccountStreamServerFrame, { type: "messages" | "receipt" }>;
type AckEntry = { workspaceId: string; history: boolean; receipts: boolean; chats: AccountStreamChatRevision[] | null };

/** An authority read: when it started, and the wake count then. `at` is -Infinity once a wake names it. */
type Proof = { at: number; wake: number };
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
  reading: boolean; scheduled: boolean; behind: boolean; alive: boolean;
  /** When each workspace last had a notice: a re-read covers recent ones as well as those waiting. */
  active: Map<string, number>;
  requests: Promise<void>; requestTimes: number[];
  tokenTimer?: ReturnType<typeof setTimeout>;
};
/** Workspace standing is shared by a person's streams; each stream proves its own session. */
type Person = { id: string; streams: Set<Stream>; workspaces: Map<string, Standing> };

export class AccountStream {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false,
    handleProtocols: protocols => protocols.has(ACCOUNT_STREAM_PROTOCOL) ? ACCOUNT_STREAM_PROTOCOL : false });
  private readonly limits: typeof ACCOUNT_STREAM_LIMITS;
  private readonly people = new Map<string, Person>();
  private readonly admissions = new Map<string, number[]>();
  private readonly followers = new Map<string, Set<Stream>>();
  private readonly census = { connections: 0, notices: 0, rechecks: 0, resyncs: 0 };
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

  constructor(private readonly deps: AccountStreamDeps) {
    this.limits = { ...ACCOUNT_STREAM_LIMITS, ...deps.limits };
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
    if (channel === "zeros_cloud_v2_authorization") {
      const hint = authorizationHint(channel, payload);
      this.wake(hint === "flush" || hint === "ignore" ? { all: true } : hint as AccountStreamScope);
      return;
    }
    if (!payload || payload.length > 8_000) return;
    if (channel === CLOUD_V2_PROMPT_RECEIPTS_CHANNEL) {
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
    this.report();
    for (const stream of this.streams()) stream.ws.close(1012, "restarting");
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
    const token = {}, proof: Proof = { at: this.now(), wake: this.wakes };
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
   * Wakes come only from `zeros_security_event` and `zeros_cloud_v2_authorization`.
   * These end access without either, so they wait out the window (C1c):
   * - a bare auth session delete or reassignment;
   * - an identity-only status change;
   * - an entitlement shortened in a system transaction;
   * - an organization-only workspace move;
   * - a private-owner-only update;
   * - an epoch- or mode-only change on a stopped workspace;
   * - Personal Pro's `valid_until` passing.
   */
  private fresh(proof: Proof | undefined): boolean {
    return !!proof && this.now() - proof.at <= ACCOUNT_STREAM_AUTHORITY_WINDOW_MS;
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
    if (this.closed || person.streams.size >= this.limits.connectionsPerPerson) { ws.close(4029, "too_many_streams"); return; }
    this.people.set(person.id, person);
    const stream: Stream = { ws, user, person, followed: new Set(), pending: new Set(), session, queue: [], generation: 0,
      reading: false, scheduled: false, behind: false, alive: true, active: new Map(), requests: Promise.resolve(), requestTimes: [] };
    person.streams.add(stream);
    this.census.connections = Math.max(this.census.connections, this.connections());
    const end = user.authentication.tokenExpiresAt;
    if (end) {
      stream.tokenTimer = setTimeout(() => ws.close(4002, "token_expired"), Math.max(0, end * 1000 - TOKEN_END_MARGIN_MS - this.wall()));
      stream.tokenTimer.unref?.();
    }
    ws.on("pong", () => { stream.alive = true; });
    ws.on("error", () => {});
    ws.on("close", () => this.detach(stream));
    ws.on("message", (data, binary) => {
      const frame = binary ? null : parse(data);
      if (!frame) { ws.close(4003, "invalid_frame"); return; }
      const now = this.now();
      stream.requestTimes = stream.requestTimes.filter(at => now - at < RATE_WINDOW_MS);
      if (stream.requestTimes.length >= this.limits.requestsPerMinute) { ws.close(4029, "rate_limited"); return; }
      stream.requestTimes.push(now);
      // One request at a time per stream, in order.
      stream.requests = stream.requests.then(() => frame.type === "subscribe" ? this.subscribe(stream, frame.id, frame.workspaces)
        : this.unsubscribe(stream, frame.id, frame.workspaces)).catch(() => ws.close(1011, "stream_unavailable"));
    });
    this.send(stream, { type: "ready", state: this.healthy ? "live" : "paused", limits: this.limits });
  }

  private detach(stream: Stream): void {
    clearTimeout(stream.tokenTimer);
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
        const { answer, proof, woken, done } = await this.read(() => this.deps.authority.read(stream.user, asked, { chats: this.limits.ackChats }));
        try {
          if (stream.ws.readyState !== WebSocket.OPEN) return;
          if (!answer.session) { stream.ws.close(4001, "access_revoked"); return; }
          // The client subscribes again after a resync to what it wants then: this request follows nothing.
          if (generation !== stream.generation) { this.send(stream, { type: "subscribed", id, workspaces: [], refused: [], more: false }); return; }
          // An answer older than the window, a lost LISTEN session or a wake during the read: its baseline
          // may be stale or miss a change, so read it again.
          if (!this.fresh(proof) || listener !== this.listener || woken(stream.person.id) ||
            asked.some(workspaceId => woken(stream.person.id, workspaceId, answer.workspaces.get(workspaceId)?.organizationId))) continue;
          stream.session = proof;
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
      stream.active.set(notice.workspaceId, this.now());
      if (!stream.queue.length && !stream.reading && !stream.pending.has(notice.workspaceId) && this.release(stream, notice) !== "hold") continue;
      if (stream.queue.length >= this.limits.queuedNotices) { this.resync(stream); continue; }
      stream.queue.push(notice);
      this.schedule(stream);
    }
  }

  /** Sends the notice under fresh proofs, drops it where the person may not read it, or holds it for a read. */
  private release(stream: Stream, notice: Notice): "sent" | "dropped" | "hold" {
    const standing = stream.person.workspaces.get(notice.workspaceId);
    if (!standing || !this.fresh(stream.session) || !this.fresh(standing)) return "hold";
    if (!(notice.type === "receipt" ? standing.receipts : standing.history)) return "dropped";
    if (this.send(stream, notice)) this.census.notices++;
    return "sent";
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
      if (stream.pending.has(workspaceId)) { keep.push(notice); continue; }
      if (!stream.followed.has(workspaceId)) continue;
      if (held.has(workspaceId) || this.release(stream, notice) === "hold") { held.add(workspaceId); keep.push(notice); }
    }
    stream.queue = keep;
    if (!held.size) return;
    // Workspaces with notices this window are read too, so a steady flow costs one read per window.
    const now = this.now();
    for (const [workspaceId, at] of stream.active) {
      if (now - at > ACCOUNT_STREAM_AUTHORITY_WINDOW_MS) stream.active.delete(workspaceId);
      else if (stream.followed.has(workspaceId) && !this.fresh(stream.person.workspaces.get(workspaceId))) held.add(workspaceId);
    }
    void this.recheck(stream, [...held]);
  }

  private async recheck(stream: Stream, ids: string[]): Promise<void> {
    stream.reading = true;
    const person = stream.person;
    try {
      this.census.rechecks++;
      const { answer, proof, woken, done } = await this.read(() => this.deps.authority.read(stream.user, ids));
      try {
        if (stream.ws.readyState !== WebSocket.OPEN) return;
        // A refusal is final whatever overlapped it; an answer a wake overlapped proves nothing.
        if (!answer.session) { stream.ws.close(4001, "access_revoked"); return; }
        // An answer already older than the window proves nothing either, and reading again could repeat forever.
        if (!this.fresh(proof)) { stream.ws.close(1013, "verification_unavailable"); return; }
        if (!woken(person.id)) stream.session = proof;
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
    stream.queue = [];
    for (const workspaceId of [...stream.followed]) this.unfollow(stream, workspaceId);
    this.census.resyncs++;
    this.send(stream, { type: "state", state: "resync" });
  }

  /** Whether the frame was handed to the socket. A reader too slow for the limit is resynced, never buffered further. */
  private send(stream: Stream, frame: AccountStreamServerFrame): boolean {
    const ws = stream.ws;
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (stream.behind) {
      if (ws.bufferedAmount > this.limits.bufferedBytes / 4) return false;
      stream.behind = false;
      // What it missed is lost either way; while the LISTEN session is down, completeness cannot be promised yet.
      if (this.healthy) this.resync(stream);
      else { stream.generation++; stream.queue = []; this.send(stream, { type: "state", state: "paused" }); }
      if (frame.type === "messages" || frame.type === "receipt" || frame.type === "state") return false;
    }
    if (ws.bufferedAmount > this.limits.bufferedBytes) { stream.behind = true; return false; }
    ws.send(JSON.stringify(frame), error => { if (error) ws.terminate(); });
    return true;
  }

  private ping(): void {
    for (const stream of this.streams()) {
      if (!stream.alive) { stream.ws.terminate(); continue; }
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

  private report(): void {
    const { connections, notices, rechecks, resyncs } = this.census;
    const open = this.connections();
    if (connections || notices || rechecks || resyncs)
      this.deps.log?.(`[account-stream] minute connections=${Math.max(connections, open)} notices=${notices} rechecks=${rechecks} resyncs=${resyncs}`);
    this.census.connections = open; this.census.notices = 0; this.census.rechecks = 0; this.census.resyncs = 0;
  }
}

const STATUS: Record<number, string> = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 429: "Too Many Requests", 503: "Service Unavailable" };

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
