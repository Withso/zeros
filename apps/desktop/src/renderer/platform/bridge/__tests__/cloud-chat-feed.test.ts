import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeClient, type ConnectionStatus } from "@/renderer/platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "@/renderer/platform/bridge/workspace-runtime-client";

const scope = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  root: "/home/user/Owner/repo",
  engineWorkspaceId: "local-main",
};
const clients: WorkspaceRuntimeClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.restoreAllMocks(); });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

type Row = { id: string; folder: string; title: string; updatedAt: number };
/** A worker that numbers every chat change, as SessionStore does. */
function numberedWorker() {
  let epoch = "run-1", sequence = 0;
  const chats = new Map<string, Row>(), log: string[] = [];
  const handlers = new Map<string, (message: unknown) => void>();
  const statuses = new Set<(status: ConnectionStatus) => void>();
  const ops: string[] = [];
  const change = (id: string, title?: string) => {
    if (title === undefined) chats.delete(id);
    else chats.set(id, { id, folder: scope.root, title, updatedAt: ++sequence * 10 });
    if (title === undefined) sequence++;
    log.push(id);
    return { type: "DB_CHANGED", kinds: ["chats"], chatFeed: { epoch, sequence },
      ...(title === undefined ? { chatDeletions: [id] } : { chats: [chats.get(id)] }) };
  };
  const request = vi.fn(async (message: Record<string, unknown>) => {
    const op = String(message.op);
    ops.push(op);
    const params = (message.params ?? {}) as { epoch?: string; after?: number };
    if (op === "chats.list") return { type: "WORKSPACE_RESPONSE", op, result: { chats: [...chats.values()], chatDeletions: [], chatFeed: { epoch, sequence } } };
    if (op === "chats.changes") {
      if (params.epoch !== epoch || (params.after ?? 0) > sequence) return { type: "WORKSPACE_RESPONSE", op, result: { reset: true, chatFeed: { epoch, sequence } } };
      const ids = [...new Set(log.slice(params.after))];
      return { type: "WORKSPACE_RESPONSE", op, result: { chatFeed: { epoch, sequence },
        chats: ids.flatMap(id => chats.get(id) ?? []), chatDeletions: ids.filter(id => !chats.has(id)) } };
    }
    return { type: "WORKSPACE_RESPONSE", op, result: {} };
  });
  const client = { request, status: "connected" as ConnectionStatus,
    on: (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); },
    onStatusChange: (listener: (status: ConnectionStatus) => void) => { statuses.add(listener); return () => statuses.delete(listener); } };
  const peer = { client, scope, release: () => {} } as unknown as CloudPeer;
  return {
    peer, ops, change, ids: () => [...chats.keys()].sort(),
    deliver: (frame: unknown) => handlers.get("DB_CHANGED")!(frame),
    restart: () => { epoch = "run-2"; },
    reconnect: () => { client.status = "disconnected"; for (const l of statuses) l("disconnected"); client.status = "connected"; for (const l of statuses) l("connected"); },
  };
}

async function open() {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const worker = numberedWorker();
  worker.change("a", "A1");
  const readHistory = vi.fn(async () => ({ chats: [], chatDeletions: [] }));
  const client = new WorkspaceRuntimeClient({ open: async () => worker.peer, workspaces: () => [], readHistory });
  clients.push(client);
  client.on("DB_CHANGED", () => {});
  await client.warmWorkspace(scope);
  await settle();
  worker.ops.splice(0);
  const titles = async () => Object.fromEntries(((await client.chatSnapshot("retained")).chats as Array<{ id: string; title: string }>)
    .map(chat => [chat.id.split(":").at(-1)!.split("/").at(-1), chat.title]));
  return { worker, client, titles };
}

it("reads nothing more when every numbered change arrives in order", async () => {
  const { worker, titles } = await open();
  worker.deliver(worker.change("a", "A2"));
  worker.deliver(worker.change("b", "B1"));
  await settle();
  expect(await titles()).toEqual({ a: "A2", b: "B1" });
  expect(worker.ops).toEqual([]);
});

