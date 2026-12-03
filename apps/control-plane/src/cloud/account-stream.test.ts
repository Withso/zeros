import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { AuthedUser } from "../auth.js";
import { ACCOUNT_STREAM_LIMITS, ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, type AccountStreamChatRevision,
  type AccountStreamServerFrame } from "./account-stream-contract.js";
import { AccountStream, type AccountStreamAuthority, type AccountStreamGrant, type AccountStreamRead } from "./account-stream.js";
import { CLOUD_V2_HISTORY_CHANNEL } from "./history-notices.js";
import { CLOUD_V2_PROMPT_RECEIPTS_CHANNEL } from "./prompt-receipts.js";

const W1 = "11111111-1111-4111-8111-111111111111", W2 = "22222222-2222-4222-8222-222222222222", W3 = "33333333-3333-4333-8333-333333333333";
const ORG = "99999999-9999-4999-8999-999999999999", PERSON = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const user = (session: string, id = PERSON): AuthedUser => ({ id, identity: { provider: "workos", subject: `sub-${id}` }, email: "a@example.com",
  displayName: null, avatarUrl: null, accountRevision: 1, accountStatus: "active", staffRole: null,
  authentication: { sessionId: session, clientKind: "desktop", authTime: null, tokenExpiresAt: null } });
const history = (workspaceId: string, chatId: string, revision: number) => JSON.stringify({ workspaceId, chatId, revision });
const receipt = (workspaceId: string, chatId: string, revision: number) => JSON.stringify({ workspaceId, chatId, revision, epoch: "1" });

class FakeAuthority implements AccountStreamAuthority {
  calls: Array<{ session: string | null; ids: string[]; baseline: boolean }> = [];
  revoked = new Set<string>();
  grants = new Map<string, AccountStreamGrant>([[W1, { organizationId: ORG, history: true, receipts: true }],
    [W2, { organizationId: ORG, history: true, receipts: true }], [W3, { organizationId: ORG, history: true, receipts: true }]]);
  chats = new Map<string, AccountStreamChatRevision[]>();
  /** Each read waits for this, when set, before answering. */
  gate: Promise<void> | null = null;
  /** Runs while a read is in flight, before it answers. */
  during: (() => void) | null = null;
  async read(reader: AuthedUser, ids: readonly string[], baseline?: { chats: number }): Promise<AccountStreamRead> {
    this.calls.push({ session: reader.authentication.sessionId, ids: [...ids].sort(), baseline: !!baseline });
    const during = this.during; this.during = null; during?.();
    if (this.gate) await this.gate;
    if (this.revoked.has(reader.authentication.sessionId!)) return { session: false, workspaces: new Map() };
    const workspaces = new Map(ids.flatMap(id => this.grants.has(id) ? [[id, this.grants.get(id)!] as const] : []));
    if (!baseline) return { session: true, workspaces };
    let named = 0;
    return { session: true, workspaces, chats: new Map([...workspaces.keys()].sort().map(id => {
      const chats = this.chats.get(id) ?? [];
      named += chats.length;
      return [id, named <= baseline.chats ? chats : null];
    })) };
  }
}

type Client = { ws: WebSocket; frames: AccountStreamServerFrame[]; closed: Promise<{ code: number; reason: string }> };

describe("account stream", () => {
  let server: http.Server, stream: AccountStream, authority: FakeAuthority, clock: number, port: number;
  let authentications = 0;
  const log: string[] = [];
  const open = (session: string, id = PERSON) => new Promise<Client>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${ACCOUNT_STREAM_PATH}`, ACCOUNT_STREAM_PROTOCOL, { headers: { authorization: `Bearer ${session}:${id}` } });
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
  const subscribe = async (client: Client, ids: string[], id = "s1") => {
    client.ws.send(JSON.stringify({ type: "subscribe", id, workspaces: ids }));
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

  const start = async (limits?: Partial<typeof ACCOUNT_STREAM_LIMITS>) => {
    stream = new AccountStream({
      authenticate: async request => {
        authentications++;
        const [session, id] = String(request.headers.authorization ?? "").replace(/^Bearer /, "").split(":");
        return session === "bad" ? { status: 401 } : { user: user(session!, id) };
      },
      authority, now: () => clock, log: line => log.push(line), ...(limits ? { limits } : {}),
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
    clock = 1_000_000; authority = new FakeAuthority(); authentications = 0; log.length = 0;
    await start();
  });
  afterEach(stop);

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
      expect(ack).toMatchObject({ workspaces: [{ workspaceId: W1, chats: [{ chatId: "a", revision: 4, queueRevision: 2 }] }], refused: [W2], more: false });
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

    it("reads the baseline again when the LISTEN session is lost during the read, dropping what was queued", async () => {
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
      expect(authority.calls).toHaveLength(2);
      expect(client.frames.map(value => value.type === "state" ? value.state : value.type)).toEqual(["ready", "paused", "resync", "subscribed"]);
      await settle(client);
      expect(messages(client)).toEqual([]);
    });

    it("reads the baseline again when the stream overflows during the read", async () => {
      authority.during = () => {
        for (let index = 0; index <= ACCOUNT_STREAM_LIMITS.queuedNotices; index++) stream.notice(CLOUD_V2_HISTORY_CHANNEL, history(W1, "a", index + 2));
      };
      const client = await open("mac-a");
      await subscribe(client, [W1]);
      expect(authority.calls).toHaveLength(2);
      expect(client.frames.map(value => value.type === "state" ? value.state : value.type)).toEqual(["ready", "resync", "subscribed"]);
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
      expect(log.at(-1)).toBe("[account-stream] minute connections=1 notices=1 rechecks=1 resyncs=0");
    });
  });
});
