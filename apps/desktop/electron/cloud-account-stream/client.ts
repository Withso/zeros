import { ACCOUNT_STREAM_IDS_PER_REQUEST, ACCOUNT_STREAM_LIVE_FEATURE, ACCOUNT_STREAM_TOPICS_FEATURE, ACCOUNT_STREAM_REAUTH_FEATURE, ACCOUNT_STREAM_REAUTH_REFUSED_CODE,
  ACCOUNT_STREAM_RENEW_FEATURE, ACCOUNT_STREAM_WORKSPACES_PER_CONNECTION,
  parseAccountStreamServerFrame, type AccountStreamChatRevision, type AccountStreamLive, type AccountStreamServerFrame,
} from "@zeros/protocol/cloud-v2-account-stream";
import type { AccountStreamLiveChat, AccountStreamLiveSnapshot, AccountStreamNotice, AccountStreamState,
  AccountStreamWorkspaceProof } from "../../shared/cloud-account-stream";
import { AccountStreamTopics, type AccountStreamTopicHandler } from "./topics";

/** The part of a `ws` WebSocket the client uses. `refused` carries an HTTP status that refused the upgrade. */
export interface AccountStreamSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "open" | "ping", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown) => void): unknown;
  on(event: "close", listener: (code: number) => void): unknown;
  on(event: "refused", listener: (status: number) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}
export type AccountStreamTarget = { organizationId: string; workspaceId: string };
/** The history revision this Mac's cache holds for a chat, or null when it holds none. */
export type AccountStreamStored = { revision: number | null };
type Timer = unknown;
/** One workspace across the pages of an answer; null once any page could not name its chats. */
type Answer = { history: boolean; receipts: boolean; chats: AccountStreamChatRevision[] } | null;
export interface AccountStreamClientDeps {
  dial(url: string, token: string): AccountStreamSocket;
  /** The access token to connect with. With `rejected`, a server refused that token: refresh once unless the stored
   * token already changed. Null: signed out. */
  token(rejected?: string): Promise<string | null>;
  stored(target: AccountStreamTarget & { chatId: string }): AccountStreamStored | null;
  state(state: AccountStreamState): void;
  notice(notice: AccountStreamNotice): void;
  /** live-v1: every followed chat that is not idle, published whenever that set changes. */
  live?(snapshot: AccountStreamLiveSnapshot): void;
  log(line: string): void;
  timers?: { set(run: () => void, ms: number): Timer; clear(timer: Timer): void };
  now?: () => number;
  random?: () => number;
}

const OPEN = 1;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** Live this long before the backoff and the 4001 count reset. */
const STABLE_MS = 60_000;
/** The server pings every 30 s: this much silence means the socket is dead (sleep, network change). */
export const ACCOUNT_STREAM_SILENCE_MS = 70_000;
/** History notices for one chat that land together cause one read, at the highest revision. */
export const ACCOUNT_STREAM_COALESCE_MS = 250;
/** The longest a cache refresh waits for a proof (`proven`). A dial is bounded by its 15 s handshake (install.ts) and the
 * silence watchdog, but an open socket whose server pings it can leave a subscribe unanswered, and a renderer whose
 * catalog never confirms never sends a follow set: past this the refresh reads as before. */
export const ACCOUNT_STREAM_PROOF_WAIT_MS = 10_000;
/** Follow-set changes are sent at most this often: the server closes a stream past 30 requests a minute. */
const FOLLOW_SPACING_MS = 3_000;
/** Below the server's 30 subscribe and unsubscribe requests per stream per minute, with room for a resync. */
export const ACCOUNT_STREAM_REQUESTS_PER_MINUTE = 24;
const RATE_WINDOW_MS = 60_000;
const CENSUS_MS = 60_000;

type Census = { connects: number; subscribes: number; baselineChats: number; notices: number; live: number; caused: number; avoided: number; renewed: number };
const emptyCensus = (): Census => ({ connects: 0, subscribes: 0, baselineChats: 0, notices: 0, live: 0, caused: 0, avoided: 0, renewed: 0 });

/**
 * One account-stream socket per account per app instance, in main. It follows the renderer's workspace set, checks
 * every notice against this Mac's own cache and forwards only what is newer, and publishes exactly what it proves.
 * It never deletes local data and never signs out: a refused token is refreshed through the normal session path.
 */