it("asks only for the changes after its last number when one is missed", async () => {
  const { worker, titles } = await open();
  worker.deliver(worker.change("a", "A2"));
  worker.change("b", "B1"); // never delivered, e.g. held by the relay
  worker.deliver(worker.change("c", "C1"));
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A2", b: "B1", c: "C1" }));
  expect(worker.ops).toEqual(["chats.changes"]);
  // Back in order: the next change needs no read.
  worker.deliver(worker.change("a", "A3"));
  await settle();
  expect(await titles()).toEqual({ a: "A3", b: "B1", c: "C1" });
  expect(worker.ops).toEqual(["chats.changes"]);
});

it("catches up after a reconnect from its last number instead of re-reading the list", async () => {
  const { worker, titles } = await open();
  worker.change("b", "B1"); worker.change("a", "A2"); // changed while this Mac was away
  worker.reconnect();
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A2", b: "B1" }));
  expect(worker.ops).toEqual(["chats.changes"]);
});

it("reads the whole list once when the worker restarted", async () => {
  const { worker, titles } = await open();
  worker.restart();
  worker.deliver(worker.change("b", "B1"));
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A1", b: "B1" }));
  expect(worker.ops).toEqual(["chats.changes", "chats.list"]);
  worker.deliver(worker.change("b", "B2"));
  await settle();
  expect(await titles()).toEqual({ a: "A1", b: "B2" });
  expect(worker.ops).toEqual(["chats.changes", "chats.list"]);
});

it("never lets a change it already has undo a newer one", async () => {
  const { worker, titles } = await open();
  const late = worker.change("a", "A2");
  worker.change("a", "A3");
  worker.reconnect();
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A3" }));
  // The older notification arrives after the catch-up already covered it.
  worker.deliver(late);
  await settle();
  expect(await titles()).toEqual({ a: "A3" });
});

it("removes a deleted chat from a numbered change", async () => {
  const { worker, titles } = await open();
  worker.deliver(worker.change("a"));
  await settle();
  expect(await titles()).toEqual({});
  expect(worker.ops).toEqual([]);
});

it("reads the whole list once after reconnecting to an older runtime that does not number changes", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  request.mockImplementation(async (message: Record<string, unknown>) => {
    if (message.op === "chats.changes") { worker.ops.push("chats.changes"); return { type: "WORKSPACE_ERROR", op: message.op, code: "UNSUPPORTED", message: "Unsupported" }; }
    const reply = await numbered(message) as { result?: Record<string, unknown> };
    if (reply.result) delete reply.result.chatFeed;
    return reply;
  });
  worker.change("a", "A2");
  worker.reconnect();
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A2" }));
  await settle();
  expect(worker.ops).toEqual(["chats.changes", "chats.list"]);
});

it("still catches up after a reconnect while an earlier catch-up was failing", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  let fail!: (error: Error) => void;
  request.mockImplementationOnce(async (message: Record<string, unknown>) => {
    worker.ops.push(String(message.op));
    return new Promise((_, reject) => { fail = reject; });
  });
  worker.change("b", "B1");
  worker.deliver(worker.change("c", "C1")); // a gap: its catch-up hangs on the dropping connection
  await vi.waitFor(() => expect(worker.ops).toEqual(["chats.changes"]));
  request.mockImplementation(numbered);
  worker.change("a", "A2");
  worker.reconnect();
  fail(new Error("Connection closed"));
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A2", b: "B1", c: "C1" }));
});

it("keeps a change that arrives while a catch-up reply computed before it is in flight", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  let release!: () => void;
  request.mockImplementationOnce(async (message: Record<string, unknown>) => {
    const reply = await numbered(message); // the worker answers now; the reply is delivered later
    await new Promise<void>(resolve => { release = resolve; });
    return reply;
  });
  worker.change("b", "B1");
  worker.deliver(worker.change("c", "C1"));
  await vi.waitFor(() => expect(worker.ops).toEqual(["chats.changes"]));
  worker.deliver(worker.change("c", "C2"));
  release();
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A1", b: "B1", c: "C2" }));
  await settle();
  expect(await titles()).toEqual({ a: "A1", b: "B1", c: "C2" });
  expect(worker.ops).toEqual(["chats.changes"]);
});

