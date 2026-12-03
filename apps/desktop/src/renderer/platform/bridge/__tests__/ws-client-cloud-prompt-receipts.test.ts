import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CLOUD_PROMPT_RECEIPTS_PROTOCOL } from "@zeros/protocol/cloud-v2-prompts";
const EXPLICIT_WAKE = "zeros.cloud.v2.explicit-wake";
import { RuntimeClient, type RuntimeClientEnvironment, type RuntimeTransportSocket } from "../runtime-client";
import { resetCloudConnectBackoffForTests } from "../cloud-connect-backoff";

class Socket implements RuntimeTransportSocket {
  readyState = 0;
  /** The subprotocol the relay selected in the handshake. */
  protocol = CLOUD_PROMPT_RECEIPTS_PROTOCOL;
  sent: Record<string, any>[] = [];
  onopen: RuntimeTransportSocket["onopen"] = null;
  onclose: RuntimeTransportSocket["onclose"] = null;
  onmessage: RuntimeTransportSocket["onmessage"] = null;
  onerror: RuntimeTransportSocket["onerror"] = null;
  send(text: string) { this.sent.push(JSON.parse(text)); }
  open() { this.readyState = 1; this.onopen?.({} as Event); }
  close(code = 1000, reason = "") { this.readyState = 3; this.onclose?.({ code, reason } as CloseEvent); }
  frame(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) } as MessageEvent); }
  answer(request: Record<string, any>) {
    this.frame({ id: `reply-${request.id}`, timestamp: Date.now(), source: "engine",
      type: "WORKSPACE_RESPONSE", requestId: request.id, op: request.op, result: { workspaces: [] } });
  }
  renewals() { return this.sent.filter(message => message.type === "CLOUD_CONNECTION_RENEW"); }
}

const clients: RuntimeClient[] = [];
const ticket = (n: number) => `zw2c_${String(n).padStart(43, "t")}`;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); resetCloudConnectBackoffForTests(); vi.spyOn(Math, "random").mockReturnValue(1); });
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture(options: { renew?: boolean } = {}) {
  const sockets: Socket[] = [], offers: Array<string[] | undefined> = [];
  const target = {
    kind: "cloud" as const, channel: "v2-websocket" as const,
    runtimeId: "11111111-1111-4111-8111-111111111111", organizationId: "22222222-2222-4222-8222-222222222222",
    workspaceId: "33333333-3333-4333-8333-333333333333", engineInstanceId: "44444444-4444-4444-8444-444444444444",
    generation: 1, authorityEpoch: 1, connectionSequence: 1, expiresAt: Date.now() + 60_000,
    url: "wss://api.example.test/v2/cloud/workspaces/33333333-3333-4333-8333-333333333333/bridge",
    protocols: ["zeros.cloud.v2", `ticket.${ticket(0)}`] as ["zeros.cloud.v2", string],
  };
  const logger = { warn: vi.fn(), error: vi.fn() };
  const environment: RuntimeClientEnvironment = {
    controlPlaneOrigin: "https://api.example.test", allowHttpLoopback: false,
    createWebSocket: (_url, protocols) => { offers.push(protocols); const socket = new Socket(); sockets.push(socket); return socket as unknown as globalThis.WebSocket; },
    resolveEnginePort: async () => 29920, resolveEngineToken: async () => "synthetic",
    invalidateEnginePort() {}, invalidateEngineToken() {}, getAuthAccessToken: () => null, logger,
  };
  const refresh = vi.fn(async (current: any) => ({ ...current, connectionSequence: current.connectionSequence + 1, expiresAt: Date.now() + 60_000 }));
  let minted = 0;
  // Each mint presents a bearer that expires 5 min after it was minted.
  const renew = vi.fn(async (_notExpiringBefore: number) => ({ ticket: ticket(++minted), tokenExpiresAt: Date.now() + 300_000 }));
  const client = new RuntimeClient(target, { environment, refreshCloudConnectionTarget: refresh,
    ...(options.renew === false ? {} : { renewCloudConnectionTicket: renew }) });
  clients.push(client);
  const ready = async (socket: Socket) => {
    socket.open(); socket.answer(socket.sent.find(message => message.op === "workspace.list")!);
    await vi.advanceTimersByTimeAsync(0); expect(client.status).toBe("connected");
  };
  const auth = (socket: Socket, expiresIn = 300_000) => {
    const now = Date.now();
    socket.frame({ type: "CLOUD_CONNECTION_AUTH", expiresAt: now + expiresIn, refreshAt: now + 0.6 * expiresIn, retryUntil: now + 0.9 * expiresIn });
    return now + expiresIn;
  };
  return { client, sockets, offers, refresh, renew, ready, auth, logger };
}