export class AccountStreamClient {
  private url: string | null = null;
  private socket: AccountStreamSocket | null = null;
  private generation = 0;
  private open = false;
  /** This socket's ready frame arrived. An older server rejects an unknown subscribe key, so nothing is asked before
   * ready says whether it offers live-v1. */
  private ready = false;
  private live = false;
  /** live-v1 was offered on this socket, so subscribes ask for live states. */
  private liveOffered = false;
  /** renew-v1 was offered on this socket: an `expiring` frame is answered with a fresh token instead of a reconnect.
   * An older server refuses a `renew` frame, so none is sent without the offer. */
  private renewOffered = false;
  /** reauth-v1 was offered: `expiring` is answered with `reauthenticate`, which an older server would refuse. */
  private reauthOffered = false;
  /** The token sent in a `renew` on this socket, until its `renewed` answer: only then does it become `token`. */
  private renewing: { id: string; token: string } | "fetching" | null = null;
  /** live-v1: each chat's highest applied live revision and state, idle included, by workspace then chat. */
  private readonly liveChats = new Map<string, Map<string, { revision: number; state: AccountStreamLive["state"]; startedAt?: number }>>();
  private liveSent = "{}";
  private token: string | null = null;
  private attempt = 0;
  /** 4001/4002 closes since the last stable connection: the first refreshes and reconnects at once, later ones
   * refresh and wait out the backoff, so a server that keeps refusing never causes a tight loop. */
  private revoked = 0;
  private rejected: string | undefined;
  private halted = false;
  private reconnectTimer: Timer | null = null;
  private stableTimer: Timer | null = null;
  private silenceTimer: Timer | null = null;
  private followTimer: Timer | null = null;
  private lastSent = -Infinity;
  private lastFrame = -Infinity;
  private readonly census: Census = emptyCensus();
  private censusTimer: Timer;
  /** The renderer's follow set: workspace → organization. */
  private wanted = new Map<string, string>();
  /** Refused or removed: not asked again until the follow set changes. */
  private readonly excluded = new Set<string>();
  /** Asked on this socket (answered or not). */
  private readonly asked = new Set<string>();
  /** Answers being paged, by request id. */
  private readonly pages = new Map<string, { workspaces: string[]; chats: Map<string, Answer> }>();
  private requests = 0;
  /** From the last answer: each workspace's grants and named queue revisions, or null when it could not name its chats. */
  private readonly baseline = new Map<string, AccountStreamWorkspaceProof | null>();
  /** Each followed workspace's history revisions, as its last complete answer named them (history granted only),
   * raised by every later notice. */
  private readonly revisions = new Map<string, Map<string, number>>();
  /** History notices heard on this socket before their workspace's answer completed: the answer may be older. */
  private readonly noticed = new Map<string, Map<string, number>>();
  /** A renderer follow set arrived since this client was made. Before one, a chat's workspace may still join it. */
  private followed = false;
  /** Cache refreshes waiting for a workspace's answer (`proven`). */
  private readonly waiting = new Set<{ target: AccountStreamTarget & { chatId: string }; resolve(revision: number | undefined): void; timer: Timer }>();
  /** See `AccountStreamState.generation`. */
  private proofGeneration = 0;
  /** When each request on this socket was sent, within the last minute. */
  private readonly sentAt: number[] = [];
  private readonly coalesced = new Map<string, { notice: Extract<AccountStreamNotice, { kind: "messages" }>; timer: Timer }>();

  /** topics-v1: the event streams this client carries as topics, and when each falls back to its own route. */
  private readonly topics: AccountStreamTopics;

  constructor(private readonly deps: AccountStreamClientDeps) {
    this.censusTimer = this.set(this.tick, CENSUS_MS, true);
    this.topics = new AccountStreamTopics({
      set: (run, ms) => this.set(run, ms), clear: timer => this.clear(timer), now: () => this.now(),
      random: () => this.deps.random?.() ?? Math.random(), log: line => this.deps.log(line), started: () => this.url !== null,
      send: frame => {
        const socket = this.socket;
        if (!socket || !this.open || !this.ready || socket.readyState !== OPEN) return false;
        // Counted with subscribes: the server closes a stream past 30 requests a minute, whatever they are.
        socket.send(JSON.stringify(frame)); this.sentAt.push(this.now());
        return true;
      },
    });
  }