it("does not trust a catch-up reply older than changes it had to drop past the bound", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  let release!: () => void;
  request.mockImplementationOnce(async (message: Record<string, unknown>) => {
    const reply = await numbered(message);
    await new Promise<void>(resolve => { release = resolve; });
    return reply;
  });
  worker.change("b", "B1");
  worker.deliver(worker.change("c", "C1"));
  await vi.waitFor(() => expect(worker.ops).toEqual(["chats.changes"]));
  // A newer B, then more waiting changes than are kept: B's own change is dropped from the waiting list.
  worker.deliver(worker.change("b", "B2"));
  for (let index = 0; index < 257; index++) worker.deliver(worker.change(`other-${index}`, "Other"));
  release();
  await vi.waitFor(async () => expect((await titles()).b).toBe("B2"));
  await settle();
  expect((await titles()).b).toBe("B2");
  expect(worker.ops).toContain("chats.list");
});

it("keeps catching up while each round still leaves a newer gap", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  let rounds = 0;
  request.mockImplementation(async (message: Record<string, unknown>) => {
    const reply = await numbered(message);
    // While each reply travels, one more change is missed and the one after it arrives.
    if (message.op === "chats.changes" && rounds < 4) {
      rounds++;
      worker.change(`missed-${rounds}`, "Missed");
      worker.deliver(worker.change(`seen-${rounds}`, "Seen"));
    }
    return reply;
  });
  worker.change("b", "B1");
  worker.deliver(worker.change("c", "C1"));
  // Whatever rounds it takes, it ends holding every chat the worker has, with no gap left behind.
  await vi.waitFor(async () => { expect(rounds).toBeGreaterThan(2); expect(Object.keys(await titles()).sort()).toEqual(worker.ids()); }, { timeout: 2000 });
  await settle();
  expect(Object.keys(await titles()).sort()).toEqual(worker.ids());
});

it("bounds and paces whole-list retries when every reply predates a dropped change", async () => {
  const { worker } = await open();
  vi.useFakeTimers();
  try {
    const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
    const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
    // A list that always answers from before the flood, as no real worker would. Each reply waits a timer
    // turn, so a retry regression shows up as a count instead of starving the timers that end the test.
    request.mockImplementation(async (message: Record<string, unknown>) => {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (message.op === "chats.changes") { worker.ops.push("chats.changes"); return { type: "WORKSPACE_RESPONSE", op: message.op, result: { reset: true, chatFeed: { epoch: "run-1", sequence: 1 } } }; }
      const reply = await numbered(message) as { result?: { chatFeed?: { epoch: string; sequence: number } } };
      if (message.op === "chats.list" && reply.result?.chatFeed) reply.result.chatFeed = { ...reply.result.chatFeed, sequence: 1 };
      return reply;
    });
    const lists = () => worker.ops.filter(op => op === "chats.list").length;
    worker.change("b", "B1");
    for (let index = 0; index < 258; index++) worker.deliver(worker.change(`other-${index}`, "Other"));
    await vi.advanceTimersByTimeAsync(10);
    // Paced: no second whole-list read within the first retry pause.
    expect(lists()).toBe(1);
    await vi.advanceTimersByTimeAsync(240);
    expect(lists()).toBe(1);
    // Backing off (250 ms doubling to 30 s): a handful in the first minute, then at most one per 30 s.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lists()).toBeGreaterThan(3);
    expect(lists()).toBeLessThanOrEqual(10);
    const minute = lists();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lists() - minute).toBeLessThanOrEqual(2);
  } finally { vi.useRealTimers(); }
});

