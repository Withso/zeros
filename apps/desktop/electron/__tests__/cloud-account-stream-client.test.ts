import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { ACCOUNT_STREAM_PROOF_WAIT_MS, ACCOUNT_STREAM_REQUESTS_PER_MINUTE, ACCOUNT_STREAM_SILENCE_MS, AccountStreamClient, type AccountStreamSocket, type AccountStreamStored } from "../cloud-account-stream/client";
import { accountStreamProvesHistory, accountStreamQueueRevision, type AccountStreamLiveSnapshot, type AccountStreamNotice,
  accountStreamProvesTurns, type AccountStreamState } from "../../shared/cloud-account-stream";

const ORG = "99999999-9999-4999-8999-999999999999";
const ws = (index: number) => `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`;
const W1 = ws(1), W2 = ws(2), W3 = ws(3);

class FakeSocket extends EventEmitter implements AccountStreamSocket {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  sentTimes: number[] = [];
  closed?: number; terminated = false;
  constructor(readonly url: string, readonly token: string, private readonly clock: () => number = () => 0) { super(); }
  send(data: string): void { this.sent.push(JSON.parse(data)); this.sentTimes.push(this.clock()); }
  close(code = 1000): void { this.closed = code; this.readyState = 3; }
  terminate(): void { this.terminated = true; this.readyState = 3; }
  accept(): void { this.readyState = 1; this.emit("open"); }
  frame(value: unknown): void { this.emit("message", Buffer.from(JSON.stringify(value))); }
  end(code: number): void { this.readyState = 3; this.emit("close", code); }
  subscribes(): Array<{ id: string; workspaces: string[] }> { return this.sent.filter(frame => frame.type === "subscribe") as never; }
}

function harness(options: { stored?: (chatId: string, workspaceId: string) => AccountStreamStored | null; token?: (rejected?: string) => Promise<string | null> } = {}) {
  let now = 0, sequence = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const sockets: FakeSocket[] = [], states: AccountStreamState[] = [], notices: AccountStreamNotice[] = [], logs: string[] = [];
  const lives: AccountStreamLiveSnapshot[] = [];
  const tokens: Array<string | undefined> = [];
  let issued = 0;
  const client = new AccountStreamClient({
    dial: (url, token) => { const socket = new FakeSocket(url, token, () => now); sockets.push(socket); return socket; },
    token: options.token ?? (async rejected => { tokens.push(rejected); return `token-${++issued}`; }),
    stored: target => options.stored?.(target.chatId, target.workspaceId) ?? null,
    state: state => states.push(state), notice: notice => notices.push(notice), log: line => logs.push(line),
    live: snapshot => lives.push(snapshot),
    timers: { set: (run, ms) => { const id = ++sequence; timers.set(id, { at: now + ms, run }); return id; }, clear: id => { timers.delete(id as number); } },
    now: () => now, random: () => 0.5,
  });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      await flush();
      const next = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]); now = next[1].at; next[1].run();
    }
    now = end; await flush();
  };
  const socket = () => sockets.at(-1)!;
  const state = (): AccountStreamState => states.at(-1) ?? { open: false, live: false, answered: [], proven: {}, generation: 0 };
  /** Opens a socket and answers every subscribe with the given chats per workspace. */
  const connect = async (chats: Record<string, Array<{ chatId: string; revision: number; queueRevision: number | null; live?: unknown }> | null> = {},
    grants: Record<string, { history: boolean; receipts: boolean }> = {}, features?: string[]) => {
    await flush(); socket().accept();
    socket().frame({ type: "ready", state: "live", limits: {}, ...(features ? { features } : {}) });
    for (const request of socket().subscribes())
      socket().frame({ type: "subscribed", id: request.id, workspaces: request.workspaces.map(workspaceId => ({ workspaceId,
        ...(grants[workspaceId] ?? { history: true, receipts: true }), chats: workspaceId in chats ? chats[workspaceId] : [] })), refused: [], more: false });
  };
  const live = (): AccountStreamLiveSnapshot => lives.at(-1) ?? {};
  return { client, sockets, states, notices, logs, tokens, lives, live, advance, flush, socket, state, connect, timersPending: () => timers.size };
}