it("offers the receipt-capable explicit-wake subprotocol beside plain explicit wake on every cloud connection", async () => {
  const h = fixture({ renew: false }); await h.client.connect();
  expect(CLOUD_PROMPT_RECEIPTS_PROTOCOL).toBe("zeros.cloud.v2.explicit-wake.prompt-receipts-v1");
  expect(h.offers[0]).toEqual(expect.arrayContaining([EXPLICIT_WAKE, CLOUD_PROMPT_RECEIPTS_PROTOCOL]));
});

it("ignores receipt frames on a socket an older relay selected, without handing them to bridge subscribers", async () => {
  const h = fixture(); await h.client.connect();
  h.sockets[0].protocol = EXPLICIT_WAKE;
  await h.ready(h.sockets[0]);
  const bridge = vi.fn(), receipts = vi.fn();
  h.client.on("CLOUD_PROMPT_RECEIPT", bridge); h.client.on("CLOUD_PROMPT_RECEIPTS", bridge);
  h.client.onPromptReceipts(receipts);
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPTS", state: "live" });
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: 9, epoch: "0", userMessageId: "one", sequence: "1", state: "completed", cancelRequested: false });
  expect(h.client.promptReceiptsLive).toBe(false);
  expect(receipts).not.toHaveBeenCalled(); expect(bridge).not.toHaveBeenCalled();
});

it("keeps receipt frames in the transport, reports the stream live only on its own socket, and resets on close", async () => {
  const h = fixture(); await h.client.connect(); await h.ready(h.sockets[0]);
  const bridge = vi.fn(), receipts = vi.fn();
  h.client.on("CLOUD_PROMPT_RECEIPT", bridge); h.client.on("CLOUD_PROMPT_RECEIPTS", bridge);
  h.client.onPromptReceipts(receipts);
  expect(h.client.promptReceiptsLive).toBe(false);
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPTS", state: "live" });
  expect(h.client.promptReceiptsLive).toBe(true);
  const frame = { type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: 2, epoch: "0", userMessageId: "one", sequence: "1", state: "accepted", cancelRequested: false };
  h.sockets[0].frame(frame);
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: 0, epoch: "0" });
  expect(receipts.mock.calls.map(([value]) => value)).toEqual([{ type: "CLOUD_PROMPT_RECEIPTS", state: "live" }, frame]);
  expect(bridge).not.toHaveBeenCalled();
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPTS", state: "paused" });
  expect(h.client.promptReceiptsLive).toBe(false);
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPTS", state: "resync" });
  expect(h.client.promptReceiptsLive).toBe(true);
  h.sockets[0].close(1006);
  expect(h.client.promptReceiptsLive).toBe(false);
});

it("numbers each live stream uniquely: resync, pause and a new socket all start another", async () => {
  const h = fixture(); await h.client.connect(); await h.ready(h.sockets[0]);
  expect(h.client.promptReceiptStream).toBeUndefined();
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPTS", state: "live" });
  const first = h.client.promptReceiptStream;
  expect(first).toBeTypeOf("number");
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPTS", state: "resync" });
  const resynced = h.client.promptReceiptStream;
  expect(resynced).not.toBe(first);
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPTS", state: "paused" });
  expect(h.client.promptReceiptStream).toBeUndefined();
  h.sockets[0].frame({ type: "CLOUD_PROMPT_RECEIPTS", state: "live" });
  expect([first, resynced]).not.toContain(h.client.promptReceiptStream);
  h.sockets[0].close(1006);
  expect(h.client.promptReceiptStream).toBeUndefined();
});
