import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountStreamFollowCommand, accountStreamOffer, accountStreamSessionChanged, accountStreamStateCommand, accountStreamLiveCommand, installAccountStream } from "../cloud-account-stream/install";
import type { AccountStreamSocket } from "../cloud-account-stream/client";

const ORG = "99999999-9999-4999-8999-999999999999", W1 = "11111111-1111-4111-8111-111111111111", W2 = "22222222-2222-4222-8222-222222222222";
class Socket extends EventEmitter implements AccountStreamSocket {
  readyState = 0; sent: any[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const windowSender = (id: number) => Object.assign(new EventEmitter(), { id });
const main = windowSender(1);
afterEach(() => accountStreamOffer(null));

describe("account stream install: what a stream event can do in main", () => {
  it("removed, refused and 4001 only change what is followed and proven: they emit stream events and refresh a token, nothing else", async () => {
    const emit = vi.fn(), sockets: Socket[] = [], token = vi.fn(async (_rejected?: string) => `token-${token.mock.calls.length}`);
    installAccountStream({ emit, token, stored: () => ({ revision: 1 }), dial: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
    expect(accountStreamFollowCommand({ workspaces: [{ organizationId: ORG, workspaceId: W1 }, { organizationId: ORG, workspaceId: W2 }] }, main)).toBe(true);
    accountStreamOffer("wss://realtime.example.test/v2/cloud/account-stream");
    await flush();
    const socket = sockets[0]!;
    socket.readyState = 1; socket.emit("open");
    socket.emit("message", JSON.stringify({ type: "ready", state: "live", limits: {} }));
    const [request] = socket.sent;
    socket.emit("message", JSON.stringify({ type: "subscribed", id: request.id, workspaces: [{ workspaceId: W1, history: true, receipts: true, chats: [{ chatId: "a", revision: 1, queueRevision: 1 }] }], refused: [W2], more: false }));
    expect(accountStreamStateCommand()).toMatchObject({ open: true, live: true, answered: [W1], proven: { [W1]: { history: true, receipts: true, queues: { a: 1 } } } });
    socket.emit("message", JSON.stringify({ type: "removed", workspaceId: W1 }));
    expect(accountStreamStateCommand().proven).toEqual({});
    socket.emit("close", 4001);
    await flush(); await flush();
    expect(token.mock.calls.map(call => call[0])).toEqual([undefined, "token-1"]);
    expect(new Set(emit.mock.calls.map(call => call[0]))).toEqual(new Set(["cloud-account-stream"]));
  });

  it("live-v1: emits each changed snapshot of non-idle chats and answers a late renderer with the latest", async () => {
    const emit = vi.fn(), sockets: Socket[] = [];
    installAccountStream({ emit, token: async () => "token", stored: () => null, dial: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
    accountStreamFollowCommand({ workspaces: [{ organizationId: ORG, workspaceId: W1 }] }, main);
    accountStreamOffer("wss://realtime.example.test/v2/cloud/account-stream");
    await flush();
    const socket = sockets[0]!;
    socket.readyState = 1; socket.emit("open");
    socket.emit("message", JSON.stringify({ type: "ready", state: "live", limits: {}, features: ["live-v1"] }));
    expect(socket.sent[0]).toMatchObject({ type: "subscribe", workspaces: [W1], live: true });
    socket.emit("message", JSON.stringify({ type: "subscribed", id: socket.sent[0].id, workspaces: [{ workspaceId: W1, history: true, receipts: true,
      chats: [{ chatId: "a", revision: 1, queueRevision: 1, live: { revision: 2, state: "working", turn: { startedAt: 10 } } }] }], refused: [], more: false }));
    expect(accountStreamLiveCommand()).toEqual({ [W1]: { a: { state: "working", revision: 2, startedAt: 10 } } });
    socket.emit("message", JSON.stringify({ type: "live", workspaceId: W1, chatId: "a", revision: 3, state: "idle" }));
    expect(accountStreamLiveCommand()).toEqual({});
    expect(emit.mock.calls.filter(call => call[0] === "cloud-account-live").map(call => call[1])).toEqual([
      { [W1]: { a: { state: "working", revision: 2, startedAt: 10 } } }, {}]);
  });

  it("refuses a malformed follow set", () => {
    expect(accountStreamFollowCommand({ workspaces: [{ organizationId: ORG, workspaceId: "nope" }] }, main)).toBe(false);
    expect(accountStreamFollowCommand({ workspaces: [], extra: true }, main)).toBe(false);
  });

  it("follows the union of every window's set, steady while two windows differ, and drops a closed window's set", async () => {
    const sockets: Socket[] = [];
    installAccountStream({ emit: vi.fn(), token: async () => "token", stored: () => null, dial: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
    const other = windowSender(2), target = (workspaceId: string) => ({ organizationId: ORG, workspaceId });
    accountStreamFollowCommand({ workspaces: [target(W1)] }, main);
    accountStreamFollowCommand({ workspaces: [target(W2)] }, other);
    accountStreamOffer("wss://realtime.example.test/v2/cloud/account-stream");
    await flush();
    const socket = sockets[0]!;
    socket.readyState = 1; socket.emit("open");
    socket.emit("message", JSON.stringify({ type: "ready", state: "live", limits: {} }));
    expect(socket.sent.flatMap(frame => frame.workspaces).sort()).toEqual([W1, W2].sort());
    // Each window repeats its own set: nothing is resubscribed back and forth.
    for (let round = 0; round < 3; round++) {
      accountStreamFollowCommand({ workspaces: [target(W1)] }, main);
      accountStreamFollowCommand({ workspaces: [target(W2)] }, other);
    }
    await new Promise(resolve => setTimeout(resolve, 3_100));
    expect(socket.sent).toHaveLength(1);
    other.emit("destroyed");
    await new Promise(resolve => setTimeout(resolve, 3_100));
    expect(socket.sent.at(-1)).toMatchObject({ type: "unsubscribe", workspaces: [W2] });
  }, 10_000);

  it("never lets a notice from one session reach the renderer after a session change inside its coalescing window", async () => {
    const emit = vi.fn(), sockets: Socket[] = [];
    installAccountStream({ emit, token: async () => "token", stored: () => ({ revision: 1 }), dial: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
    accountStreamFollowCommand({ workspaces: [{ organizationId: ORG, workspaceId: W1 }] }, main);
    accountStreamOffer("wss://realtime.example.test/v2/cloud/account-stream");
    await flush();
    const socket = sockets[0]!;
    socket.readyState = 1; socket.emit("open");
    socket.emit("message", JSON.stringify({ type: "ready", state: "live", limits: {} }));
    socket.emit("message", JSON.stringify({ type: "subscribed", id: socket.sent[0].id, workspaces: [{ workspaceId: W1, history: true, receipts: true, chats: [] }], refused: [], more: false }));
    socket.emit("message", JSON.stringify({ type: "messages", workspaceId: W1, chatId: "a", revision: 5 }));
    accountStreamSessionChanged();
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(emit.mock.calls.filter(call => call[0] === "cloud-account-notice")).toEqual([]);
  });
});
