import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeClient, type ConnectionStatus } from "@/renderer/platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "@/renderer/platform/bridge/workspace-runtime-client";
import { cloudScopedId, cloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import { SessionStore } from "../../../../../../cloud-worker/src/sessions/session-store";
import { ChatService } from "../../../../../../cloud-worker/src/workspace/chat-service";
import { WorkspaceScope } from "../../../../../../cloud-worker/src/workspace/scope";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";

const organizationId = "11111111-1111-4111-8111-111111111111", workspaceId = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); });

type Row = { msgId: string; kind: string; payload: string; createdAt: number };
const text = (msgId: string, role: "user" | "agent", body: string): Row =>
  ({ msgId, kind: "text", createdAt: 1, payload: JSON.stringify({ id: msgId, kind: "text", role, text: body, createdAt: 1 }) });

/** The real worker store and chat service behind the desktop bridge, over an in-memory peer. */
async function realWorker() {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const directory = await mkdtemp(join(tmpdir(), "cloud-message-feed-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const workerScope = new WorkspaceScope({ organizationId, id: workspaceId, checkoutPath: directory, repository: "owner/repo", branch: "main" } as never);
  const store = await SessionStore.open(join(directory, "state"), workerScope.key);
  cleanups.push(() => store.flush());
  let historyReplacement = false;
  const service = new ChatService(store, workerScope, async () => {}, undefined, { historyReplacement: () => historyReplacement });
  await store.upsert({ id: "c", folder: directory, createdAt: 1, agentId: "codex", title: "C" });
  const ops: string[] = [], replies: Array<Record<string, unknown>> = [], frames: number[] = [];
  const handlers = new Map<string, (message: unknown) => void>();
  const request = vi.fn(async (message: Record<string, unknown>) => {
    const op = String(message.op);
    ops.push(op);
    try {
      const result = await service.handle(op, (message.params ?? {}) as Record<string, unknown>);
      if (op === "messages.changes") replies.push(result as Record<string, unknown>);
      const response = { type: "WORKSPACE_RESPONSE", op, result };
      frames.push(Buffer.byteLength(JSON.stringify(response)));
      return response;
    }
    catch (error) { return { type: "WORKSPACE_ERROR", op, code: "WORKSPACE_ERROR", message: String(error) }; }
  });
  const scope = { organizationId, workspaceId, root: directory, engineWorkspaceId: workspaceId };
  const peer = { client: { request, status: "connected" as ConnectionStatus, onStatusChange: () => () => {},
    on: (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); } },
  scope, release: () => {} } as unknown as CloudPeer;
  const client = new WorkspaceRuntimeClient({ open: async () => peer, workspaces: () => [],
    readHistory: async () => ({ chats: [], chatDeletions: [] }), historyRoot: () => directory });
  cleanups.push(() => client.dispose());
  client.on("DB_CHANGED", () => {});
  await client.warmWorkspace(scope);
  const strip = (window: Record<string, unknown>) => ({ messages: window.messages, turnOpening: window.turnOpening, messageFeed: window.messageFeed,
    historyState: window.historyState });
  return {
    store, ops, replies, frames, client, scope,
    /** A worker notice, as the relay delivers it. */
    notify: (message: Record<string, unknown>) => handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", ...message }),
    /** A window read of any chat, without a notice first. */
    window: async (chat: string) => ((await client.request({ type: "WORKSPACE_REQUEST", op: "messages.window",
      params: { chatId: cloudScopedId(scope, chat), limit: 50 } })) as unknown as { result: Record<string, unknown> }).result,
    setHistoryReplacement: (enabled: boolean) => { historyReplacement = enabled; },
    /** The bridge's read, after a messages notice. */
    async read(limit?: number, before?: number) {
      handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["messages"], chatIds: ["c"] });
      ops.splice(0);
      const response = await client.request({ type: "WORKSPACE_REQUEST", op: "messages.window",
        params: { chatId: cloudScopedId(scope, "c"), ...(limit !== undefined ? { limit } : {}), ...(before !== undefined ? { before } : {}) } }) as unknown as { result: Record<string, unknown> };
      return strip(response.result);
    },
    /** A fresh read of the worker's own window: the oracle. */
    async oracle(limit?: number, before?: number) {
      return strip(await service.handle("messages.window", { chatId: "c", ...(limit !== undefined ? { limit } : {}), ...(before !== undefined ? { before } : {}) }) as Record<string, unknown>);
    },
    stream: (messageId: string, body: string) => store.fold("c", { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: body } } }),
  };
}