describe("account stream client in main", () => {
  describe("topics-v1: event streams as topics on the socket, with their own routes as the fallback", () => {
    const URL = "wss://api.example.test/v2/cloud/account-stream";
    const DEVICE = { deviceId: W1, registrationId: W2, instanceId: W3 };
    type Seen = { subscribed: Array<Record<string, unknown>>; features: Array<readonly string[] | undefined>; messages: Array<[string, unknown, number | undefined]>; interrupted: number; why: string[]; fallback: string[] };
    const register = (h: ReturnType<typeof harness>, name: "security" | "device", request: () => Record<string, unknown>, options?: { routeFirst?: boolean }) => {
      const seen: Seen = { subscribed: [], features: [], messages: [], interrupted: 0, why: [], fallback: [] };
      const handle = h.client.topic(name, { request: request as never, subscribed: (ready, features) => { seen.subscribed.push(ready); seen.features.push(features); },
        message: (event, data, offset) => seen.messages.push([event, data, offset]), interrupted: reason => { seen.interrupted++; seen.why.push(reason); },
        fallback: reason => seen.fallback.push(reason) }, options);
      return { seen, handle };
    };
    const topicFrames = (socket: FakeSocket) => socket.sent.filter(frame => String(frame.type).startsWith("topic."));
    const answer = (socket: FakeSocket, topic: string, id: string) => socket.frame({ type: "topic.subscribed", id, topic, ready: { cursor: 1 } });

    it("subscribes every topic in one frame after a ready that offers topics-v1, and delivers what follows", async () => {
      const h = harness();
      h.client.start(URL);
      let cursor = 4;
      const security = register(h, "security", () => ({ topic: "security", afterOffset: cursor }));
      const device = register(h, "device", () => ({ topic: "device", device: DEVICE }));
      await h.connect({}, {}, ["topics-v1"]);
      expect(topicFrames(h.socket())).toEqual([{ type: "topic.subscribe", id: "t1", topics: [{ topic: "security", afterOffset: 4 }, { topic: "device", device: DEVICE }] }]);
      answer(h.socket(), "security", "t1");
      h.socket().frame({ type: "topic.subscribed", id: "t1", topic: "device", ready: { cursor: 1 }, features: ["device-socket-liveness-v1"] });
      expect(device.seen.features).toEqual([["device-socket-liveness-v1"]]);
      expect(security.seen.features).toEqual([[]]);
      h.socket().frame({ type: "topic.message", topic: "security", event: "security", data: { kind: "x" }, offset: 5 });
      h.socket().frame({ type: "topic.message", topic: "device", event: "heartbeat", data: {} });
      expect([security.seen.subscribed, security.seen.messages, device.seen.messages]).toEqual([[{ cursor: 1 }],
        [["security", { kind: "x" }, 5]], [["heartbeat", {}, undefined]]]);
      // A dropped socket interrupts both; the next ready subscribes again with the cursor as it is then.
      cursor = 5;
      h.socket().end(1006);
      await h.advance(1_500);
      await h.connect({}, {}, ["topics-v1"]);
      expect(topicFrames(h.socket())).toEqual([{ type: "topic.subscribe", id: "t2", topics: [{ topic: "security", afterOffset: 5 }, { topic: "device", device: DEVICE }] }]);
      expect([security.seen.why, device.seen.why, security.seen.fallback]).toEqual([["socket"], ["socket"], []]);
    });

    it("treats a 4001 close as each topic's revocation, whether or not its topic.ended reached the socket first", async () => {
      const h = harness();
      h.client.start(URL);
      const security = register(h, "security", () => ({ topic: "security", afterOffset: 4 }));
      const device = register(h, "device", () => ({ topic: "device", device: DEVICE }));
      await h.connect({}, {}, ["topics-v1"]);
      answer(h.socket(), "security", "t1");
      // The session's sign-in hint closed the socket before the security topic replayed its revocation.
      h.socket().end(4001);
      expect([security.seen.why, security.seen.fallback]).toEqual([["socket"], ["revoked"]]);
      // Still being subscribed: it falls back the same way.
      expect([device.seen.why, device.seen.fallback]).toEqual([["socket"], ["revoked"]]);
      await h.advance(1_500);
      await h.connect({}, {}, ["topics-v1"]);
      expect(topicFrames(h.socket())).toEqual([]);
      // The server's own order, its topic.ended first, falls back once.
      const g = harness();
      g.client.start(URL);
      const first = register(g, "security", () => ({ topic: "security" }));
      await g.connect({}, {}, ["topics-v1"]);
      answer(g.socket(), "security", "t1");
      g.socket().frame({ type: "topic.ended", topic: "security", code: "revoked" });
      g.socket().end(4001);
      expect(first.seen.fallback).toEqual(["revoked"]);
    });

    it("falls back at once on a server without topics-v1, or one that does not serve the topic", async () => {
      const h = harness();
      h.client.start(URL);
      const security = register(h, "security", () => ({ topic: "security" }));
      const device = register(h, "device", () => ({ topic: "device", device: DEVICE }));
      await h.connect({}, {}, ["reauth-v1"]);
      expect([security.seen.fallback, device.seen.fallback, topicFrames(h.socket())]).toEqual([["not_offered"], ["not_offered"], []]);
      const later = register(h, "security", () => ({ topic: "security" }));
      expect(later.seen.fallback).toEqual(["not_offered"]);
      const g = harness();
      g.client.start(URL);
      const served = register(g, "security", () => ({ topic: "security" }));
      await g.connect({}, {}, ["topics-v1"]);
      g.socket().frame({ type: "topic.ended", id: "t1", topic: "security", code: "unavailable" });
      expect(served.seen.fallback).toEqual(["not_served"]);
      expect(g.logs).toContain("[account-stream-client] topic=security fallback=not_served");
    });

    it("falls back when no stream is offered, the socket is not ready, or the subscribe not answered, within 10 s", async () => {
      const h = harness();
      expect(register(h, "device", () => ({ topic: "device", device: DEVICE })).seen.fallback).toEqual(["stopped"]);
      h.client.start(URL);
      const security = register(h, "security", () => ({ topic: "security" }));
      await h.advance(9_999);
      expect(security.seen.fallback).toEqual([]);
      await h.advance(1);
      expect(security.seen.fallback).toEqual(["socket"]);
      const g = harness();
      g.client.start(URL);
      const device = register(g, "device", () => ({ topic: "device", device: DEVICE }));
      await g.connect({}, {}, ["topics-v1"]);
      await g.advance(10_000);
      expect(device.seen.fallback).toEqual(["subscribe"]);
      expect(topicFrames(g.socket()).at(-1)).toMatchObject({ type: "topic.unsubscribe", topic: "device" });
      g.socket().frame({ type: "topic.subscribed", id: "t1", topic: "device", ready: {} });
      expect(device.seen.subscribed).toEqual([]);
    });

    it("with routeFirst, falls back at once until its first ready: no ready socket, a drop mid-subscribe, an end", async () => {
      const h = harness();
      h.client.start(URL);
      const waitless = register(h, "device", () => ({ topic: "device", device: DEVICE }), { routeFirst: true });
      expect(waitless.seen.fallback).toEqual(["socket"]);
      expect(h.logs).toContain("[account-stream-client] topic=device fallback=socket");
      await h.connect({}, {}, ["topics-v1"]);
      const dropping = register(h, "device", () => ({ topic: "device", device: DEVICE }), { routeFirst: true });
      expect(topicFrames(h.socket()).at(-1)).toEqual({ type: "topic.subscribe", id: "t1", topics: [{ topic: "device", device: DEVICE }] });
      h.socket().end(1006);
      expect(dropping.seen.fallback).toEqual(["socket"]);
      const g = harness();
      g.client.start(URL);
      await g.connect({}, {}, ["topics-v1"]);
      const ending = register(g, "device", () => ({ topic: "device", device: DEVICE }), { routeFirst: true });
      g.socket().frame({ type: "topic.ended", id: "t1", topic: "device", code: "signals_unhealthy" });
      expect(ending.seen.fallback).toEqual(["unready"]);
      // After its first ready it resubscribes as any topic does.
      const ready = register(g, "device", () => ({ topic: "device", device: DEVICE }), { routeFirst: true });
      const subscribeId = String(topicFrames(g.socket()).at(-1)!.id);
      answer(g.socket(), "device", subscribeId);
      expect(ready.seen.subscribed).toHaveLength(1);
      g.socket().frame({ type: "topic.ended", topic: "device", code: "signals_unhealthy" });
      expect(ready.seen.fallback).toEqual([]);
      await g.advance(2_500);
      expect(topicFrames(g.socket()).at(-1)).toMatchObject({ type: "topic.subscribe" });
      expect(topicFrames(g.socket()).at(-1)!.id).not.toBe(subscribeId);
    });

    it("subscribes again after a topic ends, with backoff, and falls back on the third end in 10 minutes", async () => {
      const h = harness();
      h.client.start(URL);
      const security = register(h, "security", () => ({ topic: "security" }));
      await h.connect({}, {}, ["topics-v1"]);
      answer(h.socket(), "security", "t1");
      h.socket().frame({ type: "topic.ended", topic: "security", code: "unavailable" });
      expect(security.seen.why).toEqual(["ended"]);
      h.socket().frame({ type: "topic.message", topic: "security", event: "security", data: {} });
      expect(security.seen.messages).toEqual([]);
      await h.advance(2_000);
      expect(topicFrames(h.socket()).at(-1)).toEqual({ type: "topic.subscribe", id: "t2", topics: [{ topic: "security" }] });
      answer(h.socket(), "security", "t2");
      h.socket().frame({ type: "topic.ended", topic: "security", code: "signals_unhealthy" });
      await h.advance(2_000);
      expect(topicFrames(h.socket()).at(-1)).toMatchObject({ id: "t3" });
      answer(h.socket(), "security", "t3");
      h.socket().frame({ type: "topic.ended", topic: "security", code: "unavailable" });
      expect(security.seen.fallback).toEqual(["ended_repeatedly"]);
      expect(security.seen.subscribed).toHaveLength(3);
    });

    it("ignores stale answers, hands a revoked topic to its consumer, and falls back when the offer ends", async () => {
      const h = harness();
      h.client.start(URL);
      const security = register(h, "security", () => ({ topic: "security" }));
      const device = register(h, "device", () => ({ topic: "device", device: DEVICE }));
      await h.connect({}, {}, ["topics-v1"]);
      h.socket().frame({ type: "topic.ended", id: "t0", topic: "security", code: "unavailable" });
      answer(h.socket(), "security", "t0");
      expect([security.seen.fallback, security.seen.subscribed, security.seen.interrupted]).toEqual([[], [], 0]);
      answer(h.socket(), "security", "t1"); answer(h.socket(), "device", "t1");
      h.socket().frame({ type: "topic.ended", topic: "device", code: "revoked" });
      expect([device.seen.interrupted, device.seen.fallback]).toEqual([1, ["revoked"]]);
      const unsubscribes = topicFrames(h.socket()).filter(frame => frame.type === "topic.unsubscribe");
      expect(unsubscribes).toEqual([]);
      h.client.stop();
      expect([security.seen.interrupted, security.seen.fallback]).toEqual([1, ["stopped"]]);
    });

    it("revokes every topic when the server refuses the socket's session (4001), and only then", async () => {
      const h = harness();
      h.client.start(URL);
      const security = register(h, "security", () => ({ topic: "security" }));
      const device = register(h, "device", () => ({ topic: "device", device: DEVICE }));
      await h.connect({}, {}, ["topics-v1"]);
      answer(h.socket(), "security", "t1");
      h.socket().end(4001);
      expect([security.seen.why, security.seen.fallback]).toEqual([["socket"], ["revoked"]]);
      expect([device.seen.why, device.seen.fallback]).toEqual([["socket"], ["revoked"]]);
      const g = harness();
      g.client.start(URL);
      const kept = register(g, "security", () => ({ topic: "security" }));
      await g.connect({}, {}, ["topics-v1"]);
      answer(g.socket(), "security", "t1");
      g.socket().end(4002);
      expect([kept.seen.why, kept.seen.fallback]).toEqual([["socket"], []]);
    });

    it("unsubscribes on close, and a second registration replaces the first", async () => {
      const h = harness();
      h.client.start(URL);
      const first = register(h, "security", () => ({ topic: "security" }));
      await h.connect({}, {}, ["topics-v1"]);
      answer(h.socket(), "security", "t1");
      const second = register(h, "security", () => ({ topic: "security", afterOffset: 9 }));
      expect(first.seen.fallback).toEqual(["stopped"]);
      expect(topicFrames(h.socket()).at(-1)).toEqual({ type: "topic.subscribe", id: "t2", topics: [{ topic: "security", afterOffset: 9 }] });
      answer(h.socket(), "security", "t2");
      second.handle.close();
      expect(topicFrames(h.socket()).at(-1)).toEqual({ type: "topic.unsubscribe", id: "t3", topic: "security" });
      h.socket().frame({ type: "topic.message", topic: "security", event: "security", data: {} });
      expect([second.seen.messages, second.seen.fallback]).toEqual([[], []]);
    });
  });

  describe("renew-v1: keeps the socket across a token refresh", () => {
    const URL = "wss://api.example.test/v2/cloud/account-stream";
    const renews = (socket: FakeSocket) => socket.sent.filter(frame => frame.type === "renew");

    it("answers `expiring` with a fresh token on the same socket, and keeps its subscriptions", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      await h.connect({}, {}, ["renew-v1"]);
      const socket = h.socket();
      socket.frame({ type: "expiring", closesAt: 60_000 });
      await h.flush();
      expect(h.tokens).toEqual([undefined, "token-1"]);
      expect(renews(socket)).toEqual([{ type: "renew", id: expect.any(String), token: "token-2" }]);
      socket.frame({ type: "renewed", id: renews(socket)[0]!.id, closesAt: 300_000 });
      socket.frame({ type: "expiring", closesAt: 240_000 });
      await h.flush();
      // The accepted token is the one in use now: the next renewal names it.
      expect(h.tokens).toEqual([undefined, "token-1", "token-2"]);
      expect(renews(socket).map(frame => frame.token)).toEqual(["token-2", "token-3"]);
      expect(h.sockets).toHaveLength(1);
      expect(socket.subscribes()).toHaveLength(1);
      expect(h.state()).toMatchObject({ open: true, answered: [W1] });
      await h.advance(60_000);
      expect(h.logs.join("\n")).not.toMatch(/token-\d/);
      expect(h.logs.at(-1)).toContain("renewed=1");
    });

    it("never sends `renew` to a server that did not offer it, and reconnects at the close as before", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      await h.connect({}, {}, ["live-v1"]);
      h.socket().frame({ type: "expiring", closesAt: 60_000 });
      await h.flush();
      expect(renews(h.socket())).toEqual([]);
      expect(h.tokens).toEqual([undefined]);
      h.socket().end(4002);
      await h.flush();
      expect(h.tokens).toEqual([undefined, "token-1"]);
      expect(h.sockets).toHaveLength(2);
    });

    it("sends nothing without a fresher token, and after a refused renewal reconnects with the stored one", async () => {
      let next: string | null = "token-1";
      const asked: Array<string | undefined> = [];
      const h = harness({ token: async rejected => { asked.push(rejected); return next; } });
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      await h.connect({}, {}, ["renew-v1"]);
      h.socket().frame({ type: "expiring", closesAt: 60_000 });
      await h.flush();
      expect(renews(h.socket())).toEqual([]);
      next = "token-other-account";
      h.socket().frame({ type: "expiring", closesAt: 60_000 });
      await h.flush();
      expect(renews(h.socket()).map(frame => frame.token)).toEqual(["token-other-account"]);
      // Refused (another account or session): the server closes 4002; the reconnect names the token the socket used,
      // so the session layer hands over what it stores without refreshing it again.
      h.socket().end(4002);
      await h.flush();
      expect(asked.at(-1)).toBe("token-1");
      expect(h.socket().token).toBe("token-other-account");
    });
  });

  describe("reauth-v1: Conductor's reauthenticate on the open socket", () => {
    const URL = "wss://api.example.test/v2/cloud/account-stream";
    const sent = (socket: FakeSocket, type: string) => socket.sent.filter(frame => frame.type === type);

    it("prefers `reauthenticate` where it is offered, and keeps the socket on its answer", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      await h.connect({}, {}, ["renew-v1", "reauth-v1"]);
      const socket = h.socket();
      socket.frame({ type: "expiring", closesAt: 60_000 });
      await h.flush();
      expect(sent(socket, "renew")).toEqual([]);
      expect(sent(socket, "reauthenticate")).toEqual([{ type: "reauthenticate", id: expect.any(String), token: "token-2" }]);
      socket.frame({ type: "reauthenticated", id: sent(socket, "reauthenticate")[0]!.id, closesAt: 300_000 });
      socket.frame({ type: "expiring", closesAt: 240_000 });
      await h.flush();
      expect(sent(socket, "reauthenticate").map(frame => frame.token)).toEqual(["token-2", "token-3"]);
      expect([h.sockets.length, socket.subscribes().length]).toEqual([1, 1]);
    });

    it("sends only `renew` to a server that offers renew-v1 alone", async () => {
      const h = harness();
      h.client.start(URL);
      await h.connect({}, {}, ["renew-v1"]);
      h.socket().frame({ type: "expiring", closesAt: 60_000 });
      await h.flush();
      expect([sent(h.socket(), "renew").length, sent(h.socket(), "reauthenticate").length]).toEqual([1, 0]);
    });

    it("after a refused reauthentication (4004) signs in again at once through the full reconnect", async () => {
      const asked: Array<string | undefined> = [];
      let next = 1;
      const h = harness({ token: async rejected => { asked.push(rejected); return `token-${next++}`; } });
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      await h.connect({}, {}, ["reauth-v1"]);
      h.socket().frame({ type: "expiring", closesAt: 60_000 });
      await h.flush();
      // Offered alone, reauth-v1 is still answered.
      expect(sent(h.socket(), "reauthenticate").map(frame => frame.token)).toEqual(["token-2"]);
      h.socket().end(4004);
      await h.flush();
      // Not the backoff: the refusal names the token the socket used, and the reconnect dials at once.
      expect(asked.at(-1)).toBe("token-1");
      expect(h.sockets).toHaveLength(2);
    });
  });

  it("dials with the session's token and subscribes the follow set in batches of 256, again after every reconnect", async () => {
    const h = harness();
    h.client.follow(Array.from({ length: 300 }, (_, index) => ({ organizationId: ORG, workspaceId: ws(index) })));
    h.client.start("wss://api.example.test/v2/cloud/account-stream");
    await h.connect();
    expect(h.socket().token).toBe("token-1");
    expect(h.socket().subscribes().map(request => request.workspaces.length)).toEqual([256, 44]);
    h.socket().end(1006);
    await h.advance(1_000);
    await h.connect();
    expect(h.sockets).toHaveLength(2);
    expect(h.socket().subscribes().flatMap(request => request.workspaces)).toHaveLength(300);
  });

  describe("proves a workspace by the grants of its last complete answer, only while open and live", () => {
    // The queue revision a chat's receipt polls may rely on, or undefined where they may not.
    const queue = (h: ReturnType<typeof harness>, workspaceId: string, chatId: string) => accountStreamQueueRevision(h.state(), workspaceId, chatId);
    const history = (h: ReturnType<typeof harness>, workspaceId: string) => accountStreamProvesHistory(h.state(), workspaceId);
    const all = { history: true, receipts: true };
    const subscribed = (h: ReturnType<typeof harness>, id: string, workspaces: unknown[], more = false, refused: string[] = []) =>
      h.socket().frame({ type: "subscribed", id, workspaces, refused, more });
    const setup = async () => {
      const h = harness();
      h.client.follow([W1, W2, W3].map(workspaceId => ({ organizationId: ORG, workspaceId })));
      h.client.start("wss://api.example.test/s");
      await h.connect({ [W1]: [{ chatId: "a", revision: 1, queueRevision: 4 }], [W2]: null, [W3]: [] });
      return h;
    };
    it("a chat created after the baseline, and the first chat of an empty workspace, are proven at once; chats: null proves nothing", async () => {
      const h = await setup();
      expect(queue(h, W1, "a")).toBe(4);
      expect(queue(h, W1, "created-later")).toBe(0);
      expect(queue(h, W3, "first")).toBe(0);
      expect(history(h, W1) && history(h, W3)).toBe(true);
      expect(queue(h, W2, "a")).toBeUndefined();
      expect(history(h, W2)).toBe(false);
    });
    it("receipts: false keeps the receipt polls; history: false keeps the stored-progress clock", async () => {
      const h = harness();
      h.client.follow([W1, W2].map(workspaceId => ({ organizationId: ORG, workspaceId })));
      h.client.start("wss://api.example.test/s");
      await h.connect({ [W1]: [{ chatId: "a", revision: 1, queueRevision: null }] }, { [W1]: { history: true, receipts: false }, [W2]: { history: false, receipts: true } });
      expect(queue(h, W1, "a")).toBeUndefined();
      expect(history(h, W1)).toBe(true);
      expect(queue(h, W2, "a")).toBe(0);
      expect(history(h, W2)).toBe(false);
    });
    it("paused proves nothing at once; live returns it", async () => {
      const h = await setup();
      h.socket().frame({ type: "state", state: "paused" });
      expect([queue(h, W1, "a"), history(h, W1)]).toEqual([undefined, false]);
      h.socket().frame({ type: "state", state: "live" });
      expect([queue(h, W1, "a"), history(h, W1)]).toEqual([4, true]);
    });
    it("resync proves nothing until the new baseline answers, and the new answer's grants replace the old", async () => {
      const h = await setup();
      const before = h.socket().subscribes().length;
      h.socket().frame({ type: "state", state: "resync" });
      expect([queue(h, W1, "a"), history(h, W1)]).toEqual([undefined, false]);
      const again = h.socket().subscribes().slice(before);
      expect(again.flatMap(request => request.workspaces).sort()).toEqual([W1, W2, W3].sort());
      for (const request of again) subscribed(h, request.id, request.workspaces.map(workspaceId => ({ workspaceId,
        ...(workspaceId === W1 ? { history: true, receipts: false } : all), chats: [] })));
      expect([queue(h, W1, "a"), history(h, W1), queue(h, W3, "a")]).toEqual([undefined, true, 0]);
    });
    it("removed and refused prove nothing and are not asked again until the follow set changes", async () => {
      const h = harness();
      h.client.follow([W1, W2].map(workspaceId => ({ organizationId: ORG, workspaceId })));
      h.client.start("wss://api.example.test/s");
      await h.flush(); h.socket().accept();
      h.socket().frame({ type: "ready", state: "live", limits: {} });
      const [request] = h.socket().subscribes();
      subscribed(h, request!.id, [{ workspaceId: W1, ...all, chats: [{ chatId: "a", revision: 1, queueRevision: 1 }] }], false, [W2]);
      expect(queue(h, W1, "a")).toBe(1);
      expect(queue(h, W2, "a")).toBeUndefined();
      h.socket().frame({ type: "removed", workspaceId: W1 });
      expect([queue(h, W1, "a"), history(h, W1)]).toEqual([undefined, false]);
      h.client.follow([W1, W2].map(workspaceId => ({ organizationId: ORG, workspaceId })));
      await h.advance(5_000);
      expect(h.socket().subscribes()).toHaveLength(1);
      h.client.follow([W1, W2, W3].map(workspaceId => ({ organizationId: ORG, workspaceId })));
      await h.advance(5_000);
      expect(h.socket().subscribes().at(-1)!.workspaces.sort()).toEqual([W1, W2, W3].sort());
    });
    it("a closed socket proves nothing at once", async () => {
      const h = await setup();
      h.socket().end(1006);
      expect(h.state()).toMatchObject({ open: false, live: false, answered: [], proven: {} });
    });
    it("the proof waits for the final page of a paged answer", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start("wss://api.example.test/s");
      await h.flush(); h.socket().accept();
      h.socket().frame({ type: "ready", state: "live", limits: {} });
      const [request] = h.socket().subscribes();
      subscribed(h, request!.id, [{ workspaceId: W1, ...all, chats: [{ chatId: "a", revision: 1, queueRevision: 1 }] }], true);
      expect([queue(h, W1, "a"), queue(h, W1, "new")]).toEqual([undefined, undefined]);
      subscribed(h, request!.id, [{ workspaceId: W1, ...all, chats: [{ chatId: "b", revision: 1, queueRevision: 2 }] }]);
      expect([queue(h, W1, "a"), queue(h, W1, "b"), queue(h, W1, "new")]).toEqual([1, 2, 0]);
    });
  });

  it("refreshes once and reconnects at once on 4001; a second 4001 waits out the backoff and never loops", async () => {
    const h = harness();
    h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
    h.client.start("wss://api.example.test/s");
    await h.connect();
    h.socket().end(4001);
    await h.flush(); await h.flush();
    expect(h.tokens).toEqual([undefined, "token-1"]);
    expect(h.sockets).toHaveLength(2);
    await h.connect();
    h.socket().end(4001);
    await h.flush(); await h.flush();
    expect(h.sockets).toHaveLength(2);
    await h.advance(999);
    expect(h.sockets).toHaveLength(2);
    await h.advance(1);
    expect(h.sockets).toHaveLength(3);
    expect(h.tokens.at(-1)).toBe("token-2");
    // A server that refuses every time: dials stay on the backoff schedule (at most 8 in 3 minutes), never a loop.
    for (let round = 0; round < 50; round++) { await h.flush(); if (h.socket().readyState === 0) { h.socket().accept(); h.socket().end(4001); } await h.advance(5_000); }
    expect(h.sockets.length).toBeLessThan(12);
  });

  it("4002 reconnects at once with a fresh token", async () => {
    const h = harness();
    h.client.start("wss://api.example.test/s");
    await h.connect();
    h.socket().end(4002);
    await h.flush(); await h.flush();
    expect(h.sockets).toHaveLength(2);
    expect(h.socket().token).toBe("token-2");
  });

  it("replaces a socket silent for 70 s; the server's pings keep it", async () => {
    const h = harness();
    h.client.start("wss://api.example.test/s");
    await h.connect();
    for (let index = 0; index < 5; index++) { await h.advance(30_000); h.socket().emit("ping"); }
    expect(h.sockets).toHaveLength(1);
    await h.advance(ACCOUNT_STREAM_SILENCE_MS);
    expect(h.sockets[0]!.terminated).toBe(true);
    await h.advance(1_000);
    expect(h.sockets).toHaveLength(2);
  });

  it("reconnects at once on resume instead of waiting out the backoff", async () => {
    const h = harness();
    h.client.start("wss://api.example.test/s");
    await h.connect();
    for (let index = 0; index < 4; index++) { h.socket().end(1006); await h.advance(60_000); await h.flush(); h.socket().accept(); }
    h.socket().end(1006);
    const before = h.sockets.length;
    h.client.resumed();
    await h.flush(); await h.flush();
    expect(h.sockets.length).toBe(before + 1);
  });

  it("closes and backs off on a malformed frame, ignores a frame type added later, and stops on a 400 until the next offer", async () => {
    const h = harness();
    h.client.start("wss://api.example.test/s");
    await h.connect();
    h.socket().frame({ type: "content", anything: true });
    expect(h.socket().closed).toBeUndefined();
    h.socket().frame({ type: "messages", workspaceId: "nope" });
    expect(h.socket().closed).toBe(1000);
    await h.advance(1_000);
    expect(h.sockets).toHaveLength(2);
    h.socket().emit("refused", 400);
    await h.advance(600_000);
    expect(h.sockets).toHaveLength(2);
    h.client.start("wss://api.example.test/s");
    await h.flush(); await h.flush();
    expect(h.sockets).toHaveLength(3);
  });

  it("forwards history only where this Mac's cache is older, one coalesced notice per chat; receipts unfiltered", async () => {
    const stored = new Map<string, AccountStreamStored>([["a", { revision: 5 }], ["b", { revision: 1 }], ["d", { revision: 2 }]]);
    const h = harness({ stored: chatId => stored.get(chatId) ?? null });
    h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
    h.client.start("wss://api.example.test/s");
    await h.connect({ [W1]: [{ chatId: "a", revision: 5, queueRevision: 4 }, { chatId: "b", revision: 1, queueRevision: null },
      { chatId: "c", revision: 9, queueRevision: 9 }, { chatId: "d", revision: 3, queueRevision: 0 }] });
    // The baseline: d is behind; a and b are current; c was never stored here, so it waits until opened.
    expect(h.notices).toEqual([{ kind: "messages", organizationId: ORG, workspaceId: W1, chatId: "d", revision: 3 }]);
    expect(h.state().proven).toEqual({ [W1]: { history: true, receipts: true, queues: { a: 4, c: 9, d: 0 } } });
    h.notices.length = 0;
    h.socket().frame({ type: "messages", workspaceId: W1, chatId: "a", revision: 5 });
    h.socket().frame({ type: "messages", workspaceId: W1, chatId: "b", revision: 2 });
    h.socket().frame({ type: "messages", workspaceId: W1, chatId: "b", revision: 3 });
    const frame = (revision: number) => ({ type: "CLOUD_PROMPT_RECEIPT", chatId: "a", revision, epoch: "1" });
    h.socket().frame({ type: "receipt", workspaceId: W1, frame: frame(3) });
    h.socket().frame({ type: "receipt", workspaceId: W1, frame: frame(5) });
    expect(h.notices).toEqual([{ kind: "receipt", organizationId: ORG, workspaceId: W1, frame: frame(3) }, { kind: "receipt", organizationId: ORG, workspaceId: W1, frame: frame(5) }]);
    await h.advance(250);
    expect(h.notices.slice(2)).toEqual([{ kind: "messages", organizationId: ORG, workspaceId: W1, chatId: "b", revision: 3 }]);
    // A notice for another workspace than the follow set, or for an unanswered one, is ignored.
    h.socket().frame({ type: "messages", workspaceId: W2, chatId: "a", revision: 9 });
    await h.advance(60_000);
    expect(h.notices).toHaveLength(3);
    expect(h.logs.at(-1)).toBe("[account-stream-client] minute connects=1 subscribes=1 baseline_chats=4 notices=5 live=0 reads_caused=2 reads_avoided=2 renewed=0");
  });

  it("keeps every request within the server's per-minute budget: fifteen replacements 3 s apart, and a resync on top", async () => {
    const h = harness();
    h.client.follow([{ organizationId: ORG, workspaceId: ws(0) }]);
    h.client.start("wss://api.example.test/s");
    await h.connect();
    const socket = h.socket();
    for (let index = 1; index <= 15; index++) {
      h.client.follow([{ organizationId: ORG, workspaceId: ws(index) }]);
      await h.advance(3_000);
      socket.emit("ping");
      if (index === 8) socket.frame({ type: "state", state: "resync" });
    }
    for (let index = 0; index < 4; index++) { await h.advance(30_000); socket.emit("ping"); }
    expect(h.sockets).toHaveLength(1);
    const times = socket.sentTimes;
    for (const at of times) expect(times.filter(other => other > at - 60_000 && other <= at).length).toBeLessThanOrEqual(ACCOUNT_STREAM_REQUESTS_PER_MINUTE);
    expect(ACCOUNT_STREAM_REQUESTS_PER_MINUTE).toBeLessThan(30);
    // Held requests still go: the stream ends following exactly the last set.
    const followed = new Set<string>();
    for (const frame of socket.sent) for (const id of frame.workspaces as string[]) { if (frame.type === "subscribe") followed.add(id); else followed.delete(id); }
    expect([...followed]).toEqual([ws(15)]);
  });

  it("forwards no notice for a chat this Mac never stored, and answers for the one on screen whether it is behind", async () => {
    const h = harness({ stored: chatId => chatId === "kept" ? { revision: 2 } : null });
    h.client.follow([W1, W2].map(workspaceId => ({ organizationId: ORG, workspaceId })));
    h.client.start("wss://api.example.test/s");
    await h.connect({ [W1]: [{ chatId: "new", revision: 3, queueRevision: 0 }, { chatId: "kept", revision: 2, queueRevision: 0 },
      { chatId: "empty", revision: 0, queueRevision: 0 }], [W2]: [{ chatId: "new", revision: 3, queueRevision: 0 }] }, { [W2]: { history: false, receipts: true } });
    expect(h.notices).toEqual([]);
    const behind = (workspaceId: string, chatId: string) => h.client.behind({ organizationId: ORG, workspaceId, chatId });
    expect([behind(W1, "new"), behind(W1, "kept"), behind(W1, "empty"), behind(W1, "unnamed"), behind(W2, "new")]).toEqual([true, false, false, false, false]);
    h.socket().frame({ type: "state", state: "paused" });
    expect(behind(W1, "new")).toBe(false);
  });

  it("drops a coalesced notice when its workspace leaves the follow set or the socket ends inside the window", async () => {
    const h = harness({ stored: () => ({ revision: 1 }) });
    h.client.follow([W1, W2].map(workspaceId => ({ organizationId: ORG, workspaceId })));
    h.client.start("wss://api.example.test/s");
    await h.connect();
    h.socket().frame({ type: "messages", workspaceId: W1, chatId: "a", revision: 5 });
    h.socket().frame({ type: "removed", workspaceId: W1 });
    h.socket().frame({ type: "messages", workspaceId: W2, chatId: "a", revision: 5 });
    h.socket().end(1006);
    await h.advance(1_000);
    expect(h.notices).toEqual([]);
  });

  it("sends follow-set changes at most every 3 s, unsubscribing what left", async () => {
    const h = harness();
    h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
    h.client.start("wss://api.example.test/s");
    await h.connect();
    h.client.follow([{ organizationId: ORG, workspaceId: W2 }]);
    h.client.follow([{ organizationId: ORG, workspaceId: W3 }]);
    await h.advance(2_999);
    expect(h.socket().sent).toHaveLength(1);
    await h.advance(1);
    expect(h.socket().sent.slice(1)).toEqual([{ type: "unsubscribe", id: expect.any(String), workspaces: [W1] },
      { type: "subscribe", id: expect.any(String), workspaces: [W3] }]);
  });

  it("stays down when signed out, and stop() proves nothing", async () => {
    const h = harness({ token: async () => null });
    h.client.start("wss://api.example.test/s");
    await h.flush(); await h.flush();
    expect(h.sockets).toHaveLength(0);
    h.client.stop();
    expect(h.state()).toMatchObject({ open: false, live: false, answered: [], proven: {} });
  });

  describe("live-v1: every followed chat's turn state, for the sidebar of a Mac that did not send the turn", () => {
    const working = (revision: number, startedAt = 1_000) => ({ revision, state: "working", turn: { startedAt, agentId: "claude" } });
    const setup = async (features: string[] | undefined = ["live-v1"]) => {
      const h = harness();
      h.client.follow([W1, W2].map(workspaceId => ({ organizationId: ORG, workspaceId })));
      h.client.start("wss://api.example.test/s");
      await h.connect({ [W1]: [{ chatId: "a", revision: 3, queueRevision: 2, live: working(7) }, { chatId: "b", revision: 1, queueRevision: 1 }] },
        {}, features);
      return h;
    };

    it("subscribes only after ready, asking for live states only where the server offers live-v1", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start("wss://api.example.test/s");
      await h.flush(); h.socket().accept();
      // An older server refuses a subscribe with an unknown key, so nothing is sent before ready names the features.
      expect(h.socket().sent).toEqual([]);
      h.socket().frame({ type: "ready", state: "live", limits: {} });
      expect(h.socket().subscribes()).toEqual([{ type: "subscribe", id: expect.any(String), workspaces: [W1] }]);
      const offered = await setup();
      expect(offered.socket().subscribes().every(request => (request as { live?: boolean }).live === true)).toBe(true);
    });

    it("publishes the baseline's working chats, then each frame above the chat's revision; idle and stale frames clear or drop", async () => {
      const h = await setup();
      expect(h.live()).toEqual({ [W1]: { a: { state: "working", revision: 7, startedAt: 1_000 } } });
      h.socket().frame({ type: "live", workspaceId: W2, chatId: "c", revision: 2, state: "queued" });
      expect(h.live()[W2]).toEqual({ c: { state: "queued", revision: 2 } });
      h.socket().frame({ type: "live", workspaceId: W1, chatId: "a", revision: 6, state: "idle" });
      expect(h.live()[W1]?.a?.state).toBe("working");
      h.socket().frame({ type: "live", workspaceId: W1, chatId: "a", revision: 8, state: "waiting" });
      expect(h.live()[W1]?.a).toEqual({ state: "waiting", revision: 8 });
      h.socket().frame({ type: "live", workspaceId: W1, chatId: "a", revision: 9, state: "idle" });
      h.socket().frame({ type: "live", workspaceId: W1, chatId: "a", revision: 8, state: "working" });
      expect(h.live()).toEqual({ [W2]: { c: { state: "queued", revision: 2 } } });
    });

    it("ignores live frames for workspaces it does not follow, and proves nothing once the socket ends or the workspace leaves", async () => {
      const h = await setup();
      h.socket().frame({ type: "live", workspaceId: W3, chatId: "x", revision: 1, state: "working" });
      expect(h.live()[W3]).toBeUndefined();
      h.client.follow([{ organizationId: ORG, workspaceId: W2 }]);
      await h.advance(3_000);
      expect(h.live()[W1]).toBeUndefined();
      h.socket().frame({ type: "live", workspaceId: W2, chatId: "c", revision: 1, state: "working" });
      expect(h.live()[W2]).toEqual({ c: { state: "working", revision: 1 } });
      h.socket().frame({ type: "state", state: "paused" });
      expect(h.live()).toEqual({});
      h.socket().frame({ type: "state", state: "live" });
      expect(h.live()[W2]).toEqual({ c: { state: "working", revision: 1 } });
      h.socket().end(1006);
      expect(h.live()).toEqual({});
    });

    it("proves that a workspace without a turn is idle only where its turns come, and only while the stream runs", async () => {
      const h = await setup(), proves = (workspaceId: string) => accountStreamProvesTurns(h.state(), workspaceId);
      expect(proves(W1)).toBe(true);
      expect(proves(W3)).toBe(false);
      h.socket().frame({ type: "state", state: "paused" });
      expect(proves(W1)).toBe(false);
      h.socket().frame({ type: "state", state: "live" });
      expect(proves(W1)).toBe(true);
      h.socket().end(1006);
      expect(proves(W1)).toBe(false);
      // The server doesn't offer turns, or this person may read the history only.
      expect(accountStreamProvesTurns((await setup([])).state(), W1)).toBe(false);
      const reader = harness();
      reader.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      reader.client.start("wss://api.example.test/s");
      await reader.connect({ [W1]: [{ chatId: "a", revision: 3, queueRevision: null }] }, { [W1]: { history: true, receipts: false } }, ["live-v1"]);
      expect(reader.state().proven[W1]).toMatchObject({ history: true });
      expect(accountStreamProvesTurns(reader.state(), W1)).toBe(false);
    });

    it("without live-v1, publishes no live state", async () => {
      const h = await setup([]);
      h.socket().frame({ type: "live", workspaceId: W1, chatId: "a", revision: 9, state: "working" });
      expect(h.lives.every(snapshot => Object.keys(snapshot).length === 0)).toBe(true);
    });
  });

  describe("proves a chat's history revision for the cache, waiting only while its answer is due", () => {
    const URL = "wss://api.example.test/v2/cloud/account-stream";
    const target = (chatId: string, workspaceId = W1) => ({ organizationId: ORG, workspaceId, chatId });
    it("answers from the complete baseline, raised by a later notice", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      const early = h.client.proven(target("a"));
      await h.connect({ [W1]: [{ chatId: "a", revision: 4, queueRevision: null }] });
      expect(await early).toBe(4);
      h.socket().frame({ type: "messages", workspaceId: W1, chatId: "a", revision: 6 });
      expect(await h.client.proven(target("a"))).toBe(6);
      // A chat the answer did not name, and another organization's copy of the workspace, prove nothing.
      expect(await h.client.proven(target("unnamed"))).toBeUndefined();
      expect(await h.client.proven({ ...target("a"), organizationId: "88888888-8888-4888-8888-888888888888" })).toBeUndefined();
    });
    it("a notice that lands while the answer is being paged is not lost to the older answer", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      await h.flush(); h.socket().accept();
      h.socket().frame({ type: "ready", state: "live", limits: {} });
      const request = h.socket().subscribes()[0]!;
      h.socket().frame({ type: "messages", workspaceId: W1, chatId: "a", revision: 7 });
      h.socket().frame({ type: "subscribed", id: request.id, workspaces: [{ workspaceId: W1, history: true, receipts: true,
        chats: [{ chatId: "a", revision: 5, queueRevision: null }] }], refused: [], more: false });
      expect(await h.client.proven(target("a"))).toBe(7);
    });
    it("proves nothing without history, while paused, for an unfollowed workspace, or once the socket ends", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }, { organizationId: ORG, workspaceId: W2 }]);
      h.client.start(URL);
      const waiting = h.client.proven(target("a"));
      await h.flush(); h.socket().accept();
      h.socket().end(1006);
      expect(await waiting).toBeUndefined();
      // Waiting out the reconnect backoff would hold the read for nothing.
      expect(await h.client.proven(target("a"))).toBeUndefined();
      await h.advance(60_000);
      await h.connect({ [W1]: [{ chatId: "a", revision: 4, queueRevision: null }], [W2]: [{ chatId: "b", revision: 2, queueRevision: null }] },
        { [W2]: { history: false, receipts: true } });
      expect(await h.client.proven(target("a"))).toBe(4);
      expect(await h.client.proven(target("b", W2))).toBeUndefined();
      expect(await h.client.proven(target("c", W3))).toBeUndefined();
      h.socket().frame({ type: "state", state: "paused" });
      expect(await h.client.proven(target("a"))).toBeUndefined();
    });
    it("a dial that never opens settles every waiting refresh within the proof wait", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      let settled: number | undefined | "pending" = "pending";
      void h.client.proven(target("a")).then(value => { settled = value; });
      await h.advance(ACCOUNT_STREAM_PROOF_WAIT_MS - 1);
      expect(settled).toBe("pending");
      await h.advance(1);
      expect(settled).toBeUndefined();
      expect(h.socket().readyState).toBe(0);
    });
    it("an answer that never comes settles every waiting refresh, though pings keep the socket open", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start(URL);
      await h.flush(); h.socket().accept();
      h.socket().frame({ type: "ready", state: "live", limits: {} });
      expect(h.socket().subscribes()).toHaveLength(1);
      let settled: number | undefined | "pending" = "pending";
      void h.client.proven(target("a")).then(value => { settled = value; });
      for (let elapsed = 0; elapsed < ACCOUNT_STREAM_PROOF_WAIT_MS; elapsed += 2_000) { h.socket().emit("ping"); await h.advance(2_000); }
      expect(settled).toBeUndefined();
      expect(h.sockets).toHaveLength(1);
      // The answer still proves later reads.
      const request = h.socket().subscribes()[0]!;
      h.socket().frame({ type: "subscribed", id: request.id, workspaces: [{ workspaceId: W1, history: true, receipts: true,
        chats: [{ chatId: "a", revision: 3, queueRevision: null }] }], refused: [], more: false });
      expect(await h.client.proven(target("a"))).toBe(3);
    });
    it("without an offer, proves nothing and never waits", async () => {
      const h = harness();
      expect(await h.client.proven(target("a"))).toBeUndefined();
    });
    it("a wait before the renderer's first follow set ends when that set leaves the workspace out", async () => {
      const h = harness();
      h.client.start(URL);
      const waiting = h.client.proven(target("a"));
      h.client.follow([{ organizationId: ORG, workspaceId: W2 }]);
      expect(await waiting).toBeUndefined();
    });
  });
});
