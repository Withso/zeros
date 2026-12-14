import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { AuthedUser } from "../auth.js";
import { ACCOUNT_STREAM_DELTA_LIMITS, ACCOUNT_STREAM_LIMITS, ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, type AccountStreamChatRevision,
  type AccountStreamDelta, type AccountStreamServerFrame, type AccountStreamTopicRequest } from "./account-stream-contract.js";
import { ACCOUNT_STREAM_CHANNELS, AccountStream, accountStreamChannels, type AccountStreamAuthority, type AccountStreamDeps, type AccountStreamGrant, type AccountStreamRead,
  type AccountStreamTopic, type AccountStreamTopicSink, type AccountStreamTopicStop } from "./account-stream.js";
import { CLOUD_V2_HISTORY_CHANNEL } from "./history-notices.js";
import { CLOUD_V2_PROMPT_RECEIPTS_CHANNEL } from "./prompt-receipts.js";
import { CLOUD_V2_LIVE_CHANNEL } from "./chat-live.js";
import { DeployDrain } from "./deploy-drain.js";

const W1 = "11111111-1111-4111-8111-111111111111", W2 = "22222222-2222-4222-8222-222222222222", W3 = "33333333-3333-4333-8333-333333333333";
const ORG = "99999999-9999-4999-8999-999999999999", PERSON = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const user = (session: string, id = PERSON): AuthedUser => ({ id, identity: { provider: "workos", subject: `sub-${id}` }, email: "a@example.com",
  displayName: null, avatarUrl: null, accountRevision: 1, accountStatus: "active", staffRole: null,
  authentication: { sessionId: session, clientKind: "desktop", authTime: null, tokenExpiresAt: null } });
const history = (workspaceId: string, chatId: string, revision: number) => JSON.stringify({ workspaceId, chatId, revision });
const receipt = (workspaceId: string, chatId: string, revision: number) => JSON.stringify({ workspaceId, chatId, revision, epoch: "1" });

class FakeAuthority implements AccountStreamAuthority {
  /** reauth-v1's batch read, when a test supplies one; without it the stream reads sessions one at a time. */
  sessions?: (users: readonly AuthedUser[]) => Promise<boolean[]>;
  calls: Array<{ session: string | null; ids: string[]; baseline: boolean }> = [];
  /** Whether each baseline asked for live states. */
  lives: boolean[] = [];
  revoked = new Set<string>();
  grants = new Map<string, AccountStreamGrant>([[W1, { organizationId: ORG, history: true, receipts: true }],
    [W2, { organizationId: ORG, history: true, receipts: true }], [W3, { organizationId: ORG, history: true, receipts: true }]]);
  chats = new Map<string, AccountStreamChatRevision[]>();
  /** Each read waits for this, when set, before answering. */
  gate: Promise<void> | null = null;
  /** Runs while a read is in flight, before it answers. */
  during: (() => void) | null = null;
  /** Runs at the end of every read, as it answers. */
  after: (() => void) | null = null;
  /** The provider session's end each read answers (A2). */
  endsAt: number | null = null;
  /** What `diagnose` names (A2 shadow), and what it was asked. */
  diagnosis: string[] = ["membership"];
  diagnosed: Array<string | null> = [];
  async diagnose(_reader: AuthedUser, workspaceId: string | null): Promise<string[]> {
    this.diagnosed.push(workspaceId);
    return this.diagnosis;
  }
  async read(reader: AuthedUser, ids: readonly string[], baseline?: { chats: number; live?: boolean }): Promise<AccountStreamRead> {
    this.calls.push({ session: reader.authentication.sessionId, ids: [...ids].sort(), baseline: !!baseline });
    if (baseline) this.lives.push(baseline.live === true);
    const during = this.during; this.during = null; during?.();
    if (this.gate) await this.gate;
    this.after?.();
    if (this.revoked.has(reader.authentication.sessionId!)) return { session: false, workspaces: new Map() };
    const workspaces = new Map(ids.flatMap(id => this.grants.has(id) ? [[id, this.grants.get(id)!] as const] : []));
    if (!baseline) return { session: true, sessionEndsAt: this.endsAt, workspaces };
    let named = 0;
    return { session: true, sessionEndsAt: this.endsAt, workspaces, chats: new Map([...workspaces.keys()].sort().map(id => {
      const chats = this.chats.get(id) ?? [];
      named += chats.length;
      return [id, named <= baseline.chats ? chats : null];
    })) };
  }
}

/** The one-statement delta read: answers from `from` through the chat's revision here, one row per revision. */
class FakeDelta {
  calls: Array<{ workspaceId: string; chatId: string; from: number; senders: boolean; at: number }> = [];
  revisions = new Map<string, number>();
  gate: Promise<void> | null = null;
  payload = 10;
  applicable = true;
  async read(workspaceId: string, chatId: string, from: number, senders: boolean): Promise<AccountStreamDelta | null> {
    this.calls.push({ workspaceId, chatId, from, senders, at: performance.now() });
    if (this.gate) await this.gate;
    const revision = this.revisions.get(`${workspaceId}/${chatId}`) ?? from + 1;
    if (!this.applicable || revision <= from) return null;
    return { resync: false, fromRevision: from, revision, messageCount: revision,
      rows: Array.from({ length: revision - from }, (_, index) => ({ index: from + index, msgId: `m${from + index + 1}`, kind: "text", payload: "x".repeat(this.payload), createdAt: 1 })),
      ...(senders ? { senders: {} } : {}) };
  }
}

type Client = { ws: WebSocket; frames: AccountStreamServerFrame[]; closed: Promise<{ code: number; reason: string }> };

