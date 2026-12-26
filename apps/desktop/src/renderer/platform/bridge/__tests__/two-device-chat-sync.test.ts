import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";
import { CloudWorker } from "../../../../../../cloud-worker/src/worker";
import type { Agents } from "../../../../../../cloud-worker/src/agents";
import type { SessionStore } from "../../../../../../cloud-worker/src/sessions/session-store";
import { CLIENT_A, CLIENT_B, FakeDriver, FakeRelay, browserFrame, config } from "../../../../../../cloud-worker/src/__tests__/worker-fixtures";
import { RuntimeClient } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { cloudScopedId, cloudWorkspaceKey } from "../cloud-workspace-key";
import { bridgeChatBulkUpsert } from "../workspace-bridge";
import { subscribeChatSnapshots } from "../../../state/chat-snapshot-subscription";
import { ChatEngineMirror } from "../../../state/chat-engine-mirror";
import { ChatSyncMetrics } from "../../../state/chat-sync-metrics";
import { threadToRow } from "../../../state/chat-row-wire";
import { nextChatUpdatedAt } from "../../../state/workspace-store";
import type { ChatThread } from "../../../state/store";

// Two desktops (each its own WorkspaceRuntimeClient, snapshot subscription and
// engine mirror) against one real in-process cloud worker, as two Macs share a
// cloud workspace. On 2026-11-29 two Macs that disagreed on one chat's title and
// effort overwrote each other about 30 times a second each; each overwrite was a
// durable history write and a database transaction on the control plane.

const LATENCY_MS = 15;
// A full chats.list read crossed the relay and the worker's store; on Alpha it
// took long enough that a newer change always arrived before it finished.
const LIST_READ_MS = 250;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Frame = Record<string, unknown> & { type: string };

/** The relay's two ends: each device sees its own replies and every broadcast,
 *  each way after one network hop. */
class TwoClientRelay extends FakeRelay {
  private readonly listeners = new Map<string, Set<(frame: Frame) => void>>();
  override async send(frame: CloudV2WorkerFrame): Promise<boolean> {
    const sent = await super.send(frame);
    if (sent && frame.t === "frame") {
      const copy = structuredClone(frame.frame) as Frame;
      setTimeout(() => {
        for (const [clientId, listeners] of this.listeners)
          if (frame.clientId === "*" || frame.clientId === clientId) for (const listener of listeners) listener(copy);
      }, LATENCY_MS);
    }
    return sent;
  }
  listen(clientId: string, listener: (frame: Frame) => void): () => void {
    const set = this.listeners.get(clientId) ?? new Set();
    set.add(listener); this.listeners.set(clientId, set);
    return () => set.delete(listener);
  }
  chatWrites(chatId: string): number {
    return this.frames.filter(frame => frame.t === "history" && frame.chats?.some(chat => chat.id === chatId)).length;
  }
}

/** A connected relay peer for one desktop: requests go out after one hop and
 *  resolve with the worker's reply to that request. */
function peerClient(relay: TwoClientRelay, clientId: string, pushes: { count: number }) {
  const handlers = new Map<string, Set<(message: Frame) => void>>();
  relay.listen(clientId, frame => { for (const handler of handlers.get(frame.type) ?? []) handler(frame); });
  return {
    status: "connected" as const,
    lastRejection: null,
    on(type: string, handler: (message: Frame) => void) {
      const set = handlers.get(type) ?? new Set(); set.add(handler); handlers.set(type, set);
      return () => set.delete(handler);
    },
    onStatusChange: () => () => {},
    async request(message: Frame) {
      const { type, ...fields } = message;
      const frame = browserFrame(type, fields);
      if (message.op === "chats.bulkUpsert") pushes.count++;
      const reply = new Promise<Frame>(resolve => {
        const stop = relay.listen(clientId, incoming => {
          if (incoming.requestId === frame.id) { stop(); resolve(incoming); }
        });
      });
      await delay(LATENCY_MS);
      await relay.request(clientId, frame);
      if (message.op === "chats.list") await delay(LIST_READ_MS);
      return reply;
    },
  };
}

