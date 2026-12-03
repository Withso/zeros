import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { ACCOUNT_STREAM_SILENCE_MS, AccountStreamClient, type AccountStreamSocket, type AccountStreamStored } from "../cloud-account-stream/client";
import { accountStreamProves, type AccountStreamNotice, type AccountStreamState } from "../../shared/cloud-account-stream";

const ORG = "99999999-9999-4999-8999-999999999999";
const ws = (index: number) => `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`;
const W1 = ws(1), W2 = ws(2), W3 = ws(3);

class FakeSocket extends EventEmitter implements AccountStreamSocket {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closed?: number; terminated = false;
  constructor(readonly url: string, readonly token: string) { super(); }
  send(data: string): void { this.sent.push(JSON.parse(data)); }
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
  const tokens: Array<string | undefined> = [];
  let issued = 0;
  const client = new AccountStreamClient({
    dial: (url, token) => { const socket = new FakeSocket(url, token); sockets.push(socket); return socket; },
    token: options.token ?? (async rejected => { tokens.push(rejected); return `token-${++issued}`; }),
    stored: target => options.stored?.(target.chatId, target.workspaceId) ?? null,
    state: state => states.push(state), notice: notice => notices.push(notice), log: line => logs.push(line),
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
  const state = () => states.at(-1) ?? { open: false, live: false, answered: [], proven: {} };
  /** Opens a socket and answers every subscribe with the given chats per workspace. */
  const connect = async (chats: Record<string, Array<{ chatId: string; revision: number; queueRevision: number | null }> | null> = {}) => {
    await flush(); socket().accept();
    socket().frame({ type: "ready", state: "live", limits: {} });
    for (const request of socket().subscribes())
      socket().frame({ type: "subscribed", id: request.id, workspaces: request.workspaces.map(workspaceId => ({ workspaceId, chats: chats[workspaceId] ?? [] })), refused: [], more: false });
  };
  return { client, sockets, states, notices, logs, tokens, advance, flush, socket, state, connect, timersPending: () => timers.size };
}

describe("account stream client in main", () => {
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

  describe("proves a chat's receipts only while open, live and named with a queue revision by the last answer", () => {
    const proves = (h: ReturnType<typeof harness>, workspaceId: string, chatId: string) => accountStreamProves(h.state(), workspaceId, chatId);
    const setup = async () => {
      const h = harness();
      h.client.follow([W1, W2, W3].map(workspaceId => ({ organizationId: ORG, workspaceId })));
      h.client.start("wss://api.example.test/s");
      await h.connect({ [W1]: [{ chatId: "a", revision: 1, queueRevision: 4 }, { chatId: "b", revision: 1, queueRevision: null }], [W2]: null });
      return h;
    };
    it("a named queue revision proves; chats: null and a null queue revision do not", async () => {
      const h = await setup();
      expect(proves(h, W1, "a")).toBe(true);
      expect(proves(h, W1, "b")).toBe(false);
      expect(proves(h, W2, "a")).toBe(false);
      expect(proves(h, W1, "new-chat")).toBe(false);
    });
    it("paused proves nothing at once; live returns it", async () => {
      const h = await setup();
      h.socket().frame({ type: "state", state: "paused" });
      expect(proves(h, W1, "a")).toBe(false);
      h.socket().frame({ type: "state", state: "live" });
      expect(proves(h, W1, "a")).toBe(true);
    });
    it("resync proves nothing until the new baseline answers", async () => {
      const h = await setup();
      const before = h.socket().subscribes().length;
      h.socket().frame({ type: "state", state: "resync" });
      expect(proves(h, W1, "a")).toBe(false);
      const again = h.socket().subscribes().slice(before);
      expect(again.flatMap(request => request.workspaces).sort()).toEqual([W1, W2, W3].sort());
      for (const request of again) h.socket().frame({ type: "subscribed", id: request.id,
        workspaces: request.workspaces.map(workspaceId => ({ workspaceId, chats: workspaceId === W1 ? [{ chatId: "a", revision: 1, queueRevision: 4 }] : [] })), refused: [], more: false });
      expect(proves(h, W1, "a")).toBe(true);
    });
    it("removed and refused prove nothing and are not asked again until the follow set changes", async () => {
      const h = harness();
      h.client.follow([W1, W2].map(workspaceId => ({ organizationId: ORG, workspaceId })));
      h.client.start("wss://api.example.test/s");
      await h.flush(); h.socket().accept();
      h.socket().frame({ type: "ready", state: "live", limits: {} });
      const [request] = h.socket().subscribes();
      h.socket().frame({ type: "subscribed", id: request!.id, workspaces: [{ workspaceId: W1, chats: [{ chatId: "a", revision: 1, queueRevision: 1 }] }], refused: [W2], more: false });
      expect(proves(h, W1, "a")).toBe(true);
      h.socket().frame({ type: "removed", workspaceId: W1 });
      expect(proves(h, W1, "a")).toBe(false);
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
      expect(h.state()).toEqual({ open: false, live: false, answered: [], proven: {} });
    });
    it("the proof waits for the final page of a paged answer", async () => {
      const h = harness();
      h.client.follow([{ organizationId: ORG, workspaceId: W1 }]);
      h.client.start("wss://api.example.test/s");
      await h.flush(); h.socket().accept();
      h.socket().frame({ type: "ready", state: "live", limits: {} });
      const [request] = h.socket().subscribes();
      h.socket().frame({ type: "subscribed", id: request!.id, workspaces: [{ workspaceId: W1, chats: [{ chatId: "a", revision: 1, queueRevision: 1 }] }], refused: [], more: true });
      expect(proves(h, W1, "a")).toBe(false);
      h.socket().frame({ type: "subscribed", id: request!.id, workspaces: [{ workspaceId: W1, chats: [{ chatId: "b", revision: 1, queueRevision: 2 }] }], refused: [], more: false });
      expect(proves(h, W1, "a") && proves(h, W1, "b")).toBe(true);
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
    expect(h.state().proven).toEqual({ [W1]: { a: 4, c: 9, d: 0 } });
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
    expect(h.logs.at(-1)).toBe("[account-stream-client] minute connects=1 subscribes=1 baseline_chats=4 notices=5 reads_caused=2 reads_avoided=2");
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
    expect(h.state()).toEqual({ open: false, live: false, answered: [], proven: {} });
  });
});