describe("account stream", () => {
  let server: http.Server, stream: AccountStream, authority: FakeAuthority, clock: number, wall: number, port: number, delta: FakeDelta;
  let authentications = 0;
  const log: string[] = [];
  const open = (session: string, id = PERSON, autoPong = true) => new Promise<Client>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${ACCOUNT_STREAM_PATH}`, ACCOUNT_STREAM_PROTOCOL, { headers: { authorization: `Bearer ${session}:${id}` }, autoPong });
    const frames: AccountStreamServerFrame[] = [];
    const closed = new Promise<{ code: number; reason: string }>(done => ws.on("close", (code, reason) => done({ code, reason: reason.toString() })));
    ws.on("message", data => frames.push(JSON.parse(data.toString())));
    ws.on("unexpected-response", (_request, response) => reject(new Error(`status ${response.statusCode}`)));
    ws.on("error", reject);
    ws.on("open", () => resolve({ ws, frames, closed }));
  });
  const frame = async <T extends AccountStreamServerFrame["type"]>(client: Client, type: T, count = 1) => {
    await vi.waitFor(() => expect(client.frames.filter(value => value.type === type).length).toBeGreaterThanOrEqual(count));
    return client.frames.filter(value => value.type === type).at(count - 1) as Extract<AccountStreamServerFrame, { type: T }>;
  };
  const subscribe = async (client: Client, ids: string[], id = "s1", live = false) => {
    client.ws.send(JSON.stringify({ type: "subscribe", id, workspaces: ids, ...(live ? { live: true } : {}) }));
    await vi.waitFor(() => expect(client.frames.some(value => value.type === "subscribed" && value.id === id && !value.more)).toBe(true));
    return client.frames.filter(value => value.type === "subscribed" && value.id === id) as Array<Extract<AccountStreamServerFrame, { type: "subscribed" }>>;
  };
  /** A round trip through the server: everything it sent before answering has arrived. */
  const settle = async (client: Client) => {
    const id = `settle-${Math.random()}`;
    client.ws.send(JSON.stringify({ type: "unsubscribe", id, workspaces: ["44444444-4444-4444-8444-444444444444"] }));
    await vi.waitFor(() => expect(client.frames.some(value => value.type === "unsubscribed" && value.id === id)).toBe(true));
  };
  const messages = (client: Client) => client.frames.filter(value => value.type === "messages" || value.type === "receipt");

  const start = async (limits?: Partial<typeof ACCOUNT_STREAM_LIMITS>, extra: Partial<AccountStreamDeps> = {}) => {
    stream = new AccountStream({ ...extra,
      authenticate: async request => {
        authentications++;
        const [session, id] = String(request.headers.authorization ?? "").replace(/^Bearer /, "").split(":");
        return session === "bad" ? { status: 401 } : { user: user(session!, id) };
      },
      authority, monotonic: () => clock, now: () => wall, log: line => log.push(line), ...(limits ? { limits } : {}),
    });
    stream.notifications(true);
    server = http.createServer();
    server.on("upgrade", (request, socket, head) => { if (!stream.handleUpgrade(request, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  };
  const stop = async () => {
    stream.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };

  beforeEach(async () => {
    clock = 1_000_000; wall = Date.now(); authority = new FakeAuthority(); delta = new FakeDelta(); authentications = 0; log.length = 0;
    await start();
  });
  afterEach(stop);

  describe("deploy drain (CLOUD_V2_DEPLOY_DRAIN)", () => {
    it("closes each socket 1012 at its own point across the window, and refuses an upgrade once it started", async () => {
      await stop();
      let turn = 0;
      const drain = new DeployDrain({ random: () => (turn++ % 12) / 12 });
      await start(undefined, { drain });
      const clients = await Promise.all(Array.from({ length: 12 }, (_, index) => open("mac-a", `person-${index}`)));
      await Promise.all(clients.map(client => frame(client, "ready")));
      const started = Date.now(), closes: Array<{ code: number; at: number }> = [];
      for (const client of clients) void client.closed.then(({ code }) => { closes.push({ code, at: Date.now() - started }); });
      const drained = drain.start(1_200);
      await expect(open("mac-a", "person-late")).rejects.toThrow("status 503");
      await drained;
      expect(closes.map(close => close.code)).toEqual(Array(12).fill(1012));
      const at = closes.map(close => close.at).sort((a, b) => a - b);
      // Twelve points 100 ms apart, not one burst.
      expect(at.at(-1)! - at[0]!).toBeGreaterThanOrEqual(900);
      expect(at.at(-1)!).toBeLessThan(1_200 + 500);
    });

    it("ends the rest within 2 s once a person it closed comes back to this replica (an in-place restart)", async () => {
      await stop();
      const drain = new DeployDrain();
      await start(undefined, { drain });
      const clients = await Promise.all(Array.from({ length: 6 }, (_, index) => open("mac-a", `person-${index}`)));
      await Promise.all(clients.map(client => frame(client, "ready")));
      const closes: number[] = [];
      for (const client of clients) void client.closed.then(() => { closes.push(Date.now()); });
      const drained = drain.start(20_000);
      const first = await Promise.race(clients.map((client, index) => client.closed.then(() => index)));
      const back = Date.now();
      await expect(open("mac-a", `person-${first}`)).rejects.toThrow("status 503");
      await drained;
      expect(closes).toHaveLength(6);
      expect(Math.max(...closes) - back).toBeLessThan(2_000 + 500);
    }, 10_000);
  });

  describe("admission", () => {
    it("is the request authenticator alone: no stream read, and a refusal is an HTTP status", async () => {
      const client = await open("mac-a");
      expect(await frame(client, "ready")).toMatchObject({ state: "live" });
      expect(authentications).toBe(1);
      expect(authority.calls).toEqual([]);
      await expect(open("bad")).rejects.toThrow("status 401");
    });

    it("refuses another protocol, a person beyond the connection limit and beyond the admission rate", async () => {
      await expect(new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${ACCOUNT_STREAM_PATH}`, "other", { headers: { authorization: "Bearer x:y" } });
        ws.on("unexpected-response", (_request, response) => reject(new Error(`status ${response.statusCode}`)));
        ws.on("open", resolve);
      })).rejects.toThrow("status 400");
      const clients = [];
      for (let index = 0; index < ACCOUNT_STREAM_LIMITS.connectionsPerPerson; index++) clients.push(await open(`s${index}`));
      await expect(open("one-more")).rejects.toThrow("status 429");
      await stop(); await start({ connectionsPerPerson: 100 });
      const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      for (let index = 0; index < ACCOUNT_STREAM_LIMITS.admissionsPerMinute; index++) await open(`r${index}`, other);
      await expect(open("rate", other)).rejects.toThrow("status 429");
      clock += 60_001;
      await open("later", other);
    });
  });

  describe("subscribe", () => {
    it("costs one read with the baseline, and refuses what the read does not admit", async () => {
      authority.grants.delete(W2);
      authority.chats.set(W1, [{ chatId: "a", revision: 4, queueRevision: 2 }]);
      const client = await open("mac-a");
      const [ack] = await subscribe(client, [W1, W2]);
      expect(authority.calls).toEqual([{ session: "mac-a", ids: [W1, W2].sort(), baseline: true }]);
      expect(ack).toEqual({ type: "subscribed", id: "s1", workspaces: [{ workspaceId: W1, history: true, receipts: true, chats: [{ chatId: "a", revision: 4, queueRevision: 2 }] }],
        refused: [W2], more: false });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "x", 1));
      await settle(client);
      expect(messages(client)).toEqual([]);
    });

    it("still tells the client of revision N+1 committed after its baseline read N and before the answer", async () => {
      authority.chats.set(W1, [{ chatId: "a", revision: 5, queueRevision: 0 }]);
      authority.during = () => stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 6));
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await frame(client, "messages");
      const order = client.frames.map(value => value.type).filter(type => type === "subscribed" || type === "messages");
      expect(order).toEqual(["subscribed", "messages"]);
      expect(messages(client)).toEqual([{ type: "messages", workspaceId: W1, chatId: "a", revision: 6 }]);
      expect(authority.calls).toHaveLength(1);
    });

    it("answers a request the LISTEN session's loss overtook with nothing followed, dropping what was queued", async () => {
      let release!: () => void;
      authority.gate = new Promise(resolve => { release = resolve; });
      const client = await open("mac-a");
      client.ws.send(JSON.stringify({ type: "subscribe", id: "s1", workspaces: [W1] }));
      await vi.waitFor(() => expect(authority.calls).toHaveLength(1));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      stream.notifications(false);
      stream.notifications(true);
      authority.gate = null; release();
      await vi.waitFor(() => expect(client.frames.some(value => value.type === "subscribed")).toBe(true));
      expect(authority.calls).toHaveLength(1);
      expect(client.frames.map(value => value.type === "state" ? value.state : value.type)).toEqual(["ready", "paused", "resync", "subscribed"]);
      expect(client.frames.at(-1)).toMatchObject({ workspaces: [], refused: [] });
      await settle(client);
      expect(messages(client)).toEqual([]);
    });

    it("answers a request an overflow overtook with nothing followed", async () => {
      authority.during = () => {
        for (let index = 0; index <= ACCOUNT_STREAM_LIMITS.queuedNotices; index++) stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", index + 2));
      };
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      expect(authority.calls).toHaveLength(1);
      expect(client.frames.map(value => value.type === "state" ? value.state : value.type)).toEqual(["ready", "resync", "subscribed"]);
      expect(client.frames.at(-1)).toMatchObject({ workspaces: [], refused: [] });
      await settle(client);
      expect(messages(client)).toEqual([]);
    });

    it("pages a long answer and names no chats beyond the answer's limit", async () => {
      const chats = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => ({ chatId: `${prefix}${index}`, revision: 1, queueRevision: 0 }));
      authority.chats.set(W1, chats(ACCOUNT_STREAM_LIMITS.ackPageChats + 10, "a"));
      authority.chats.set(W2, chats(ACCOUNT_STREAM_LIMITS.ackChats, "b"));
      const client = await open("mac-a");
      const pages = await subscribe(client, [W1, W2]);
      expect(pages.length).toBe(2);
      expect(pages.map(page => page.more)).toEqual([true, false]);
      expect(pages.flatMap(page => page.workspaces).filter(entry => entry.workspaceId === W1).flatMap(entry => entry.chats ?? []))
        .toHaveLength(ACCOUNT_STREAM_LIMITS.ackPageChats + 10);
      expect(pages.flatMap(page => page.workspaces).find(entry => entry.workspaceId === W2)?.chats).toBeNull();
      expect(pages.every(page => page.workspaces.reduce((sum, entry) => sum + (entry.chats?.length ?? 0), 0) <= ACCOUNT_STREAM_LIMITS.ackPageChats)).toBe(true);
    });

    it("bounds ids per request and requests per minute", async () => {
      const client = await open("mac-a");
      client.ws.send(JSON.stringify({ type: "subscribe", id: "big", workspaces: Array.from({ length: ACCOUNT_STREAM_LIMITS.idsPerRequest + 1 }, () => W1) }));
      expect(await client.closed).toMatchObject({ code: 4003 });
      const busy = await open("mac-b");
      for (let index = 0; index < ACCOUNT_STREAM_LIMITS.requestsPerMinute; index++) busy.ws.send(JSON.stringify({ type: "unsubscribe", id: `u${index}`, workspaces: [W1] }));
      await frame(busy, "unsubscribed", ACCOUNT_STREAM_LIMITS.requestsPerMinute);
      busy.ws.send(JSON.stringify({ type: "unsubscribe", id: "over", workspaces: [W1] }));
      expect(await busy.closed).toMatchObject({ code: 4029 });
    });
  });

  describe("release", () => {
    it("costs nothing while idle or for a notice under a read that started at most 5 s ago", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 4_999;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      stream.notice(CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, receipt(W1, "a", 3));
      await vi.waitFor(() => expect(messages(client)).toHaveLength(2));
      clock += 600_000;
      await settle(client);
      expect(authority.calls).toHaveLength(1);
    });

    it("re-reads once per socket for every waiting workspace when the proof is older than 5 s", async () => {
      let release!: () => void;
      const client = await open("mac-a");
      await subscribe(client, [W1, W2, W3]);
      clock += 5_001;
      authority.gate = new Promise(resolve => { release = resolve; });
      for (let index = 0; index < 20; index++) stream.notice(CLOUD_V2_HISTORY_CHANNEL, history([W1, W2][index % 2]!, "a", index + 2));
      await vi.waitFor(() => expect(authority.calls).toHaveLength(2));
      expect(messages(client)).toEqual([]);
      authority.gate = null; release();
      await vi.waitFor(() => expect(messages(client)).toHaveLength(20));
      expect(authority.calls).toHaveLength(2);
      expect(authority.calls[1]).toEqual({ session: "mac-a", ids: [W1, W2].sort(), baseline: false });
      expect((messages(client) as Array<{ revision: number }>).map(value => value.revision)).toEqual(Array.from({ length: 20 }, (_, index) => index + 2));
    });

    it("re-reads each socket's own session: one Mac's sign-out does not ride on another Mac's read", async () => {
      const macA = await open("mac-a"), macB = await open("mac-b");
      await subscribe(macA, [W1]); await subscribe(macB, [W1]);
      clock += 5_001;
      authority.revoked.add("mac-a");
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      expect(await macA.closed).toMatchObject({ code: 4001 });
      await frame(macB, "messages");
      expect(messages(macA)).toEqual([]);
      expect(authority.calls.slice(2).map(call => call.session).sort()).toEqual(["mac-a", "mac-b"]);
    });

    it("renews the shared workspace standing on another Mac's read, never this socket's session", async () => {
      const macA = await open("mac-a");
      await subscribe(macA, [W1]);
      clock += 3_000;
      const macB = await open("mac-b");
      await subscribe(macB, [W1]);
      clock += 2_001;
      authority.revoked.add("mac-a");
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      expect(await macA.closed).toMatchObject({ code: 4001 });
      await frame(macB, "messages");
      expect(messages(macA)).toEqual([]);
      expect(authority.calls.map(call => call.session)).toEqual(["mac-a", "mac-b", "mac-a"]);
    });

    it("ages proofs on the monotonic clock: a wall clock stepping back does not stretch the window", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      wall -= 600_000; clock += 5_001;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      expect(authority.calls).toHaveLength(2);
    });

    it("ends a workspace for all of the person's streams when another stream's subscribe read refuses it", async () => {
      const macA = await open("mac-a");
      await subscribe(macA, [W1, W2]);
      authority.grants.delete(W1);
      const macB = await open("mac-b");
      const [ack] = await subscribe(macB, [W1]);
      expect(ack!.refused).toEqual([W1]);
      await frame(macA, "removed");
      expect(macA.frames).toContainEqual({ type: "removed", workspaceId: W1 });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 2));
      await vi.waitFor(() => expect(messages(macA)).toEqual([{ type: "messages", workspaceId: W2, chatId: "a", revision: 2 }]));
      expect(authority.calls).toHaveLength(2);
    });

    it("stops at a security event: the next notice waits for a fresh read even inside 5 s", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      authority.revoked.add("mac-a");
      stream.notice("zeros_security_event", "42");
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      expect(await client.closed).toMatchObject({ code: 4001 });
      expect(messages(client)).toEqual([]);
    });

    it("stops at an authorization hint for the workspace, and removes it from the person's streams", async () => {
      const macA = await open("mac-a"), macB = await open("mac-b");
      await subscribe(macA, [W1, W2]); await subscribe(macB, [W1]);
      authority.grants.delete(W1);
      stream.notice("zeros_cloud_v2_authorization", `w:${W1}`);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 2));
      await frame(macA, "removed"); await frame(macB, "removed");
      await vi.waitFor(() => expect(messages(macA)).toEqual([{ type: "messages", workspaceId: W2, chatId: "a", revision: 2 }]));
      await settle(macB);
      expect(messages(macB)).toEqual([]);
      // Later notices for it are not even queued.
      const before = authority.calls.length;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 3));
      await settle(macA);
      expect(authority.calls).toHaveLength(before);
    });

    it("does not trust a read that a wake overlapped", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      // The first read answers from before the revocation; the wake during it means only a later read may decide.
      const original = authority.read.bind(authority);
      let reads = 0;
      authority.read = async (...args) => {
        const answer = await original(...args);
        if (reads++ === 0) { stream.notice("zeros_cloud_v2_authorization", `o:${ORG}`); authority.grants.delete(W1); }
        return answer;
      };
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "removed");
      expect(messages(client)).toEqual([]);
    });

    it("does not treat team presence notices as wakes", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      stream.notice("zeros_cloud_v2_team", JSON.stringify({ workspaceId: W1 }));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      expect(authority.calls).toHaveLength(1);
    });

    it("follows nothing after a resync, so a client at the cap that subscribes a changed set is not refused", async () => {
      await stop(); await start({ workspacesPerConnection: 2 });
      const client = await open("mac-a");
      await subscribe(client, [W1, W2]);
      stream.notifications(false); stream.notifications(true);
      await frame(client, "state", 2);
      // The client no longer wants W2: after a resync it asks only for what it wants now.
      const [ack] = await subscribe(client, [W1, W3], "s2");
      expect(ack).toMatchObject({ refused: [], more: false });
      expect(ack!.workspaces.map(entry => entry.workspaceId).sort()).toEqual([W1, W3].sort());
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 2));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W3, "a", 2));
      await frame(client, "messages");
      await settle(client);
      expect(messages(client)).toEqual([{ type: "messages", workspaceId: W3, chatId: "a", revision: 2 }]);
    });

    it("answers a request a resync overtook with nothing followed, so it cannot hold a place at the cap", async () => {
      await stop(); await start({ workspacesPerConnection: 2 });
      let release!: () => void;
      authority.gate = new Promise(resolve => { release = resolve; });
      const client = await open("mac-a");
      client.ws.send(JSON.stringify({ type: "subscribe", id: "s1", workspaces: [W1, W2] }));
      await vi.waitFor(() => expect(authority.calls).toHaveLength(1));
      stream.notifications(false); stream.notifications(true);
      authority.gate = null; release();
      const [overtaken] = await subscribe(client, [W1, W3], "s2");
      expect(client.frames.find(value => value.type === "subscribed" && value.id === "s1")).toEqual({ type: "subscribed", id: "s1", workspaces: [], refused: [], more: false });
      expect(overtaken).toMatchObject({ id: "s2", refused: [] });
      expect(authority.calls).toHaveLength(2);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 2));
      await settle(client);
      expect(messages(client)).toEqual([]);
    });

    it("names each workspace's grants in its answer, on every page, so a client can prove chats created later", async () => {
      authority.grants.set(W2, { organizationId: ORG, history: true, receipts: false });
      authority.chats.set(W1, Array.from({ length: 3 }, (_, index) => ({ chatId: `c${index}`, revision: 1, queueRevision: 1 })));
      await stop(); await start({ ackPageChats: 2 });
      const client = await open("mac-a");
      const acks = await subscribe(client, [W1, W2]);
      expect(acks.flatMap(ack => ack.workspaces.map(({ workspaceId, history, receipts }) => ({ workspaceId, history, receipts })))).toEqual([
        { workspaceId: W1, history: true, receipts: true }, { workspaceId: W1, history: true, receipts: true }, { workspaceId: W2, history: true, receipts: false }]);
    });

    it("tells the stream to resync when a re-check narrows a grant it answered, so the client stops relying on it", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1, W2]);
      clock += 5_001;
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: false });
      stream.notice(CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, receipt(W1, "a", 2));
      await vi.waitFor(() => expect(client.frames.some(value => value.type === "state" && value.state === "resync")).toBe(true));
      expect(messages(client)).toEqual([]);
      // A widened or unchanged grant tells it nothing.
      await subscribe(client, [W1, W2], "s2");
      clock += 5_001;
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: true });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 3));
      await frame(client, "messages");
      expect(client.frames.filter(value => value.type === "state" && value.state === "resync")).toHaveLength(1);
    });

    it("releases a receipt only where the receipt read answers, history where the history read does", async () => {
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: false });
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      stream.notice(CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, receipt(W1, "a", 2));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 3));
      await frame(client, "messages");
      await settle(client);
      expect(messages(client)).toEqual([{ type: "messages", workspaceId: W1, chatId: "a", revision: 3 }]);
    });

    it("tells a stream to resync instead of holding more than the queue limit", async () => {
      let release!: () => void;
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      authority.gate = new Promise(resolve => { release = resolve; });
      for (let index = 0; index <= ACCOUNT_STREAM_LIMITS.queuedNotices; index++) stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", index + 2));
      authority.gate = null; release();
      await vi.waitFor(() => expect(client.frames.some(value => value.type === "state" && value.state === "resync")).toBe(true));
      await settle(client);
      expect(messages(client)).toEqual([]);
    });

    it("counts the re-checks a person's second stream repeats, and the people streaming", async () => {
      const mac = await open("mac-a"), other = await open("mac-b");
      await subscribe(mac, [W1]); await subscribe(other, [W1]);
      clock += 5_001;
      const before = authority.calls.length;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(mac, "messages"); await frame(other, "messages");
      expect(authority.calls.length - before).toBe(2);
      stream.close();
      expect(log.at(-1)).toMatch(/ rechecks=2 .* people=1 rechecks_shared=2 open=2 dropped=0$/);
    });

    it("counts connections, notices, re-checks and resyncs once a minute, and logs nothing for an idle minute", async () => {
      vi.useFakeTimers({ toFake: ["setInterval"] });
      try {
        const quiet = new AccountStream({ authenticate: async () => ({ status: 401 }), authority, log: line => log.push(line) });
        vi.advanceTimersByTime(60_000);
        expect(log).toEqual([]);
        quiet.close();
      } finally { vi.useRealTimers(); }
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      stream.close();
      expect(log.at(-1)).toBe("[account-stream] minute connections=1 notices=1 rechecks=1 resyncs=0 people=1 rechecks_shared=0 open=1 dropped=0");
    });
  });

  describe("census of streams that end unseen", () => {
    it("counts a stream ended for a missed pong and reports the streams open at the minute, which the peak hides", async () => {
      await stop();
      vi.useFakeTimers({ toFake: ["setInterval"] });
      try {
        await start();
        const live = await open("mac-a"), dead = await open("mac-b", PERSON, false);
        await frame(live, "ready"); await frame(dead, "ready");
        // The first beat pings both; only the live one answers before the next.
        vi.advanceTimersByTime(30_000);
        await new Promise(resolve => setTimeout(resolve, 100));
        vi.advanceTimersByTime(30_000);
        expect((await dead.closed).code).toBe(1006);
        expect(log.at(-1)).toMatch(/^\[account-stream\] minute connections=2 .* open=1 dropped=1$/);
        for (const _beat of [1, 2]) { await new Promise(resolve => setTimeout(resolve, 100)); vi.advanceTimersByTime(30_000); }
        // The peak still names two connections for the minute the dead one ended in; the open count does not.
        expect(log.at(-1)).toMatch(/ open=1 dropped=0$/);
        expect(live.ws.readyState).toBe(WebSocket.OPEN);
      } finally { vi.useRealTimers(); }
    });

    it("stops the topics of a stream ended for a missed pong as missed_pong, not as the client's close", async () => {
      await stop();
      vi.useFakeTimers({ toFake: ["setInterval"] });
      try {
        const reasons: Array<AccountStreamTopicStop | undefined> = [];
        const device: AccountStreamTopic = { open: async () => ({ ready: {}, stop: reason => { reasons.push(reason); } }) };
        await start(undefined, { topics: { device } });
        const dead = await open("mac-b", PERSON, false);
        await frame(dead, "ready");
        dead.ws.send(JSON.stringify({ type: "topic.subscribe", id: "t1", topics: [{ topic: "device", device: { deviceId: W1, registrationId: W2, instanceId: W3 } }] }));
        await frame(dead, "topic.subscribed");
        const pinged = new Promise(resolve => dead.ws.once("ping", resolve));
        vi.advanceTimersByTime(30_000);
        await pinged;
        vi.advanceTimersByTime(30_000);
        expect((await dead.closed).code).toBe(1006);
        await vi.waitFor(() => expect(reasons).toEqual(["missed_pong"]));
      } finally { vi.useRealTimers(); }
    });
  });

  describe("delta-v1: content for watched chats", () => {
    const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const withDelta = async (deltaLimits?: Partial<typeof ACCOUNT_STREAM_DELTA_LIMITS>) => {
      await stop(); await start(undefined, { delta: { read: (...args) => delta.read(...args) }, ...(deltaLimits ? { deltaLimits } : {}) });
    };
    const watch = async (client: Client, workspaceId: string, chatId: string, revision: number, id = `w${Math.random()}`) => {
      client.ws.send(JSON.stringify({ type: "watch", id, workspaceId, chatId, revision }));
      await vi.waitFor(() => expect(client.frames.some(value => value.type === "watched" && value.id === id)).toBe(true));
      return client.frames.find(value => value.type === "watched" && value.id === id) as Extract<AccountStreamServerFrame, { type: "watched" }>;
    };
    const content = (client: Client) => client.frames.filter(value => value.type === "delta" || value.type === "messages")
      .map(value => value.type === "delta" ? `delta ${value.chatId} ${value.delta.fromRevision}..${value.delta.revision}` : `messages ${value.chatId} ${(value as { revision: number }).revision}`);

    it("is not offered, and a watch is refused, while the flag is off", async () => {
      const client = await open("mac-a");
      expect((await frame(client, "ready")).features).toBeUndefined();
      await subscribe(client, [W1]);
      expect(await watch(client, W1, "a", 1)).toMatchObject({ state: "refused" });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      expect(delta.calls).toEqual([]);
    });

    it("reads nothing and keeps no reader without a watcher", async () => {
      await withDelta();
      const client = await open("mac-a");
      expect((await frame(client, "ready")).features).toEqual(["delta-v1"]);
      await subscribe(client, [W1]);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      expect(delta.calls).toEqual([]);
      expect(await watch(client, W1, "a", 2)).toMatchObject({ state: "on" });
      expect(stream.deltaState()).toEqual({ watches: 1, readers: 1 });
      client.ws.send(JSON.stringify({ type: "unwatch", id: "u1", workspaceId: W1, chatId: "a" }));
      await frame(client, "unwatched");
      expect(stream.deltaState()).toEqual({ watches: 0, readers: 0 });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 3));
      await frame(client, "messages", 2);
      expect(delta.calls).toEqual([]);
    });

    it("sends a watched chat's change as one delta in place of its notice, and follows the chain", async () => {
      await withDelta();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 4);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 5));
      await frame(client, "delta");
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 6));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 2));
      await frame(client, "delta", 2);
      await settle(client);
      expect(content(client)).toEqual(["delta a 4..5", "delta a 5..6"]);
      expect(client.frames.find(value => value.type === "delta")).toEqual({ type: "delta", workspaceId: W1, chatId: "a", organizationId: ORG,
        delta: { resync: false, fromRevision: 4, revision: 5, messageCount: 5, rows: [{ index: 4, msgId: "m5", kind: "text", payload: "x".repeat(10), createdAt: 1 }] } });
      expect(delta.calls.map(call => [call.from, call.senders])).toEqual([[4, false], [5, false]]);
    });

    it("refuses, rather than holds, a watch outside a followed workspace with history, and beyond the limit", async () => {
      await withDelta();
      authority.grants.set(W2, { organizationId: ORG, history: false, receipts: true });
      const client = await open("mac-a");
      await subscribe(client, [W1, W2]);
      expect(await watch(client, W3, "a", 0)).toMatchObject({ state: "refused" });
      expect(await watch(client, W2, "a", 0)).toMatchObject({ state: "refused" });
      expect(await watch(client, W1, "a", 0)).toMatchObject({ state: "on" });
      expect(await watch(client, W1, "b", 0)).toMatchObject({ state: "on" });
      expect(await watch(client, W1, "c", 0)).toMatchObject({ state: "refused" });
      expect(await watch(client, W1, "a", 3)).toMatchObject({ state: "on" });
      expect(stream.deltaState()).toEqual({ watches: 2, readers: 2 });
    });

    it("reads once per revision for three streams watching one chat, coalescing what arrives during a read", async () => {
      await withDelta();
      const clients = [await open("mac-a"), await open("mac-b"), await open("mac-c", B)];
      for (const client of clients) { await subscribe(client, [W1]); await watch(client, W1, "a", 1); }
      let release!: () => void;
      delta.gate = new Promise(resolve => { release = resolve; });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(delta.calls).toHaveLength(1));
      for (const revision of [3, 4, 5]) stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", revision));
      delta.revisions.set(`${W1}/a`, 2);
      delta.gate = null; release();
      for (const client of clients) await frame(client, "delta");
      delta.revisions.set(`${W1}/a`, 5);
      for (const client of clients) await frame(client, "delta", 2);
      for (const client of clients) { await settle(client); expect(content(client)).toEqual(["delta a 1..2", "delta a 2..5"]); }
      expect(delta.calls.map(call => call.from)).toEqual([1, 2]);
      expect(delta.calls[1]!.at - delta.calls[0]!.at).toBeGreaterThanOrEqual(ACCOUNT_STREAM_DELTA_LIMITS.deltaSpacingMs - 5);
    });

    it("gives a watcher behind the chain the plain notice, and deltas once it watches again at what it read", async () => {
      await withDelta();
      const ahead = await open("mac-a"), behind = await open("mac-b");
      for (const client of [ahead, behind]) await subscribe(client, [W1]);
      await watch(ahead, W1, "a", 4); await watch(behind, W1, "a", 2);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 5));
      await frame(ahead, "delta"); await frame(behind, "messages");
      await watch(behind, W1, "a", 5);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 6));
      await frame(ahead, "delta", 2); await frame(behind, "delta");
      for (const client of [ahead, behind]) await settle(client);
      expect(content(ahead)).toEqual(["delta a 4..5", "delta a 5..6"]);
      expect(content(behind)).toEqual(["messages a 5", "delta a 5..6"]);
      expect(delta.calls.map(call => call.from)).toEqual([4, 5]);
    });

    it("releases content per stream under its own proof: a stale watcher gets neither frame until its re-check passes", async () => {
      await withDelta();
      const fresh = await open("mac-a"), stale = await open("mac-b", B);
      for (const client of [fresh, stale]) { await subscribe(client, [W1]); await watch(client, W1, "a", 1); }
      let release!: () => void;
      authority.gate = new Promise(resolve => { release = resolve; });
      stream.notice("zeros_cloud_v2_authorization", `u:${B}`);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(fresh, "delta");
      await settle(fresh);
      expect(content(stale)).toEqual([]);
      authority.gate = null; release();
      await frame(stale, "messages");
      await settle(stale);
      expect(content(fresh)).toEqual(["delta a 1..2"]);
      expect(content(stale)).toEqual(["messages a 2"]);
      expect(delta.calls).toHaveLength(1);
    });

    it("checks each watcher's proof when the delta is sent: one whose proof lapsed during the read waits for its re-check", async () => {
      await withDelta();
      const fresh = await open("mac-a"), lapsed = await open("mac-b", B);
      for (const client of [fresh, lapsed]) { await subscribe(client, [W1]); await watch(client, W1, "a", 1); }
      let read!: () => void, check!: () => void;
      delta.gate = new Promise(resolve => { read = resolve; });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(delta.calls).toHaveLength(1));
      authority.gate = new Promise(resolve => { check = resolve; });
      stream.notice("zeros_cloud_v2_authorization", `u:${B}`);
      delta.gate = null; read();
      await frame(fresh, "delta");
      await settle(fresh);
      expect(content(lapsed)).toEqual([]);
      authority.gate = null; check();
      await frame(lapsed, "messages");
      await settle(lapsed);
      expect(content(lapsed)).toEqual(["messages a 2"]);
      expect(delta.calls).toHaveLength(1);
    });

    it("drops a watched change where the person may no longer read history, as it drops the notice", async () => {
      await withDelta();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      clock += 5_001;
      authority.grants.set(W1, { organizationId: ORG, history: false, receipts: true });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(authority.calls.length).toBeGreaterThan(1));
      await settle(client);
      expect(content(client)).toEqual([]);
      expect(delta.calls).toEqual([]);
    });

    it("keeps the workspace's order: a later notice for the workspace waits for the delta before it", async () => {
      await withDelta();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      let release!: () => void;
      delta.gate = new Promise(resolve => { release = resolve; });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(delta.calls).toHaveLength(1));
      stream.notice(CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, receipt(W1, "a", 3));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "b", 7));
      await settle(client);
      expect(messages(client)).toEqual([]);
      delta.gate = null; release();
      await frame(client, "messages");
      expect(client.frames.filter(value => ["delta", "receipt", "messages"].includes(value.type)).map(value => value.type)).toEqual(["delta", "receipt", "messages"]);
    });

    it("sends the plain notice instead of a delta that is too large, under pressure or not applicable, and never resyncs for it", async () => {
      await withDelta({ deltaBytes: 2_000, deltaBytesPerMinute: 3_000 });
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      delta.payload = 3_000;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      await watch(client, W1, "a", 2);
      delta.payload = 1_000;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 3));
      await frame(client, "delta");
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 4));
      await frame(client, "delta", 2);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 5));
      await frame(client, "messages", 2);
      await watch(client, W1, "a", 5);
      clock += 60_001;
      delta.applicable = false;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 6));
      await frame(client, "messages", 3);
      await settle(client);
      expect(content(client)).toEqual(["messages a 2", "delta a 2..3", "delta a 3..4", "messages a 5", "messages a 6"]);
      expect(client.frames.some(value => value.type === "state")).toBe(false);
    });

    it("reads each senders variant once: senders only where the team route answers", async () => {
      await withDelta();
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: true, senders: true });
      const team = await open("mac-a");
      await subscribe(team, [W1]); await watch(team, W1, "a", 1);
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: true, senders: false });
      const creator = await open("mac-b", B);
      await subscribe(creator, [W1]); await watch(creator, W1, "a", 1);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(team, "delta"); await frame(creator, "delta");
      expect(delta.calls.map(call => call.senders).sort()).toEqual([false, true]);
      expect((creator.frames.find(value => value.type === "delta") as Extract<AccountStreamServerFrame, { type: "delta" }>).delta.senders).toBeUndefined();
    });

    it("keeps no watch or reader past resync, removal or close", async () => {
      await withDelta();
      const client = await open("mac-a");
      await subscribe(client, [W1, W2]);
      await watch(client, W1, "a", 1); await watch(client, W2, "a", 1);
      clock += 5_001;
      authority.grants.delete(W2);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 2));
      await frame(client, "removed");
      expect(stream.deltaState()).toEqual({ watches: 1, readers: 1 });
      stream.notifications(false); stream.notifications(true);
      await frame(client, "state", 2);
      expect(stream.deltaState()).toEqual({ watches: 0, readers: 0 });
      await subscribe(client, [W1], "s2");
      await watch(client, W1, "a", 1);
      client.ws.close();
      await vi.waitFor(() => expect(stream.deltaState()).toEqual({ watches: 0, readers: 0 }));
      expect(delta.calls).toEqual([]);
    });

    const serverSocket = () => [...(stream as unknown as { people: Map<string, { streams: Set<{ ws: WebSocket }> }> }).people.values()]
      .flatMap(person => [...person.streams])[0]!.ws;
    const order = (client: Client) => client.frames.flatMap(value => value.type === "subscribed" ? [`subscribed:${value.id}`]
      : value.type === "delta" ? [`delta ${value.delta.fromRevision}..${value.delta.revision}`]
      : value.type === "messages" || value.type === "receipt" ? [value.type] : []);

    it("H1: sends a read only under the grant the recipient holds at send, and rebinds the watch to its new senders projection", async () => {
      await withDelta();
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: true, senders: true });
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      let read!: () => void;
      delta.gate = new Promise(resolve => { read = resolve; });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(delta.calls).toHaveLength(1));
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: true, senders: false });
      await subscribe(client, [W1], "s2");
      delta.gate = null; read();
      await frame(client, "messages");
      await watch(client, W1, "a", 2);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 3));
      const sent = await frame(client, "delta");
      await settle(client);
      expect(content(client)).toEqual(["messages a 2", "delta a 2..3"]);
      expect(delta.calls.map(call => call.senders)).toEqual([true, false]);
      expect(sent.delta.senders).toBeUndefined();
    });

    it("H1/M3: ends a watch when its workspace changes organization: a team chat moved to the creator's Personal organization gets the plain notice", async () => {
      await withDelta();
      const PERSONAL = "88888888-8888-4888-8888-888888888888";
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: true, senders: true });
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      authority.grants.set(W1, { organizationId: PERSONAL, history: true, receipts: true, senders: false });
      stream.notice("zeros_cloud_v2_authorization", `w:${W1}`);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      await settle(client);
      expect(content(client)).toEqual(["messages a 2"]);
      expect(delta.calls).toEqual([]);
      expect(stream.deltaState()).toEqual({ watches: 0, readers: 0 });
    });

    it("H2: a workspace hint stops a watcher inside the window: no delta and no notice once the grant ends", async () => {
      await withDelta();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      authority.grants.delete(W1);
      stream.notice("zeros_cloud_v2_authorization", `w:${W1}`);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "removed");
      await settle(client);
      expect(content(client)).toEqual([]);
      expect(delta.calls).toEqual([]);
    });

    it("M4: a delta whose read answers during a repeat subscribe is sent after its final page, never before it", async () => {
      await withDelta();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      let read!: () => void, check!: () => void;
      delta.gate = new Promise(resolve => { read = resolve; });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(delta.calls).toHaveLength(1));
      authority.gate = new Promise(resolve => { check = resolve; });
      client.ws.send(JSON.stringify({ type: "subscribe", id: "s2", workspaces: [W1] }));
      await vi.waitFor(() => expect(authority.calls).toHaveLength(2));
      delta.gate = null; read();
      await new Promise(resolve => setTimeout(resolve, 50));
      authority.gate = null; check();
      await frame(client, "delta");
      await settle(client);
      expect(order(client)).toEqual(["subscribed:s1", "subscribed:s2", "delta 1..2"]);
    });

    it("M5: keeps an in-flight read and its spacing for the chat across viewer churn, then nothing", async () => {
      await withDelta();
      const a = await open("mac-a"), b = await open("mac-b");
      for (const client of [a, b]) await subscribe(client, [W1]);
      await watch(a, W1, "a", 1);
      let read!: () => void;
      delta.gate = new Promise(resolve => { read = resolve; });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(delta.calls).toHaveLength(1));
      a.ws.send(JSON.stringify({ type: "unwatch", id: "u1", workspaceId: W1, chatId: "a" }));
      await frame(a, "unwatched");
      await watch(b, W1, "a", 2);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 3));
      await settle(b);
      expect(delta.calls).toHaveLength(1);
      delta.gate = null; read();
      await frame(b, "delta");
      expect(delta.calls.map(call => call.from)).toEqual([1, 2]);
      expect(delta.calls[1]!.at - delta.calls[0]!.at).toBeGreaterThanOrEqual(ACCOUNT_STREAM_DELTA_LIMITS.deltaSpacingMs - 5);
      b.ws.send(JSON.stringify({ type: "unwatch", id: "u2", workspaceId: W1, chatId: "a" }));
      await frame(b, "unwatched");
      expect(stream.deltaState()).toEqual({ watches: 0, readers: 1 });
      clock += ACCOUNT_STREAM_DELTA_LIMITS.deltaSpacingMs;
      await vi.waitFor(() => expect(stream.deltaState()).toEqual({ watches: 0, readers: 0 }));
      expect(content(a)).toEqual(["messages a 2", "messages a 3"]);
    });

    it("M7: reads nothing when every watcher waiting is backpressured, and sends the plain notice", async () => {
      await withDelta();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      Object.defineProperty(serverSocket(), "bufferedAmount", { configurable: true, get: () => ACCOUNT_STREAM_DELTA_LIMITS.deltaBufferedBytes + 1 });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      expect(delta.calls).toEqual([]);
    });

    it("bounds the read: a slow read cannot hold the workspace's receipt past the read timeout", async () => {
      await withDelta({ deltaReadTimeoutMs: 100 });
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      await watch(client, W1, "a", 1);
      delta.gate = new Promise(() => {});
      const started = performance.now();
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      stream.notice(CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, receipt(W1, "a", 3));
      await frame(client, "receipt");
      expect(performance.now() - started).toBeLessThan(600);
      expect(order(client)).toEqual(["subscribed:s1", "messages", "receipt"]);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 4));
      await frame(client, "messages", 2);
      expect(delta.calls).toHaveLength(1);
    });

    it("counts watches, reads, deltas, bytes and skips once a minute, without ids or content", async () => {
      vi.useFakeTimers({ toFake: ["setInterval"] });
      try {
        await withDelta({ deltaBytes: 500 });
        const client = await open("mac-a");
        await subscribe(client, [W1]);
        await watch(client, W1, "a", 1);
        stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
        const sent = await frame(client, "delta");
        await watch(client, W1, "a", 2);
        delta.payload = 1_000;
        stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 3));
        await frame(client, "messages");
        vi.advanceTimersByTime(60_000);
        const bytes = Buffer.byteLength(JSON.stringify(sent));
        // One advance runs both beats, so the stream cannot answer the first ping and is dropped.
        expect(log.at(-1)).toBe(`[account-stream] minute connections=1 notices=2 rechecks=0 resyncs=0 watches=1 delta_reads=2 deltas=1 delta_bytes=${bytes} delta_skipped_size=1 delta_skipped_pressure=0 delta_not_applicable=0 delta_timed_out=0 people=1 rechecks_shared=0 open=0 dropped=1`);
      } finally { vi.useRealTimers(); }
    });
  });

  describe("live-v1: each chat's turn state", () => {
    const live = (workspaceId: string, chatId: string, revision: number, extra: Record<string, unknown> = {}) => JSON.stringify({ workspaceId, chatId, revision,
      state: "working", turn: { startedAt: 1, agentId: "claude", model: "opus", userId: PERSON }, transition: { from: "queued", to: "working" }, ...extra });
    const lives = (client: Client) => client.frames.filter(value => value.type === "live");

    it("is advertised and delivered only while its flag is on", async () => {
      const off = await open("mac-a");
      expect((await frame(off, "ready")).features).toBeUndefined();
      await subscribe(off, [W1]);
      stream.notice(CLOUD_V2_LIVE_CHANNEL, live(W1, "a", 1));
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(off, "messages"); await settle(off);
      expect(lives(off)).toEqual([]);
      await stop(); await start(undefined, { live: true, delta: delta });
      expect((await frame(await open("mac-b"), "ready")).features).toEqual(["delta-v1", "live-v1"]);
    });

    it("releases under the receipt grant, names the sender only with senders, never the transition, and reads nothing per change", async () => {
      await stop(); await start(undefined, { live: true });
      authority.grants.set(W1, { organizationId: ORG, history: true, receipts: true, senders: true });
      authority.grants.set(W2, { organizationId: ORG, history: true, receipts: true, senders: false });
      authority.grants.set(W3, { organizationId: ORG, history: true, receipts: false, senders: true });
      const client = await open("mac-a");
      await subscribe(client, [W1, W2, W3], "s1", true);
      const reads = authority.calls.length;
      for (const id of [W1, W2, W3]) stream.notice(CLOUD_V2_LIVE_CHANNEL, live(id, "a", 1));
      stream.notice(CLOUD_V2_LIVE_CHANNEL, live(W1, "a", 2, { state: "idle", turn: undefined, transition: { from: "working", to: "idle" } }));
      await settle(client);
      expect(lives(client)).toEqual([
        { type: "live", workspaceId: W1, chatId: "a", revision: 1, state: "working", turn: { startedAt: 1, agentId: "claude", model: "opus", userId: PERSON } },
        { type: "live", workspaceId: W2, chatId: "a", revision: 1, state: "working", turn: { startedAt: 1, agentId: "claude", model: "opus" } },
        { type: "live", workspaceId: W1, chatId: "a", revision: 2, state: "idle" }]);
      expect(authority.calls.length).toBe(reads);
    });

    it("goes only to a socket that opted in on subscribe: another reads nothing and receives nothing, and its baseline names no live", async () => {
      await stop(); await start(undefined, { live: true });
      const plain = await open("mac-a");
      await subscribe(plain, [W1]);
      const shown = () => plain.frames.filter(value => value.type !== "unsubscribed").length;
      const reads = authority.calls.length, frames = shown();
      // Past the grant's window: a notice the socket took would be held for a read.
      clock += 5_001;
      stream.notice(CLOUD_V2_LIVE_CHANNEL, live(W1, "a", 1, { state: "waiting", transition: { from: "working", to: "waiting" } }));
      await settle(plain);
      expect([authority.calls.length, shown()]).toEqual([reads, frames]);
      const opted = await open("mac-b");
      opted.ws.send(JSON.stringify({ type: "subscribe", id: "s1", workspaces: [W1], live: true }));
      await vi.waitFor(() => expect(opted.frames.some(value => value.type === "subscribed" && !value.more)).toBe(true));
      expect(authority.lives).toEqual([false, true]);
      stream.notice(CLOUD_V2_LIVE_CHANNEL, live(W1, "a", 2));
      await settle(opted); await settle(plain);
      expect(lives(opted)).toEqual([expect.objectContaining({ revision: 2 })]);
      expect(lives(plain)).toEqual([]);
    });

    it("keeps its place among the workspace's receipts, and drops a notice that is not exactly its shape", async () => {
      await stop(); await start(undefined, { live: true });
      const client = await open("mac-a");
      await subscribe(client, [W1], "s1", true);
      stream.notice(CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, receipt(W1, "a", 2));
      stream.notice(CLOUD_V2_LIVE_CHANNEL, live(W1, "a", 1, { title: "A chat title" }));
      stream.notice(CLOUD_V2_LIVE_CHANNEL, live(W1, "a", 1, { turn: { prompt: "content" } }));
      stream.notice(CLOUD_V2_LIVE_CHANNEL, live(W1, "a", 1));
      stream.notice(CLOUD_V2_PROMPT_RECEIPTS_CHANNEL, receipt(W1, "a", 3));
      await settle(client);
      expect(client.frames.filter(value => value.type === "receipt" || value.type === "live").map(value => value.type)).toEqual(["receipt", "live", "receipt"]);
    });
  });

  describe("renew-v1: in-band re-authentication", () => {
    /** Tokens in these tests read `session:id:endSeconds`; the upgrade and a renewal go through this one verifier. */
    const verify = (authorization: string): { user: AuthedUser } | { status: number } => {
      const [session, id, end] = authorization.replace(/^Bearer /, "").split(":");
      if (session === "bad") return { status: 401 };
      const value = user(session!, id);
      return { user: { ...value, authentication: { ...value.authentication, tokenExpiresAt: end ? Number(end) : null } } };
    };
    let renewals: string[];
    const startRenew = async (renew = true) => {
      await stop();
      renewals = [];
      stream = new AccountStream({ authenticate: async request => verify(String(request.headers.authorization ?? "")),
        ...(renew ? { renew: async (authorization: string) => { renewals.push(authorization); return verify(authorization); } } : {}),
        authority, monotonic: () => clock, now: () => wall, log: line => log.push(line) });
      stream.notifications(true);
      server = http.createServer();
      server.on("upgrade", (request, socket, head) => { if (!stream.handleUpgrade(request, socket, head)) socket.destroy(); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as AddressInfo).port;
    };
    /** A token whose socket closes `ms` from now (the server closes 2 s before the token ends). */
    const ending = (ms: number) => String((wall + ms + 2_000) / 1000);
    const renew = (client: Client, token: string, id = "r1") => client.ws.send(JSON.stringify({ type: "renew", id, token }));

    it("advertises renew-v1 only while it is on, and says when the socket will close a minute ahead", async () => {
      await startRenew(false);
      const off = await open("mac-a", `${PERSON}:${ending(61_000)}`);
      expect((await frame(off, "ready")).features ?? []).not.toContain("renew-v1");
      await startRenew();
      const on = await open("mac-a", `${PERSON}:${ending(60_200)}`);
      expect((await frame(on, "ready")).features).toContain("renew-v1");
      expect(on.frames.some(value => value.type === "expiring")).toBe(false);
      expect(await frame(on, "expiring")).toEqual({ type: "expiring", closesAt: wall + 60_200 });
      expect(on.frames[0]!.type).toBe("ready");
    });

    it("keeps the socket, its subscriptions and its notices past its old end for the same account and session", async () => {
      await startRenew();
      const client = await open("mac-a", `${PERSON}:${ending(400)}`);
      await frame(client, "expiring");
      await subscribe(client, [W1]);
      renew(client, `mac-a:${PERSON}:${ending(600_000)}`);
      expect(await frame(client, "renewed")).toEqual({ type: "renewed", id: "r1", closesAt: wall + 600_000 });
      expect(renewals).toEqual([`Bearer mac-a:${PERSON}:${ending(600_000)}`]);
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(client.ws.readyState).toBe(WebSocket.OPEN);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      expect(log.join("\n")).not.toContain(ending(600_000));
    });

    it.each([
      ["another account", () => `mac-a:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:${ending(600_000)}`],
      ["another session", () => `mac-b:${PERSON}:${ending(600_000)}`],
      ["a token that ends no later", () => `mac-a:${PERSON}:${ending(30_000)}`],
      ["a refused token", () => `bad:${PERSON}:${ending(600_000)}`],
    ])("closes as the expiry would for %s", async (_name, token) => {
      await startRenew();
      const client = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(client, "ready");
      renew(client, token());
      expect(await client.closed).toEqual({ code: 4002, reason: "token_expired" });
      expect(client.frames.some(value => value.type === "renewed")).toBe(false);
    });

    it("closes as the expiry would when the verifier fails or the feature is off, and refuses a malformed token", async () => {
      await startRenew();
      stream["deps"].renew = async () => { throw new Error("database unavailable"); };
      const failing = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(failing, "ready");
      renew(failing, `mac-a:${PERSON}:${ending(600_000)}`);
      expect(await failing.closed).toEqual({ code: 4002, reason: "token_expired" });
      await startRenew(false);
      const off = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(off, "ready");
      renew(off, `mac-a:${PERSON}:${ending(600_000)}`);
      expect(await off.closed).toEqual({ code: 4002, reason: "token_expired" });
      await startRenew();
      const malformed = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(malformed, "ready");
      renew(malformed, "has space");
      expect(await malformed.closed).toMatchObject({ code: 4003 });
      expect(renewals).toEqual([]);
    });
  });

  describe("reauth-v1: Conductor's reauthenticate on the open socket", () => {
    /** Tokens read `session:id:endSeconds[:client]`; the upgrade, `renew` and `reauthenticate` share this verifier. */
    const verify = (authorization: string): { user: AuthedUser } | { status: number } => {
      const [session, id, end, client] = authorization.replace(/^Bearer /, "").split(":");
      if (session === "bad") return { status: 401 };
      const value = user(session!, id);
      return { user: { ...value, authentication: { ...value.authentication, tokenExpiresAt: end ? Number(end) : null,
        ...(client ? { clientKind: client as "web" } : {}) } } };
    };
    let reauths: string[];
    const startReauth = async (options: { reauth?: boolean; renew?: boolean; extra?: Partial<AccountStreamDeps> } = {}) => {
      await stop();
      reauths = [];
      stream = new AccountStream({ ...options.extra, authenticate: async request => verify(String(request.headers.authorization ?? "")),
        ...(options.renew ? { renew: async (authorization: string) => verify(authorization) } : {}),
        ...(options.reauth !== false ? { reauth: async (authorization: string) => { reauths.push(authorization); return verify(authorization); } } : {}),
        authority, monotonic: () => clock, now: () => wall, log: line => log.push(line) });
      stream.notifications(true);
      server = http.createServer();
      server.on("upgrade", (request, socket, head) => { if (!stream.handleUpgrade(request, socket, head)) socket.destroy(); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as AddressInfo).port;
    };
    const ending = (ms: number) => String((wall + ms + 2_000) / 1000);
    const reauth = (client: Client, token: string, id = "a1") => client.ws.send(JSON.stringify({ type: "reauthenticate", id, token }));

    it("advertises reauth-v1 only while it is on, warns a minute ahead without renew-v1, and is absent from older servers", async () => {
      await startReauth({ reauth: false, renew: true });
      const older = await open("mac-a", `${PERSON}:${ending(61_000)}`);
      expect((await frame(older, "ready")).features).toEqual(["renew-v1"]);
      await startReauth();
      const on = await open("mac-a", `${PERSON}:${ending(60_200)}`);
      expect((await frame(on, "ready")).features).toEqual(["reauth-v1"]);
      expect(await frame(on, "expiring")).toEqual({ type: "expiring", closesAt: wall + 60_200 });
    });

    it("keeps the socket, its subscriptions and its notices past its old end for the same account, session and client", async () => {
      await startReauth();
      const client = await open("mac-a", `${PERSON}:${ending(400)}`);
      await frame(client, "expiring");
      await subscribe(client, [W1]);
      reauth(client, `mac-a:${PERSON}:${ending(600_000)}`);
      expect(await frame(client, "reauthenticated")).toEqual({ type: "reauthenticated", id: "a1", closesAt: wall + 600_000 });
      expect(reauths).toEqual([`Bearer mac-a:${PERSON}:${ending(600_000)}`]);
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(client.ws.readyState).toBe(WebSocket.OPEN);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      expect(log.join("\n")).not.toContain(ending(600_000));
    });

    it("does not renew the socket's session proof: a notice past the window still reads the session", async () => {
      await startReauth();
      const client = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await subscribe(client, [W1]);
      clock += 6_000;
      const proof = () => [...(stream as unknown as { people: Map<string, { streams: Set<{ session: { at: number } }> }> }).people.get(PERSON)!.streams][0]!.session.at;
      const before = proof();
      reauth(client, `mac-a:${PERSON}:${ending(600_000)}`);
      await frame(client, "reauthenticated");
      expect(proof()).toBe(before);
      const reads = authority.calls.length;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "messages");
      expect(authority.calls.length).toBe(reads + 1);
    });

    it.each([
      ["another account", () => `mac-a:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:${ending(600_000)}`, "account"],
      ["another session", () => `mac-b:${PERSON}:${ending(600_000)}`, "session"],
      ["another client", () => `mac-a:${PERSON}:${ending(600_000)}:web`, "session"],
      ["a token that ends no later", () => `mac-a:${PERSON}:${ending(30_000)}`, "expiry"],
      ["an expired or forged token", () => `bad:${PERSON}:${ending(600_000)}`, "status_401"],
    ])("closes 4004 for %s, counting why", async (_name, token, reason) => {
      await startReauth();
      const client = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(client, "ready");
      reauth(client, token());
      expect(await client.closed).toEqual({ code: 4004, reason: "reauth_refused" });
      expect(client.frames.some(value => value.type === "reauthenticated")).toBe(false);
      stream["report"]();
      expect(log.at(-1)).toContain(`reauth_refusals=${reason}:1`);
    });

    it.each([
      ["account id", { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }],
      ["provider subject", { identity: { provider: "workos", subject: "sub-other" } }],
      ["provider", { identity: { provider: "other", subject: `sub-${PERSON}` } }],
    ] as Array<[string, Partial<AuthedUser>]>)("closes 4004 when only the %s differs", async (_name, changed) => {
      await startReauth();
      const client = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(client, "ready");
      stream["deps"].reauth = async (authorization: string) => {
        const verified = verify(authorization) as { user: AuthedUser };
        return { user: { ...verified.user, ...changed } };
      };
      reauth(client, `mac-a:${PERSON}:${ending(600_000)}`);
      expect(await client.closed).toEqual({ code: 4004, reason: "reauth_refused" });
    });

    it("closes 4004 when the verifier fails, 4003 for an unadvertised frame as older servers do, and keeps `renew` refusals at 4002", async () => {
      await startReauth();
      stream["deps"].reauth = async () => { throw new Error("database unavailable"); };
      const failing = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(failing, "ready");
      reauth(failing, `mac-a:${PERSON}:${ending(600_000)}`);
      expect(await failing.closed).toEqual({ code: 4004, reason: "reauth_refused" });
      await startReauth({ reauth: false, renew: true });
      const off = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(off, "ready");
      reauth(off, `mac-a:${PERSON}:${ending(600_000)}`);
      expect(await off.closed).toEqual({ code: 4003, reason: "invalid_frame" });
      await startReauth({ renew: true });
      const legacy = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(legacy, "ready");
      legacy.ws.send(JSON.stringify({ type: "renew", id: "r1", token: `mac-b:${PERSON}:${ending(600_000)}` }));
      expect(await legacy.closed).toEqual({ code: 4002, reason: "token_expired" });
    });

    it("tells its topics a socket ended for its token (4002, a refused renew, 4004) or refused its session (4001), and no other close", async () => {
      const reasons: Array<AccountStreamTopicStop | undefined> = [];
      const device: AccountStreamTopic = { open: async () => ({ ready: {}, stop: reason => { reasons.push(reason); } }) };
      await startReauth({ renew: true, extra: { topics: { device } } });
      const subscribed = async (token: string) => {
        const client = await open("mac-a", token);
        await frame(client, "ready");
        client.ws.send(JSON.stringify({ type: "topic.subscribe", id: "t1", topics: [{ topic: "device", device: { deviceId: W1, registrationId: W2, instanceId: W3 } }] }));
        await frame(client, "topic.subscribed");
        return client;
      };
      const expired = await subscribed(`${PERSON}:${ending(300)}`);
      expect(await expired.closed).toEqual({ code: 4002, reason: "token_expired" });
      await vi.waitFor(() => expect(reasons).toEqual(["token_end"]));
      const unrenewed = await subscribed(`${PERSON}:${ending(30_000)}`);
      unrenewed.ws.send(JSON.stringify({ type: "renew", id: "r1", token: `bad:${PERSON}:${ending(600_000)}` }));
      expect(await unrenewed.closed).toEqual({ code: 4002, reason: "token_expired" });
      await vi.waitFor(() => expect(reasons).toEqual(["token_end", "token_end"]));
      reasons.shift();
      const refused = await subscribed(`${PERSON}:${ending(30_000)}`);
      reauth(refused, `bad:${PERSON}:${ending(600_000)}`);
      expect(await refused.closed).toEqual({ code: 4004, reason: "reauth_refused" });
      await vi.waitFor(() => expect(reasons).toEqual(["token_end", "token_end"]));
      const closed = await subscribed(`${PERSON}:${ending(30_000)}`);
      closed.ws.close();
      await closed.closed;
      await vi.waitFor(() => expect(reasons).toHaveLength(3));
      expect(reasons[2]).toBeUndefined();
      // A socket refused its session (4001) stops its topics as revoked.
      const refusedSession = await subscribed(`${PERSON}:${ending(600_000)}`);
      authority.revoked.add("mac-a");
      stream.notice("zeros_sign_in", `u:${PERSON}`);
      expect(await refusedSession.closed).toEqual({ code: 4001, reason: "access_revoked" });
      await vi.waitFor(() => expect(reasons).toEqual(["token_end", "token_end", undefined, "revoked"]));
    });

    it("skips a subscribe still queued when its unsubscribe arrives, and serves a later one", async () => {
      let release!: () => void, deviceOpens = 0;
      const security: AccountStreamTopic = { open: async () => { await new Promise<void>(resolve => { release = resolve; }); return { ended: "unavailable" }; } };
      const device: AccountStreamTopic = { open: async () => { deviceOpens++; return { ready: {}, stop: () => {} }; } };
      await startReauth({ extra: { topics: { security, device } } });
      const client = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(client, "ready");
      const subscribe = (id: string, topic: Record<string, unknown>) => client.ws.send(JSON.stringify({ type: "topic.subscribe", id, topics: [topic] }));
      const deviceTopic = { topic: "device", device: { deviceId: W1, registrationId: W2, instanceId: W3 } };
      // A slow open ahead of it in the socket's queue; the Mac leaves the device topic meanwhile (and opens the route).
      subscribe("t1", { topic: "security" });
      await vi.waitFor(() => expect(release).toBeDefined());
      subscribe("t2", deviceTopic);
      client.ws.send(JSON.stringify({ type: "topic.unsubscribe", id: "u1", topic: "device" }));
      await new Promise(resolve => setTimeout(resolve, 50));
      release();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(deviceOpens).toBe(0);
      subscribe("t3", deviceTopic);
      await frame(client, "topic.subscribed");
      expect(deviceOpens).toBe(1);
    });

    it("stops its topics as a deploy's drain when the replica closes (1012), an opening one too", async () => {
      const reasons: Array<AccountStreamTopicStop | undefined> = [], signals: Array<AbortSignal | undefined> = [];
      const device: AccountStreamTopic = { open: async () => ({ ready: {}, stop: reason => { reasons.push(reason); } }) };
      const security: AccountStreamTopic = { open: async (_request, sink) => { signals.push(sink.signal); return new Promise(() => {}); } };
      await startReauth({ extra: { topics: { device, security } } });
      const client = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(client, "ready");
      client.ws.send(JSON.stringify({ type: "topic.subscribe", id: "t1", topics: [{ topic: "device", device: { deviceId: W1, registrationId: W2, instanceId: W3 } }, { topic: "security" }] }));
      await frame(client, "topic.subscribed");
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      stream.close();
      expect(await client.closed).toEqual({ code: 1012, reason: "restarting" });
      await vi.waitFor(() => expect(reasons).toEqual(["deploy_drain"]));
      expect(signals[0]!.reason).toBe("deploy_drain");
    });

    it("tells a topic still opening that its socket stopped it, and why, so its open writes nothing more", async () => {
      const opens: Array<{ signal: AbortSignal | undefined; answer: () => void }> = [], reasons: Array<AccountStreamTopicStop | undefined> = [];
      const device: AccountStreamTopic = { open: async (_request, sink) => {
        await new Promise<void>(answer => { opens.push({ signal: sink.signal, answer }); });
        return { ready: {}, stop: reason => { reasons.push(reason); } };
      } };
      await startReauth({ extra: { topics: { device } } });
      const subscribe = async (client: Client) => {
        await frame(client, "ready");
        client.ws.send(JSON.stringify({ type: "topic.subscribe", id: "t1", topics: [{ topic: "device", device: { deviceId: W1, registrationId: W2, instanceId: W3 } }] }));
        await vi.waitFor(() => expect(opens.at(-1)?.signal?.aborted).toBe(false));
      };
      const expiring = await open("mac-a", `${PERSON}:${ending(300)}`);
      await subscribe(expiring);
      expect(await expiring.closed).toEqual({ code: 4002, reason: "token_expired" });
      await vi.waitFor(() => expect(opens[0]!.signal!.aborted).toBe(true));
      expect(opens[0]!.signal!.reason).toBe("token_end");
      opens[0]!.answer();
      await vi.waitFor(() => expect(reasons).toEqual(["token_end"]));
      // Unsubscribed while opening: aborted with no socket stop, and stopped as the client's close.
      const leaving = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await subscribe(leaving);
      leaving.ws.send(JSON.stringify({ type: "topic.unsubscribe", id: "u1", topic: "device" }));
      await vi.waitFor(() => expect(opens[1]!.signal!.aborted).toBe(true));
      opens[1]!.answer();
      await vi.waitFor(() => expect(reasons).toHaveLength(2));
      expect(reasons[1]).toBeUndefined();
      expect(opens[1]!.signal!.reason).not.toBe("token_end");
    });

    it("closes 4004 for a socket opened without a stored session, even when the new token has none either", async () => {
      await startReauth();
      const unbound = (verified: { user: AuthedUser } | { status: number }) => "user" in verified
        ? { user: { ...verified.user, authentication: { ...verified.user.authentication, sessionId: null } } } : verified;
      stream["deps"].authenticate = async request => unbound(verify(String(request.headers.authorization ?? "")));
      stream["deps"].reauth = async (authorization: string) => unbound(verify(authorization));
      const client = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(client, "ready");
      reauth(client, `mac-a:${PERSON}:${ending(600_000)}`);
      expect(await client.closed).toEqual({ code: 4004, reason: "reauth_refused" });
      stream["report"]();
      expect(log.at(-1)).toContain("reauth_refusals=session:1");
    });

    it("keeps nothing from a reauthenticate that answers after its socket closed", async () => {
      await startReauth();
      let release!: () => void, asked!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; }), pending = new Promise<void>(resolve => { asked = resolve; });
      stream["deps"].reauth = async (authorization: string) => { asked(); await gate; return verify(authorization); };
      const client = await open("mac-a", `${PERSON}:${ending(30_000)}`);
      await frame(client, "ready");
      const [held] = [...(stream as unknown as { people: Map<string, { streams: Set<{ user: AuthedUser }> }> }).people.get(PERSON)!.streams];
      reauth(client, `mac-a:${PERSON}:${ending(600_000)}`);
      await pending;
      client.ws.close();
      await client.closed;
      await vi.waitFor(() => expect((stream as unknown as { people: Map<string, unknown> }).people.has(PERSON)).toBe(false));
      release();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(held!.user.authentication.tokenExpiresAt).toBe(Number(ending(30_000)));
      stream["report"]();
      expect(log.at(-1)).toContain("reauths=0 reauth_refusals=0");
    });

    it("adds zeros_sign_in to the replica's LISTEN channels while on, once with wakes", () => {
      const hints = (flags: Parameters<typeof accountStreamChannels>[0]) => accountStreamChannels(flags).filter(channel => channel === "zeros_sign_in").length;
      expect(hints({ live: false, wakes: "off", reauth: false })).toBe(0);
      expect(hints({ live: false, wakes: "off", reauth: true })).toBe(1);
      expect(hints({ live: true, wakes: "on", reauth: true })).toBe(1);
      expect(accountStreamChannels({ live: true, wakes: "off", reauth: false })).toEqual([...ACCOUNT_STREAM_CHANNELS, CLOUD_V2_LIVE_CHANNEL]);
    });

    describe("sign-in hints", () => {
      const sessionReads = () => authority.calls.filter(call => !call.baseline && call.ids.length === 0).length;

      it("close a socket whose session a committed change revoked, at once", async () => {
        await startReauth();
        const client = await open("mac-a", `${PERSON}:${ending(600_000)}`);
        await frame(client, "ready");
        authority.revoked.add("mac-a");
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        expect(await client.closed).toEqual({ code: 4001, reason: "access_revoked" });
      });

      it("end every open topic `revoked` before the 4001 close, so its client acts on the revocation itself", async () => {
        let stops = 0;
        const security: AccountStreamTopic = { open: async () => ({ ready: { cursor: 1 }, stop: () => { stops++; } }) };
        await startReauth({ extra: { topics: { security } } });
        const client = await open("mac-a", `${PERSON}:${ending(600_000)}`);
        await frame(client, "ready");
        client.ws.send(JSON.stringify({ type: "topic.subscribe", id: "t1", topics: [{ topic: "security", afterOffset: 1 }] }));
        await vi.waitFor(() => expect(client.frames.some(value => value.type === "topic.subscribed")).toBe(true));
        authority.revoked.add("mac-a");
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        expect(await client.closed).toEqual({ code: 4001, reason: "access_revoked" });
        expect(client.frames.at(-1)).toEqual({ type: "topic.ended", topic: "security", code: "revoked" });
        expect(stops).toBe(1);
      });

      it("read only the named person's sockets, everyone's for an unreadable hint, and nobody's for an empty one", async () => {
        await startReauth();
        const mine = await open("mac-a", `${PERSON}:${ending(600_000)}`);
        const theirs = await open("mac-x", `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:${ending(600_000)}`);
        await frame(mine, "ready"); await frame(theirs, "ready");
        stream.notice("zeros_sign_in", "u:cccccccc-cccc-4ccc-8ccc-cccccccccccc");
        stream.notice("zeros_sign_in", "");
        await settle(mine);
        expect(sessionReads()).toBe(0);
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        await vi.waitFor(() => expect(sessionReads()).toBe(1));
        stream.notice("zeros_sign_in", "garbage");
        await vi.waitFor(() => expect(sessionReads()).toBe(3));
        expect([mine.ws.readyState, theirs.ws.readyState]).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
      });

      it("read once more for a hint that arrives during a read", async () => {
        await startReauth();
        const client = await open("mac-a", `${PERSON}:${ending(600_000)}`);
        await frame(client, "ready");
        let release!: () => void;
        authority.gate = new Promise(resolve => { release = resolve; });
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        authority.gate = null; release();
        await vi.waitFor(() => expect(sessionReads()).toBe(2));
        await settle(client);
        expect(sessionReads()).toBe(2);
      });

      it("keep the sockets of a failed read open and read them again after a backoff, closing only the refused", async () => {
        await startReauth({ extra: { sessionRetryMs: { min: 20, max: 40 } } });
        const kept = await open("mac-a", `${PERSON}:${ending(600_000)}`);
        const revoked = await open("mac-b", `${PERSON}:${ending(600_000)}`);
        await frame(kept, "ready"); await frame(revoked, "ready");
        const read = authority.read.bind(authority);
        let failures = 2;
        authority.read = async (...args) => { if (failures > 0) { failures--; throw new Error("timeout exceeded when trying to connect"); } return read(...args); };
        authority.revoked.add("mac-b");
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        expect(await revoked.closed).toEqual({ code: 4001, reason: "access_revoked" });
        expect(kept.ws.readyState).toBe(WebSocket.OPEN);
        stream["report"]();
        expect(log.at(-1)).toMatch(/session_checks=\d+ session_reads=3 session_failures=2/);
      });

      it("drop a closed socket from the queue at once, rather than holding it until the read in flight ends", async () => {
        await startReauth();
        const first = await open("mac-a", `${PERSON}:${ending(600_000)}`);
        const second = await open("mac-b", `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:${ending(600_000)}`);
        await frame(first, "ready"); await frame(second, "ready");
        let release!: () => void;
        authority.gate = new Promise(resolve => { release = resolve; });
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        await vi.waitFor(() => expect(sessionReads()).toBe(1));
        stream.notice("zeros_sign_in", "u:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
        const queue = (stream as unknown as { sessionQueue: Set<unknown> }).sessionQueue;
        expect(queue.size).toBe(1);
        second.ws.close();
        await second.closed;
        await vi.waitFor(() => expect(queue.size).toBe(0));
        authority.gate = null; release();
        await settle(first);
        expect(sessionReads()).toBe(1);
      });

      it("read a burst of everyone's sessions in bounded batches, one at a time, with no 1013 under pool timeouts", async () => {
        const batches: number[] = [];
        let inFlight = 0, peak = 0, failures = 1;
        authority.sessions = async users => {
          inFlight++; peak = Math.max(peak, inFlight);
          await new Promise(resolve => setTimeout(resolve, 5));
          inFlight--;
          if (failures > 0) { failures--; throw new Error("timeout exceeded when trying to connect"); }
          batches.push(users.length);
          return users.map(value => value.authentication.sessionId !== "mac-revoked");
        };
        await startReauth({ extra: { sessionRetryMs: { min: 10, max: 20 } } });
        const person = (index: number) => `${index.toString(16).padStart(8, "0")}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`;
        const clients = await Promise.all(Array.from({ length: 300 }, (_, index) => open(index === 7 ? "mac-revoked" : "mac-a",
          `${person(index)}:${ending(600_000)}`)));
        await Promise.all(clients.map(client => frame(client, "ready")));
        const closes: number[] = [];
        for (const client of clients) void client.closed.then(({ code }) => closes.push(code));
        stream.notifications(false);
        stream.notifications(true);
        stream.notice("zeros_sign_in", "garbage");
        await vi.waitFor(() => expect(batches.reduce((sum, size) => sum + size, 0)).toBe(300));
        await vi.waitFor(() => expect(closes).toEqual([4001]));
        expect(peak).toBe(1);
        expect(batches).toEqual([250, 50]);
        expect(authority.calls.filter(call => !call.baseline && call.ids.length === 0)).toEqual([]);
        await Promise.all(clients.map(client => { client.ws.close(); return client.closed; }));
      }, 20_000);

      it("read every socket's session when the LISTEN session is regained, and nothing while reauth-v1 is off", async () => {
        await startReauth();
        const client = await open("mac-a", `${PERSON}:${ending(600_000)}`);
        await frame(client, "ready");
        authority.revoked.add("mac-a");
        stream.notifications(false);
        await settle(client);
        expect(sessionReads()).toBe(0);
        stream.notifications(true);
        expect(await client.closed).toEqual({ code: 4001, reason: "access_revoked" });
        authority.revoked.clear();
        await startReauth({ reauth: false });
        const off = await open("mac-a", `${PERSON}:${ending(600_000)}`);
        await frame(off, "ready");
        const before = sessionReads();
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        await settle(off);
        expect(sessionReads()).toBe(before);
      });
    });
  });

  describe("topics-v1: the desktop's event streams as topics on the socket", () => {
    const DEVICE = { deviceId: W1, registrationId: W2, instanceId: W3 };
    const topicFrames = (client: Client) => client.frames.filter(value => value.type.startsWith("topic."));
    const send = (client: Client, frame: Record<string, unknown>) => client.ws.send(JSON.stringify(frame));
    /** A topic whose opens a test controls: each open waits for `gate`, then answers `answer`. */
    class FakeTopic implements AccountStreamTopic {
      opens: Array<{ request: unknown; sink: AccountStreamTopicSink }> = [];
      stops = 0;
      gate: Promise<void> | null = null;
      answer: "ready" | "unavailable" | "throw" = "ready";
      async open(request: AccountStreamTopicRequest, sink: AccountStreamTopicSink) {
        this.opens.push({ request, sink });
        if (this.gate) await this.gate;
        if (this.answer === "throw") throw new Error("broker down");
        if (this.answer === "unavailable") return { ended: "unavailable" as const };
        return { ready: { cursor: 7 }, stop: () => { this.stops++; } };
      }
    }

    it("is advertised only while on; while off a topic frame closes 4003 as on older servers", async () => {
      await start(undefined, { topics: {} });
      const on = await open("mac-a");
      expect((await frame(on, "ready")).features).toEqual(["topics-v1"]);
      await stop();
      await start();
      const off = await open("mac-a");
      expect((await frame(off, "ready")).features).toBeUndefined();
      send(off, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security" }] });
      expect(await off.closed).toMatchObject({ code: 4003 });
    });

    it("ends each topic it does not serve `unavailable`, keeping the socket and counting it", async () => {
      await start(undefined, { topics: {} });
      const client = await open("mac-a");
      await frame(client, "ready");
      const reads = authority.calls.length;
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security", afterOffset: 3 }, { topic: "device", device: DEVICE }] });
      await vi.waitFor(() => expect(topicFrames(client)).toEqual([
        { type: "topic.ended", id: "t1", topic: "security", code: "unavailable" },
        { type: "topic.ended", id: "t1", topic: "device", code: "unavailable" }]));
      await settle(client);
      expect(client.ws.readyState).toBe(WebSocket.OPEN);
      // Nothing served yet reads nothing.
      expect(authority.calls.length).toBe(reads);
      stream["report"]();
      expect(log.at(-1)).toContain("topic_subscribes=2 topic_unavailable=2");
    });

    it("names a topic's own features on its `topic.subscribed`, and sends none where it offers none", async () => {
      const offering: AccountStreamTopic = { open: async () => ({ ready: {}, features: ["device-socket-liveness-v1"], stop: () => {} }) };
      const plain: AccountStreamTopic = { open: async () => ({ ready: { cursor: 1 }, stop: () => {} }) };
      await start(undefined, { topics: { device: offering, security: plain } });
      const client = await open("mac-a");
      await frame(client, "ready");
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "device", device: DEVICE }, { topic: "security" }] });
      await vi.waitFor(() => expect(topicFrames(client)).toEqual([
        { type: "topic.subscribed", id: "t1", topic: "device", ready: {}, features: ["device-socket-liveness-v1"] },
        { type: "topic.subscribed", id: "t1", topic: "security", ready: { cursor: 1 } }]));
    });

    it("refuses a frame naming one topic twice", async () => {
      await start(undefined, { topics: {} });
      const client = await open("mac-a");
      await frame(client, "ready");
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security" }, { topic: "security", afterOffset: 1 }] });
      expect(await client.closed).toMatchObject({ code: 4003 });
    });

    it("answers with the route's ready, then delivers messages sent during the open, in order, then later ones", async () => {
      const security = new FakeTopic();
      let release!: () => void;
      security.gate = new Promise(resolve => { release = resolve; });
      await start(undefined, { topics: { security } });
      const client = await open("mac-a");
      await frame(client, "ready");
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security", afterOffset: 3 }] });
      await vi.waitFor(() => expect(security.opens).toHaveLength(1));
      expect(security.opens[0]!.request).toEqual({ topic: "security", afterOffset: 3 });
      expect(security.opens[0]!.sink.user().id).toBe(PERSON);
      security.opens[0]!.sink.message("security", { kind: "a" }, 4);
      security.opens[0]!.sink.message("heartbeat", {});
      release();
      await vi.waitFor(() => expect(topicFrames(client)).toHaveLength(3));
      security.opens[0]!.sink.message("security", { kind: "b" }, 5);
      await vi.waitFor(() => expect(topicFrames(client)).toEqual([
        { type: "topic.subscribed", id: "t1", topic: "security", ready: { cursor: 7 } },
        { type: "topic.message", topic: "security", event: "security", data: { kind: "a" }, offset: 4 },
        { type: "topic.message", topic: "security", event: "heartbeat", data: {} },
        { type: "topic.message", topic: "security", event: "security", data: { kind: "b" }, offset: 5 }]));
    });

    it("leaves an open topic as it is on a second subscribe, and ends it on unsubscribe, a sink end or the socket's close", async () => {
      const security = new FakeTopic(), device = new FakeTopic();
      await start(undefined, { topics: { security, device } });
      const client = await open("mac-a");
      await frame(client, "ready");
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security" }, { topic: "device", device: DEVICE, options: { heldHeartbeat: true } }] });
      await vi.waitFor(() => expect(topicFrames(client)).toHaveLength(2));
      send(client, { type: "topic.subscribe", id: "t2", topics: [{ topic: "security" }] });
      await settle(client);
      expect([security.opens.length, topicFrames(client).length]).toEqual([1, 2]);
      send(client, { type: "topic.unsubscribe", id: "u1", topic: "security" });
      await vi.waitFor(() => expect(topicFrames(client).at(-1)).toEqual({ type: "topic.ended", id: "u1", topic: "security", code: "unsubscribed" }));
      expect(security.stops).toBe(1);
      send(client, { type: "topic.unsubscribe", id: "u2", topic: "security" });
      device.opens[0]!.sink.end("signals_unhealthy");
      await vi.waitFor(() => expect(topicFrames(client).at(-1)).toEqual({ type: "topic.ended", topic: "device", code: "signals_unhealthy" }));
      device.opens[0]!.sink.message("presence", {});
      await settle(client);
      expect(topicFrames(client)).toHaveLength(4);
      expect([device.stops, client.ws.readyState]).toEqual([1, WebSocket.OPEN]);
      send(client, { type: "topic.subscribe", id: "t3", topics: [{ topic: "device", device: DEVICE }] });
      await vi.waitFor(() => expect(device.opens).toHaveLength(2));
      client.ws.close();
      await client.closed;
      await vi.waitFor(() => expect(device.stops).toBe(2));
    });

    it("ends a topic whose message a slow reader could not take, and tells it once the socket drains", async () => {
      const security = new FakeTopic();
      await start({ bufferedBytes: 1_000 }, { topics: { security } });
      const client = await open("mac-a");
      await frame(client, "ready");
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security", afterOffset: 3 }] });
      await vi.waitFor(() => expect(topicFrames(client)).toHaveLength(1));
      const sink = security.opens[0]!.sink;
      sink.message("security", { kind: "a" }, 4);
      await vi.waitFor(() => expect(topicFrames(client)).toHaveLength(2));
      let buffered = 10_000;
      const [server] = [...(stream as unknown as { people: Map<string, { streams: Set<{ ws: WebSocket }> }> }).people.values()].flatMap(person => [...person.streams]);
      Object.defineProperty(server!.ws, "bufferedAmount", { get: () => buffered });
      // Lost: the client's cursor stays at 4, and nothing after this may reach it on this subscription.
      sink.message("security", { kind: "b" }, 5);
      expect(security.stops).toBe(1);
      sink.message("security", { kind: "c" }, 6);
      buffered = 0;
      (stream as unknown as { ping(): void }).ping();
      await vi.waitFor(() => expect(topicFrames(client).at(-1)).toEqual({ type: "topic.ended", topic: "security", code: "signals_unhealthy" }));
      expect(topicFrames(client).filter(value => value.type === "topic.message").map(value => value.type === "topic.message" && value.offset)).toEqual([4]);
      send(client, { type: "topic.subscribe", id: "t2", topics: [{ topic: "security", afterOffset: 4 }] });
      await vi.waitFor(() => expect(security.opens).toHaveLength(2));
      expect(security.opens[1]!.request).toEqual({ topic: "security", afterOffset: 4 });
    });

    it("ends a topic whose `topic.subscribed` a slow reader could not take, owing the end until the socket drains", async () => {
      const security = new FakeTopic();
      let release!: () => void;
      security.gate = new Promise(resolve => { release = resolve; });
      await start({ bufferedBytes: 1_000 }, { topics: { security } });
      const client = await open("mac-a");
      await frame(client, "ready");
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security", afterOffset: 3 }] });
      await vi.waitFor(() => expect(security.opens).toHaveLength(1));
      let buffered = 10_000;
      const [server] = [...(stream as unknown as { people: Map<string, { streams: Set<{ ws: WebSocket }> }> }).people.values()].flatMap(person => [...person.streams]);
      Object.defineProperty(server!.ws, "bufferedAmount", { get: () => buffered });
      release();
      await vi.waitFor(() => expect(security.stops).toBe(1));
      // Nothing it sends now reaches the socket.
      security.opens[0]!.sink.message("security", { kind: "b" }, 5);
      buffered = 0;
      (stream as unknown as { ping(): void }).ping();
      await vi.waitFor(() => expect(topicFrames(client)).toEqual([{ type: "topic.ended", topic: "security", code: "signals_unhealthy" }]));
      stream["report"]();
      expect(log.at(-1)).toContain("topic_lost=1");
    });

    it("forgets an owed end once the client subscribes the topic again, so it cannot end the new subscription", async () => {
      const security = new FakeTopic();
      await start({ bufferedBytes: 1_000 }, { topics: { security } });
      const client = await open("mac-a");
      await frame(client, "ready");
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security", afterOffset: 3 }] });
      await vi.waitFor(() => expect(topicFrames(client)).toHaveLength(1));
      let buffered = 10_000;
      const [server] = [...(stream as unknown as { people: Map<string, { streams: Set<{ ws: WebSocket }> }> }).people.values()].flatMap(person => [...person.streams]);
      Object.defineProperty(server!.ws, "bufferedAmount", { get: () => buffered });
      security.opens[0]!.sink.message("security", { kind: "a" }, 4);
      expect(security.stops).toBe(1);
      let release!: () => void;
      security.gate = new Promise(resolve => { release = resolve; });
      // The client resubscribes (as after its watchdog) before the socket drains and before the open answers.
      send(client, { type: "topic.subscribe", id: "t2", topics: [{ topic: "security", afterOffset: 3 }] });
      await vi.waitFor(() => expect(security.opens).toHaveLength(2));
      buffered = 0;
      (stream as unknown as { ping(): void }).ping();
      release();
      await vi.waitFor(() => expect(topicFrames(client)).toHaveLength(2));
      await settle(client);
      expect(topicFrames(client)).toEqual([
        { type: "topic.subscribed", id: "t1", topic: "security", ready: { cursor: 7 } },
        { type: "topic.subscribed", id: "t2", topic: "security", ready: { cursor: 7 } }]);
    });

    it("ends `unavailable` when the open fails or refuses, and stops an open that answers after the socket closed", async () => {
      const security = new FakeTopic(), device = new FakeTopic();
      security.answer = "throw"; device.answer = "unavailable";
      await start(undefined, { topics: { security, device } });
      const client = await open("mac-a");
      await frame(client, "ready");
      send(client, { type: "topic.subscribe", id: "t1", topics: [{ topic: "security" }, { topic: "device", device: DEVICE }] });
      await vi.waitFor(() => expect(topicFrames(client).map(value => value.type === "topic.ended" && value.code)).toEqual(["unavailable", "unavailable"]));
      device.answer = "ready";
      let release!: () => void;
      device.gate = new Promise(resolve => { release = resolve; });
      send(client, { type: "topic.subscribe", id: "t2", topics: [{ topic: "device", device: DEVICE }] });
      await vi.waitFor(() => expect(device.opens).toHaveLength(2));
      client.ws.close();
      await client.closed;
      release();
      await vi.waitFor(() => expect(device.stops).toBe(1));
    });
  });

  describe("races and costs found in review", () => {
    const streams = () => [...(stream as unknown as { people: Map<string, { streams: Set<{ ws: WebSocket }> }> }).people.values()].flatMap(person => [...person.streams]);
    const followers = () => (stream as unknown as { followers: Map<string, Set<unknown>> }).followers;

    it("never sends a baseline on a read older than 5 s: reads again, and closes 1013 after the last attempt", async () => {
      authority.after = () => { clock += 5_001; };
      const client = await open("mac-a");
      client.ws.send(JSON.stringify({ type: "subscribe", id: "s1", workspaces: [W1] }));
      expect(await client.closed).toMatchObject({ code: 1013 });
      expect(client.frames.some(frame => frame.type === "subscribed")).toBe(false);
      expect(authority.calls).toHaveLength(3);
      expect(followers().size).toBe(0);
    });

    it("reads a baseline again when only its first read was slow", async () => {
      let slow = true;
      authority.after = () => { if (slow) { slow = false; clock += 5_001; } };
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      expect(authority.calls).toHaveLength(2);
    });

    it("closes 1013 instead of looping when a re-check answers already expired", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      authority.after = () => { clock += 5_001; };
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      expect(await client.closed).toMatchObject({ code: 1013, reason: "verification_unavailable" });
      expect(authority.calls).toHaveLength(2);
      expect(messages(client)).toEqual([]);
    });

    it("does not run or follow a queued subscribe once its socket closed", async () => {
      let release!: () => void;
      authority.gate = new Promise(resolve => { release = resolve; });
      const client = await open("mac-a");
      client.ws.send(JSON.stringify({ type: "subscribe", id: "s1", workspaces: [W1] }));
      client.ws.send(JSON.stringify({ type: "subscribe", id: "s2", workspaces: [W2] }));
      await vi.waitFor(() => expect(authority.calls).toHaveLength(1));
      client.ws.close();
      await client.closed;
      await vi.waitFor(() => expect(streams()).toHaveLength(0));
      authority.gate = null; release();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(authority.calls).toHaveLength(1);
      expect(followers().size).toBe(0);
    });

    it("drops what a refused session had pending", async () => {
      authority.revoked.add("mac-a");
      const client = await open("mac-a");
      client.ws.send(JSON.stringify({ type: "subscribe", id: "s1", workspaces: [W1] }));
      expect(await client.closed).toMatchObject({ code: 4001 });
      expect(followers().size).toBe(0);
    });

    it("catches a wake that lands after the read answers but before its grant is installed", async () => {
      const raced: number[] = [];
      for (let hops = 0; hops < 8; hops++) {
        const client = await open(`mac-${hops}`);
        await subscribe(client, [W1]);
        clock += 5_001;
        // The server-side order of the wake and the notice leaving: a wake after release is simply later.
        const order: string[] = [];
        const server = streams().at(-1);
        const send = server!.ws.send.bind(server!.ws);
        server!.ws.send = ((data: string, ...rest: unknown[]) => {
          if (JSON.parse(data).type === "messages") order.push("released");
          return (send as (...args: unknown[]) => void)(data, ...rest);
        }) as typeof server.ws.send;
        const original = authority.read.bind(authority);
        authority.read = async (...args) => {
          const answer = await original(...args);
          authority.read = original;
          let step = () => { order.push("wake"); authority.grants.delete(W1); stream.notice("zeros_cloud_v2_authorization", `w:${W1}`); };
          for (let index = 0; index < hops; index++) { const next = step; step = () => queueMicrotask(next); }
          queueMicrotask(step);
          return answer;
        };
        stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
        await vi.waitFor(() => expect(order).toContain("wake"));
        if (order[0] === "wake") {
          raced.push(hops);
          await frame(client, "removed");
          expect(messages(client), `wake after ${hops} hops`).toEqual([]);
        }
        authority.grants.set(W1, { organizationId: ORG, history: true, receipts: true });
        client.ws.close(); await client.closed;
      }
      // The window between the answer and its installation is real: the earliest wakes land in it.
      expect(raced).toContain(0);
    });

    it("holds a notice for an already-followed workspace until a repeat subscribe's final page", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      authority.during = () => stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await subscribe(client, [W1], "s2");
      await frame(client, "messages");
      const order = client.frames.flatMap(frame => frame.type === "subscribed" ? [`subscribed:${frame.id}`] : frame.type === "messages" ? ["messages"] : []);
      expect(order).toEqual(["subscribed:s1", "subscribed:s2", "messages"]);
    });

    it("tells a drained slow reader paused, not resync, while the LISTEN session is down", async () => {
      await stop(); await start({ bufferedBytes: 1_000 });
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      let buffered = 0;
      const [server] = streams();
      Object.defineProperty(server!.ws, "bufferedAmount", { get: () => buffered });
      buffered = 10_000;
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect((server as unknown as { behind: boolean }).behind).toBe(true));
      stream.notifications(false);
      buffered = 0;
      (stream as unknown as { ping(): void }).ping();
      await settle(client);
      const states = client.frames.flatMap(frame => frame.type === "state" ? [frame.state] : []);
      expect(states).toEqual(["paused"]);
      stream.notifications(true);
      await vi.waitFor(() => expect(client.frames.flatMap(frame => frame.type === "state" ? [frame.state] : [])).toEqual(["paused", "resync"]));
    });

    it("refuses a malformed upgrade before authenticating", async () => {
      const raw = (headers: string) => new Promise<string>(resolve => {
        const socket = require("node:net").connect(port, "127.0.0.1", () => socket.write(`GET ${ACCOUNT_STREAM_PATH} HTTP/1.1\r\nHost: x\r\n${headers}\r\n`));
        let text = ""; socket.on("data", (chunk: Buffer) => { text += chunk.toString(); }); socket.on("close", () => resolve(text));
      });
      const base = `Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Protocol: ${ACCOUNT_STREAM_PROTOCOL}\r\nAuthorization: Bearer mac-a:${PERSON}\r\n`;
      expect(await raw(`${base}Sec-WebSocket-Version: 13\r\n`)).toMatch(/^HTTP\/1\.1 400/);
      const key = Buffer.from("the sample nonce").toString("base64");
      expect(await raw(`${base}Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 8\r\n`)).toMatch(/^HTTP\/1\.1 400/);
      expect(authentications).toBe(0);
    });

    it("caps upgrades in flight per replica: beyond 64 a 503 that does no work", async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await stop();
      authentications = 0;
      stream = new AccountStream({ authenticate: async () => { authentications++; await gate; return { status: 401 }; }, authority, monotonic: () => clock });
      server = http.createServer();
      server.on("upgrade", (request, socket, head) => { if (!stream.handleUpgrade(request, socket, head)) socket.destroy(); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      port = (server.address() as AddressInfo).port;
      const attempts = Array.from({ length: 65 }, (_, index) => open(`s${index}`, `bbbbbbbb-bbbb-4bbb-8bbb-${String(index).padStart(12, "0")}`).then(() => "open", (error: Error) => error.message));
      await vi.waitFor(() => expect(authentications).toBe(64));
      release();
      const results = await Promise.all(attempts);
      expect(results.filter(result => result === "status 503")).toHaveLength(1);
      expect(authentications).toBe(64);
    });
  });
  describe("A2 wake coverage", () => {
    const shadow = async () => { await stop(); await start(undefined, { wakes: "shadow" }); };
    const census = () => { stream.close(); return log.filter(line => line.startsWith("[account-stream] minute")).at(-1); };
    const notify = async (client: Client, revision: number) => {
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", revision));
      await vi.waitFor(() => expect(messages(client).some(value => (value as { revision: number }).revision === revision)).toBe(true));
    };

    it("ignores the sign-in and scope channels while off, and its census line is unchanged", async () => {
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      stream.notice("zeros_sign_in", `u:${PERSON}`);
      stream.notice("zeros_security_stream_scope", PERSON);
      await notify(client, 2);
      expect(authority.calls).toHaveLength(1);
      expect(census()).not.toContain("wakes=");
    });

    it("still releases on the 5 s proof, and counts what a 60 s proof would have skipped", async () => {
      await shadow();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      await notify(client, 2);
      clock += 5_001;
      await notify(client, 3);
      // The second read's proof is 5 s old here but the subscribe read's is past 60 s for neither: both are hits.
      clock += 60_001;
      await notify(client, 4);
      expect(authority.calls).toHaveLength(4);
      expect(log.filter(line => line.includes("shadow mismatch"))).toEqual([]);
      expect(census()).toContain(" wakes=shadow hits=2 loads=1 mismatches=0 aged=0 ");
    });

    it("wakes on the sign-in and scope channels: the next notice waits for a read even inside 5 s, and is a load", async () => {
      await shadow();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      stream.notice("zeros_sign_in", `u:${PERSON}`);
      await notify(client, 2);
      stream.notice("zeros_security_stream_scope", PERSON);
      await notify(client, 3);
      // Another person's change and a row with no person name no one here; a payload it cannot read names everyone.
      stream.notice("zeros_sign_in", "u:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
      stream.notice("zeros_sign_in", "");
      await notify(client, 4);
      expect(authority.calls).toHaveLength(3);
      stream.notice("zeros_sign_in", "u:not-a-person");
      await notify(client, 5);
      stream.notice("zeros_security_stream_scope", "not-a-person");
      await notify(client, 6);
      expect(authority.calls).toHaveLength(5);
      expect(census()).toContain(" hits=0 loads=4 mismatches=0 ");
    });

    it("logs a mismatch with its inputs when a skipped read would have narrowed access without a wake", async () => {
      await shadow();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      authority.grants.set(W1, { organizationId: ORG, history: false, receipts: true });
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(log).toContain("[account-stream] shadow mismatch kind=workspace age_ms=5001 inputs=membership"));
      // The live rule read, so nothing the grant no longer allows went out.
      expect(messages(client)).toEqual([]);
      expect(authority.diagnosed).toEqual([W1]);
      expect(census()).toContain(" hits=1 loads=0 mismatches=1 aged=0 ");
    });

    it("counts a narrowing that only a seat hold or Pro end explains as aged, and a revoked session as kind=session", async () => {
      await shadow();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      authority.diagnosis = ["hold"];
      authority.grants.delete(W1);
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await vi.waitFor(() => expect(log).toContain("[account-stream] shadow aged kind=workspace age_ms=5001 inputs=hold"));
      const other = await open("mac-b");
      await subscribe(other, [W2]);
      clock += 5_001;
      authority.diagnosis = ["session"];
      authority.revoked.add("mac-b");
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 2));
      expect(await other.closed).toMatchObject({ code: 4001 });
      await vi.waitFor(() => expect(log).toContain("[account-stream] shadow mismatch kind=session age_ms=5001 inputs=session"));
      expect(census()).toContain(" mismatches=1 aged=1 ");
    });

    it("is not a mismatch when a wake overlapping the read names the change", async () => {
      await shadow();
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      authority.during = () => { authority.grants.delete(W1); stream.notice("zeros_cloud_v2_authorization", `w:${W1}`); };
      stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
      await frame(client, "removed");
      expect(log.filter(line => line.includes("shadow "))).toEqual([]);
      expect(census()).toContain(" hits=1 loads=0 mismatches=0 aged=0 ");
    });

    it("treats the provider session's end as a deadline: a proof past it is a load", async () => {
      await shadow();
      authority.endsAt = wall + 10_000;
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      clock += 5_001;
      await notify(client, 2);
      clock += 5_001; wall += 10_000;
      await notify(client, 3);
      expect(census()).toContain(" hits=1 loads=1 ");
    });

    describe("on", () => {
      const on = async () => { await stop(); await start(undefined, { wakes: "on" }); };
      /** A notice whose release needs a read: it waits until the read answers. */
      const held = async (client: Client, revision: number) => {
        const before = authority.calls.length;
        await notify(client, revision);
        expect(authority.calls.length).toBe(before + 1);
      };

      it("releases under a proof up to 60 s old with no read, counting what the 5 s window would have held", async () => {
        await on();
        const client = await open("mac-a");
        await subscribe(client, [W1]);
        clock += 30_000;
        await notify(client, 2);
        clock += 30_000;
        await notify(client, 3);
        expect(authority.calls).toHaveLength(1);
        clock += 1;
        await held(client, 4);
        expect(census()).toContain(" wakes=on extended=2 ");
      });

      it("reads before the next notice after any wake that names the person, the workspace or its organization", async () => {
        await on();
        const client = await open("mac-a");
        await subscribe(client, [W1]);
        clock += 10_000;
        let revision = 1;
        for (const [channel, payload] of [["zeros_sign_in", `u:${PERSON}`], ["zeros_security_stream_scope", PERSON],
          ["zeros_cloud_v2_authorization", `u:${PERSON}`], ["zeros_cloud_v2_authorization", `w:${W1}`],
          ["zeros_cloud_v2_authorization", `o:${ORG}`], ["zeros_security_event", "7"]] as const) {
          stream.notice(channel, payload);
          await held(client, ++revision);
        }
        // A wake for someone else, another workspace or another organization reads nothing.
        for (const [channel, payload] of [["zeros_sign_in", "u:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
          ["zeros_cloud_v2_authorization", `w:${W2}`], ["zeros_cloud_v2_authorization", "o:cccccccc-cccc-4ccc-8ccc-cccccccccccc"]] as const) {
          const before = authority.calls.length;
          stream.notice(channel, payload);
          await notify(client, ++revision);
          expect(authority.calls.length, `${channel} ${payload}`).toBe(before);
        }
      });

      it("removes the workspace, or closes the socket, on the read a wake forces: nothing is released first", async () => {
        await on();
        const client = await open("mac-a");
        await subscribe(client, [W1, W2]);
        clock += 10_000;
        authority.grants.delete(W1);
        stream.notice("zeros_cloud_v2_authorization", `o:${ORG}`);
        stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
        await frame(client, "removed");
        expect(messages(client)).toEqual([]);
        authority.revoked.add("mac-a");
        stream.notice("zeros_sign_in", `u:${PERSON}`);
        stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W2, "a", 2));
        expect(await client.closed).toMatchObject({ code: 4001 });
        expect(messages(client)).toEqual([]);
      });

      it("reads past the provider session's end, after a renewal, and after the LISTEN session was lost", async () => {
        await stop(); await start(undefined, { wakes: "on", renew: async () => ({ user: { ...user("mac-a"),
          authentication: { ...user("mac-a").authentication, tokenExpiresAt: Math.floor(wall / 1000) + 7_200 } } }) });
        authority.endsAt = wall + 20_000;
        const client = await open("mac-a");
        await subscribe(client, [W1]);
        clock += 10_000; wall += 20_000;
        await held(client, 2);
        authority.endsAt = null;
        await notify(client, 3);
        // The renewal's proof carries no session end: the next notice reads.
        client.ws.send(JSON.stringify({ type: "renew", id: "r", token: "t" }));
        await frame(client, "renewed");
        clock += 10_000;
        await held(client, 4);
        stream.notifications(false); stream.notifications(true);
        await frame(client, "state");
      });

      it("drops a delta read whose proof a wake named while it was in flight, as the window does", async () => {
        await stop(); await start(undefined, { wakes: "on", delta: { read: (...args) => delta.read(...args) } });
        const client = await open("mac-a");
        await subscribe(client, [W1]);
        client.ws.send(JSON.stringify({ type: "watch", id: "w", workspaceId: W1, chatId: "a", revision: 1 }));
        await vi.waitFor(() => expect(client.frames.some(value => value.type === "watched")).toBe(true));
        clock += 10_000;
        let release!: () => void;
        delta.gate = new Promise(resolve => { release = resolve; });
        stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", 2));
        await vi.waitFor(() => expect(delta.calls).toHaveLength(1));
        authority.grants.delete(W1);
        stream.notice("zeros_cloud_v2_authorization", `w:${W1}`);
        delta.gate = null; release();
        await frame(client, "removed");
        expect(client.frames.filter(value => value.type === "delta" || value.type === "messages")).toEqual([]);
      });
    });
  });
});