/** `readHistory`: the production router, which repairs from numbered notices; without it, every change reads the list. */
async function twoDevices(readHistory = false) {
  const directory = await mkdtemp(join(tmpdir(), "two-device-chat-sync-")), root = join(directory, "checkout");
  await mkdir(root);
  const relay = new TwoClientRelay();
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: { codex: () => new FakeDriver() } });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
  worker.start();
  await relay.receive({ ...config, workspace: { ...config.workspace, checkoutPath: root } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.receive({ t: "open", clientId: CLIENT_B });
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const scope = { organizationId: config.workspace.organizationId, workspaceId: config.workspace.id, engineWorkspaceId: config.workspace.id, root };
  const folder = cloudWorkspaceKey(scope);

  function device(clientId: string) {
    const pushes = { count: 0 };
    const peer = { client: peerClient(relay, clientId, pushes), scope, release: () => {} } as unknown as CloudPeer;
    const client = new WorkspaceRuntimeClient({ open: async () => peer, workspaces: () => [],
      ...(readHistory ? { readHistory: async () => ({ chats: [], chatDeletions: [] }), historyRoot: () => root } : {}) });
    cleanups.push(() => client.dispose());
    let chats: ChatThread[] = [];
    const mirror = new ChatEngineMirror({
      persist: rows => bridgeChatBulkUpsert(client, rows.map(threadToRow)),
      deleteChat: async () => {},
      hasPendingEdit: () => false,
      canSyncCloud: () => true,
      metrics: new ChatSyncMetrics(() => {}),
      warn: () => {},
    });
    // ChatsPersistence's chat-list effect runs after React commits the change.
    const setChats = (next: ChatThread[]) => {
      if (next === chats) return;
      chats = next;
      queueMicrotask(() => mirror.pushAhead(chats));
    };
    return {
      client, pushes,
      chat: (id: string) => chats.find(chat => chat.id === id),
      async connect() {
        await client.warmWorkspace(scope);
        const stop = subscribeChatSnapshots({
          bridge: client, metrics: new ChatSyncMetrics(() => {}),
          onLocalReadinessChange: () => mirror.localReadinessLost(), onError: () => {},
          onSnapshot: snapshot => {
            const reconciled = mirror.reconcile(chats, snapshot);
            setChats(reconciled.chats);
            mirror.push(reconciled.rowsToPush);
          },
        });
        cleanups.push(stop);
      },
      add(chat: ChatThread) { setChats([...chats, chat]); },
      edit(id: string, updates: Partial<ChatThread>) {
        setChats(chats.map(chat => chat.id === id ? { ...chat, ...updates, updatedAt: nextChatUpdatedAt(chat) } : chat));
      },
    };
  }
  return { relay, worker, root, folder, chatId: cloudScopedId(scope, "chat"), a: device(CLIENT_A), b: device(CLIENT_B) };
}

it.each([["the whole-list path", false], ["the production history path", true]])("converges two desktops that edit one cloud chat at once, within a bounded write budget, on %s", async (_path, readHistory) => {
  const { relay, worker, root, folder, chatId, a, b } = await twoDevices(readHistory);
  await relay.request(CLIENT_A, browserFrame("WORKSPACE_REQUEST", { op: "chats.upsert", params: {
    chat: { id: "chat", folder: root, agentId: "codex", title: "Start", effort: "high", createdAt: 100, updatedAt: 100 },
  } }));
  await a.connect(); await b.connect();
  await vi.waitFor(() => { expect(a.chat(chatId)?.title).toBe("Start"); expect(b.chat(chatId)?.title).toBe("Start"); }, { timeout: 5_000 });
  expect(a.chat(chatId)?.folder).toBe(folder);
  const before = { writes: relay.chatWrites("chat"), a: a.pushes.count, b: b.pushes.count };

  // The 2026-11-29 disagreement: Mac A changed title and effort, Mac B the title.
  a.edit(chatId, { title: "Mac A title", effort: "max" });
  b.edit(chatId, { title: "Mac B title" });

  await vi.waitFor(() => {
    const [left, right] = [a.chat(chatId)!, b.chat(chatId)!];
    expect({ title: left.title, effort: left.effort, updatedAt: left.updatedAt })
      .toEqual({ title: right.title, effort: right.effort, updatedAt: right.updatedAt });
  }, { timeout: 5_000, interval: 50 });
  // A write-back loop needs one full read cycle to push again: give it one,
  // then send the worker's gathered row-only change instead of waiting 2 s.
  const settled = { a: a.pushes.count, b: b.pushes.count };
  await delay(LIST_READ_MS + 4 * LATENCY_MS);
  expect({ a: a.pushes.count, b: b.pushes.count }).toEqual(settled);
  await worker.flush();
  const [left, right] = [a.chat(chatId)!, b.chat(chatId)!];
  expect(left.title).toBe(right.title);
  expect(["Mac A title", "Mac B title"]).toContain(left.title);
  const pushes = { a: a.pushes.count - before.a, b: b.pushes.count - before.b };
  const writes = relay.chatWrites("chat") - before.writes;
  // Each edit is pushed once (and may be rewritten once by a lost race); the
  // worker gathers row-only changes to at most one durable write per 2 s.
  expect(pushes.a).toBeLessThanOrEqual(3);
  expect(pushes.b).toBeLessThanOrEqual(3);
  expect(writes).toBeLessThanOrEqual(3);
}, 20_000);

it("keeps the name that a chat got while its cloud computer was still starting", async () => {
  const { worker, folder, chatId, a, b } = await twoDevices(true);
  // The name is there soon after the message. Only then does the computer take the message, and makes the chat's row.
  a.add({ id: chatId, folder, kind: "chat", agentId: "codex", agentName: "Codex", model: null, effort: "high", fast: false, additionalDirectories: [],
    permissionMode: "auto", title: "Untitled", createdAt: 100, updatedAt: 100, pinned: false, archived: false });
  a.edit(chatId, { title: "List the files here" });
  await delay(5);
  const { agents, store } = worker as unknown as { agents: Agents; store: SessionStore };
  await agents.receiveOutbox({ deliveryId: "33333333-3333-4333-8333-333333333333",
    receipt: { workspaceId: config.workspace.id, chatId: "chat", userMessageId: "one", epoch: "1", sequence: "1", acceptedAt: new Date(0).toISOString(), workspaceState: "running" },
    payload: { chatId: "chat", userMessageId: "one", agentId: "codex", startedAt: 1, prompt: [{ type: "text", text: "List the files here" }] } } as never);
  expect(store.metadata("chat")?.chat?.title).toBe("");
  await a.connect();
  await vi.waitFor(() => expect([a.chat(chatId)?.title, store.metadata("chat")?.chat?.title]).toEqual(["List the files here", "List the files here"]), { timeout: 5_000 });
  await b.connect();
  await vi.waitFor(() => expect(b.chat(chatId)?.title).toBe("List the files here"), { timeout: 5_000 });
  // One write is enough, and nobody writes it back.
  await delay(LIST_READ_MS + 4 * LATENCY_MS);
  expect([a.pushes.count, b.pushes.count]).toEqual([1, 0]);
}, 20_000);
