import { afterEach, expect, it, vi } from "vitest";
import { RuntimeClient, type ConnectionStatus } from "@/renderer/platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "@/renderer/platform/bridge/workspace-runtime-client";
import { cloudScopedId } from "@/renderer/platform/bridge/cloud-workspace-key";

const organizationId = "11111111-1111-4111-8111-111111111111", workspaceId = "22222222-2222-4222-8222-222222222222";
const target = { organizationId, workspaceId };
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

/** A connected relay peer whose window reads are counted, and a mirror reader. */
async function relayUp() {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const handlers = new Map<string, (message: unknown) => void>();
  const peerWindows: string[] = [];
  const request = vi.fn(async (message: Record<string, unknown>) => {
    const op = String(message.op);
    if (op === "messages.window") peerWindows.push(String((message.params as { chatId: string }).chatId));
    return { type: "WORKSPACE_RESPONSE", op, result: op === "chats.list" ? { chats: [{ id: "c", folder: "/w", title: "C", createdAt: 1 }] } : { messages: [] } };
  });
  const scope = { ...target, root: "/w", engineWorkspaceId: workspaceId };
  const peer = { client: { request, status: "connected" as ConnectionStatus, onStatusChange: () => () => {},
    on: (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); } },
  scope, release: () => {} } as unknown as CloudPeer;
  const client = new WorkspaceRuntimeClient({ open: async () => peer, workspaces: () => [], historyRoot: () => "/w",
    readHistory: async (_target: unknown, op: string) => op === "chats.list" ? { chats: [{ id: "c", folder: "/w", title: "C", createdAt: 1, historyCache: { revision: 5, messageCount: 5 } }] } : { messages: [] } });
  cleanups.push(() => client.dispose());
  client.on("DB_CHANGED", () => {});
  await client.warmWorkspace(scope);
  const window = () => client.request({ type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId: cloudScopedId(target, "c"), limit: 50 } });
  const relayNotice = () => handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["messages"], chatIds: ["c"] });
  return { client, peer, peerWindows, window, relayNotice };
}

it.each(["relay first", "stream first"])("one change, one read of the live window while the relay is up: %s", async order => {
  const h = await relayUp();
  await h.window();
  h.peerWindows.length = 0;
  if (order === "relay first") { h.relayNotice(); await h.window(); h.client.historyNotice(target, "c", 6); await h.window(); }
  else { h.client.historyNotice(target, "c", 6); await h.window(); h.relayNotice(); await h.window(); }
  expect(h.peerWindows).toHaveLength(1);
});

it("keeps the announced revision for the mirror read once the relay drops", async () => {
  const h = await relayUp();
  await h.window();
  h.client.historyNotice(target, "c", 6);
  (h.peer.client as { status: ConnectionStatus }).status = "disconnected";
  const known = (h.client as unknown as { knownHistory(target: unknown, op: string, params: unknown): unknown })
    .knownHistory(target, "messages.window", { chatId: cloudScopedId(target, "c") });
  expect(known).toEqual({ atLeast: 6 });
});
