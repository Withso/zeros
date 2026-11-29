import { afterEach, expect, it, vi } from "vitest";
import { RuntimeClient } from "@/renderer/platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "@/renderer/platform/bridge/workspace-runtime-client";
import { cloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";

const scope = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  root: "/home/user/Owner/repo",
  engineWorkspaceId: "local-main",
};
const folder = cloudWorkspaceKey(scope);
const clients: WorkspaceRuntimeClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.restoreAllMocks(); });

/** A peer whose chats.list replies the test releases one by one. */
function peerWithHeldReads() {
  const held: Array<(title: string) => void> = [];
  let immediate = true;
  const request = vi.fn(async (message: Record<string, unknown>) => {
    if (message.op !== "chats.list") return { type: "WORKSPACE_RESPONSE", op: message.op, result: {} };
    const reply = (title: string) => ({ type: "WORKSPACE_RESPONSE", op: "chats.list",
      result: { chats: [{ id: "chat", folder: scope.root, title, updatedAt: 1 }], chatDeletions: [] } });
    if (immediate) return reply("Opened");
    return new Promise(resolve => held.push(title => resolve(reply(title))));
  });
  const peer = { client: { request, status: "connected", on: () => () => {}, onStatusChange: () => () => {} }, scope, release: () => {} } as unknown as CloudPeer;
  return { peer, held, hold: () => { immediate = false; } };
}

const titles = (snapshot: Record<string, unknown>) => (snapshot.chats as Array<{ title?: string }>).map(chat => chat.title);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

it("publishes a finished cloud chat read even when a newer read has already started", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [] });
  clients.push(client);
  await client.warmWorkspace(scope);
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["Opened"]);
  fixture.hold();
  const changed = vi.fn();
  client.on("DB_CHANGED", changed);
  // Two change notifications in quick succession: each starts a fresh read behind the cached reply.
  await client.chatSnapshot([folder]);
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(fixture.held).toHaveLength(2));
  fixture.held[0]!("Mac B title");
  await settle();
  // Under continuous changes a newer read always exists; discarding finished reads would keep this copy stale forever.
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["Mac B title"]);
  expect(changed).toHaveBeenCalled();
  fixture.held[1]!("Latest title");
  await settle();
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["Latest title"]);
});

it("never lets an older read's late reply replace a newer one", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [] });
  clients.push(client);
  await client.warmWorkspace(scope);
  fixture.hold();
  await client.chatSnapshot([folder]);
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(fixture.held).toHaveLength(2));
  fixture.held[1]!("Newer read");
  await settle();
  fixture.held[0]!("Older read");
  await settle();
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["Newer read"]);
});

it("shows the chat row a change notification carries before any list read completes", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const handlers = new Map<string, (message: unknown) => void>();
  (fixture.peer.client as unknown as { on: unknown }).on = (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); };
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [] });
  clients.push(client);
  const emitted: Array<Record<string, unknown>> = [];
  client.on("DB_CHANGED", message => emitted.push(message as unknown as Record<string, unknown>));
  await client.warmWorkspace(scope);
  fixture.hold();
  // A read started before the change is still in flight; its older reply must not undo the delta.
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(fixture.held).toHaveLength(1));
  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [{ id: "chat", folder: scope.root, title: "From the delta", updatedAt: 2 }] });
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["From the delta"]);
  fixture.held[0]!("Older read");
  await settle();
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["From the delta"]);
  // Clients see scoped identities only, never the worker's native rows.
  const change = emitted.find(message => "chatDeltaAt" in message)!;
  expect(change).toMatchObject({ kinds: ["chats"], cloudWorkspace: folder });
  expect(change).not.toHaveProperty("chats");
  expect(typeof change.chatDeltaAt).toBe("number");

  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats", "workspaces"], chatDeletions: ["chat"] });
  const snapshot = await client.chatSnapshot([folder]);
  expect(titles(snapshot)).toEqual([]);
  expect(snapshot.chatDeletions).toEqual([expect.stringContaining("chat")]);
});

it("keeps a missed change from an in-flight catch-up read when a delta for another chat lands first", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const held: Array<(chats: unknown[]) => void> = [];
  let immediate = true;
  const handlers = new Map<string, (message: unknown) => void>();
  const row = (id: string, title: string, updatedAt: number) => ({ id, folder: scope.root, title, updatedAt });
  const request = vi.fn(async (message: Record<string, unknown>) => {
    if (message.op !== "chats.list") return { type: "WORKSPACE_RESPONSE", op: message.op, result: {} };
    const reply = (chats: unknown[]) => ({ type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chats, chatDeletions: [] } });
    if (immediate) return reply([row("a", "A before", 1), row("b", "B before", 1)]);
    return new Promise(resolve => held.push(chats => resolve(reply(chats))));
  });
  const peer = { client: { request, status: "connected", onStatusChange: () => () => {},
    on: (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); } },
  scope, release: () => {} } as unknown as CloudPeer;
  const client = new WorkspaceRuntimeClient({ open: async () => peer, workspaces: () => [] });
  clients.push(client);
  client.on("DB_CHANGED", () => {});
  await client.warmWorkspace(scope);
  immediate = false;
  // The catch-up read is in flight (as after a reconnect) when a delta for A arrives.
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(held).toHaveLength(1));
  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [row("a", "A from the delta", 3)] });
  // Its reply carries B's change missed while offline, and an older A.
  held[0]!([row("a", "A before", 1), row("b", "B missed offline", 2)]);
  await settle();
  const byId = Object.fromEntries(((await client.chatSnapshot([folder])).chats as Array<{ id: string; title: string }>).map(chat => [chat.id.split(":").at(-1), chat.title]));
  expect(byId).toEqual({ a: "A from the delta", b: "B missed offline" });
});

it("reads again instead of applying a reply older than a delta it can no longer re-apply", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const handlers = new Map<string, (message: unknown) => void>();
  (fixture.peer.client as unknown as { on: unknown }).on = (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); };
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [] });
  clients.push(client);
  client.on("DB_CHANGED", () => {});
  await client.warmWorkspace(scope);
  fixture.hold();
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(fixture.held).toHaveLength(1));
  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [{ id: "chat", folder: scope.root, title: "Delta 0", updatedAt: 2 }] });
  // More notifications than are kept: the first delta can no longer be re-applied over the held reply.
  for (let index = 1; index <= 256; index++)
    handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [{ id: `other-${index}`, folder: scope.root, title: "Other", updatedAt: 2 }] });
  fixture.held[0]!("Older read");
  // The client itself asks for a recovery read rather than trusting the stale reply.
  await vi.waitFor(() => expect(fixture.held).toHaveLength(2));
  const titlesById = (snapshot: Record<string, unknown>) => Object.fromEntries((snapshot.chats as Array<{ id: string; title: string }>).map(chat => [chat.id.split(":").at(-1), chat.title]));
  // "retained" reads the copy without starting another read of its own.
  expect(titlesById(await client.chatSnapshot("retained")).chat).toBe("Delta 0");
  expect(fixture.held).toHaveLength(2);
});