it("patches appends and streamed edits into exactly the window the worker would return", async () => {
  const w = await realWorker();
  await w.store.importMessages("c", [text("u1", "user", "Hi"), text("a1", "agent", "Hello")]);
  expect(await w.read()).toEqual(await w.oracle());
  await w.stream("reply", "Part");
  await w.stream("reply", " two");
  await w.store.importMessages("c", [text("u2", "user", "More")]);
  expect(await w.read()).toEqual(await w.oracle());
  expect(w.ops).toEqual(["messages.changes"]);
});

it("does not move an edited message from outside the window into it", async () => {
  const w = await realWorker();
  await w.store.importMessages("c", [text("old", "user", "Old"), text("b", "user", "B"), text("c1", "user", "C")]);
  expect((await w.read(2)).messages).toHaveLength(2);
  await w.store.importMessages("c", [text("old", "user", "Old, edited")]);
  const read = await w.read(2);
  expect(read).toEqual(await w.oracle(2));
  expect((read.messages as Row[]).map(row => row.msgId)).toEqual(["b", "c1"]);
  expect(w.ops).toEqual(["messages.changes"]);
});

it("slides the window over many appends, and keeps a long turn's opening prompt", async () => {
  const w = await realWorker();
  await w.store.importMessages("c", [text("u1", "user", "Start"), ...Array.from({ length: 1100 }, (_, index) => text(`a${index}`, "agent", `Step ${index}`))]);
  const first = await w.read(200);
  expect(first).toEqual(await w.oracle(200));
  expect(first.turnOpening).toMatchObject({ msgId: "u1" });
  await w.store.importMessages("c", Array.from({ length: 30 }, (_, index) => text(`b${index}`, "agent", `More ${index}`)));
  expect(await w.read(200)).toEqual(await w.oracle(200));
  expect(w.ops).toEqual(["messages.changes"]);
});

it("matches the worker for an empty window and an older page", async () => {
  const w = await realWorker();
  await w.store.importMessages("c", [text("u1", "user", "Hi"), text("a1", "agent", "Hello"), text("u2", "user", "Again")]);
  expect(await w.read(0)).toEqual(await w.oracle(0));
  await w.store.importMessages("c", [text("u3", "user", "More")]);
  expect(await w.read(0)).toEqual(await w.oracle(0));
  // An older page is never patched: it is read whole each time.
  expect(await w.read(200, 2)).toEqual(await w.oracle(200, 2));
  expect(w.ops).toEqual(["messages.window"]);
});

it("reads the whole window after a cut and after its undo", async () => {
  const w = await realWorker();
  await w.store.importMessages("c", [text("u1", "user", "Hi"), text("a1", "agent", "Hello"), text("u2", "user", "Again")]);
  await w.read();
  await w.store.saveReset("c", { resetId: "r", snapshot: null, postSnapshot: null, paths: [], rows: [], turns: [] }, "a1");
  expect(await w.read()).toEqual(await w.oracle());
  expect(w.ops).toEqual(["messages.changes", "messages.window"]);
  await w.store.undoReset("c", "r");
  expect(await w.read()).toEqual(await w.oracle());
  expect(w.ops).toEqual(["messages.changes", "messages.window"]);
});

it("carries the history state the worker negotiates now, not what the held window had", async () => {
  const w = await realWorker();
  await w.store.importMessages("c", [text("u1", "user", "Hi"), text("a1", "agent", "Hello"), text("u2", "user", "Again")]);
  await w.store.truncateMessages("c", "u2"); // history revision 1; later imports are ignored, so rows change by streaming
  expect(await w.read()).toEqual(await w.oracle());
  w.setHistoryReplacement(true);
  await w.stream("streamed", "More");
  const enabled = await w.read();
  expect(enabled).toEqual(await w.oracle());
  expect((enabled.messages as Row[]).length).toBe(3);
  expect(enabled.historyState).toMatchObject({ revision: 1 });
  w.setHistoryReplacement(false);
  await w.stream("streamed", " and more");
  const disabled = await w.read();
  expect(disabled).toEqual(await w.oracle());
  expect(disabled.historyState).toBeUndefined();
});

