import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountStreamFollowCommand, accountStreamOffer, accountStreamStateCommand, installAccountStream } from "../cloud-account-stream/install";
import type { AccountStreamSocket } from "../cloud-account-stream/client";

const ORG = "99999999-9999-4999-8999-999999999999", W1 = "11111111-1111-4111-8111-111111111111", W2 = "22222222-2222-4222-8222-222222222222";
class Socket extends EventEmitter implements AccountStreamSocket {
  readyState = 0; sent: any[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  terminate() { this.readyState = 3; }
}
const flush = () => new Promise(resolve => setImmediate(resolve));
afterEach(() => accountStreamOffer(null));

describe("account stream install: what a stream event can do in main", () => {
  it("removed, refused and 4001 only change what is followed and proven: they emit stream events and refresh a token, nothing else", async () => {
    const emit = vi.fn(), sockets: Socket[] = [], token = vi.fn(async (_rejected?: string) => `token-${token.mock.calls.length}`);
    installAccountStream({ emit, token, stored: () => ({ revision: 1 }), dial: () => { const socket = new Socket(); sockets.push(socket); return socket; } });
    expect(accountStreamFollowCommand({ workspaces: [{ organizationId: ORG, workspaceId: W1 }, { organizationId: ORG, workspaceId: W2 }] })).toBe(true);
    accountStreamOffer("wss://realtime.example.test/v2/cloud/account-stream");
    await flush();
    const socket = sockets[0]!;
    socket.readyState = 1; socket.emit("open");
    socket.emit("message", JSON.stringify({ type: "ready", state: "live", limits: {} }));
    const [request] = socket.sent;
    socket.emit("message", JSON.stringify({ type: "subscribed", id: request.id, workspaces: [{ workspaceId: W1, chats: [{ chatId: "a", revision: 1, queueRevision: 1 }] }], refused: [W2], more: false }));
    expect(accountStreamStateCommand()).toEqual({ open: true, live: true, answered: [W1], proven: { [W1]: { a: 1 } } });
    socket.emit("message", JSON.stringify({ type: "removed", workspaceId: W1 }));
    expect(accountStreamStateCommand().proven).toEqual({});
    socket.emit("close", 4001);
    await flush(); await flush();
    expect(token.mock.calls.map(call => call[0])).toEqual([undefined, "token-1"]);
    expect(new Set(emit.mock.calls.map(call => call[0]))).toEqual(new Set(["cloud-account-stream"]));
  });

  it("refuses a malformed follow set", () => {
    expect(accountStreamFollowCommand({ workspaces: [{ organizationId: ORG, workspaceId: "nope" }] })).toBe(false);
    expect(accountStreamFollowCommand({ workspaces: [], extra: true })).toBe(false);
  });
});
