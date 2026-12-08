import type { AccountStreamServerFrame, AccountStreamTopicName, AccountStreamTopicRequest } from "@zeros/protocol/cloud-v2-account-stream";

/** topics-v1: how long a topic waits for the socket's `ready`, and then for its `topic.subscribed`, before its own route. */
export const ACCOUNT_STREAM_TOPIC_WAIT_MS = 10_000;
/** A topic that ends `unavailable` or `signals_unhealthy` this often within the window falls back to its own route. */
export const ACCOUNT_STREAM_TOPIC_ENDS_ALLOWED = 3;
export const ACCOUNT_STREAM_TOPIC_ENDS_WINDOW_MS = 10 * 60_000;
const RESUBSCRIBE_FIRST_MS = 2_000;
const RESUBSCRIBE_MAX_MS = 30_000;

/** Why a topic went back to its own route. Each is final for that registration: a later sign-in or app start registers
 * again. `not_offered`: the socket's server has no topics-v1. `not_served`: it answered the subscribe `unavailable`.
 * `stopped`: no account stream is offered now (not yet, signed out, or withdrawn). `unready`: a `routeFirst` topic
 * ended before its first ready. */
export type AccountStreamTopicFallback = "not_offered" | "not_served" | "socket" | "subscribe" | "ended_repeatedly" | "stopped" | "revoked" | "unready";

export interface AccountStreamTopicHandler {
  /** The subscribe entry for this topic now; asked on every (re)subscribe, so the security cursor stays current. */
  request(): AccountStreamTopicRequest;
  /** The topic is open on this socket; `ready` is its route's ready data, `features` what the topic offers beyond it. */
  subscribed(ready: Record<string, unknown>, features?: readonly string[]): void;
  message(event: string, data: unknown, offset?: number): void;
  /** Delivery stopped: the topic ended on an open socket (`ended`), or the socket closed (`socket`). It subscribes again by
   * itself and says `subscribed`. */
  interrupted(reason: "ended" | "socket"): void;
  /** Use the route's own stream from now on. Nothing more is called for this registration. */
  fallback(reason: AccountStreamTopicFallback): void;
}

type Timer = unknown;
type Host = {
  set(run: () => void, ms: number): Timer;
  clear(timer: Timer | null): void;
  now(): number;
  random(): number;
  /** An account stream was offered and not withdrawn: a socket is open or being dialled. */
  started(): boolean;
  /** Sends on the current socket; false when no socket is ready to take it. */
  send(frame: Record<string, unknown>): boolean;
  log(line: string): void;
};
type Entry = { name: AccountStreamTopicName; handler: AccountStreamTopicHandler; phase: "waiting" | "subscribing" | "subscribed";
  request?: string; timer: Timer | null; retry: Timer | null; ends: number[]; attempt: number;
  /** `routeFirst`, until the topic's first ready. */
  routeFirst: boolean };

/**
 * topics-v1 on the client: each registered topic is subscribed on every socket whose `ready` offers topics-v1, in one
 * frame per (re)connect, and falls back to its own route when the socket or the server cannot carry it. A topic and its
 * route never deliver together: the consumer opens the route only after `fallback`, and closes it only after
 * `subscribed`.
 */
export class AccountStreamTopics {
  private readonly entries = new Map<AccountStreamTopicName, Entry>();
  /** This socket's ready: whether it offered topics-v1. Undefined before ready, or with no socket. */
  private offered: boolean | undefined;
  private sequence = 0;

  constructor(private readonly host: Host) {}

  /** One registration per topic; a second for the same topic replaces the first, which falls back as `stopped`.
   * `routeFirst`: until its first ready, the topic waits for nothing and retries nothing. With no ready socket, a
   * socket that drops, or an end, it falls back at once (`socket`, `unready`); only the subscribe's answer is waited for. */
  add(name: AccountStreamTopicName, handler: AccountStreamTopicHandler, options: { routeFirst?: boolean } = {}): { close(): void } {
    const previous = this.entries.get(name);
    if (previous) this.fallback(previous, "stopped");
    const entry: Entry = { name, handler, phase: "waiting", timer: null, retry: null, ends: [], attempt: 0, routeFirst: options.routeFirst === true };
    this.entries.set(name, entry);
    // No account stream offered (yet): its route now, rather than a wait for a socket nobody is dialling.
    if (!this.host.started()) this.fallback(entry, "stopped");
    else if (this.offered === false) this.fallback(entry, "not_offered");
    else if (this.offered) this.subscribe([entry]);
    else this.wait(entry);
    return { close: () => {
      if (this.entries.get(name) !== entry) return;
      if (entry.phase !== "waiting") this.host.send({ type: "topic.unsubscribe", id: this.id(), topic: name });
      this.remove(entry);
    } };
  }

  ready(offered: boolean): void {
    this.offered = offered;
    const entries = [...this.entries.values()];
    if (!offered) { for (const entry of entries) this.fallback(entry, "not_offered"); return; }
    this.subscribe(entries.filter(entry => entry.phase === "waiting" && entry.retry === null));
  }