  /** topics-v1: carries an event stream on this socket while the server offers it; `fallback` says when to use the
   * stream's own route instead. */
  topic(name: Parameters<AccountStreamTopics["add"]>[0], handler: AccountStreamTopicHandler, options?: Parameters<AccountStreamTopics["add"]>[2]): { close(): void } {
    return this.topics.add(name, handler, options);
  }
  private readonly tick = (): void => {
    this.report();
    if (this.deps.timers) this.censusTimer = this.deps.timers.set(this.tick, CENSUS_MS);
  };

  /** A forwarded history notice reached the cache: it either read, or found the revision already stored or in flight. */
  noteRead(caused: boolean): void { if (!caused) { this.census.caused = Math.max(0, this.census.caused - 1); this.census.avoided++; } }

  private set(run: () => void, ms: number, repeat = false): Timer {
    if (this.deps.timers) return this.deps.timers.set(run, ms);
    const timer = repeat ? setInterval(run, ms) : setTimeout(run, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }
  private clear(timer: Timer | null): void {
    if (timer === null) return;
    if (this.deps.timers) this.deps.timers.clear(timer);
    else { clearTimeout(timer as NodeJS.Timeout); clearInterval(timer as NodeJS.Timeout); }
  }
  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** The ready frame of the account events stream offered this URL. Starting again with the same URL is a no-op. */
  start(url: string): void {
    if (this.url === url && !this.halted) return;
    this.halt();
    this.url = url; this.halted = false; this.attempt = 0; this.revoked = 0; this.rejected = undefined;
    void this.connect();
  }

  /** The offer ended (signed out, or the server stopped advertising): close, and prove nothing. */
  stop(): void {
    this.halt();
    this.topics.stopped();
  }

  private halt(): void {
    this.url = null; this.generation++;
    this.clear(this.reconnectTimer); this.reconnectTimer = null;
    this.drop(1000, "stopped");
  }

  close(): void { this.stop(); this.clear(this.censusTimer); }

  /** System resume or a network change: a pending reconnect goes now, and a socket that went quiet is replaced. */
  resumed(): void {
    if (!this.url || this.halted) return;
    if (this.socket && this.open && this.now() - this.lastFrame < ACCOUNT_STREAM_SILENCE_MS / 2) return;
    this.clear(this.reconnectTimer); this.reconnectTimer = null;
    this.drop(4000, "resumed");
    void this.connect();
  }

  /** The renderer's non-archived cloud workspaces. A changed set may ask again for what was refused or removed. */
  follow(workspaces: readonly AccountStreamTarget[]): void {
    const next = new Map<string, string>();
    for (const { organizationId, workspaceId } of workspaces) {
      if (next.size >= ACCOUNT_STREAM_WORKSPACES_PER_CONNECTION) break;
      next.set(workspaceId.toLowerCase(), organizationId.toLowerCase());
    }
    const same = next.size === this.wanted.size && [...next].every(([id, org]) => this.wanted.get(id) === org);
    const first = !this.followed;
    this.followed = true;
    if (same) { if (first) this.settle(); return; }
    for (const [id, org] of this.wanted) if (next.get(id) !== org) this.forget(id);
    this.wanted = next; this.excluded.clear();
    this.scheduleFollow();
    this.settle();
  }

  /** The last complete answer names a history for this chat above revision 0, and this Mac's cache stores none. Main
   * forwards only chats the cache holds older; the renderer asks this for the one chat on screen. */
  behind(target: AccountStreamTarget & { chatId: string }): boolean {
    const workspaceId = target.workspaceId.toLowerCase();
    if (!this.open || !this.live || !this.baseline.get(workspaceId)?.history) return false;
    const revision = this.revisions.get(workspaceId)?.get(target.chatId) ?? 0;
    return revision > 0 && this.deps.stored({ ...target, workspaceId })?.revision == null;
  }

  /**
   * The history revision this stream proves current for a chat: its workspace's last complete answer, raised by every
   * later notice, while the socket is open and live. A relaunched Mac's cache compares it with what it stores, so only
   * chats that changed are read. While the workspace's answer is still due (connecting, or asked), this waits for it;
   * anything that ends that wait (an answer, a refusal, a closed or paused socket, a follow set without the workspace)
   * settles it. Undefined: nothing proven, read as before.
   */
  proven(target: AccountStreamTarget & { chatId: string }): Promise<number | undefined> {
    const now = this.provenNow(target);
    if (now !== "due") return Promise.resolve(now);
    if (this.waiting.size >= 4096) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const entry = { target, resolve, timer: this.set(() => { if (this.waiting.delete(entry)) resolve(undefined); }, ACCOUNT_STREAM_PROOF_WAIT_MS) };
      this.waiting.add(entry);
    });
  }
  private provenNow(target: AccountStreamTarget & { chatId: string }): number | undefined | "due" {
    const workspaceId = target.workspaceId.toLowerCase();
    // Waiting out a reconnect backoff would hold a read for nothing: only a socket being dialled or open is waited for.
    if (!this.url || this.halted || !this.socket && this.reconnectTimer !== null) return undefined;
    const organizationId = this.wanted.get(workspaceId);
    if (!organizationId) return this.followed ? undefined : "due";
    if (organizationId !== target.organizationId.toLowerCase() || this.excluded.has(workspaceId)) return undefined;
    if (!this.baseline.has(workspaceId)) return this.ready && !this.live ? undefined : "due";
    if (!this.open || !this.live || !this.baseline.get(workspaceId)?.history) return undefined;
    return this.revisions.get(workspaceId)?.get(target.chatId);
  }
  private settle(): void {
    for (const entry of [...this.waiting]) {
      const now = this.provenNow(entry.target);
      if (now === "due") continue;
      this.waiting.delete(entry); this.clear(entry.timer); entry.resolve(now);
    }
  }

  snapshot(): AccountStreamState {
    const proven: Record<string, AccountStreamWorkspaceProof> = {};
    for (const [workspaceId, proof] of this.baseline) if (proof) proven[workspaceId] = proof;
    return { open: this.open, live: this.live, answered: [...this.baseline.keys()], proven, generation: this.proofGeneration };
  }
  private publish(): void { this.deps.state(this.snapshot()); }

  private async connect(): Promise<void> {
    const generation = ++this.generation, url = this.url;
    if (!url) return;
    let token: string | null;
    try { token = await this.deps.token(this.rejected); } catch { token = null; }
    if (generation !== this.generation || this.url !== url) return;
    this.rejected = undefined;
    // Signed out: nothing to do until the account events stream starts the client again.
    if (!token) { this.url = null; this.settle(); return; }
    this.token = token;
    let socket: AccountStreamSocket;
    try { socket = this.deps.dial(url, token); } catch { this.retry(); return; }
    this.socket = socket; this.census.connects++;
    const current = () => generation === this.generation && this.socket === socket;
    socket.on("open", () => { if (current()) this.opened(); });
    socket.on("ping", () => { if (current()) this.heard(); });
    socket.on("message", data => { if (current()) this.message(data); });
    socket.on("error", () => {});
    socket.on("refused", status => { if (current()) this.ended(status, true); });
    socket.on("close", code => { if (current()) this.ended(code, false); });
    this.heard();
  }

  private opened(): void {
    this.open = true; this.proofGeneration++; this.heard();
    this.clear(this.stableTimer);
    this.stableTimer = this.set(() => { this.attempt = 0; this.revoked = 0; }, STABLE_MS);
    this.asked.clear(); this.pages.clear(); this.baseline.clear(); this.revisions.clear(); this.noticed.clear(); this.sentAt.length = 0;
    this.ready = false; this.liveOffered = false; this.renewOffered = false; this.reauthOffered = false; this.renewing = null; this.liveChats.clear();
    this.lastSent = -Infinity;
    this.publish(); this.publishLive();
  }

  private heard(): void {
    this.lastFrame = this.now();
    this.clear(this.silenceTimer);
    this.silenceTimer = this.set(() => {
      this.silenceTimer = null;
      if (!this.socket) return;
      this.deps.log("[account-stream-client] silent; reconnecting");
      this.ended(4000, false, true);
    }, ACCOUNT_STREAM_SILENCE_MS);
  }

  /** Closes the socket and forgets everything it proved. Local data is untouched. */
  private drop(code: number, reason: string): void {
    const socket = this.socket;
    this.socket = null;
    this.clear(this.silenceTimer); this.silenceTimer = null;
    this.clear(this.stableTimer); this.stableTimer = null;
    this.clear(this.followTimer); this.followTimer = null;
    if (socket) { try { if (code === 4000) socket.terminate(); else socket.close(code, reason); } catch { /* already closed */ } }
    // A notice waiting out its coalescing window belongs to this socket's session and subscriptions: it goes with them.
    for (const entry of this.coalesced.values()) this.clear(entry.timer);
    this.coalesced.clear();
    const changed = this.open || this.live || this.baseline.size > 0;
    this.open = false; this.live = false; this.ready = false; this.liveOffered = false; this.renewOffered = false; this.reauthOffered = false; this.renewing = null; this.proofGeneration++;
    this.asked.clear(); this.pages.clear(); this.baseline.clear(); this.revisions.clear(); this.noticed.clear(); this.liveChats.clear();
    if (changed) this.publish();
    this.publishLive();
    this.topics.dropped();
    // A reconnect may take a while: a refresh waiting on this socket's answer reads as before instead.
    for (const entry of this.waiting) { this.clear(entry.timer); entry.resolve(undefined); }
    this.waiting.clear();
  }

  private ended(code: number, refused: boolean, silent = false): void {
    // 4001: the server refused this session. A topic's revocation may not have reached the socket first; each topic's
    // consumer acts on it now, as on its own `revoked`, instead of waiting out the next socket.
    if (code === 4001) this.topics.revoked();
    this.drop(silent ? 4000 : 1000, "ended");
    if (!this.url) return;
    if (refused && code === 400) {
      // A malformed upgrade will not succeed by retrying: wait for the next offer.
      this.halted = true;
      this.settle();
      this.deps.log("[account-stream-client] refused status=400; waiting for the next offer");
      return;
    }
    // reauth-v1's refusal is a sign-in to repeat, as a token end is.
    if (code === 4001 || code === 4002 || code === ACCOUNT_STREAM_REAUTH_REFUSED_CODE || refused && code === 401) {
      this.rejected = this.token ?? undefined;
      if (this.revoked++ === 0) { void this.connect(); return; }
    }
    this.retry();
  }

  private retry(): void {
    if (!this.url || this.reconnectTimer !== null) return;
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** this.attempt);
    this.attempt = Math.min(this.attempt + 1, 6);
    const delay = Math.round(base * (0.75 + (this.deps.random?.() ?? Math.random()) * 0.5));
    this.reconnectTimer = this.set(() => { this.reconnectTimer = null; void this.connect(); }, delay);
  }

  private message(data: unknown): void {
    this.heard();
    const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
    const parsed = parseAccountStreamServerFrame(text);
    if (!parsed.ok) {
      if (parsed.reason === "ignored") return;
      this.deps.log("[account-stream-client] malformed frame; reconnecting");
      this.ended(1002, false);
      return;
    }
    this.frame(parsed.frame);
  }

  private frame(frame: AccountStreamServerFrame): void {
    switch (frame.type) {
      case "ready":
        this.live = frame.state === "live"; this.proofGeneration++;
        this.liveOffered = frame.features?.includes(ACCOUNT_STREAM_LIVE_FEATURE) === true;
        this.renewOffered = frame.features?.includes(ACCOUNT_STREAM_RENEW_FEATURE) === true;
        this.reauthOffered = frame.features?.includes(ACCOUNT_STREAM_REAUTH_FEATURE) === true;
        if (!this.ready) { this.ready = true; this.sendFollow(); this.topics.ready(frame.features?.includes(ACCOUNT_STREAM_TOPICS_FEATURE) === true); }
        this.publish(); this.publishLive(); this.settle(); return;
      case "state":
        this.proofGeneration++;
        if (frame.state === "paused") { this.live = false; this.publish(); this.publishLive(); this.settle(); return; }
        this.live = true;
        if (frame.state === "resync") {
          // Complete again from here: read the whole baseline again; until it answers, nothing is proven.
          this.baseline.clear(); this.revisions.clear(); this.noticed.clear(); this.asked.clear(); this.pages.clear(); this.liveChats.clear();
          this.lastSent = -Infinity; this.sendFollow();
        }
        this.publish(); this.publishLive(); return;
      case "subscribed": this.answered(frame); return;
      case "unsubscribed": return;
      case "removed": this.exclude(frame.workspaceId); this.publish(); return;
      case "messages": this.messages(frame); return;
      case "receipt": this.receipt(frame); return;
      case "live": this.liveFrame(frame); return;
      case "expiring": void this.renew(); return;
      case "topic.subscribed": case "topic.message": case "topic.ended": this.topics.frame(frame); return;
      case "renewed": case "reauthenticated":
        if (typeof this.renewing === "object" && this.renewing?.id === frame.id) {
          this.token = this.renewing.token; this.renewing = null; this.census.renewed++;
        }
        return;
    }
  }

  /**
   * renew-v1: the server will close this socket with 4002 at its token's end. A fresh token for the same session keeps
   * it, with its subscriptions and baseline, instead of a reconnect and a full baseline read. Without a fresher token,
   * nothing is sent and the close takes the reconnect path as before. The token is never logged. Where reauth-v1 is
   * offered the same token goes as `reauthenticate` (Conductor's frame), whose refusal closes 4004.
   */
  private async renew(): Promise<void> {
    const socket = this.socket, generation = this.generation, current = this.token;
    if (!this.renewOffered && !this.reauthOffered || this.renewing || !socket || !this.open || !current) return;
    this.renewing = "fetching";
    let token: string | null;
    // Naming the token in use refreshes it, unless the stored session already holds a newer one.
    try { token = await this.deps.token(current); } catch { token = null; }
    if (generation !== this.generation || this.socket !== socket || this.renewing !== "fetching") return;
    if (!token || token === current || socket.readyState !== OPEN) { this.renewing = null; return; }
    const id = `r${++this.requests}`;
    this.renewing = { id, token };
    this.sentAt.push(this.now());
    socket.send(JSON.stringify({ type: this.reauthOffered ? "reauthenticate" : "renew", id, token }));
  }

  private answered(frame: Extract<AccountStreamServerFrame, { type: "subscribed" }>): void {
    const page = this.pages.get(frame.id);
    if (!page) return;
    for (const { workspaceId, history, receipts, chats } of frame.workspaces) {
      const id = workspaceId.toLowerCase(), held = page.chats.get(id);
      page.chats.set(id, chats === null || held === null ? null : { history, receipts, chats: [...(held?.chats ?? []), ...chats] });
    }
    if (frame.more) return;
    this.pages.delete(frame.id);
    this.proofGeneration++;
    for (const workspaceId of frame.refused) this.exclude(workspaceId.toLowerCase());
    for (const [workspaceId, answer] of page.chats) {
      const organizationId = this.wanted.get(workspaceId);
      if (!organizationId || this.excluded.has(workspaceId)) continue;
      if (!answer) { this.baseline.set(workspaceId, null); continue; }
      const { history, receipts, chats } = answer, queues: Record<string, number> = {};
      this.census.baselineChats += chats.length;
      for (const chat of chats) {
        if (receipts && chat.queueRevision !== null) queues[chat.chatId] = chat.queueRevision;
        if (history) this.compare({ organizationId, workspaceId, chatId: chat.chatId }, chat);
      }
      this.baseline.set(workspaceId, { history, receipts, queues, ...(this.liveOffered && receipts ? { turns: true } : {}) });
      if (history) {
        const named = new Map(chats.map(chat => [chat.chatId, chat.revision]));
        for (const [chatId, revision] of this.noticed.get(workspaceId) ?? []) if (revision > (named.get(chatId) ?? 0)) named.set(chatId, revision);
        this.revisions.set(workspaceId, named);
      } else this.revisions.delete(workspaceId);
      this.noticed.delete(workspaceId);
      if (this.liveOffered) {
        // The answer is complete for this workspace: a chat it does not name is idle. A live frame that arrived while
        // it was paged can be newer than the answer, so the higher revision wins.
        const held = this.liveChats.get(workspaceId), next = new Map<string, { revision: number; state: AccountStreamLive["state"]; startedAt?: number }>();
        for (const chat of chats) if (chat.live) next.set(chat.chatId, liveEntry(chat.live));
        for (const [chatId, entry] of held ?? []) if (entry.revision > (next.get(chatId)?.revision ?? 0)) next.set(chatId, entry);
        this.liveChats.set(workspaceId, next);
      }
    }
    this.publish(); this.publishLive(); this.settle();
  }

  private liveFrame(frame: Extract<AccountStreamServerFrame, { type: "live" }>): void {
    const workspaceId = frame.workspaceId.toLowerCase();
    if (!this.liveOffered || !this.wanted.has(workspaceId) || !this.asked.has(workspaceId) || this.excluded.has(workspaceId)) return;
    this.census.live++;
    let chats = this.liveChats.get(workspaceId);
    if (!chats) this.liveChats.set(workspaceId, chats = new Map());
    if ((chats.get(frame.chatId)?.revision ?? 0) >= frame.revision) return;
    chats.set(frame.chatId, liveEntry(frame));
    this.publishLive();
  }

  /** Non-idle chats of answered workspaces only: before its answer a workspace's live set is not complete. A paused
   * stream may miss changes, so it shows none. */
  liveSnapshot(): AccountStreamLiveSnapshot {
    const snapshot: AccountStreamLiveSnapshot = {};
    if (!this.open || !this.live) return snapshot;
    for (const [workspaceId, chats] of this.liveChats) {
      if (!this.baseline.has(workspaceId)) continue;
      const active: Record<string, AccountStreamLiveChat> = {};
      for (const [chatId, { revision, state, startedAt }] of chats)
        if (state !== "idle") active[chatId] = { state, revision, ...(startedAt !== undefined ? { startedAt } : {}) };
      if (Object.keys(active).length) snapshot[workspaceId] = active;
    }
    return snapshot;
  }
  private publishLive(): void {
    if (!this.deps.live) return;
    const snapshot = this.liveSnapshot(), text = JSON.stringify(snapshot);
    if (text === this.liveSent) return;
    this.liveSent = text; this.deps.live(snapshot);
  }

  /** A baseline names each chat's history revision: forward only what this Mac's cache holds older; a chat it never
   * stored waits until it is opened. Queue revisions are published with the proof for open channels to compare. */
  private compare(target: AccountStreamTarget & { chatId: string }, chat: AccountStreamChatRevision): void {
    const stored = this.deps.stored(target);
    if (stored?.revision != null && stored.revision < chat.revision) this.forward({ kind: "messages", ...target, revision: chat.revision });
  }

  private messages(frame: Extract<AccountStreamServerFrame, { type: "messages" }>): void {
    const workspaceId = frame.workspaceId.toLowerCase(), organizationId = this.wanted.get(workspaceId);
    if (!organizationId || !this.asked.has(workspaceId) || this.excluded.has(workspaceId)) return;
    this.census.notices++;
    const known = this.revisions.get(workspaceId) ?? (this.baseline.has(workspaceId) ? undefined : this.noticed.get(workspaceId) ??
      this.noticed.set(workspaceId, new Map()).get(workspaceId));
    if (known && frame.revision > (known.get(frame.chatId) ?? 0)) known.set(frame.chatId, frame.revision);
    const target = { organizationId, workspaceId, chatId: frame.chatId };
    const stored = this.deps.stored(target);
    if (stored?.revision != null && stored.revision >= frame.revision) { this.census.avoided++; return; }
    const key = `${workspaceId}\0${frame.chatId}`, held = this.coalesced.get(key);
    if (held) { held.notice.revision = Math.max(held.notice.revision, frame.revision); this.census.avoided++; return; }
    const notice = { kind: "messages" as const, ...target, revision: frame.revision };
    this.coalesced.set(key, { notice, timer: this.set(() => {
      this.coalesced.delete(key);
      const latest = this.deps.stored(target);
      if (latest?.revision != null && latest.revision >= notice.revision) { this.census.avoided++; return; }
      this.forward(notice);
    }, ACCOUNT_STREAM_COALESCE_MS) });
  }

  private receipt(frame: Extract<AccountStreamServerFrame, { type: "receipt" }>): void {
    const workspaceId = frame.workspaceId.toLowerCase(), organizationId = this.wanted.get(workspaceId);
    if (!organizationId || !this.asked.has(workspaceId) || this.excluded.has(workspaceId)) return;
    this.census.notices++;
    // Never filtered or merged: the prompt channel tells a stale frame from a gap only by seeing every revision, and
    // drops a stale one without a read.
    this.deps.notice({ kind: "receipt", organizationId, workspaceId, frame: frame.frame });
  }

  private forward(notice: AccountStreamNotice): void { this.census.caused++; this.deps.notice(notice); }

  /** No longer followed on this socket. The workspace's local data stays; its polls resume from the published state. */
  private exclude(workspaceId: string): void {
    this.excluded.add(workspaceId); this.asked.delete(workspaceId); this.forget(workspaceId);
    this.settle();
  }

  private forget(workspaceId: string): void {
    this.baseline.delete(workspaceId); this.revisions.delete(workspaceId); this.noticed.delete(workspaceId);
    if (this.liveChats.delete(workspaceId)) this.publishLive();
    for (const key of [...this.coalesced.keys()]) if (key.startsWith(`${workspaceId}\0`)) { this.clear(this.coalesced.get(key)!.timer); this.coalesced.delete(key); }
  }

  private scheduleFollow(): void {
    if (!this.open || !this.ready || this.followTimer !== null) return;
    const wait = Math.max(0, this.lastSent + FOLLOW_SPACING_MS - this.now());
    this.followTimer = this.set(() => { this.followTimer = null; this.sendFollow(); }, wait);
  }

  /** Requests the budget allows now: the server closes a stream beyond its per-minute request limit. */
  private room(): number {
    const now = this.now();
    while (this.sentAt.length && this.sentAt[0]! <= now - RATE_WINDOW_MS) this.sentAt.shift();
    return ACCOUNT_STREAM_REQUESTS_PER_MINUTE - this.sentAt.length;
  }

  private sendFollow(): void {
    const socket = this.socket;
    if (!socket || !this.open || !this.ready || socket.readyState !== OPEN) return;
    const add = [...this.wanted.keys()].filter(id => !this.asked.has(id) && !this.excluded.has(id));
    const remove = [...this.asked].filter(id => !this.wanted.has(id));
    let room = this.room(), sent = 0;
    for (let index = 0; index < remove.length && room > 0; index += ACCOUNT_STREAM_IDS_PER_REQUEST, room--, sent++) {
      const workspaces = remove.slice(index, index + ACCOUNT_STREAM_IDS_PER_REQUEST);
      for (const id of workspaces) { this.asked.delete(id); this.forget(id); }
      this.sentAt.push(this.now());
      socket.send(JSON.stringify({ type: "unsubscribe", id: `u${++this.requests}`, workspaces }));
    }
    for (let index = 0; index < add.length && room > 0; index += ACCOUNT_STREAM_IDS_PER_REQUEST, room--, sent++) {
      const workspaces = add.slice(index, index + ACCOUNT_STREAM_IDS_PER_REQUEST), id = `s${++this.requests}`;
      for (const workspaceId of workspaces) this.asked.add(workspaceId);
      this.pages.set(id, { workspaces, chats: new Map() });
      this.census.subscribes++;
      this.sentAt.push(this.now());
      socket.send(JSON.stringify({ type: "subscribe", id, workspaces, ...(this.liveOffered ? { live: true } : {}) }));
    }
    if (sent) this.lastSent = this.now();
    if (sent && remove.length) this.publish();
    // What did not fit waits for the oldest request to leave the window.
    const batches = Math.ceil(remove.length / ACCOUNT_STREAM_IDS_PER_REQUEST) + Math.ceil(add.length / ACCOUNT_STREAM_IDS_PER_REQUEST);
    if (sent < batches && this.followTimer === null)
      this.followTimer = this.set(() => { this.followTimer = null; this.sendFollow(); }, Math.max(0, this.sentAt[0]! + RATE_WINDOW_MS - this.now()));
  }

  private report(): void {
    const { connects, subscribes, baselineChats, notices, live, caused, avoided, renewed } = this.census;
    if (connects || subscribes || baselineChats || notices || live || caused || avoided || renewed)
      this.deps.log(`[account-stream-client] minute connects=${connects} subscribes=${subscribes} baseline_chats=${baselineChats} notices=${notices} live=${live} reads_caused=${caused} reads_avoided=${avoided} renewed=${renewed}`);
    Object.assign(this.census, emptyCensus());
  }
}

function liveEntry(live: AccountStreamLive): { revision: number; state: AccountStreamLive["state"]; startedAt?: number } {
  return { revision: live.revision, state: live.state, ...(live.turn?.startedAt !== undefined ? { startedAt: live.turn.startedAt } : {}) };
}