it("answers an up-to-date reader without rebuilding, and keeps a long turn's opening without resending it", async () => {
  const w = await realWorker();
  await w.store.importMessages("c", [text("u1", "user", "Start ".repeat(5000)), ...Array.from({ length: 1100 }, (_, index) => text(`a${index}`, "agent", `Step ${index}`))]);
  expect(await w.read(20)).toEqual(await w.oracle(20));
  expect(await w.read(20)).toEqual(await w.oracle(20));
  expect(w.ops).toEqual(["messages.changes"]);
  await w.stream("a1099", " more");
  await w.store.importMessages("c", [text("a-next", "agent", "Next")]);
  const read = await w.read(20);
  expect(read).toEqual(await w.oracle(20));
  expect(read.turnOpening).toMatchObject({ msgId: "u1" });
  // The worker named the unchanged opening by ID and did not resend its 30 KB body.
  const reply = w.replies.at(-1)!;
  expect(reply).toMatchObject({ turnOpeningId: "u1" });
  expect(reply).not.toHaveProperty("turnOpening");
});

it("drops only the cached reads a worker notice names", async () => {
  const w = await realWorker();
  await w.store.upsert({ id: "d", folder: w.scope.root, createdAt: 1, agentId: "codex", title: "D" });
  await w.store.importMessages("c", [text("c1", "user", "Hi")]);
  await w.store.importMessages("d", [text("d1", "user", "Hi")]);
  await w.window("c"); await w.window("d");
  const reread = async () => { w.ops.splice(0); await w.window("c"); await w.window("d"); return [...w.ops]; };
  expect(await reread()).toEqual([]);
  // Another chat's transcript changed: only that window is read again.
  await w.store.importMessages("d", [text("d2", "agent", "Hello")]);
  w.notify({ kinds: ["messages"], chatIds: ["d"] });
  expect(await reread()).toEqual(["messages.changes"]);
  // Notices about agents or code review leave transcripts alone.
  w.notify({ kinds: ["agents"] }); w.notify({ kinds: ["codeReview"] });
  expect(await reread()).toEqual([]);
  // A notice that names nothing drops everything, as before.
  w.notify({});
  expect(await reread()).toEqual(["messages.changes", "messages.changes"]);
});

it("keeps another chat's cached transcript through a folder-summary read and drops a deleted chat's", async () => {
  const w = await realWorker();
  await w.store.upsert({ id: "d", folder: w.scope.root, createdAt: 1, agentId: "codex", title: "D" });
  await w.store.importMessages("c", [text("c1", "user", "Hi")]);
  await w.store.importMessages("d", [text("d1", "user", "Hi")]);
  await w.window("c"); await w.window("d");
  // The mounted chat picker reads the folder's summaries: a read, so nothing cached goes.
  await w.client.request({ type: "WORKSPACE_REQUEST", op: "chats.summariesForFolder", params: { folder: cloudWorkspaceKey(w.scope) } });
  expect(w.ops.at(-1)).toBe("chats.summariesForFolder");
  w.ops.splice(0);
  await w.window("d");
  expect(w.ops).toEqual([]);
  // A deletion notice drops the deleted chat's window; the other stays.
  await w.store.delete("c");
  w.notify({ kinds: ["chats", "workspaces"], chatDeletions: ["c"] });
  w.ops.splice(0);
  await w.window("d");
  expect(w.ops).toEqual([]);
  await w.window("c").catch(() => {});
  expect(w.ops).not.toEqual([]);
});