it("cancels a pending whole-list retry when its connection closes", async () => {
  const { worker, client } = await open();
  vi.useFakeTimers();
  try {
    const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
    const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
    request.mockImplementation(async (message: Record<string, unknown>) => {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (message.op === "chats.changes") return { type: "WORKSPACE_RESPONSE", op: message.op, result: { reset: true, chatFeed: { epoch: "run-1", sequence: 1 } } };
      const reply = await numbered(message) as { result?: { chatFeed?: { epoch: string; sequence: number } } };
      if (message.op === "chats.list" && reply.result?.chatFeed) reply.result.chatFeed = { ...reply.result.chatFeed, sequence: 1 };
      return reply;
    });
    worker.change("b", "B1");
    for (let index = 0; index < 258; index++) worker.deliver(worker.change(`other-${index}`, "Other"));
    await vi.advanceTimersByTimeAsync(10);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const peer = (client as unknown as { peers: Map<string, { chatCatchUp?: Promise<void> }> }).peers.values().next().value!;
    const requests = request.mock.calls.length;
    client.clearCloudConnections();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(peer.chatCatchUp).toBeUndefined();
    // Nothing left to wake it: no request after retirement, however long it waits.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request.mock.calls.length).toBe(requests);
  } finally { vi.useRealTimers(); }
});

it("keeps repairing a gap left after a whole-list read until the missing change appears, with no further notice", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  let release!: () => void;
  request.mockImplementation(async (message: Record<string, unknown>) => {
    const reply = await numbered(message);
    if (message.op === "chats.list") await new Promise<void>(resolve => { release = resolve; });
    return reply;
  });
  // A new worker run forces a whole-list read; its reply is computed now and delivered later.
  worker.restart();
  worker.deliver(worker.change("x", "X1"));
  await vi.waitFor(() => expect(worker.ops).toContain("chats.list"));
  request.mockImplementation(numbered);
  worker.change("b", "B1"); // missed
  worker.deliver(worker.change("c", "C1")); // arrives before the list reply
  release();
  // Quiet from here: no more changes, notices or reconnects.
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A1", b: "B1", c: "C1", x: "X1" }), { timeout: 3000 });
});

it("retries a failed gap repair while the connection stays up", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  request.mockImplementationOnce(async () => { throw new Error("Request timed out"); });
  worker.change("b", "B1"); // missed
  worker.deliver(worker.change("c", "C1"));
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A1", b: "B1", c: "C1" }), { timeout: 3000 });
  expect(request.getMockImplementation()).toBe(numbered);
});


it("retries a reconnect's catch-up that fails, until the copy has what changed while away", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  worker.change("b", "B1"); worker.change("a", "A2"); // made while this Mac's link was down
  request.mockImplementationOnce(async () => { throw new Error("Request timed out"); });
  worker.reconnect();
  // Quiet from here: no notices, no further reconnect.
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A2", b: "B1" }), { timeout: 3000 });
});

