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