it("drops a deleted chat's cached transcript when a numbered catch-up, not its own notice, reports the deletion", async () => {
  const w = await realWorker();
  await w.store.upsert({ id: "d", folder: w.scope.root, createdAt: 1, agentId: "codex", title: "D" });
  await w.store.importMessages("c", [text("c1", "user", "Hi")]);
  await w.store.importMessages("d", [text("d1", "user", "Hi")]);
  await w.client.chatSnapshot("retained");
  await w.window("c"); await w.window("d");
  // C's deletion notice is lost; the next numbered change (D's rename) reveals the gap.
  await w.store.delete("c");
  await w.store.upsert({ id: "d", folder: w.scope.root, createdAt: 1, agentId: "codex", title: "D2", updatedAt: Date.now() });
  w.notify({ kinds: ["chats"], chats: [w.store.metadata("d")!.chat], chatFeed: w.store.chatFeed() });
  await vi.waitFor(async () => expect(((await w.client.chatSnapshot("retained")).chatDeletions as string[]).some(id => id.endsWith(":c"))).toBe(true));
  w.ops.splice(0);
  await w.window("d");
  expect(w.ops).toEqual([]);
  await w.window("c").catch(() => {});
  expect(w.ops).not.toEqual([]);
});

it("forgets a deleted chat's kept transcript and its quiet retry, so no outage can show it again", async () => {
  const w = await realWorker();
  await w.store.upsert({ id: "d", folder: w.scope.root, createdAt: 1, agentId: "codex", title: "D" });
  await w.store.importMessages("c", [text("c1", "user", "Hi")]);
  await w.store.importMessages("d", [text("d1", "user", "Hi")]);
  await w.client.chatSnapshot("retained");
  await w.window("c"); await w.window("d");
  const internals = w.client as unknown as { history: { keys(): string[]; peekSnapshot(key: string): { data?: unknown } };
    historyRetries: Map<string, { timer?: ReturnType<typeof setTimeout>; failures: number; error: unknown }> };
  const keyOf = (chat: string) => internals.history.keys().find(key => key.includes("messages.window") && key.includes(encodeURIComponent(chat) === chat ? `:${chat}"` : chat))!;
  const [c, d] = [keyOf("c"), keyOf("d")];
  // A temporary outage left a quiet retry serving C's kept transcript.
  internals.historyRetries.set(c, { timer: setTimeout(() => {}, 60_000), failures: 1, error: new Error("github_unavailable") });
  await w.store.delete("c");
  w.notify({ kinds: ["chats", "workspaces"], chatDeletions: ["c"], chats: [], chatFeed: w.store.chatFeed() });
  await vi.waitFor(() => expect(internals.history.peekSnapshot(c).data).toBeUndefined());
  expect(internals.historyRetries.has(c)).toBe(false);
  expect(internals.history.peekSnapshot(d).data).toBeDefined();
});

it("delivers a window larger than one bridge frame whole, in replies that each fit a frame", async () => {
  const w = await realWorker();
  // Eighteen rows of about 1 MB each: the whole window is larger than a 16 MiB frame.
  await w.store.importMessages("c", [text("u1", "user", "Go"), ...Array.from({ length: 18 }, (_, index) => text(`a${index}`, "agent", "x".repeat(990_000)))]);
  const oracle = await w.oracle();
  expect(Buffer.byteLength(JSON.stringify(oracle))).toBeGreaterThan(MAX_BRIDGE_FRAME_BYTES);
  w.frames.splice(0);
  expect(await w.read()).toEqual(oracle);
  expect(w.ops[0]).toBe("messages.window");
  expect(new Set(w.ops.slice(1))).toEqual(new Set(["messages.windowPart"]));
  // Parts stay well below the relay's 4 MiB output queue as well as the frame.
  expect(Math.max(...w.frames)).toBeLessThanOrEqual(1024 * 1024 + 1024);
}, 30_000);

it("delivers a natively streamed answer larger than any part, in pieces", async () => {
  const w = await realWorker();
  await w.store.importMessages("c", [text("u1", "user", "Go")]);
  for (let index = 0; index < 3; index++) await w.stream("answer", "語".repeat(400_000));
  await w.store.flush();
  const oracle = await w.oracle();
  w.frames.splice(0);
  expect(await w.read()).toEqual(oracle);
  expect(w.ops).toContain("messages.rowPart");
  expect(Math.max(...w.frames)).toBeLessThanOrEqual(1024 * 1024 + 1024);
}, 30_000);