  frame(frame: Extract<AccountStreamServerFrame, { type: "topic.subscribed" | "topic.message" | "topic.ended" }>): void {
    const entry = this.entries.get(frame.topic);
    if (!entry) return;
    if (frame.type === "topic.subscribed") {
      if (entry.phase !== "subscribing" || frame.id !== entry.request) return;
      this.host.clear(entry.timer); entry.timer = null;
      entry.phase = "subscribed"; entry.attempt = 0; entry.routeFirst = false;
      entry.handler.subscribed(frame.ready, frame.features ?? []);
      return;
    }
    if (frame.type === "topic.message") { if (entry.phase === "subscribed") entry.handler.message(frame.event, frame.data, frame.offset); return; }
    // An answer to an earlier request, or nothing open: stale.
    if (entry.phase === "waiting" || frame.id !== undefined && frame.id !== entry.request) return;
    // The answer to this subscribe: the server does not serve the topic now.
    if (entry.phase === "subscribing" && frame.id === entry.request && frame.code === "unavailable") { this.fallback(entry, "not_served"); return; }
    // This client removes an entry before it unsubscribes, so an `unsubscribed` here is not its own: ignored.
    if (frame.code === "unsubscribed") return;
    // The route's own revocation: its consumer decides what follows, as for its route's `revoked`.
    if (frame.code === "revoked") { entry.phase = "waiting"; entry.handler.interrupted("ended"); this.fallback(entry, "revoked"); return; }
    if (entry.routeFirst) { this.fallback(entry, "unready"); return; }
    const now = this.host.now();
    entry.ends = [...entry.ends.filter(at => now - at < ACCOUNT_STREAM_TOPIC_ENDS_WINDOW_MS), now];
    entry.phase = "waiting"; entry.request = undefined;
    entry.handler.interrupted("ended");
    if (entry.ends.length >= ACCOUNT_STREAM_TOPIC_ENDS_ALLOWED) { this.fallback(entry, "ended_repeatedly"); return; }
    const base = Math.min(RESUBSCRIBE_MAX_MS, RESUBSCRIBE_FIRST_MS * 2 ** entry.attempt++);
    this.host.clear(entry.timer); entry.timer = null;
    entry.retry = this.host.set(() => {
      entry.retry = null;
      if (this.entries.get(entry.name) !== entry) return;
      if (this.offered) this.subscribe([entry]); else this.wait(entry);
    }, Math.round(base * (0.75 + this.host.random() * 0.5)));
  }

  /** The socket closed: what was open on it stopped delivering, and each topic waits for the next socket's ready. */
  dropped(): void {
    this.offered = undefined;
    for (const entry of this.entries.values()) {
      const delivering = entry.phase !== "waiting";
      entry.phase = "waiting"; entry.request = undefined;
      this.host.clear(entry.retry); entry.retry = null;
      if (delivering) entry.handler.interrupted("socket");
      this.wait(entry);
    }
  }

  /** The socket closed because the server refused its session: every topic stops delivering and falls back `revoked`. */
  revoked(): void {
    for (const entry of [...this.entries.values()]) {
      const delivering = entry.phase !== "waiting";
      entry.phase = "waiting";
      if (delivering) entry.handler.interrupted("socket");
      this.fallback(entry, "revoked");
    }
  }

  /** The offer ended (signed out, another session): every topic goes back to its route. */
  stopped(): void {
    this.offered = undefined;
    for (const entry of [...this.entries.values()]) this.fallback(entry, "stopped");
  }

  private subscribe(entries: Entry[]): void {
    if (!entries.length) return;
    const id = this.id();
    if (!this.host.send({ type: "topic.subscribe", id, topics: entries.map(entry => entry.handler.request()) })) {
      for (const entry of entries) this.wait(entry);
      return;
    }
    for (const entry of entries) {
      entry.phase = "subscribing"; entry.request = id;
      this.host.clear(entry.timer);
      entry.timer = this.host.set(() => { entry.timer = null; this.fallback(entry, "subscribe"); }, ACCOUNT_STREAM_TOPIC_WAIT_MS);
    }
  }

  /** Waits for a ready socket; past the wait the topic uses its route. A wait already running keeps its deadline. */
  private wait(entry: Entry): void {
    if (entry.routeFirst) { this.fallback(entry, "socket"); return; }
    if (entry.timer !== null) return;
    entry.timer = this.host.set(() => { entry.timer = null; this.fallback(entry, "socket"); }, ACCOUNT_STREAM_TOPIC_WAIT_MS);
  }

  private fallback(entry: Entry, reason: AccountStreamTopicFallback): void {
    if (this.entries.get(entry.name) !== entry) return;
    if (entry.phase !== "waiting" && reason !== "stopped") this.host.send({ type: "topic.unsubscribe", id: this.id(), topic: entry.name });
    this.remove(entry);
    this.host.log(`[account-stream-client] topic=${entry.name} fallback=${reason}`);
    entry.handler.fallback(reason);
  }

  private remove(entry: Entry): void {
    this.host.clear(entry.timer); this.host.clear(entry.retry);
    entry.timer = entry.retry = null;
    this.entries.delete(entry.name);
  }

  private id(): string { return `t${++this.sequence}`; }
}