describe("paced gap repair", () => {
  async function failing() {
    const opened = await open();
    const request = (opened.worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
    const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
    let failures = Infinity;
    request.mockImplementation(async (message: Record<string, unknown>) => {
      if (message.op === "chats.changes" && failures-- > 0) { opened.worker.ops.push("chats.changes"); throw new Error("Request failed"); }
      return numbered(message);
    });
    return { ...opened, heal: () => { failures = 0; }, changes: () => opened.worker.ops.filter(op => op === "chats.changes").length };
  }

  it("is not bypassed by ordinary notices while a retry waits", async () => {
    const { worker, changes } = await failing();
    vi.useFakeTimers();
    try {
      worker.change("b", "B1"); // missed
      // Each notice lands after the previous repair already failed fast, while its paced retry waits.
      for (let index = 0; index < 16; index++) { worker.deliver(worker.change(`n${index}`, "N")); await vi.advanceTimersByTimeAsync(0); }
      expect(changes()).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("stops waiting once the missing notice itself fills the gap", async () => {
    const { worker, changes } = await failing();
    vi.useFakeTimers();
    try {
      const missing = worker.change("b", "B1");
      worker.deliver(worker.change("c", "C1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(changes()).toBe(1);
      worker.deliver(missing); // arrives late, in full
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(changes()).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("still repairs after many failures, and repairs a later gap afresh", async () => {
    const { worker, titles, heal, changes } = await failing();
    vi.useFakeTimers();
    try {
      worker.change("b", "B1");
      worker.deliver(worker.change("c", "C1"));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(changes()).toBeGreaterThan(5);
      heal();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await titles()).toEqual({ a: "A1", b: "B1", c: "C1" });
      // A new, independent gap starts its own repair at once.
      const before = changes();
      worker.change("d", "D1");
      worker.deliver(worker.change("e", "E1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(changes()).toBe(before + 1);
      expect(await titles()).toEqual({ a: "A1", b: "B1", c: "C1", d: "D1", e: "E1" });
    } finally { vi.useRealTimers(); }
  });
});

it("does not let a catch-up from before a reconnect discharge that reconnect", async () => {
  const { worker, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  let release!: () => void;
  request.mockImplementationOnce(async (message: Record<string, unknown>) => {
    const reply = await numbered(message);
    await new Promise<void>(resolve => { release = resolve; });
    return reply;
  });
  worker.change("b", "B1");
  worker.deliver(worker.change("c", "C1")); // a gap: its catch-up reply is computed now, delivered later
  await vi.waitFor(() => expect(worker.ops).toEqual(["chats.changes"]));
  worker.change("a", "A2"); // made while this Mac's link was down
  request.mockImplementationOnce(async () => { throw new Error("Request timed out"); }); // the reconnect's own read fails
  worker.reconnect();
  release();
  await vi.waitFor(async () => expect((await titles()).a).toBe("A2"), { timeout: 3000 });
});

it("tells open transcripts to re-read once a reconnect's catch-up finally succeeds", async () => {
  const { worker, client } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const published: Array<{ kinds: string[] }> = [];
  client.on("DB_CHANGED", message => published.push(message as unknown as { kinds: string[] }));
  request.mockImplementationOnce(async () => { throw new Error("Request timed out"); });
  // Only a transcript changed while away: the chat list itself is unchanged.
  worker.reconnect();
  await vi.waitFor(() => expect(published.some(message => message.kinds.includes("messages"))).toBe(true), { timeout: 3000 });
});

it("handles two reconnects close together with one catch-up and one refresh for the latest", async () => {
  const { worker, client, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  const published: Array<{ kinds: string[] }> = [];
  client.on("DB_CHANGED", message => published.push(message as unknown as { kinds: string[] }));
  let release!: () => void;
  request.mockImplementationOnce(async (message: Record<string, unknown>) => {
    const reply = await numbered(message);
    await new Promise<void>(resolve => { release = resolve; });
    return reply;
  });
  worker.reconnect();
  await vi.waitFor(() => expect(worker.ops).toEqual(["chats.changes"]));
  worker.change("a", "A2");
  worker.reconnect();
  release();
  await vi.waitFor(async () => expect((await titles()).a).toBe("A2"));
  // Settled: no catch-up running and no repair waiting, so no further request or refresh can come.
  const peer = (client as unknown as { peers: Map<string, { chatCatchUp?: unknown; chatRepairTimer?: unknown }> }).peers.values().next().value!;
  await vi.waitFor(() => { expect(peer.chatCatchUp).toBeUndefined(); expect(peer.chatRepairTimer).toBeUndefined(); });
  expect(worker.ops).toEqual(["chats.changes", "chats.changes"]);
  expect(published.filter(message => message.kinds.includes("messages"))).toHaveLength(1);
});

it("publishes the all-kinds refresh only for the latest of two overlapping reconnects, even when the first changed a row", async () => {
  const { worker, client, titles } = await open();
  const request = (worker.peer.client as unknown as { request: ReturnType<typeof vi.fn> }).request;
  const numbered = request.getMockImplementation()! as (message: Record<string, unknown>) => Promise<unknown>;
  const published: Array<{ kinds: string[] }> = [];
  client.on("DB_CHANGED", message => published.push(message as unknown as { kinds: string[] }));
  worker.change("a", "A2"); // missed before the first reconnect: the first round's reply changes a row
  let release!: () => void;
  request.mockImplementationOnce(async (message: Record<string, unknown>) => {
    const reply = await numbered(message);
    await new Promise<void>(resolve => { release = resolve; });
    return reply;
  });
  worker.reconnect();
  await vi.waitFor(() => expect(worker.ops).toEqual(["chats.changes"]));
  worker.change("b", "B1");
  worker.reconnect();
  release();
  await vi.waitFor(async () => expect(await titles()).toEqual({ a: "A2", b: "B1" }));
  // Settled: no catch-up running and no repair waiting, so no further request or refresh can come.
  const peer = (client as unknown as { peers: Map<string, { chatCatchUp?: unknown; chatRepairTimer?: unknown }> }).peers.values().next().value!;
  await vi.waitFor(() => { expect(peer.chatCatchUp).toBeUndefined(); expect(peer.chatRepairTimer).toBeUndefined(); });
  expect(published.filter(message => message.kinds.includes("messages"))).toHaveLength(1);
});

it("passes an applied change's worker number to listeners, for paint traces", async () => {
  const { worker, client } = await open();
  const emitted: Array<Record<string, unknown>> = [];
  client.on("DB_CHANGED", message => emitted.push(message as unknown as Record<string, unknown>));
  const notice = worker.change("a", "A2");
  worker.deliver(notice);
  expect(emitted.at(-1)).toMatchObject({ chatChangeSource: "delta", chatChangeFeed: notice.chatFeed });
});

it("gives no change number to a late notice the copy already covers, so it is not traced as painted", async () => {
  const { worker, client, titles } = await open();
  const late = worker.change("a", "A2");
  worker.reconnect(); // the catch-up covers the change before its notice arrives
  await vi.waitFor(async () => expect((await titles()).a).toBe("A2"));
  const emitted: Array<Record<string, unknown>> = [];
  client.on("DB_CHANGED", message => emitted.push(message as unknown as Record<string, unknown>));
  worker.deliver(late);
  expect(emitted.at(-1)).not.toHaveProperty("chatChangeFeed");
});

describe("an older worker that does not number chat changes", () => {
  it("repairs a burst of notices with one whole-list read in flight and one after it, republishing the list only", async () => {
    vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
    const handlers = new Map<string, (message: unknown) => void>(), ops: string[] = [];
    let title = "A0", gate: (() => void) | undefined, holding = false;
    const request = vi.fn(async (message: Record<string, unknown>) => {
      const op = String(message.op);
      ops.push(op);
      if (op !== "chats.list") return { type: "WORKSPACE_RESPONSE", op, result: {} };
      const reply = { type: "WORKSPACE_RESPONSE", op, result: { chats: [{ id: "a", folder: scope.root, title, updatedAt: 1 }], chatDeletions: [] } };
      if (holding) await new Promise<void>(resolve => { gate = resolve; });
      return reply;
    });
    const peer = { client: { request, status: "connected" as ConnectionStatus, onStatusChange: () => () => {},
      on: (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); } },
    scope, release: () => {} } as unknown as CloudPeer;
    const client = new WorkspaceRuntimeClient({ open: async () => peer, workspaces: () => [], readHistory: vi.fn(async () => ({ chats: [], chatDeletions: [] })) });
    clients.push(client);
    const published: unknown[] = [];
    client.on("DB_CHANGED", message => published.push((message as { kinds?: unknown }).kinds));
    await client.warmWorkspace(scope);
    await settle();
    ops.splice(0); published.splice(0); holding = true;
    for (let index = 1; index <= 5; index++) {
      title = `A${index}`;
      handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"] });
    }
    await settle();
    expect(ops.filter(op => op === "chats.list")).toHaveLength(1);
    gate!(); await settle(); await settle();
    gate?.(); await settle(); await settle();
    expect(ops.filter(op => op === "chats.list")).toHaveLength(2);
    expect(published.filter(kinds => Array.isArray(kinds) && kinds.length > 1)).toEqual([]);
  });
});
